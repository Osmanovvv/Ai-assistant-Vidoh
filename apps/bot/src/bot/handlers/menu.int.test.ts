import { eq } from 'drizzle-orm';
import { Bot } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  appSettings,
  batches,
  itemRevisions,
  items,
  projectSteps,
  promptVersions,
  reminders,
  topics,
  userSettings,
} from '../../db/schema.js';
import { PromptRegistry } from '../../modules/ai/prompts/registry.js';
import { activatePrompt, seedPrompt } from '../../modules/ai/prompts/seed.js';
import { MockLlmProvider } from '../../modules/ai/providers/mock.js';
import { DECOMPOSER_SCHEMA_NAME } from '../../modules/ai/schemas/index.js';
import { putSetting, SETTINGS, SettingsRegistry } from '../../modules/settings/settings.repo.js';
import { createLogger } from '../../infra/logger.js';
import { CARD_ACTION } from '../../modules/items/card-actions.js';
import { FakeTopicGateway } from '../../modules/topics/fake-gateway.js';
import { upsertUser } from '../../modules/users/users.repo.js';
import { testDb } from '../../test/db.js';
import { defaultTexts } from '../../texts/index.js';
import { toShortId } from '../../modules/shared/short-id.js';
import { registerCardHandlers } from './card.js';
import { registerChecklistHandlers } from './checklist.js';
import { UNDO_PREFIX } from '../../modules/resolver/change-text.js';
import { registerUndoHandlers } from './undo.js';
import { ANSWER_ACTION } from '../../modules/presenter/presenter.service.js';
import { BILLING_ACTION } from './billing.js';
import { DELETE_STEP_ONE } from './privacy.js';
import { MENU_ACTION, registerMenuHandlers, type MenuOptions } from './menu.js';

/**
 * Меню и карточка записи через настоящие обработчики (задача 2.18).
 *
 * Главное, что здесь проверяется, — не удобство, а право: короткий
 * идентификатор в `callback_data` не секретный, его можно подделать, и
 * чужая запись по подобранному коду открываться не должна.
 */

const logger = createLogger({ level: 'silent' });
const TG_ID = 7070;
const OTHER_TG_ID = 7071;

interface ApiCall {
  readonly method: string;
  readonly payload: Record<string, unknown>;
}

let seq = 0;
let userId: string;
let otherUserId: string;

function createTestBot(
  gateway?: FakeTopicGateway,
  options: MenuOptions = {},
): { bot: Bot; calls: ApiCall[] } {
  const botInfo = {
    id: 1,
    is_bot: true,
    first_name: 'ВЫДОХ',
    username: 'vydoh_test_bot',
    can_join_groups: false,
    can_read_all_group_messages: false,
    supports_inline_queries: false,
  } as unknown as UserFromGetMe;

  const bot = new Bot('123456789:TESTTESTTESTTESTTESTTESTTESTTEST', { botInfo });
  const calls: ApiCall[] = [];

  bot.api.config.use((_prev, method, payload) => {
    calls.push({ method, payload });

    const result =
      method === 'answerCallbackQuery'
        ? true
        : { message_id: calls.length, date: 0, chat: { id: TG_ID, type: 'private' } };

    return Promise.resolve({ ok: true, result } as never);
  });

  registerMenuHandlers(bot, testDb(), logger, options);
  registerCardHandlers(
    bot,
    { db: testDb(), logger, ...(gateway === undefined ? {} : { topics: gateway }) },
    MENU_ACTION.root,
  );
  // Кнопки карточки отвечают с отменой — как голос и напоминание.
  registerUndoHandlers(bot, { db: testDb(), logger });
  registerChecklistHandlers(bot, { db: testDb(), logger }, MENU_ACTION.root);

  return { bot, calls };
}

function textOf(call: ApiCall | undefined): string {
  const value = call?.payload['text'];
  return typeof value === 'string' ? value : '';
}

function keyboardOf(call: ApiCall | undefined): { text: string; callback_data?: string }[] {
  const markup = call?.payload['reply_markup'] as
    { inline_keyboard: { text: string; callback_data?: string }[][] } | undefined;
  return (markup?.inline_keyboard ?? []).flat();
}

function commandUpdate(text: string, from = TG_ID): Update {
  seq++;
  return {
    update_id: 700_000 + seq,
    message: {
      message_id: seq,
      date: 0,
      chat: { id: from, type: 'private', first_name: 'Аня' },
      from: { id: from, is_bot: false, first_name: 'Аня' },
      text,
      entities: [{ type: 'bot_command', offset: 0, length: text.length }],
    },
  } as unknown as Update;
}

function callbackUpdate(data: string, from = TG_ID, text?: string): Update {
  seq++;
  return {
    update_id: 700_000 + seq,
    callback_query: {
      id: String(seq),
      from: { id: from, is_bot: false, first_name: 'Аня' },
      chat_instance: 'test',
      data,
      message: {
        message_id: 1,
        date: 0,
        chat: { id: from, type: 'private', first_name: 'Аня' },
        // Текст сообщения, на котором стоит кнопка: нужен там, где
        // обработчик обязан его сохранить.
        ...(text === undefined ? {} : { text }),
      },
    },
  } as unknown as Update;
}

async function addTopic(owner: string, name: string, isDefault = false): Promise<string> {
  const [row] = await testDb()
    .insert(topics)
    .values({ userId: owner, name, sortOrder: 0, isDefault })
    .returning({ id: topics.id });
  return row!.id;
}

async function addItem(params: {
  readonly owner: string;
  readonly text: string;
  readonly topic: string;
  readonly deadlineAt?: Date | undefined;
  readonly priority?: 'NOW' | 'SOON';
}): Promise<string> {
  const [row] = await testDb()
    .insert(items)
    .values({
      userId: params.owner,
      text: params.text,
      type: 'TASK',
      priority: params.priority ?? 'SOON',
      topic: params.topic,
      sourceOrder: 0,
      deadlineAt: params.deadlineAt ?? null,
      deadlineAccuracy: params.deadlineAt === undefined ? null : 'day',
    })
    .returning({ id: items.id });
  return row!.id;
}

async function itemRow(id: string) {
  const [row] = await testDb().select().from(items).where(eq(items.id, id));
  return row;
}

beforeEach(async () => {
  seq = 0;
  userId = (await upsertUser(testDb(), { tgId: TG_ID, firstName: 'Аня' })).id;
  otherUserId = (await upsertUser(testDb(), { tgId: OTHER_TG_ID, firstName: 'Не Аня' })).id;
});

describe('меню', () => {
  it('команда показывает корень меню', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(commandUpdate('/menu'));

    const sent = calls.find((call) => call.method === 'sendMessage');
    expect(textOf(sent)).toBe(defaultTexts.menu.title);
    expect(keyboardOf(sent).map((button) => button.text)).toEqual([
      // «Наговорить» — основная кнопка §12.1, поэтому первой.
      defaultTexts.menu.buttonVoice,
      defaultTexts.menu.buttonText,
      defaultTexts.menu.buttonAll,
      defaultTexts.menu.buttonToday,
      // Галочки вместо угадывания по словам (заказчица, 20.11.2026).
      defaultTexts.checklist.button,
      // «Большие цели» — §12.1, пункт появился 10.09.2026.
      defaultTexts.menu.buttonProjects,
      // «По сферам» — прежний экран «Все задачи»: с 20.09.2026 «Мои дела»
      // показывает список (ТЗ 2.4), а к карточке любого дела ведёт этот.
      defaultTexts.menu.buttonTopics,
      defaultTexts.menu.buttonHelp,
      defaultTexts.menu.buttonSettings,
      defaultTexts.menu.buttonSubscription,
      defaultTexts.menu.buttonDeleteData,
    ]);
  });

  it('у каждой кнопки корня есть свой экран, а не пустота', async () => {
    /**
     * **Страж переписан 10.09.2026, и прежний был вреден.** Он требовал,
     * чтобы в меню не было кнопки «Проекты», — и тем закреплял пробел:
     * §12.1 просит этот пункт прямо, а закрытие строки ТЗ выглядело бы
     * поломкой проверки. В его пояснении вдобавок стояла неправда:
     * «экран проекта открывается из карточки записи» — такого экрана не
     * существовало вовсе, `contextOf` звал только разбор выгрузки.
     *
     * Стеречь надо не отсутствие кнопок, а **отсутствие кнопок без
     * экрана**: кнопка, которая обещает и не выполняет, дороже
     * отсутствующей — Telegram покажет часики, погасит их, и человек
     * решит, что бот сломался.
     *
     * Кнопки, чьи обработчики живут в других файлах, сверяются по
     * `callback_data` с их же константой — связывает половины только
     * она (см. проверку про «Подписку» ниже).
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(commandUpdate('/menu'));

    const root = keyboardOf(calls.find((call) => call.method === 'sendMessage'));

    /** Кнопки, чей экран живёт не в `menu.ts`. */
    const elsewhere = new Set<string>([BILLING_ACTION.open, DELETE_STEP_ONE]);

    expect(root.length).toBeGreaterThan(4);

    for (const button of root) {
      const data = button.callback_data ?? '';

      if (elsewhere.has(data)) continue;

      const before = calls.length;
      await bot.handleUpdate(callbackUpdate(data));
      const answered = calls
        .slice(before)
        .some((call) => call.method === 'editMessageText' || call.method === 'sendMessage');

      expect(answered, `кнопка «${button.text}» (${data}) не показала экрана`).toBe(true);
    }
  });

  it('«Наговорить» и «Написать» показывают подсказку, а не пустоту', async () => {
    /**
     * §12.1 называет «Наговорить» основной кнопкой меню. Реплики для
     * обеих лежали в словаре и не читались никем — намерение было,
     * связки не было.
     *
     * Текст берётся у приветствия: подсказка одна и та же, и две её
     * копии однажды разошлись бы.
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.hintVoice));
    expect(textOf(calls.at(-1))).toBe(defaultTexts.start.hintVoice);

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.hintText));
    expect(textOf(calls.at(-1))).toBe(defaultTexts.start.hintText);
  });
  it('«Подписка» ведёт на экран подписки, а не в пустоту', async () => {
    /**
     * Кнопка в корне меню и обработчик оплаты живут в разных файлах, и
     * связывает их только строка `callback_data`. Разойдись они — кнопка
     * молча перестанет отвечать: Telegram покажет часики и погасит их, а
     * человек решит, что бот сломался.
     *
     * Тот же класс отказа, что «написано, покрыто тестами и
     * недостижимо»: обе половины целы, а связки между ними нет.
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(commandUpdate('/menu'));

    const button = keyboardOf(calls.find((call) => call.method === 'sendMessage')).find(
      (one) => one.text === defaultTexts.menu.buttonSubscription,
    );

    expect(button?.callback_data).toBe(BILLING_ACTION.open);
  });

  describe('настройки (§11, задача 3.17)', () => {
    async function openSettings() {
      const { bot, calls } = createTestBot();
      await bot.init();
      await bot.handleUpdate(callbackUpdate(MENU_ACTION.settings));

      return { bot, calls };
    }

    const lastScreen = (calls: readonly ApiCall[]): ApiCall | undefined =>
      calls.filter((call) => call.method === 'editMessageText').at(-1);

    it('показывают состояние словами, а не только кнопками', async () => {
      const { calls } = await openSettings();

      expect(textOf(lastScreen(calls))).toContain(defaultTexts.settings.remindersOn);
    });

    it('без сфер говорят «сфер пока нет», а не «Сферы: .» (видео заказчицы 15.09.2026)', async () => {
      // До первой выгрузки сфер нет, и строка печаталась пустым списком с
      // точкой — заказчица увидела «Сферы: .» и не поняла, что это.
      await testDb().delete(topics).where(eq(topics.userId, userId));

      const { calls } = await openSettings();
      const screen = textOf(lastScreen(calls));

      expect(screen).toContain(defaultTexts.menu.noTopics);
      expect(screen).not.toContain(defaultTexts.settings.topicsAre(''));
    });

    it('сферы в настройках — с заглавной (правка заказчицы 30.09.2026)', async () => {
      await testDb().delete(topics).where(eq(topics.userId, userId));
      await addTopic(userId, 'работа');
      await addTopic(userId, 'личное', true);

      const { calls } = await openSettings();
      const line = textOf(lastScreen(calls))
        .split('\n')
        .find((one) => one.startsWith('Сферы: '));

      expect(line).toBeDefined();
      expect(line).toContain('Работа');
      expect(line).toContain('Личное');
      expect(line).not.toMatch(/(?:^Сферы: |, )[а-яё]/u);
    });

    it('выключатель напоминаний действительно выключает', async () => {
      const { bot, calls } = await openSettings();
      await bot.handleUpdate(callbackUpdate(MENU_ACTION.toggleReminders));

      const [saved] = await testDb()
        .select({ on: userSettings.notificationsOn })
        .from(userSettings)
        .where(eq(userSettings.userId, userId));

      expect(saved?.on).toBe(false);
      expect(textOf(lastScreen(calls))).toContain(defaultTexts.settings.remindersOff);
    });

    it('нажатие второй раз возвращает как было', async () => {
      const { bot } = await openSettings();
      await bot.handleUpdate(callbackUpdate(MENU_ACTION.toggleReminders));
      await bot.handleUpdate(callbackUpdate(MENU_ACTION.toggleReminders));

      const [saved] = await testDb()
        .select({ on: userSettings.notificationsOn })
        .from(userSettings)
        .where(eq(userSettings.userId, userId));

      expect(saved?.on).toBe(true);
    });

    it('режим тишины переключается и показывает границы', async () => {
      const { bot, calls } = await openSettings();

      expect(textOf(lastScreen(calls))).toContain('22:00');

      await bot.handleUpdate(callbackUpdate(MENU_ACTION.toggleQuiet));

      const [saved] = await testDb()
        .select({ on: userSettings.quietHoursOn })
        .from(userSettings)
        .where(eq(userSettings.userId, userId));

      expect(saved?.on).toBe(false);
      expect(textOf(lastScreen(calls))).toContain(defaultTexts.settings.quietOff);
    });

    it('переключение снимает уже поставленные напоминания', async () => {
      /**
       * Найдено на приёмке этапа 3, на боевом.
       *
       * Раскладка смотрит вперёд на 36 часов. Без сброса человек включает
       * режим тишины, а вечернее напоминание, поставленное час назад на
       * 23:00, всё равно приходит: настройка вступала бы в силу не сразу,
       * а по мере устаревания заданий.
       */
      await testDb()
        .insert(reminders)
        .values({
          userId,
          kind: 'evening',
          dueAt: new Date(Date.now() + 60 * 60_000),
          dedupeKey: 'evening:тест',
        });

      const { bot } = await openSettings();
      await bot.handleUpdate(callbackUpdate(MENU_ACTION.toggleQuiet));

      const left = await testDb().select().from(reminders).where(eq(reminders.userId, userId));

      expect(left).toEqual([]);
    });

    it('отправленные напоминания остаются: по ним считается серия молчания', async () => {
      await testDb()
        .insert(reminders)
        .values({
          userId,
          kind: 'morning',
          dueAt: new Date(Date.now() - 60 * 60_000),
          dedupeKey: 'morning:тест',
          sentAt: new Date(Date.now() - 60 * 60_000),
        });

      const { bot } = await openSettings();
      await bot.handleUpdate(callbackUpdate(MENU_ACTION.toggleReminders));

      const left = await testDb().select().from(reminders).where(eq(reminders.userId, userId));

      expect(left).toHaveLength(1);
    });

    it('кнопка называет действие, а не состояние', async () => {
      // «Напоминания: вкл» на кнопке двусмысленно: непонятно, это то, что
      // сейчас, или то, что случится по нажатию.
      const { calls } = await openSettings();
      const labels = keyboardOf(lastScreen(calls)).map((button) => button.text);

      expect(labels).toContain(defaultTexts.settings.buttonRemindersOff);
      expect(labels).toContain(defaultTexts.menu.buttonBack);
    });
  });

  it('«Мои дела» — полный список одним сообщением с двумя кнопками (ТЗ проджекта 17.09.2026, 2.4)', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await addTopic(userId, 'здоровье');
    await addItem({ owner: userId, text: 'к врачу', topic: 'здоровье' });
    await addItem({ owner: userId, text: 'купить хлеб', topic: 'покупки' });

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.all));

    // Список — новым сообщением, меню на месте.
    const list = calls.filter((call) => call.method === 'sendMessage').at(-1);
    expect(textOf(list).split('\n')).toEqual([
      defaultTexts.backlog.myTasksHeader('2 дела'),
      '',
      '💊 Здоровье — 1',
      '— К врачу',
      '',
      '🛒 Покупки — 1',
      '— Купить хлеб',
      '',
      defaultTexts.backlog.myTasksFooter,
    ]);
    expect(keyboardOf(list).map((button) => button.text)).toEqual([
      defaultTexts.answer.buttonPick,
      defaultTexts.backlog.buttonAddMore,
      defaultTexts.checklist.button,
    ]);
  });

  it('большой список листается правкой того же сообщения: «Показать ещё» / «Назад»', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    for (let index = 1; index <= 33; index += 1) {
      await addItem({ owner: userId, text: `дело ${String(index)}`, topic: 'работа' });
    }

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.all));
    const first = calls.filter((call) => call.method === 'sendMessage').at(-1);
    const more = keyboardOf(first).find(
      (button) => button.text === defaultTexts.backlog.buttonShowMore,
    );
    expect(more?.callback_data).toBe('mt:p:1');

    await bot.handleUpdate(callbackUpdate(more!.callback_data!));
    const second = calls.filter((call) => call.method === 'editMessageText').at(-1);
    expect(textOf(second).split('\n')[0]).toBe('💼 Работа — 33');
    expect(keyboardOf(second).map((button) => button.text)).toEqual([
      defaultTexts.backlog.buttonShowMore,
      defaultTexts.backlog.buttonBack,
      defaultTexts.answer.buttonPick,
      defaultTexts.checklist.button,
    ]);
    // На первой и второй страницах — разные дела.
    const firstLines = textOf(first)
      .split('\n')
      .filter((line) => line.startsWith('— '));
    const secondLines = textOf(second)
      .split('\n')
      .filter((line) => line.startsWith('— '));
    expect(firstLines.some((line) => secondLines.includes(line))).toBe(false);
  });

  it('«По сферам» ведёт по сферам, а сферы — к записям и карточке', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    const topicId = await addTopic(userId, 'здоровье');
    const itemId = await addItem({ owner: userId, text: 'к врачу', topic: 'здоровье' });

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.topics));
    const topicsScreen = calls.filter((call) => call.method === 'editMessageText').at(-1);
    expect(textOf(topicsScreen)).toBe(defaultTexts.menu.topicsTitle);
    // Сфера — с заглавной (правка заказчицы 30.09.2026).
    expect(keyboardOf(topicsScreen).map((button) => button.text)).toContain('Здоровье');

    await bot.handleUpdate(callbackUpdate(`${MENU_ACTION.topicPrefix}${toShortId(topicId)}`));
    const itemsScreen = calls.filter((call) => call.method === 'editMessageText').at(-1);
    // Просто название темы (правка заказчицы 29.09.2026: без «что здесь есть»).
    expect(textOf(itemsScreen)).toBe('Здоровье');
    expect(keyboardOf(itemsScreen).map((button) => button.text)).toContain('к врачу');

    const cardButton = keyboardOf(itemsScreen).find((button) => button.text === 'к врачу');
    await bot.handleUpdate(callbackUpdate(cardButton!.callback_data!));

    const card = calls.filter((call) => call.method === 'editMessageText').at(-1);
    expect(textOf(card)).toContain('к врачу');
    expect(textOf(card)).toContain(defaultTexts.card.statusName('new'));
    expect(itemId).toBeTruthy();
  });

  it('чужая тема по подобранному коду не открывается', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    const mine = await addTopic(userId, 'здоровье');
    const theirs = await addTopic(otherUserId, 'их сфера');
    await addItem({ owner: otherUserId, text: 'чужое дело', topic: 'их сфера' });

    await bot.handleUpdate(callbackUpdate(`${MENU_ACTION.topicPrefix}${toShortId(theirs)}`));

    const screen = calls.filter((call) => call.method === 'editMessageText').at(-1);
    expect(textOf(screen)).toBe(defaultTexts.menu.topicsTitle);
    expect(keyboardOf(screen).map((button) => button.text)).not.toContain('чужое дело');
    expect(mine).toBeTruthy();
  });

  it('«Сегодня» показывает срочное, а не просроченное и не весь бэклог (запрос №4, E13)', async () => {
    /**
     * Решение заказчицы 13.09.2026: просроченное не висит первым в
     * «Сегодня» день за днём — оно разбирается утром один раз, а
     * нетронутое уходит в «Позже».
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    await addTopic(userId, 'личное', true);
    await addItem({
      owner: userId,
      text: 'просроченное',
      topic: 'личное',
      deadlineAt: new Date(Date.now() - 86_400_000),
    });
    await addItem({ owner: userId, text: 'срочное', topic: 'личное', priority: 'NOW' });
    await addItem({
      owner: userId,
      text: 'на потом',
      topic: 'личное',
      deadlineAt: new Date(Date.now() + 30 * 86_400_000),
    });

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.today));

    const labels = keyboardOf(calls.filter((call) => call.method === 'editMessageText').at(-1)).map(
      (button) => button.text,
    );

    expect(labels).not.toContain('просроченное');
    expect(labels).toContain('срочное');
    expect(labels).not.toContain('на потом');
  });

  it('большая цель в «Сегодня» — ближайшим шагом, а не заголовком (ревизия этапа 3, E17)', async () => {
    /**
     * Выдача разбора подставляет у проекта шаг («Выбрать торт»), а
     * «Сегодня» и утреннее писали заголовок («День рождения сына») —
     * §13.2 велит не ставить большую цель в список целиком.
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    await addTopic(userId, 'личное', true);
    const projectId = await addItem({
      owner: userId,
      text: 'День рождения сына',
      topic: 'личное',
      priority: 'NOW',
    });
    await testDb().update(items).set({ isProject: true }).where(eq(items.id, projectId));
    await testDb()
      .insert(projectSteps)
      .values([
        {
          itemId: projectId,
          userId,
          text: 'Составить список гостей',
          position: 1,
          doneAt: new Date(),
        },
        { itemId: projectId, userId, text: 'Выбрать торт', position: 2, doneAt: null },
      ]);

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.today));

    const labels = keyboardOf(calls.filter((call) => call.method === 'editMessageText').at(-1)).map(
      (button) => button.text,
    );

    expect(labels).toContain('Выбрать торт');
    expect(labels).not.toContain('День рождения сына');
  });

  it('«Сегодня» без срочного говорит об этом, а не показывает пустоту', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.today));

    expect(textOf(calls.filter((call) => call.method === 'editMessageText').at(-1))).toBe(
      defaultTexts.menu.todayEmpty,
    );
  });

  it('«Помощь» и «Назад» возвращают в корень', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.help));
    expect(textOf(calls.filter((call) => call.method === 'editMessageText').at(-1))).toBe(
      defaultTexts.menu.help,
    );

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.root));
    expect(textOf(calls.filter((call) => call.method === 'editMessageText').at(-1))).toBe(
      defaultTexts.menu.title,
    );
  });

  it('каждый переход правит одну реплику, а не шлёт новую', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    // «Мои дела» с 20.09.2026 уходит списком новым сообщением (ТЗ 2.4);
    // экраны меню — «По сферам», «Сегодня», назад — правят одну реплику.
    await bot.handleUpdate(callbackUpdate(MENU_ACTION.topics));
    await bot.handleUpdate(callbackUpdate(MENU_ACTION.today));
    await bot.handleUpdate(callbackUpdate(MENU_ACTION.root));

    expect(calls.filter((call) => call.method === 'sendMessage')).toHaveLength(0);
    expect(calls.filter((call) => call.method === 'editMessageText')).toHaveLength(3);
  });
});

describe('кнопки под ответом не стирают выдачу (ревизия этапа 3, E18)', () => {
  /**
   * 3.58 закрыла это для «Оставить на потом»: прощание дописывается под
   * сводку. «Разобрать всё» и «Сделать сейчас» по-прежнему правили само
   * сообщение с выдачей — три дела, которые человек только что увидел,
   * исчезали под списком сфер или карточкой.
   */
  const sent = (calls: readonly ApiCall[]) => calls.filter((call) => call.method === 'sendMessage');
  const edited = (calls: readonly ApiCall[]) =>
    calls.filter((call) => call.method === 'editMessageText');

  it('«Разобрать всё» под ответом — новым сообщением', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();
    await addTopic(userId, 'дом', true);

    await bot.handleUpdate(callbackUpdate(ANSWER_ACTION.all));

    expect(edited(calls)).toEqual([]);
    // С 20.09.2026 «Мои дела» под ответом — тот же полный список (ТЗ 2.4);
    // без дел — «пусто», как у вопроса обо всём.
    expect(textOf(sent(calls).at(-1))).toBe(defaultTexts.backlog.allEmpty);
  });

  it('«Сделать сейчас» под ответом — новым сообщением', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();
    const itemId = await addItem({ owner: userId, text: 'позвонить маме', topic: 'личное' });

    await bot.handleUpdate(callbackUpdate(`${ANSWER_ACTION.now}:${toShortId(itemId)}`));

    expect(edited(calls)).toEqual([]);
    expect(textOf(sent(calls).at(-1))).toContain('позвонить маме');
  });

  it('тот же пункт из меню по-прежнему правит экран меню', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();
    await addTopic(userId, 'дом', true);

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.topics));

    expect(textOf(edited(calls).at(-1))).toBe(defaultTexts.menu.topicsTitle);
  });
});

describe('«Сделать сейчас» открывает показанное (ревизия этапа 3, E2)', () => {
  // Экран из-под ответа уходит новым сообщением, а не правкой (E18).
  it('с кодом дела — его карточку, даже если в «Сегодня» его нет', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    // Бессрочное дело: в «Сегодня» такого нет, а в ответе было.
    const itemId = await addItem({ owner: userId, text: 'позвонить маме', topic: 'личное' });

    await bot.handleUpdate(callbackUpdate(`${ANSWER_ACTION.now}:${toShortId(itemId)}`));

    const shown = textOf(calls.filter((call) => call.method === 'sendMessage').at(-1));
    expect(shown).toContain('позвонить маме');
    expect(shown).not.toBe(defaultTexts.menu.todayEmpty);
  });

  it('чужое дело по коду не открывает', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    const itemId = await addItem({ owner: otherUserId, text: 'чужое', topic: 'личное' });

    await bot.handleUpdate(callbackUpdate(`${ANSWER_ACTION.now}:${toShortId(itemId)}`));

    expect(textOf(calls.filter((call) => call.method === 'sendMessage').at(-1))).toBe(
      defaultTexts.card.gone,
    );
  });

  it('без кода — по-прежнему первое на сегодня («Продолжаем» и старые кнопки)', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    // Бессрочное «сейчас»: просроченное в «Сегодня» больше не идёт (№4).
    await addItem({ owner: userId, text: 'к врачу', topic: 'личное', priority: 'NOW' });

    await bot.handleUpdate(callbackUpdate(ANSWER_ACTION.now));

    expect(textOf(calls.filter((call) => call.method === 'sendMessage').at(-1))).toContain(
      'к врачу',
    );
  });
});

describe('карточка записи', () => {
  it('показывает тему, срок и статус', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await addTopic(userId, 'здоровье');
    const itemId = await addItem({
      owner: userId,
      text: 'к врачу',
      topic: 'здоровье',
      deadlineAt: new Date('2026-09-03T21:00:00.000Z'),
    });

    await bot.handleUpdate(callbackUpdate(`i:${toShortId(itemId)}`));

    const card = textOf(calls.filter((call) => call.method === 'editMessageText').at(-1));
    expect(card).toContain('к врачу');
    // Сфера — с заглавной (правка заказчицы 30.09.2026: «везде»).
    expect(card).toContain(`${defaultTexts.card.topicLabel}: Здоровье`);
    expect(card).toContain('04.09');
    expect(card).toContain(defaultTexts.card.statusName('new'));
  });

  it('неточный срок называет периодом, а не числом', async () => {
    /**
     * «На следующей неделе» — это не четвёртое сентября, и напоминание по
     * такому числу сработает не тогда. Прежде карточка писала «около
     * 04.09» — число всё равно стояло, и ручной прогон 15.09.2026 на бою
     * показал «около 22.09» на «на следующей неделе»: заказчица 15.09
     * как раз просила не ставить искусственный срок. Неделя хранится
     * понедельником — карточка называет неделю с него; месяц — по имени.
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    const itemId = await addItem({
      owner: userId,
      text: 'разобрать шкаф',
      topic: 'дом',
      // Понедельник 07.09.2026, начало суток по Москве.
      deadlineAt: new Date('2026-09-06T21:00:00.000Z'),
    });
    await testDb().update(items).set({ deadlineAccuracy: 'week' }).where(eq(items.id, itemId));

    await bot.handleUpdate(callbackUpdate(`i:${toShortId(itemId)}`));

    const week = textOf(calls.filter((call) => call.method === 'editMessageText').at(-1));
    expect(week).toContain(
      `${defaultTexts.card.deadlineLabel}: ${defaultTexts.card.deadlineWeek('07.09')}`,
    );
    expect(week).not.toContain('около');

    const monthly = await addItem({
      owner: userId,
      text: 'пройти диспансеризацию',
      topic: 'здоровье',
      // 01.10.2026 по Москве.
      deadlineAt: new Date('2026-09-30T21:00:00.000Z'),
    });
    await testDb().update(items).set({ deadlineAccuracy: 'month' }).where(eq(items.id, monthly));

    await bot.handleUpdate(callbackUpdate(`i:${toShortId(monthly)}`));

    expect(textOf(calls.filter((call) => call.method === 'editMessageText').at(-1))).toContain(
      `${defaultTexts.card.deadlineLabel}: ${defaultTexts.card.deadlineMonth('октябре')}`,
    );
  });

  /** Последняя правка сообщения: реплика на кнопку. */
  const lastEdit = (calls: readonly ApiCall[]) =>
    calls.filter((call) => call.method === 'editMessageText').at(-1);

  const revisionsOf = async (itemId: string) =>
    await testDb().select().from(itemRevisions).where(eq(itemRevisions.itemId, itemId));

  /** Начало местного дня через три дня — куда «Отложить» уносит срок. */
  const threeDaysAhead = (): Date => {
    const iso = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Europe/Moscow' }).format(
      new Date(Date.now() + 3 * 86_400_000),
    );
    return new Date(`${iso}T00:00:00.000+03:00`);
  };

  it('«Сделано» меняет статус, говорит словами резолвера и даёт отменить', async () => {
    /**
     * Ревизия этапа 3, C2: кнопка писала в базу напрямую — без ревизии,
     * без отката, своими словами. Теперь она идёт тем же путём, что
     * голос и кнопка под напоминанием.
     */
    const gateway = new FakeTopicGateway();
    const { bot, calls } = createTestBot(gateway);
    await bot.init();

    await addTopic(userId, 'здоровье');
    const itemId = await addItem({ owner: userId, text: 'к врачу', topic: 'здоровье' });

    await bot.handleUpdate(callbackUpdate(`i:done:${toShortId(itemId)}`));

    const row = await itemRow(itemId);
    expect(row?.status).toBe('done');
    expect(row?.completedAt).not.toBeNull();
    expect(textOf(lastEdit(calls))).toBe(defaultTexts.resolver.completed('к врачу'));
    expect(keyboardOf(lastEdit(calls))[0]?.callback_data).toMatch(
      new RegExp(`^${UNDO_PREFIX}`, 'u'),
    );
    expect(await revisionsOf(itemId)).toHaveLength(1);
    // §8.2: запись ушла из темы, значит сводка изменилась.
    expect(gateway.sent).toHaveLength(1);
  });

  it('отмена под репликой карточки возвращает запись', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    const itemId = await addItem({ owner: userId, text: 'к врачу', topic: 'личное' });
    await bot.handleUpdate(callbackUpdate(`i:done:${toShortId(itemId)}`));

    const undo = keyboardOf(lastEdit(calls))[0]?.callback_data ?? '';
    await bot.handleUpdate(callbackUpdate(undo));

    const row = await itemRow(itemId);
    expect(row?.status).toBe('new');
    expect(row?.completedAt).toBeNull();
  });

  it('«Сделано» у регулярного двигает срок и говорит об этом, а второе за день — нет', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    const itemId = await addItem({
      owner: userId,
      text: 'оплатить садик',
      topic: 'дом',
      deadlineAt: new Date(Date.now() - 86_400_000),
    });
    await testDb()
      .update(items)
      .set({
        recurrenceRule: { kind: 'monthly', interval: 1, anchor: '2026-01-05' },
        recurrenceText: 'каждый месяц',
        recurrenceSource: 'stated',
      })
      .where(eq(items.id, itemId));

    await bot.handleUpdate(callbackUpdate(`i:done:${toShortId(itemId)}`));

    const moved = await itemRow(itemId);
    expect(moved?.status).not.toBe('done');
    expect(moved?.deadlineAt?.getTime() ?? 0).toBeGreaterThan(Date.now());
    expect(textOf(lastEdit(calls))).toMatch(/^Готово\. «оплатить садик» — снова /u);
    expect(await revisionsOf(itemId)).toHaveLength(1);

    // Второе нажатие в тот же день — повтор, а не второе выполнение.
    await bot.handleUpdate(callbackUpdate(`i:done:${toShortId(itemId)}`));

    expect((await itemRow(itemId))?.deadlineAt?.getTime()).toBe(moved?.deadlineAt?.getTime());
    expect(textOf(lastEdit(calls))).toBe(defaultTexts.card.doneToday('оплатить садик'));
    expect(await revisionsOf(itemId)).toHaveLength(1);
  });

  it('«Отложить» уносит на три дня, называет день и оставляет ревизию', async () => {
    /**
     * Ревизия этапа 3, C1: отложенное исчезало навсегда, а реплика
     * обещала «Напомню позже». Теперь дело открыто, срок — начало
     * местного дня через три дня, и человеку назван этот день.
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    const itemId = await addItem({
      owner: userId,
      text: 'к врачу',
      topic: 'личное',
      deadlineAt: new Date(Date.now() - 86_400_000),
    });

    await bot.handleUpdate(callbackUpdate(`i:snz:${toShortId(itemId)}`));

    const row = await itemRow(itemId);
    const until = threeDaysAhead();
    expect(row?.status).toBe('snoozed');
    expect(row?.deadlineAt?.toISOString()).toBe(until.toISOString());
    expect(row?.deadlineAccuracy).toBe('day');

    const [, month = '', day = ''] = new Intl.DateTimeFormat('sv-SE', {
      timeZone: 'Europe/Moscow',
    })
      .format(until)
      .split('-');
    expect(textOf(lastEdit(calls))).toBe(defaultTexts.card.snoozedUntil(`${day}.${month}`));
    expect(keyboardOf(lastEdit(calls))[0]?.callback_data).toMatch(
      new RegExp(`^${UNDO_PREFIX}`, 'u'),
    );
    expect(await revisionsOf(itemId)).toHaveLength(1);
  });

  it('«Отложить» на уже отложенном ничего не меняет и говорит, до какого дня', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    const itemId = await addItem({
      owner: userId,
      text: 'к врачу',
      topic: 'личное',
      deadlineAt: new Date('2030-03-04T21:00:00.000Z'),
    });
    await testDb().update(items).set({ status: 'snoozed' }).where(eq(items.id, itemId));

    await bot.handleUpdate(callbackUpdate(`i:snz:${toShortId(itemId)}`));

    expect(textOf(lastEdit(calls))).toBe(defaultTexts.card.snoozedAlready('05.03'));
    expect(await revisionsOf(itemId)).toHaveLength(0);
  });

  it('«Убрать» не удаляет запись физически (§13.5) и говорит словами резолвера', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    const itemId = await addItem({ owner: userId, text: 'марафон', topic: 'личное' });

    await bot.handleUpdate(callbackUpdate(`i:rm:${toShortId(itemId)}`));

    const row = await itemRow(itemId);
    expect(row).toBeDefined();
    expect(row?.status).toBe('cancelled');
    expect(textOf(lastEdit(calls))).toBe(defaultTexts.resolver.cancelled('марафон'));
    expect(await revisionsOf(itemId)).toHaveLength(1);
  });

  it('кнопки старой карточки на закрытом деле ничего не меняют (ревизия этапа 3, C3)', async () => {
    /**
     * Карточка остаётся в чате навсегда. «Сделано» на вчерашней карточке
     * уже закрытого дела переписывало дату закрытия на сегодня — и
     * вечерний итог считал его заново; «Отложить» на убранном воскрешало
     * его в отложенные.
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    const closedAt = new Date('2026-09-01T10:00:00.000Z');
    const doneId = await addItem({ owner: userId, text: 'к врачу', topic: 'личное' });
    await testDb()
      .update(items)
      .set({ status: 'done', completedAt: closedAt })
      .where(eq(items.id, doneId));
    const removedId = await addItem({ owner: userId, text: 'марафон', topic: 'личное' });
    await testDb().update(items).set({ status: 'cancelled' }).where(eq(items.id, removedId));

    await bot.handleUpdate(callbackUpdate(`i:done:${toShortId(doneId)}`));
    expect(textOf(lastEdit(calls))).toBe(
      defaultTexts.card.closed(defaultTexts.card.statusName('done')),
    );
    expect((await itemRow(doneId))?.completedAt?.toISOString()).toBe(closedAt.toISOString());

    await bot.handleUpdate(callbackUpdate(`i:snz:${toShortId(removedId)}`));
    expect(textOf(lastEdit(calls))).toBe(
      defaultTexts.card.closed(defaultTexts.card.statusName('cancelled')),
    );
    expect((await itemRow(removedId))?.status).toBe('cancelled');

    await bot.handleUpdate(callbackUpdate(`i:rm:${toShortId(doneId)}`));
    expect((await itemRow(doneId))?.status).toBe('done');

    expect(await revisionsOf(doneId)).toHaveLength(0);
    expect(await revisionsOf(removedId)).toHaveLength(0);
  });

  it('«Изменить» просит написать текст и не съедает карточку', async () => {
    /**
     * §7 ТЗ строит правку на речи. Учить человека формам вместо разговора
     * значит идти против продукта.
     *
     * **Подсказка приходила правкой сообщения и стирала клавиатуру** —
     * при том что сама говорит «кнопками рядом». Нажатие, которое ничего
     * не меняет, отнимало у человека экран. Найдено ручной проверкой
     * 29.08.2026; здесь по-прежнему проверяется, что карточка на месте.
     *
     * **А с задачи 3.61 кнопка перестала быть заглушкой.** Она просит
     * написать новый текст дела — отдельным сообщением, чтобы карточка
     * осталась, — и запоминает, чего ждёт.
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    const itemId = await addItem({ owner: userId, text: 'к врачу', topic: 'личное' });

    await bot.handleUpdate(callbackUpdate(`i:edt:${toShortId(itemId)}`));

    const asked = calls.filter((call) => call.method === 'sendMessage').at(-1);
    expect(textOf(asked)).toBe(defaultTexts.card.editHint);

    // Ни одной правки сообщения: карточка с кнопками осталась как была.
    expect(calls.filter((call) => call.method === 'editMessageText')).toHaveLength(0);
    expect((await itemRow(itemId))?.status).toBe('new');

    // И бот запомнил, чего ждёт: без этого следующая реплика человека
    // ушла бы в разбор, а не в правку.
    const [settings] = await testDb()
      .select({ awaiting: userSettings.awaitingInput })
      .from(userSettings)
      .where(eq(userSettings.userId, userId));

    expect(settings?.awaiting).toBe(`edit:${itemId}`);
  });

  it('«Изменить» по исчезнувшей записи карточку как раз заменяет', async () => {
    // Обратная сторона правила: карточка несуществующей записи врёт, и
    // оставлять её на экране нельзя.
    const { bot, calls } = createTestBot();
    await bot.init();

    const itemId = await addItem({ owner: userId, text: 'к врачу', topic: 'личное' });
    await testDb().delete(items).where(eq(items.id, itemId));

    await bot.handleUpdate(callbackUpdate(`i:edt:${toShortId(itemId)}`));

    const edited = calls.filter((call) => call.method === 'editMessageText').at(-1);
    expect(textOf(edited)).toBe(defaultTexts.card.gone);
  });
});

describe('чужое по подобранному коду', () => {
  it('карточка чужой записи не открывается', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    const theirs = await addItem({ owner: otherUserId, text: 'чужое дело', topic: 'личное' });

    await bot.handleUpdate(callbackUpdate(`i:${toShortId(theirs)}`));

    const screen = textOf(calls.filter((call) => call.method === 'editMessageText').at(-1));
    expect(screen).toBe(defaultTexts.card.gone);
    expect(screen).not.toContain('чужое дело');
  });

  it('чужой статус по подобранному коду не меняется', async () => {
    // Самое важное здесь. Короткий идентификатор — сокращение, а не
    // секрет: его можно подделать.
    const { bot } = createTestBot();
    await bot.init();

    const theirs = await addItem({ owner: otherUserId, text: 'чужое дело', topic: 'личное' });

    for (const action of ['i:done:', 'i:snz:', 'i:rm:', 'i:edt:']) {
      await bot.handleUpdate(callbackUpdate(`${action}${toShortId(theirs)}`));
    }

    expect((await itemRow(theirs))?.status).toBe('new');
  });

  it('мусорный код отвечает «записи больше нет», а не падает', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate('i:done:AAAAAAAAAAAAAAAAAAAAAA'));

    expect(textOf(calls.filter((call) => call.method === 'editMessageText').at(-1))).toBe(
      defaultTexts.card.gone,
    );
  });
});

/**
 * «Оставить на потом» не стирает сводку (боевое 04.09.2026).
 *
 * Человек прислал голосовое на полторы минуты, бот разобрал семнадцать
 * записей и показал три дела, человек нажал «Оставить на потом» — и под
 * голосовым осталась одна строка «Всё на месте». Выглядело так, будто бот
 * не сделал ничего, и заказчик именно так это и прочёл.
 */
describe('«Оставить на потом» оставляет сводку на месте', () => {
  const summary = `Записала. На сегодня три дела:
— Помыть машину
— Позвонить стоматологу`;

  it('прощание дописывается под сводку, а не вместо неё', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(ANSWER_ACTION.later, TG_ID, summary));

    const edited = calls.filter((call) => call.method === 'editMessageText').at(-1);
    const text = textOf(edited);

    expect(text.startsWith(summary)).toBe(true);
    expect(text.endsWith(defaultTexts.answer.laterAccepted)).toBe(true);
  });

  it('клавиатура снимается: разговор закончен', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(ANSWER_ACTION.later, TG_ID, summary));

    const edited = calls.filter((call) => call.method === 'editMessageText').at(-1);
    expect(keyboardOf(edited)).toEqual([]);
  });

  it('без текста у сообщения остаётся одно прощание', async () => {
    // Сообщение могло стать недоступным — тогда стирать нечего.
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(ANSWER_ACTION.later));

    const edited = calls.filter((call) => call.method === 'editMessageText').at(-1);
    expect(textOf(edited)).toBe(defaultTexts.answer.laterAccepted);
  });
});

describe('кнопки под разбором: «Оставить как есть» и «Выбрать главное» (решение заказчицы 15.09.2026)', () => {
  const acknowledgement = 'Я тебя услышала. Три дела, все обычные.';

  it('«Выбрать главное» присылает до трёх дел новым сообщением и снимает кнопки с разбора', async () => {
    /**
     * Дела под признанием больше не показываются — только по кнопке, и
     * собираются в момент нажатия. Сказанное в этой выгрузке идёт первым:
     * код выгрузки едет в кнопке.
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    const [batch] = await testDb()
      .insert(batches)
      .values({ userId, status: 'done' })
      .returning({ id: batches.id });
    await addItem({ owner: userId, text: 'Старое срочное', topic: 'дом', priority: 'NOW' });
    await addItem({ owner: userId, text: 'Старое обычное', topic: 'дом' });
    await addItem({ owner: userId, text: 'Ещё старое', topic: 'дом' });
    for (const text of [
      'Из выгрузки — первое',
      'Из выгрузки — второе',
      'Из выгрузки — третье',
      'Из выгрузки — четвёртое',
    ]) {
      await testDb().insert(items).values({
        userId,
        text,
        type: 'TASK',
        priority: 'SOON',
        topic: 'дом',
        sourceBatchId: batch!.id,
      });
    }

    await bot.handleUpdate(
      callbackUpdate(`${ANSWER_ACTION.pick}:${toShortId(batch!.id)}`, TG_ID, acknowledgement),
    );

    // Кнопки с разбора сняты, признание не тронуто.
    expect(calls.some((call) => call.method === 'editMessageReplyMarkup')).toBe(true);
    expect(calls.some((call) => call.method === 'editMessageText')).toBe(false);

    const sent = calls.filter((call) => call.method === 'sendMessage').at(-1);
    const text = textOf(sent);
    expect(text).toContain(defaultTexts.answer.actionsLead);
    // Только из этой выгрузки (правка заказчицы 30.09.2026): старого нет — ни срочного, ни обычного.
    expect(text).toContain('Из выгрузки — первое');
    expect(text).toContain('Из выгрузки — второе');
    expect(text).not.toContain('Старое срочное');
    expect(text).not.toContain('Старое обычное');
    // Четвёртое её дело не показано — «Остальное пока никуда не убежит».
    expect(text).toContain(defaultTexts.answer.restSaved);
    expect(keyboardOf(sent).map((button) => button.text)).toEqual([
      defaultTexts.answer.buttonDoNow,
      defaultTexts.answer.buttonShowAll,
      defaultTexts.answer.buttonLater,
    ]);
  });

  it('чужой код выгрузки не даёт заглянуть в чужое: общая очередь своих дел', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();
    const other = (await upsertUser(testDb(), { tgId: 4343, firstName: 'Чужая' })).id;
    const [foreign] = await testDb()
      .insert(batches)
      .values({ userId: other, status: 'done' })
      .returning({ id: batches.id });
    await addItem({ owner: other, text: 'Чужое дело', topic: 'дом' });
    await addItem({ owner: userId, text: 'Своё дело', topic: 'дом' });

    await bot.handleUpdate(
      callbackUpdate(`${ANSWER_ACTION.pick}:${toShortId(foreign!.id)}`, TG_ID, acknowledgement),
    );

    const text = textOf(calls.filter((call) => call.method === 'sendMessage').at(-1));
    expect(text).toContain('Своё дело');
    expect(text).not.toContain('Чужое дело');
  });

  it('выбирать не из чего — короткий ответ без кнопок', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(ANSWER_ACTION.pick, TG_ID, acknowledgement));

    const sent = calls.filter((call) => call.method === 'sendMessage').at(-1);
    expect(textOf(sent)).toBe(defaultTexts.answer.nothingToPick);
    expect(keyboardOf(sent)).toEqual([]);
  });

  it('«Добавить ещё» под списком дел — приглашение написать новым сообщением, кнопки сняты', async () => {
    // Макет заказчицы 16.09.2026, вариант 2. Та же подсказка, что у
    // «Написать» в меню: новой механики нет, любое сообщение и так
    // добавляет.
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(ANSWER_ACTION.add, TG_ID, 'Вот что сейчас есть:'));

    const sent = calls.filter((call) => call.method === 'sendMessage').at(-1);
    expect(textOf(sent)).toBe(defaultTexts.start.hintText);
    expect(keyboardOf(sent)).toEqual([]);
    expect(calls.some((call) => call.method === 'editMessageReplyMarkup')).toBe(true);
  });

  it('«Оставить как есть» дописывает подтверждение под признание и снимает кнопки', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(ANSWER_ACTION.keep, TG_ID, acknowledgement));

    const edited = calls.filter((call) => call.method === 'editMessageText').at(-1);
    const text = textOf(edited);
    expect(text.startsWith(acknowledgement)).toBe(true);
    expect(text.endsWith(defaultTexts.answer.keptAsIs)).toBe(true);
    expect(keyboardOf(edited)).toEqual([]);
  });
});

describe('настройки §12.1: времена, пояс, имя', () => {
  /**
   * Строка §12.1 обещает четыре величины: «Темы, время напоминаний,
   * часовой пояс, выключатель напоминаний». До ревизии второго этапа
   * экран умел только последнюю: человек, выбравший на опросе 08:00, не
   * мог изменить время ничем — ни кнопкой, ни словами, — а пояс, который
   * ломает все сроки разом, правился только через разработчика.
   *
   * Проверки идут через настоящие обработчики и настоящую базу: связка
   * здесь и была дырой, а не сами служебные функции — они работали.
   */
  async function settingsRow() {
    const [row] = await testDb().select().from(userSettings).where(eq(userSettings.userId, userId));

    return row;
  }

  it('экран называет все четыре величины, а не одну', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();
    await addTopic(userId, 'работа');

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.settings));

    const screen = textOf(calls.at(-1));

    // Времена, пояс и сферы — то, чего на экране не было вовсе.
    expect(screen).toContain('08:30');
    expect(screen).toContain('Москва');
    expect(screen).toContain('Работа');

    // И кнопки ко всем четырём, а не только к выключателям §11.
    const buttons = keyboardOf(calls.at(-1)).map((one) => one.text);

    expect(buttons).toContain(defaultTexts.settings.buttonMorning);
    expect(buttons).toContain(defaultTexts.settings.buttonEvening);
    expect(buttons).toContain(defaultTexts.settings.buttonCity);
    // Сфер в настройках нет (правка заказчицы 15.09.2026): человек
    // перекладывает запись, а самими сферами не управляет.
    expect(buttons).not.toContain('Сферы');
  });

  it('утреннее время меняется кнопкой и видно новое значение', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.askMorning));
    await bot.handleUpdate(callbackUpdate(MENU_ACTION.morningPrefix + '09:00'));

    expect((await settingsRow())?.morningTime).toBe('09:00:00');

    // Человек должен увидеть, что стало, а не догадываться.
    expect(textOf(calls.at(-1))).toContain('09:00');
  });

  it('чужое время из подделанной кнопки не принимается', async () => {
    // callback_data не секретна: список времён закрытый, и значение
    // мимо него в базу попадать не должно.
    const { bot } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.morningPrefix + '03:33'));

    expect((await settingsRow())?.morningTime).toBe('08:30:00');
  });

  it('«не надо вечером» выключает вечернее и только его', async () => {
    const { bot } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.eveningOff));

    const row = await settingsRow();

    expect(row?.eveningOn).toBe(false);
    // Человек просил не писать вечером, а не молчать вовсе.
    expect(row?.notificationsOn).toBe(true);
  });

  it('город меняется кнопкой, и сроки при этом не пересчитываются', async () => {
    /**
     * Пересчёт положен только первому подтверждению пояса: тогда мы
     * угадали неверно. Человек, сменивший город в настройках, переехал —
     * сроки, которые он называл раньше, были верны в тот момент.
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    const when = new Date(Date.UTC(2026, 8, 15, 9, 0, 0));
    const itemId = await addItem({
      owner: userId,
      text: 'к зубному',
      topic: 'здоровье',
      deadlineAt: when,
    });

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.askCity));
    await bot.handleUpdate(callbackUpdate(MENU_ACTION.cityPrefix + 'Asia/Omsk'));

    expect(textOf(calls.at(-1))).toContain('Омск');

    // Срок остался тем, который человек называл.
    expect((await itemRow(itemId))?.deadlineAt?.toISOString()).toBe(when.toISOString());
  });

  it('«Имя» ждёт ответа словами — и своим видом ожидания', async () => {
    /**
     * Вид ожидания свой, а не опросный: ответ на опросе двигает опрос
     * дальше, а человек, поправивший имя через месяц, не должен снова
     * оказаться в знакомстве.
     */
    const { bot } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.askName));

    expect((await settingsRow())?.awaitingInput).toBe('set:name');
  });
});

describe('проекты в меню (§12.1: список, контекст и ближайший шаг)', () => {
  /**
   * Разложение на шаги, ближайший шаг и его закрытие работали с третьего
   * этапа. Не было экрана: попасть к ним человек мог только речью — если
   * догадается спросить. §12.1 просит пункт меню прямо, а страж вдобавок
   * требовал его отсутствия.
   */
  async function addProject(owner: string, text: string): Promise<string> {
    const [row] = await testDb()
      .insert(items)
      .values({
        userId: owner,
        text,
        type: 'TASK',
        priority: 'SOON',
        topic: 'личное',
        sourceOrder: 0,
        isProject: true,
      })
      .returning({ id: items.id });

    return row!.id;
  }

  async function addStep(
    owner: string,
    itemId: string,
    text: string,
    position: number,
    done = false,
  ): Promise<void> {
    await testDb()
      .insert(projectSteps)
      .values({
        itemId,
        userId: owner,
        text,
        position,
        doneAt: done ? new Date() : null,
      });
  }

  it('пункт меню есть, и он ведёт к списку целей', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();
    await addProject(userId, 'день рождения сына');

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.projects));

    expect(textOf(calls.at(-1))).toBe(defaultTexts.menu.projectsTitle);
    expect(keyboardOf(calls.at(-1)).map((one) => one.text)).toContain('день рождения сына');
  });

  it('внутри цели видно контекст и ближайший шаг с кнопкой', async () => {
    /**
     * §12.1 просит «внутри контекст и ближайший шаг». Текст собирает та
     * же функция, которой бот отвечает на вопрос словами: две сборки
     * дали бы человеку две разные правды об одной цели.
     */
    const { bot, calls } = createTestBot();
    await bot.init();

    const projectId = await addProject(userId, 'день рождения сына');
    await addStep(userId, projectId, 'выбрать кафе', 1, true);
    await addStep(userId, projectId, 'позвать гостей', 2);

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.projectPrefix + toShortId(projectId)));

    const screen = textOf(calls.at(-1));

    // Что сделано, что осталось и что дальше — всё три.
    expect(screen).toContain('выбрать кафе');
    expect(screen).toContain('позвать гостей');
    expect(screen).toContain(defaultTexts.project.doneHeader);

    // И кнопка закрыть ближайший шаг: без неё «Сделано» не наполнится.
    expect(keyboardOf(calls.at(-1)).map((one) => one.text)).toContain(
      defaultTexts.project.buttonStepDone,
    );
  });

  it('чужая цель по подобранному коду не открывается', async () => {
    // Короткий код в callback_data не секретный: владелец проверяется
    // запросом, как и у карточки записи.
    const { bot, calls } = createTestBot();
    await bot.init();

    const alien = await addProject(otherUserId, 'чужая цель');
    const before = calls.length;

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.projectPrefix + toShortId(alien)));

    const shown = calls
      .slice(before)
      .filter((call) => call.method === 'editMessageText' || call.method === 'sendMessage');

    expect(shown).toHaveLength(0);
  });

  it('целей нет — сказано словами, а не пустым списком', async () => {
    // Пустой экран человек читает как поломку; здесь он читает подсказку.
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.projects));

    expect(textOf(calls.at(-1))).toBe(defaultTexts.menu.noProjects);
  });

  it('обычная запись в список целей не попадает', async () => {
    // Иначе «Большие цели» станут вторым списком всех задач.
    const { bot, calls } = createTestBot();
    await bot.init();

    await addItem({ owner: userId, text: 'купить хлеб', topic: 'покупки' });
    await addProject(userId, 'день рождения сына');

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.projects));

    const labels = keyboardOf(calls.at(-1)).map((one) => one.text);

    expect(labels).toContain('день рождения сына');
    expect(labels).not.toContain('купить хлеб');
  });
});

/**
 * §8.2 дословно: «Если запись меняет тему, бот переносит её и обновляет
 * сводки обеих веток».
 *
 * Половины были готовы с задачи 2.15 и не были связаны: `moveItemToTopic`
 * жила покрытой пятью тестами и не звалась ниоткуда. Поэтому страж стоит
 * на связке целиком — от нажатия до обеих веток, — а не на службе
 * переноса: её тесты были зелёными всё это время и о разрыве не знали.
 */
describe('«В другую сферу» переносит запись и обновляет обе ветки (§8.2)', () => {
  it('дело меняет сферу, и сводки обеих веток переписаны', async () => {
    const gateway = new FakeTopicGateway();
    const { bot, calls } = createTestBot(gateway);

    await addTopic(userId, 'здоровье');
    await addTopic(userId, 'покупки');

    const id = await addItem({ owner: userId, text: 'Купить витамины', topic: 'здоровье' });
    const code = toShortId(id);

    // Экран выбора: нынешней сферы в нём нет — перенос в неё же не перенос.
    await bot.handleUpdate(callbackUpdate(`${CARD_ACTION.move}${code}`));

    const choices = keyboardOf(calls.at(-1));
    // Сфера на кнопке — с заглавной (правка заказчицы 30.09.2026).
    expect(choices.map((one) => one.text)).toEqual(['Покупки', 'Назад']);

    const to = choices[0]?.callback_data ?? '';
    expect(to.startsWith(CARD_ACTION.moveTo)).toBe(true);

    const writesBefore = gateway.writes;
    await bot.handleUpdate(callbackUpdate(to));

    // Запись переехала — и ссылка, и название.
    const row = await itemRow(id);
    expect(row?.topic).toBe('покупки');
    expect(row?.topicId).not.toBeNull();

    expect(textOf(calls.at(-1))).toBe(defaultTexts.card.moved('Покупки'));

    // И обе ветки переписаны, а не одна: §8.2 требует обеих.
    expect(
      gateway.writes - writesBefore,
      'сводку обновили не в обеих ветках',
    ).toBeGreaterThanOrEqual(2);
  });

  it('чужую запись переложить нельзя', async () => {
    const { bot, calls } = createTestBot();

    await addTopic(userId, 'здоровье');
    await addTopic(userId, 'покупки');

    const stranger = await addItem({
      owner: otherUserId,
      text: 'Чужое дело',
      topic: 'здоровье',
    });

    await bot.handleUpdate(callbackUpdate(`${CARD_ACTION.move}${toShortId(stranger)}`));

    // Код в кнопке не секрет: он приходит снаружи и подделывается. Без
    // проверки владельца чужая запись переезжала бы по подобранному коду.
    expect(textOf(calls.at(-1))).toBe(defaultTexts.card.gone);

    const row = await itemRow(stranger);
    expect(row?.topic).toBe('здоровье');
  });

  it('переложить в чужую сферу нельзя', async () => {
    const { bot, calls } = createTestBot();

    await addTopic(userId, 'здоровье');
    const alien = await addTopic(otherUserId, 'чужая сфера');

    const id = await addItem({ owner: userId, text: 'Купить витамины', topic: 'здоровье' });

    await bot.handleUpdate(
      callbackUpdate(`${CARD_ACTION.moveTo}${toShortId(id)}:${toShortId(alien)}`),
    );

    expect(textOf(calls.at(-1))).toBe(defaultTexts.card.moveNoTopic);

    // §6.4: тема, которой у человека нет, не должна возникнуть от переноса.
    const row = await itemRow(id);
    expect(row?.topic).toBe('здоровье');
  });

  it('одна сфера — экран говорит об этом, а не показывает пустоту', async () => {
    const { bot, calls } = createTestBot();

    await addTopic(userId, 'здоровье');
    const id = await addItem({ owner: userId, text: 'Купить витамины', topic: 'здоровье' });

    await bot.handleUpdate(callbackUpdate(`${CARD_ACTION.move}${toShortId(id)}`));

    expect(textOf(calls.at(-1))).toBe(defaultTexts.card.moveNoTopics);

    // Тупика быть не должно: назад в карточку.
    expect(keyboardOf(calls.at(-1)).map((one) => one.text)).toEqual(['Назад']);
  });
});

describe('цель без шагов раскладывается при открытии (заказчица 30.09.2026)', () => {
  /**
   * Её скрин: «Меню → Большие цели» — «Пока не раскладывала это на шаги»,
   * и больше ничего. Раскладка была, но звалась только вопросом в чате.
   */
  const LONG = 'Разобраться с днём рождения ребёнка, место, гости, торт';
  const SHORT = 'Разобраться с днём рождения ребёнка';
  const STEPS = ['Выбрать место', 'Позвать гостей', 'Заказать торт'];

  async function addGoal(text: string): Promise<string> {
    const [row] = await testDb()
      .insert(items)
      .values({
        userId,
        text,
        type: 'TASK',
        priority: 'LATER',
        topic: 'семья',
        sourceOrder: 0,
        isProject: true,
      })
      .returning({ id: items.id });
    return row!.id;
  }

  async function goalsWith(options: { readonly settings?: SettingsRegistry } = {}): Promise<{
    readonly provider: MockLlmProvider;
    readonly gateway: FakeTopicGateway;
    readonly goals: NonNullable<MenuOptions['goals']>;
  }> {
    await testDb().delete(promptVersions).where(eq(promptVersions.stage, 'decomposer'));
    await seedPrompt(testDb(), {
      stage: 'decomposer',
      version: 'decomposer@test',
      prompt: 'разложи цель на шаги',
      schemaName: DECOMPOSER_SCHEMA_NAME,
    });
    await activatePrompt(testDb(), 'decomposer', 'decomposer@test');
    const provider = new MockLlmProvider({
      respond: () => JSON.stringify({ title: SHORT, steps: STEPS }),
    });
    const gateway = new FakeTopicGateway();
    return {
      provider,
      gateway,
      goals: {
        ai: {
          db: testDb(),
          provider,
          prompts: new PromptRegistry(testDb()),
          retry: { attempts: 1, sleep: () => Promise.resolve() },
        },
        topics: gateway,
        ...(options.settings === undefined ? {} : { settings: options.settings }),
      },
    };
  }

  it('«Минуточку, раскладываю…» — и тем же экраном шаги, кнопка и короткое название', async () => {
    const { provider, gateway, goals } = await goalsWith();
    const { bot, calls } = createTestBot(gateway, { goals });
    await bot.init();
    await addTopic(userId, 'семья');
    const id = await addGoal(LONG);

    await bot.handleUpdate(callbackUpdate(MENU_ACTION.projectPrefix + toShortId(id)));

    const screens = calls.filter((call) => call.method === 'editMessageText');
    expect(screens.map(textOf)).toContain(defaultTexts.project.decomposing);
    const final = screens.at(-1);
    expect(textOf(final)).toContain(SHORT);
    expect(textOf(final)).not.toContain('место, гости, торт');
    expect(textOf(final)).toContain('Позвать гостей');
    expect(keyboardOf(final).map((one) => one.text)).toContain(defaultTexts.project.buttonStepDone);
    expect(provider.callCount).toBe(1);

    // Название в базе и в сводке ветки — короткое.
    expect((await itemRow(id))?.text).toBe(SHORT);
    expect(gateway.writes).toBeGreaterThan(0);

    // Второе открытие — шаги уже есть, модель не зовётся.
    await bot.handleUpdate(callbackUpdate(MENU_ACTION.projectPrefix + toShortId(id)));
    expect(provider.callCount).toBe(1);
  });

  it('доступ кончился — модель не зовётся, экран как был', async () => {
    await putSetting(testDb(), { name: 'trialDumps', value: '0' });
    try {
      const settings = new SettingsRegistry({ db: testDb(), logger });
      const { provider, gateway, goals } = await goalsWith({ settings });
      const { bot, calls } = createTestBot(gateway, { goals });
      await bot.init();
      const id = await addGoal(LONG);

      await bot.handleUpdate(callbackUpdate(MENU_ACTION.projectPrefix + toShortId(id)));

      expect(provider.callCount).toBe(0);
      expect(textOf(calls.at(-1))).toContain(defaultTexts.project.noSteps);
      expect((await itemRow(id))?.text).toBe(LONG);
    } finally {
      await testDb().delete(appSettings).where(eq(appSettings.key, SETTINGS.trialDumps.key));
    }
  });

  it('из-под ответа на выгрузку — своё сообщение, и итог правит его же', async () => {
    const { gateway, goals } = await goalsWith();
    const { bot, calls } = createTestBot(gateway, { goals });
    await bot.init();
    const id = await addGoal(LONG);

    await bot.handleUpdate(callbackUpdate(`${ANSWER_ACTION.now}:${toShortId(id)}`));

    const waiting = calls.find(
      (call) => call.method === 'sendMessage' && textOf(call) === defaultTexts.project.decomposing,
    );
    expect(waiting).toBeDefined();
    const final = calls.at(-1);
    expect(final?.method).toBe('editMessageText');
    // Правится именно сообщение «Минуточку…», а не ответ на выгрузку.
    expect(final?.payload['message_id']).toBe(calls.indexOf(waiting!) + 1);
    expect(textOf(final)).toContain('Позвать гостей');
  });
});

describe('кнопки «похожее уже есть» (заказчица 30.09.2026)', () => {
  async function pair(owner = userId): Promise<{ fresh: string; old: string }> {
    const old = await addItem({ owner, text: 'Отнести пальто в химчистку', topic: 'дом' });
    const fresh = await addItem({ owner, text: 'Нужна химчистка', topic: 'покупки' });
    return { fresh, old };
  }

  it('«Это новое» — оба остаются', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();
    const { fresh, old } = await pair();

    await bot.handleUpdate(callbackUpdate(`${CARD_ACTION.similarKeep}${toShortId(fresh)}`));

    expect(textOf(calls.at(-1))).toBe(defaultTexts.card.similarKept);
    expect((await itemRow(fresh))?.status).toBe('new');
    expect((await itemRow(old))?.status).toBe('new');
  });

  it('«То же — не добавлять» — новое убрано с кнопкой отмены, прежнее на месте', async () => {
    const gateway = new FakeTopicGateway();
    const { bot, calls } = createTestBot(gateway);
    await bot.init();
    const { fresh, old } = await pair();

    await bot.handleUpdate(
      callbackUpdate(`${CARD_ACTION.similarSame}${toShortId(fresh)}:${toShortId(old)}`),
    );

    expect((await itemRow(fresh))?.status).toBe('cancelled');
    expect((await itemRow(old))?.status).toBe('new');
    const reply = calls.filter((call) => call.method === 'editMessageText').at(-1);
    expect(keyboardOf(reply).map((one) => one.text)).toContain(defaultTexts.resolver.buttonUndo);
  });

  it('«Изменить прежнее» — новое убрано, открыта карточка прежнего', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();
    const { fresh, old } = await pair();

    await bot.handleUpdate(
      callbackUpdate(`${CARD_ACTION.similarEdit}${toShortId(fresh)}:${toShortId(old)}`),
    );

    expect((await itemRow(fresh))?.status).toBe('cancelled');
    expect((await itemRow(old))?.status).toBe('new');
    const edited = calls.filter((call) => call.method === 'editMessageText').at(-1);
    expect(textOf(edited)).toBe(defaultTexts.card.similarEditOld);
    const card = calls.filter((call) => call.method === 'sendMessage').at(-1);
    expect(textOf(card)).toContain('Отнести пальто в химчистку');
    expect(keyboardOf(card).map((one) => one.text)).toContain(defaultTexts.card.buttonEdit);
  });

  it('чужие дела по подобранному коду — не трогаются', async () => {
    const { bot } = createTestBot();
    await bot.init();
    const { fresh, old } = await pair(otherUserId);

    await bot.handleUpdate(
      callbackUpdate(`${CARD_ACTION.similarSame}${toShortId(fresh)}:${toShortId(old)}`),
    );
    await bot.handleUpdate(
      callbackUpdate(`${CARD_ACTION.similarEdit}${toShortId(fresh)}:${toShortId(old)}`),
    );

    expect((await itemRow(fresh))?.status).toBe('new');
    expect((await itemRow(old))?.status).toBe('new');
  });
});
