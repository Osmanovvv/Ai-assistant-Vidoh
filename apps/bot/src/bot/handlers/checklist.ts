import { and, eq, gte, inArray } from 'drizzle-orm';
import type { Bot, CallbackQueryContext, Context, InlineKeyboard } from 'grammy';
import type { Logger } from 'pino';

import { items, type Item } from '../../db/schema.js';
import type { Database } from '../../infra/db.js';
import { layoutMyTasks } from '../../modules/backlog/my-tasks.js';
import { isoDateIn } from '../../modules/classifier/dates.js';
import { CHECKLIST_ACTION } from '../../modules/items/checklist-actions.js';
import { shortTitle } from '../../modules/items/choose-buttons.js';
import { openItemsFor } from '../../modules/items/items.repo.js';
import { fitKeyboard } from '../../modules/presenter/keyboard.js';
import type { StatusButton } from '../../modules/presenter/status.service.js';
import { isRecurring } from '../../modules/recurrence/recurrence.service.js';
import { describeChange } from '../../modules/resolver/change-text.js';
import { applyDecision, emptyChanges, type ApplyAction } from '../../modules/resolver/patch.js';
import { lastRevisionOf, revertRevision } from '../../modules/resolver/revisions.repo.js';
import { fromShortId, toShortId } from '../../modules/shared/short-id.js';
import type { TopicGateway } from '../../modules/topics/gateway.js';
import { refreshSummaries } from '../../modules/topics/summary.service.js';
import { outputContextOf } from '../../modules/users/state.repo.js';
import { findByTgId } from '../../modules/users/users.repo.js';
import { textsFor, type TextProfile } from '../../texts/index.js';
import { buttonRefusal, nothingChangedReply } from './item-refusal.js';
import { changeKeyboard } from './undo.js';

/**
 * «Отметить сделанное» — список дел с галочками (заказчица, 20.11.2026).
 *
 * «Я проговариваю боту, что вот это, это сделала, он такой „слушаю“ и
 * оставляет задачу… может, было бы легче галочками проставлять». Голосом
 * дело закрывается, только если бот уверенно узнал его в словах, а дела
 * люди называют своими словами. Здесь угадывать нечего: одно нажатие —
 * одно дело.
 *
 * **Галочка ставится сразу, а не по «Готово».** Тем же путём, что
 * «Сделано» на карточке (`applyDecision`, с ревизией): закрыл экран не
 * нажав «Готово» — отмеченное всё равно отмечено. «Готово» только
 * подводит итог.
 *
 * **Отмеченное не исчезает со списка до конца дня.** Иначе строки
 * съезжали бы под пальцем после каждого нажатия, и снять ошибочную
 * галочку было бы негде. Снятие — откат той самой ревизии, как кнопка
 * «Отменить»; если дело с тех пор меняли ещё раз, откат не трогает его и
 * говорит об этом.
 *
 * **Порядок — тот же, что у «Мои дела»**: по сферам, внутри по сроку.
 * Человек ищет дело там же, где видел его в списке.
 */

/** Строк на странице: восемь дел и навигация помещаются на экран телефона. */
export const CHECKLIST_PAGE_SIZE = 8;

export const CHECK_REASON = 'отмечено галочкой в списке «Отметить сделанное»';
export const CHOOSE_REASON = 'выбрано кнопкой на вопрос «какое это дело?»';

export interface ChecklistDeps {
  readonly db: Database;
  readonly logger: Logger;
  /** Сводки веток после отметки (§8.2) — как у карточки. */
  readonly topics?: TopicGateway | undefined;
}

/** Отмечено сегодня: закрыто сегодня или регулярное отмечено сегодня. */
export function checkedToday(item: Item, timeZone: string, now: Date): boolean {
  if (item.completedAt === null) return false;
  if (item.status !== 'done' && !isRecurring(item)) return false;

  return isoDateIn(item.completedAt, timeZone) === isoDateIn(now, timeZone);
}

/**
 * Дела экрана: открытые и отмеченные сегодня, в порядке «Мои дела».
 *
 * Отмеченные берутся отдельным запросом — открытыми они уже не считаются.
 * Окно 36 часов с запасом накрывает «сегодня» в любом поясе; точная
 * граница — по дате в поясе человека.
 */
export async function checklistItems(
  db: Database,
  userId: string,
  timeZone: string,
  now: Date,
): Promise<Item[]> {
  const open = await openItemsFor(db, userId);
  const closed = await db
    .select()
    .from(items)
    .where(
      and(
        eq(items.userId, userId),
        eq(items.isDraft, false),
        inArray(items.status, ['done']),
        gte(items.completedAt, new Date(now.getTime() - 36 * 60 * 60_000)),
      ),
    );

  const all = [...open, ...closed.filter((item) => checkedToday(item, timeZone, now))];
  const layout = layoutMyTasks(all, { now, timeZone });

  return [...layout.groups.flatMap((group) => group.items), ...layout.later];
}

function labelOf(item: Item, checked: boolean): string {
  return `${checked ? '☑️' : '☐'} ${shortTitle(item.text)}`;
}

export interface ChecklistView {
  readonly text: string;
  readonly rows: readonly (readonly StatusButton[])[];
  /** Страница после поправки на границы: список мог сократиться. */
  readonly page: number;
}

/**
 * Экран целиком — чистая функция над списком.
 *
 * Пустой список — без кнопок, кроме «Назад» к меню у вызывающего нет
 * причин что-то показывать: отмечать нечего.
 */
export function renderChecklist(
  list: readonly Item[],
  requestedPage: number,
  texts: TextProfile,
  timeZone: string,
  now: Date,
): ChecklistView {
  if (list.length === 0) return { text: texts.checklist.empty, rows: [], page: 0 };

  const pages = Math.ceil(list.length / CHECKLIST_PAGE_SIZE);
  const page = Math.min(Math.max(requestedPage, 0), pages - 1);
  const shown = list.slice(page * CHECKLIST_PAGE_SIZE, (page + 1) * CHECKLIST_PAGE_SIZE);
  const checked = list.filter((item) => checkedToday(item, timeZone, now)).length;

  const lines = [texts.checklist.title];
  if (checked > 0) lines.push('', texts.checklist.doneToday(texts.checklist.tasksCount(checked)));
  if (pages > 1) lines.push('', texts.menu.pageOf(page + 1, pages));

  const rows: StatusButton[][] = shown.map((item) => [
    {
      label: labelOf(item, checkedToday(item, timeZone, now)),
      action: `${CHECKLIST_ACTION.toggle}${toShortId(item.id)}:${String(page)}`,
    },
  ]);

  const navigation: StatusButton[] = [
    ...(page > 0
      ? [
          {
            label: texts.menu.buttonPrevious,
            action: `${CHECKLIST_ACTION.page}${String(page - 1)}`,
          },
        ]
      : []),
    ...(page < pages - 1
      ? [{ label: texts.menu.buttonNext, action: `${CHECKLIST_ACTION.page}${String(page + 1)}` }]
      : []),
  ];
  if (navigation.length > 0) rows.push(navigation);
  rows.push([{ label: texts.checklist.buttonFinish, action: CHECKLIST_ACTION.finish }]);

  return { text: lines.join('\n'), rows, page };
}

export function registerChecklistHandlers(bot: Bot, deps: ChecklistDeps, back: string): void {
  const { db, logger } = deps;

  async function acting(tgId: number): Promise<
    | {
        readonly userId: string;
        readonly texts: TextProfile;
        readonly timeZone: string;
        readonly textProfile: string | null;
      }
    | undefined
  > {
    const user = await findByTgId(db, tgId);
    if (!user) return undefined;
    const context = await outputContextOf(db, user.id);
    return {
      userId: user.id,
      texts: textsFor(context.textProfile),
      timeZone: context.timeZone,
      textProfile: context.textProfile,
    };
  }

  /** Своё дело по коду из нажатия: код приходит снаружи, его можно подделать. */
  async function ownItem(userId: string, code: string): Promise<Item | undefined> {
    const uuid = fromShortId(code);
    if (uuid === undefined) return undefined;
    const [item] = await db
      .select()
      .from(items)
      .where(and(eq(items.id, uuid), eq(items.userId, userId)))
      .limit(1);
    return item;
  }

  async function refresh(
    active: {
      readonly userId: string;
      readonly timeZone: string;
      readonly textProfile: string | null;
    },
    chatId: number | undefined,
    topics: readonly (string | null)[],
  ): Promise<void> {
    const names = topics.filter((one): one is string => one !== null && one.length > 0);
    if (!deps.topics || chatId === undefined || names.length === 0) return;
    await refreshSummaries(
      { db, gateway: deps.topics, logger },
      {
        userId: active.userId,
        chatId,
        topicNames: names,
        timeZone: active.timeZone,
        profile: active.textProfile,
      },
    ).catch((error: unknown) => {
      logger.warn({ err: error }, 'Сводка после отметки не обновилась');
    });
  }

  function keyboardOf(view: ChecklistView, texts: TextProfile): InlineKeyboard {
    return fitKeyboard(
      view.rows.length === 0 ? [[{ label: texts.menu.buttonBack, action: back }]] : view.rows,
    );
  }

  async function show(
    ctx: CallbackQueryContext<Context>,
    page: number,
    mode: 'edit' | 'new',
  ): Promise<void> {
    const active = await acting(ctx.from.id);
    if (!active) return;

    const now = new Date();
    const list = await checklistItems(db, active.userId, active.timeZone, now);
    const view = renderChecklist(list, page, active.texts, active.timeZone, now);
    const options = { reply_markup: keyboardOf(view, active.texts) };

    if (mode === 'new') await ctx.reply(view.text, options);
    else await ctx.editMessageText(view.text, options);
  }

  bot.callbackQuery(CHECKLIST_ACTION.open, async (ctx) => {
    await ctx.answerCallbackQuery();
    await show(ctx, 0, 'edit');
  });

  bot.callbackQuery(CHECKLIST_ACTION.openNew, async (ctx) => {
    await ctx.answerCallbackQuery();
    await show(ctx, 0, 'new');
  });

  bot.callbackQuery(new RegExp(`^${CHECKLIST_ACTION.page}(\\d{1,3})$`, 'u'), async (ctx) => {
    await ctx.answerCallbackQuery();
    await show(ctx, Number.parseInt(ctx.match[1] ?? '0', 10), 'edit');
  });

  // ── Галочка: поставить или снять ─────────────────────────────────────
  bot.callbackQuery(
    new RegExp(`^${CHECKLIST_ACTION.toggle}([A-Za-z0-9_-]{22}):(\\d{1,3})$`, 'u'),
    async (ctx) => {
      const active = await acting(ctx.from.id);
      if (!active) {
        await ctx.answerCallbackQuery();
        return;
      }

      const page = Number.parseInt(ctx.match[2] ?? '0', 10);
      const item = await ownItem(active.userId, ctx.match[1] ?? '');
      if (!item) {
        await ctx.answerCallbackQuery({ text: active.texts.card.gone });
        await show(ctx, page, 'edit');
        return;
      }

      const now = new Date();
      const toast = checkedToday(item, active.timeZone, now)
        ? await uncheck(active, item)
        : await check(active, item, now);

      await ctx.answerCallbackQuery(toast === undefined ? {} : { text: toast.slice(0, 200) });
      await show(ctx, page, 'edit');
      await refresh(active, ctx.chat?.id, [item.topic]);
    },
  );

  /** Поставить галочку: «Сделано» тем же путём, что карточка. Ответ — подсказкой. */
  async function check(
    active: { readonly userId: string; readonly texts: TextProfile; readonly timeZone: string },
    item: Item,
    now: Date,
  ): Promise<string | undefined> {
    const refused = buttonRefusal('complete', item, active.texts, active.timeZone, now);
    if (refused !== undefined) return refused;

    const outcome = await applyDecision(db, {
      userId: active.userId,
      itemId: item.id,
      action: 'complete',
      changes: emptyChanges(),
      timeZone: active.timeZone,
      now,
      reason: CHECK_REASON,
      changedBy: 'user',
    });

    if (outcome.kind !== 'applied') {
      return outcome.kind === 'unchanged'
        ? nothingChangedReply('complete', item, active.texts, active.timeZone, now)
        : active.texts.card.gone;
    }

    logger.info({ userId: active.userId }, 'Дело отмечено галочкой');
    // Регулярному говорим, когда оно снова: «Готово. «…» — снова 27.11».
    return isRecurring(item)
      ? describeChange(outcome.applied, active.texts, active.timeZone, undefined, now)
      : undefined;
  }

  /**
   * Снять галочку: откат последней правки, если это и была отметка.
   *
   * Отметкой считается правка, после которой у дела появилась дата
   * выполнения, — неважно, галочкой её поставили, карточкой или голосом.
   */
  async function uncheck(
    active: { readonly userId: string; readonly texts: TextProfile },
    item: Item,
  ): Promise<string> {
    const revision = await lastRevisionOf(db, item.id);
    const before = (revision?.before ?? {}) as Record<string, unknown>;
    const after = (revision?.after ?? {}) as Record<string, unknown>;
    const wasCompletion =
      revision !== undefined &&
      after['completedAt'] != null &&
      JSON.stringify(after['completedAt']) !== JSON.stringify(before['completedAt'] ?? null);

    if (!wasCompletion) return active.texts.checklist.uncheckRefused;

    const outcome = await revertRevision(db, { revisionId: revision.id, userId: active.userId });
    logger.info({ userId: active.userId, outcome: outcome.kind }, 'Галочка снята');
    return outcome.kind === 'reverted'
      ? active.texts.checklist.unchecked
      : active.texts.checklist.uncheckRefused;
  }

  bot.callbackQuery(CHECKLIST_ACTION.finish, async (ctx) => {
    await ctx.answerCallbackQuery();
    const active = await acting(ctx.from.id);
    if (!active) return;

    const now = new Date();
    const list = await checklistItems(db, active.userId, active.timeZone, now);
    const count = list.filter((item) => checkedToday(item, active.timeZone, now)).length;
    await ctx.editMessageText(
      count === 0
        ? active.texts.checklist.finishedNone
        : active.texts.checklist.finished(active.texts.checklist.tasksCount(count)),
    );
  });

  // ── «Какое это дело?» после «сделала …» без найденного дела ───────────
  const choose = (prefix: string, action: ApplyAction): void => {
    bot.callbackQuery(new RegExp(`^${prefix}([A-Za-z0-9_-]{22})$`, 'u'), async (ctx) => {
      await ctx.answerCallbackQuery();
      const active = await acting(ctx.from.id);
      if (!active) return;

      const item = await ownItem(active.userId, ctx.match[1] ?? '');
      if (!item) {
        await ctx.editMessageText(active.texts.card.gone);
        return;
      }

      const now = new Date();
      const refused = buttonRefusal(action, item, active.texts, active.timeZone, now);
      if (refused !== undefined) {
        await ctx.editMessageText(refused);
        return;
      }

      const outcome = await applyDecision(db, {
        userId: active.userId,
        itemId: item.id,
        action,
        changes: emptyChanges(),
        timeZone: active.timeZone,
        now,
        reason: CHOOSE_REASON,
        changedBy: 'user',
      });

      if (outcome.kind !== 'applied') {
        await ctx.editMessageText(
          outcome.kind === 'unchanged'
            ? nothingChangedReply(action, item, active.texts, active.timeZone, now)
            : active.texts.card.gone,
        );
        return;
      }

      logger.info({ userId: active.userId, action }, 'Дело выбрано кнопкой на «какое это дело?»');
      await ctx.editMessageText(
        describeChange(outcome.applied, active.texts, active.timeZone, undefined, now),
        {
          reply_markup: changeKeyboard(outcome.applied, active.texts),
        },
      );
      await refresh(active, ctx.chat?.id, [item.topic]);
    });
  };

  choose(CHECKLIST_ACTION.chooseDone, 'complete');
  choose(CHECKLIST_ACTION.chooseCancel, 'cancel');

  bot.callbackQuery(CHECKLIST_ACTION.chooseNone, async (ctx) => {
    await ctx.answerCallbackQuery();
    const active = await acting(ctx.from.id);
    await ctx.editMessageText((active?.texts ?? textsFor(null)).checklist.noneChosen);
  });
}
