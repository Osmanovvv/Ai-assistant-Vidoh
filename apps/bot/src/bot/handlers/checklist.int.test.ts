import { eq } from 'drizzle-orm';
import { Bot } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { beforeEach, describe, expect, it } from 'vitest';

import { items } from '../../db/schema.js';
import { createLogger } from '../../infra/logger.js';
import { CHECKLIST_ACTION } from '../../modules/items/checklist-actions.js';
import { toShortId } from '../../modules/shared/short-id.js';
import { upsertUser } from '../../modules/users/users.repo.js';
import { testDb } from '../../test/db.js';
import { defaultTexts } from '../../texts/index.js';
import { CHECKLIST_PAGE_SIZE, registerChecklistHandlers } from './checklist.js';
import { MENU_ACTION, rootKeyboard } from './menu.js';

/**
 * «Отметить сделанное» через настоящие обработчики (заказчица, 20.11.2026).
 *
 * Главное — галочка закрывает дело тем же путём, что «Сделано» на
 * карточке, снимается откатом, и чужое дело подобранным кодом не
 * закрывается.
 */

const logger = createLogger({ level: 'silent' });
const TG_ID = 8080;
const OTHER_TG_ID = 8081;

interface ApiCall {
  readonly method: string;
  readonly payload: Record<string, unknown>;
}

let seq = 0;
let userId: string;
let otherUserId: string;

function createTestBot(): { bot: Bot; calls: ApiCall[] } {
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

  registerChecklistHandlers(bot, { db: testDb(), logger }, MENU_ACTION.root);
  return { bot, calls };
}

function callbackUpdate(data: string, from = TG_ID): Update {
  seq++;
  return {
    update_id: 800_000 + seq,
    callback_query: {
      id: String(seq),
      from: { id: from, is_bot: false, first_name: 'Аня' },
      chat_instance: 'test',
      data,
      message: {
        message_id: 1,
        date: 0,
        chat: { id: from, type: 'private', first_name: 'Аня' },
        text: 'экран',
      },
    },
  } as unknown as Update;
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

function lastOf(calls: readonly ApiCall[], method: string): ApiCall | undefined {
  return calls.filter((call) => call.method === method).at(-1);
}

async function addItem(owner: string, text: string, topic = 'дом'): Promise<string> {
  const [row] = await testDb()
    .insert(items)
    .values({ userId: owner, text, type: 'TASK', priority: 'SOON', topic, sourceOrder: 0 })
    .returning({ id: items.id });
  return row!.id;
}

async function statusOf(id: string): Promise<string | undefined> {
  const [row] = await testDb().select().from(items).where(eq(items.id, id));
  return row?.status;
}

beforeEach(async () => {
  seq = 0;
  userId = (await upsertUser(testDb(), { tgId: TG_ID, firstName: 'Аня' })).id;
  otherUserId = (await upsertUser(testDb(), { tgId: OTHER_TG_ID, firstName: 'Не Аня' })).id;
});

describe('«Отметить сделанное»', () => {
  it('кнопка стоит в корне меню и открывает экран правкой того же сообщения', () => {
    const actions = rootKeyboard(defaultTexts)
      .inline_keyboard.flat()
      .map((button) => ('callback_data' in button ? button.callback_data : undefined));
    expect(actions).toContain(CHECKLIST_ACTION.open);
  });

  it('показывает открытые дела пустыми квадратами и «Готово»', async () => {
    await addItem(userId, 'Вынести мусор');
    await addItem(userId, 'Оплатить садик', 'личное');
    await addItem(otherUserId, 'Чужое дело');
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(CHECKLIST_ACTION.open));

    const shown = lastOf(calls, 'editMessageText');
    expect(textOf(shown)).toBe(defaultTexts.checklist.title);
    const labels = keyboardOf(shown).map((button) => button.text);
    expect(labels).toContain('☐ Вынести мусор');
    expect(labels).toContain('☐ Оплатить садик');
    expect(labels).not.toContain('☐ Чужое дело');
    expect(labels.at(-1)).toBe(defaultTexts.checklist.buttonFinish);
  });

  it('галочка закрывает дело с ревизией, повторное нажатие — возвращает', async () => {
    const id = await addItem(userId, 'Вынести мусор');
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${CHECKLIST_ACTION.toggle}${toShortId(id)}:0`));

    expect(await statusOf(id)).toBe('done');
    const after = lastOf(calls, 'editMessageText');
    expect(keyboardOf(after).map((button) => button.text)).toContain('☑️ Вынести мусор');
    expect(textOf(after)).toContain(defaultTexts.checklist.doneToday('1 дело'));

    await bot.handleUpdate(callbackUpdate(`${CHECKLIST_ACTION.toggle}${toShortId(id)}:0`));

    expect(await statusOf(id)).toBe('new');
    expect(keyboardOf(lastOf(calls, 'editMessageText')).map((button) => button.text)).toContain(
      '☐ Вынести мусор',
    );
    const toast = calls.filter((call) => call.method === 'answerCallbackQuery').at(-1);
    expect(toast?.payload['text']).toBe(defaultTexts.checklist.unchecked);
  });

  it('чужое дело по подобранному коду не закрывается', async () => {
    const foreign = await addItem(otherUserId, 'Чужое дело');
    const { bot } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${CHECKLIST_ACTION.toggle}${toShortId(foreign)}:0`));

    expect(await statusOf(foreign)).toBe('new');
  });

  it('длинный список — страницами, «Готово» считает отмеченное', async () => {
    const ids: string[] = [];
    for (let index = 0; index < CHECKLIST_PAGE_SIZE + 2; index++) {
      ids.push(await addItem(userId, `Дело номер ${String(index + 1)}`));
    }
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(CHECKLIST_ACTION.open));
    const first = keyboardOf(lastOf(calls, 'editMessageText'));
    expect(first.filter((button) => button.text.startsWith('☐')).length).toBe(CHECKLIST_PAGE_SIZE);
    expect(first.map((button) => button.callback_data)).toContain(`${CHECKLIST_ACTION.page}1`);

    await bot.handleUpdate(callbackUpdate(`${CHECKLIST_ACTION.page}1`));
    const second = keyboardOf(lastOf(calls, 'editMessageText'));
    expect(second.filter((button) => button.text.startsWith('☐')).length).toBe(2);

    await bot.handleUpdate(callbackUpdate(`${CHECKLIST_ACTION.toggle}${toShortId(ids[0]!)}:1`));
    await bot.handleUpdate(callbackUpdate(`${CHECKLIST_ACTION.toggle}${toShortId(ids[1]!)}:1`));
    await bot.handleUpdate(callbackUpdate(CHECKLIST_ACTION.finish));

    expect(textOf(lastOf(calls, 'editMessageText'))).toBe(
      defaultTexts.checklist.finished('2 дела'),
    );
  });

  it('пустой список — честно и с кнопкой назад', async () => {
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(CHECKLIST_ACTION.openNew));

    const sent = lastOf(calls, 'sendMessage');
    expect(textOf(sent)).toBe(defaultTexts.checklist.empty);
    expect(keyboardOf(sent).map((button) => button.callback_data)).toEqual([MENU_ACTION.root]);
  });
});

describe('ответ на «какое это дело?»', () => {
  it('кнопка дела закрывает его и даёт отмену', async () => {
    const id = await addItem(userId, 'Вынести мусор');
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${CHECKLIST_ACTION.chooseDone}${toShortId(id)}`));

    expect(await statusOf(id)).toBe('done');
    const reply = lastOf(calls, 'editMessageText');
    expect(textOf(reply)).toContain('Вынести мусор');
    // Отмена — той же кнопкой, что у любого изменения.
    expect(keyboardOf(reply).length).toBeGreaterThan(0);
  });

  it('«убрать» переводит в отменённые, а не удаляет', async () => {
    const id = await addItem(userId, 'Позвонить в школу');
    const { bot } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${CHECKLIST_ACTION.chooseCancel}${toShortId(id)}`));

    expect(await statusOf(id)).toBe('cancelled');
  });

  it('«Ничего не менять» ничего не меняет', async () => {
    const id = await addItem(userId, 'Вынести мусор');
    const { bot, calls } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(CHECKLIST_ACTION.chooseNone));

    expect(await statusOf(id)).toBe('new');
    expect(textOf(lastOf(calls, 'editMessageText'))).toBe(defaultTexts.checklist.noneChosen);
  });

  it('чужое дело по коду не закрывается', async () => {
    const foreign = await addItem(otherUserId, 'Чужое дело');
    const { bot } = createTestBot();
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${CHECKLIST_ACTION.chooseDone}${toShortId(foreign)}`));

    expect(await statusOf(foreign)).toBe('new');
  });
});
