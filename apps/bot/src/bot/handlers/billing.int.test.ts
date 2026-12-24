import { Bot } from 'grammy';
import type { Update, UserFromGetMe } from 'grammy/types';
import { beforeEach, describe, expect, it } from 'vitest';

import {
  appSettings,
  billingConsents,
  billingEvents,
  billingInvoices,
  billingSubscriptions,
  promoCodes,
  users,
} from '../../db/schema.js';
import { createLogger } from '../../infra/logger.js';
import {
  createInvoice,
  invoiceByRef,
  markInvoicePaid,
  subscriptionOf,
} from '../../modules/billing/billing.repo.js';
import type { PaymentProvider } from '../../modules/billing/provider.js';
import { applyPaymentEvent } from '../../modules/billing/subscription.service.js';
import { createStarsProvider } from '../../modules/billing/providers/stars.js';
import { periodEndAfter, RENEWAL_LEAD_MS, type Rail } from '../../modules/billing/tariffs.js';
import { untilText } from '../../modules/billing/checkout.service.js';
import { putSetting, SettingsRegistry } from '../../modules/settings/settings.repo.js';
import { upsertUser } from '../../modules/users/users.repo.js';
import { testDb } from '../../test/db.js';
import { defaultTexts } from '../../texts/index.js';
import { savePromo, setPromoEnabled } from '../../modules/billing/promo.service.js';
import { awaitingOf } from '../../modules/onboarding/awaiting.js';
import {
  BILLING_ACTION,
  createPromoConsumer,
  registerBillingHandlers,
  registerPaySupportCommands,
} from './billing.js';

/**
 * Экран подписки и приём звёздной оплаты (§14 ТЗ, задача 4.2).
 *
 * Три вещи проверяются здесь и больше нигде.
 *
 * 1. **Кнопки не обещают того, чего нет.** Тариф без цены и рельс без
 *    провайдера не показываются вовсе: кнопка «оплатить», которая
 *    отвечает отказом в момент нажатия, хуже отсутствующей.
 * 2. **Оговорка про автопродление уходит вместе со ссылкой**, и берётся
 *    она у провайдера. Человек, узнавший о списании из банка, перестаёт
 *    доверять не кнопке, а продукту.
 * 3. **`pre_checkout_query` получает ответ.** Не ответить за десять
 *    секунд — значит не получить платёж вовсе, и человек увидит отказ
 *    без объяснений.
 *
 * Оплата звёздами приходит сюда апдейтом, а не вебхуком — как голосовые.
 * Поэтому проверяется она тоже здесь: у рельса такой транспорт.
 */

const logger = createLogger({ level: 'silent' });
const TG_ID = 7480;
const OFFER_URL = 'https://vydoh.test/oferta';
const OFFER_EDITION = '2026-10-01';

interface ApiCall {
  readonly method: string;
  readonly payload: Record<string, unknown>;
}

let seq = 0;
let userId = '';
let settings: SettingsRegistry;

/** Провайдер-заглушка: отдаёт ссылку и помнит, о чём просили. */
function fakeProvider(params: {
  readonly name: Rail;
  readonly autoRenews: boolean;
  readonly onStop?: () => void;
  readonly stopFails?: boolean;
}): PaymentProvider & { readonly checkouts: unknown[] } {
  const checkouts: unknown[] = [];

  return {
    name: params.name,
    checkouts,
    createCheckout: (request) => {
      checkouts.push(request);

      /**
       * Заглушка **слушается** `renewable`, как настоящие провайдеры.
       *
       * Первая версия возвращала обещание продления всегда и потому
       * лгала: промо-счёт выглядел продлеваемым, и проверка «промо-счёт
       * разовый» падала на заглушке, а не на коде. Заглушка, не
       * повторяющая контракт, проверяет саму себя.
       */
      return Promise.resolve({
        url: `https://оплата.тест/${request.ref}`,
        autoRenews: params.autoRenews && request.renewable !== false,
      });
    },
    readEvent: () => Promise.resolve(undefined),
    canRenew: () => params.autoRenews,
    stopRenewal: () => {
      if (params.stopFails === true) return Promise.reject(new Error('провайдер молчит'));

      params.onStop?.();
      return Promise.resolve();
    },
    statusOf: () => Promise.resolve(undefined),
  };
}

function createTestBot(providers: Partial<Record<Rail, PaymentProvider>>): {
  bot: Bot;
  calls: ApiCall[];
} {
  const botInfo = {
    id: 1,
    is_bot: true,
    first_name: 'ВЫДОХ',
    username: 'vydoh_test_bot',
  } as unknown as UserFromGetMe;

  const bot = new Bot('123456789:TESTTESTTESTTESTTESTTESTTESTTEST', { botInfo });
  const calls: ApiCall[] = [];

  bot.api.config.use((_prev, method, payload) => {
    calls.push({ method, payload });

    const result =
      method === 'answerCallbackQuery' || method === 'answerPreCheckoutQuery'
        ? true
        : { message_id: calls.length, date: 0, chat: { id: TG_ID, type: 'private' } };

    return Promise.resolve({ ok: true, result } as never);
  });

  registerBillingHandlers(bot, {
    db: testDb(),
    settings,
    logger,
    providers,
    offerUrl: OFFER_URL,
    offerEdition: OFFER_EDITION,
  });

  /**
   * Команды платёжной платформы регистрируются отдельно (ревизия этапа).
   *
   * В бою они стоят **после** приёма сообщений: обращение человека по
   * `/paysupport` обязано попасть в базу до того, как бот ответит.
   * Здесь приёма нет, и порядок ни на что не влияет — но собрать бота
   * без них значило бы проверять не того бота.
   */
  registerPaySupportCommands(bot, {
    db: testDb(),
    settings,
    logger,
    providers,
    offerUrl: OFFER_URL,
  });

  return { bot, calls };
}

function callbackUpdate(data: string): Update {
  seq += 1;

  return {
    update_id: 748_000 + seq,
    callback_query: {
      id: String(seq),
      from: { id: TG_ID, is_bot: false, first_name: 'Нина' },
      chat_instance: '1',
      data,
      message: {
        message_id: seq,
        date: 0,
        chat: { id: TG_ID, type: 'private', first_name: 'Нина' },
      },
    },
  } as unknown as Update;
}

function commandUpdate(text: string): Update {
  seq += 1;

  return {
    update_id: 748_000 + seq,
    message: {
      message_id: seq,
      date: 0,
      chat: { id: TG_ID, type: 'private', first_name: 'Нина' },
      from: { id: TG_ID, is_bot: false, first_name: 'Нина' },
      text,
      entities: [{ type: 'bot_command', offset: 0, length: text.length }],
    },
  } as unknown as Update;
}

/**
 * Месяц покупается через экран согласия (§14, оферта п. 2.3 и 7.2):
 * нажатие на тариф показывает экран, а счёт заводит кнопка «Перейти к
 * оплате» — с отметкой согласия или без неё.
 */
async function buyMonthly(bot: Bot, rail: 'r' | 's', consent: 'with' | 'without'): Promise<void> {
  await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}${rail}:monthly`));
  await bot.handleUpdate(
    callbackUpdate(`${BILLING_ACTION.goPrefix}${rail}:monthly:${consent === 'with' ? '1' : '0'}`),
  );
}

/** Правки сообщения — экран согласия переключается на месте. */
function edited(calls: readonly ApiCall[]): ApiCall[] {
  return calls.filter((call) => call.method === 'editMessageText');
}

function sent(calls: readonly ApiCall[]): ApiCall[] {
  return calls.filter((call) => call.method === 'sendMessage');
}

function textOf(call: ApiCall | undefined): string {
  const value = call?.payload['text'];

  return typeof value === 'string' ? value : '';
}

function buttonsOf(
  call: ApiCall | undefined,
): { text: string; callback_data?: string; url?: string }[] {
  const markup = call?.payload['reply_markup'] as
    { inline_keyboard: { text: string; callback_data?: string; url?: string }[][] } | undefined;

  return (markup?.inline_keyboard ?? []).flat();
}

/**
 * Платящий человек: подписка **и** оплаченный счёт.
 *
 * Обе строки, а не одна: в бою подписка появляется только из оплаты, и
 * подписка без счёта — состояние, которого не бывает. Заведи мы её без
 * счёта, проверка мерила бы небывалое: например кнопку промокода у того,
 * кто уже платил.
 */
async function payingPerson(params: {
  readonly autoRenew: boolean;
  readonly until: Date;
  readonly ref: string;
  readonly subscriptionRef?: string;
}): Promise<void> {
  const invoice = await createInvoice(testDb(), {
    provider: 'robokassa:smz',
    userId,
    plan: 'monthly',
    kind: 'initial',
    amountMinor: 39_900,
    currency: 'RUB',
    ref: params.ref,
  });

  await markInvoicePaid(testDb(), { id: invoice.id, now: new Date() });

  await testDb()
    .insert(billingSubscriptions)
    .values({
      provider: 'robokassa:smz',
      userId,
      plan: 'monthly',
      autoRenew: params.autoRenew,
      currentPeriodEnd: params.until,
      ...(params.subscriptionRef === undefined ? {} : { subscriptionRef: params.subscriptionRef }),
    });
}

/** Заглушка контекста: приёму кода нужен только `reply`. */
function fakeCtx(said: { text: string; markup?: unknown }[]) {
  return {
    reply: (text: string, other?: unknown) => {
      said.push({ text, markup: other });
      return Promise.resolve(undefined as never);
    },
  } as never;
}

/** Кнопки из того, что передали вторым аргументом в `reply`. */
function keyboardIn(markup: unknown): { text: string; callback_data?: string }[] {
  const found = markup as
    | { reply_markup?: { inline_keyboard?: { text: string; callback_data?: string }[][] } }
    | undefined;

  return (found?.reply_markup?.inline_keyboard ?? []).flat();
}

beforeEach(async () => {
  await testDb().delete(billingConsents);
  await testDb().delete(billingEvents);
  await testDb().delete(billingSubscriptions);
  await testDb().delete(billingInvoices);
  await testDb().delete(promoCodes);
  await testDb().delete(appSettings);
  await testDb().delete(users);

  const person = await upsertUser(testDb(), { tgId: TG_ID, firstName: 'Нина' });
  userId = person.id;

  settings = new SettingsRegistry({ db: testDb(), logger, ttlMs: 0 });
});

describe('экран подписки показывает только то, что продаётся', () => {
  it('без назначенной цены кнопок нет вовсе', async () => {
    /**
     * Цена задаётся в панели (§15.3), и до её назначения продавать
     * нечего. Кнопка «оплатить» при нулевой цене означала бы либо
     * бесплатную подписку, либо отказ в момент нажатия.
     */
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.open));

    expect(textOf(sent(calls)[0])).toBe(defaultTexts.billing.noPrice);
    expect(buttonsOf(sent(calls)[0])).toEqual([]);
  });

  it('рельс без провайдера не показывается, даже если цена задана', async () => {
    /**
     * Цену можно назначить обоим рельсам из панели, а включаются они
     * переменными запуска. Показать звёзды при выключенных звёздах —
     * значит показать кнопку, за которой ничего нет.
     */
    await putSetting(testDb(), { name: 'priceMonthlyRub', value: '39900' });
    await putSetting(testDb(), { name: 'priceMonthlyStars', value: '150' });

    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.open));

    const labels = buttonsOf(sent(calls)[0]).map((one) => one.text);

    // Плюс кнопка промокода: скидка на первый период (задача 4.4).
    expect(labels).toEqual([
      `Месяц — 399 ₽ · ${defaultTexts.billing.payByCard}`,
      defaultTexts.billing.buttonPromo,
    ]);
  });

  it('оба рельса с ценой дают четыре кнопки', async () => {
    await putSetting(testDb(), { name: 'priceMonthlyRub', value: '39900' });
    await putSetting(testDb(), { name: 'priceYearlyRub', value: '399000' });
    await putSetting(testDb(), { name: 'priceMonthlyStars', value: '150' });
    await putSetting(testDb(), { name: 'priceYearlyStars', value: '1500' });

    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
      'telegram:stars': fakeProvider({ name: 'telegram:stars', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.open));

    expect(buttonsOf(sent(calls)[0]).map((one) => one.text)).toEqual([
      `Месяц — 399 ₽ · ${defaultTexts.billing.payByCard}`,
      `Год — 3990 ₽ · ${defaultTexts.billing.payByCard}`,
      `Месяц — 150 ⭐ · ${defaultTexts.billing.payByStars}`,
      `Год — 1500 ⭐ · ${defaultTexts.billing.payByStars}`,
      defaultTexts.billing.buttonPromo,
    ]);
  });

  it('у платящего видно срок и кнопка отмены', async () => {
    await putSetting(testDb(), { name: 'priceMonthlyRub', value: '39900' });

    await payingPerson({
      autoRenew: true,
      until: new Date(Date.now() + 20 * 24 * 3_600_000),
      ref: 'платящий',
    });

    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.open));

    expect(textOf(sent(calls)[0])).toContain('Подписка активна до');

    const cancel = buttonsOf(sent(calls)[0])[0];

    expect(cancel?.text).toBe(defaultTexts.billing.buttonCancel);
    expect(cancel?.callback_data).toBe(BILLING_ACTION.cancel);
  });

  it('при отключённом продлении кнопки отмены нет, а тарифы остаются', async () => {
    /**
     * Не «уже оплачено, приходите потом»: отменённое продление включают
     * обратно новой оплатой, и с месячного тарифа переходят на годовой.
     * Убери кнопки — оба пути пришлось бы просить словами.
     */
    await putSetting(testDb(), { name: 'priceMonthlyRub', value: '39900' });

    await payingPerson({
      autoRenew: false,
      until: new Date(Date.now() + 20 * 24 * 3_600_000),
      ref: 'без-продления',
    });

    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.open));

    const labels = buttonsOf(sent(calls)[0]).map((one) => one.text);

    expect(labels).not.toContain(defaultTexts.billing.buttonCancel);
    // И промокода тоже нет: он уже платил, а скидка — на первый период.
    expect(labels).toEqual([`Месяц — 399 ₽ · ${defaultTexts.billing.payByCard}`]);
  });
});

describe('нажатие на тариф', () => {
  beforeEach(async () => {
    await putSetting(testDb(), { name: 'priceMonthlyRub', value: '39900' });
    await putSetting(testDb(), { name: 'priceYearlyStars', value: '1500' });
  });

  it('счёт заводится, ссылка уходит кнопкой', async () => {
    const provider = fakeProvider({ name: 'robokassa:smz', autoRenews: true });
    const { bot, calls } = createTestBot({ 'robokassa:smz': provider });
    await bot.init();

    await buyMonthly(bot, 'r', 'with');

    const [invoice] = await testDb().select().from(billingInvoices);

    expect(invoice?.provider).toBe('robokassa:smz');
    expect(invoice?.amountMinor).toBe(39_900);
    // Номер счёта — только рублёвому рельсу: по нему пойдёт продление.
    expect(invoice?.invId).not.toBeNull();

    // Первое сообщение — экран согласия, второе — ссылка.
    const link = buttonsOf(sent(calls)[1])[0];

    expect(link?.text).toBe(defaultTexts.billing.buttonPay);
    expect(link?.url).toBe(`https://оплата.тест/${String(invoice?.ref)}`);
  });

  it('обещание провайдера про продление записывается на счёт', async () => {
    /**
     * **Ключевая проверка.** Прежде автопродление выводилось из тарифа, и
     * догадка была неверна на обоих рельсах. Правду знает провайдер и
     * говорит её здесь — значит здесь её и надо запомнить, иначе к
     * моменту оплаты её уже не спросить.
     */
    const { bot } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: false }),
    });
    await bot.init();

    await buyMonthly(bot, 'r', 'with');

    const [invoice] = await testDb().select().from(billingInvoices);

    expect(invoice?.autoRenew).toBe(false);
  });

  it('оговорка про продление уходит вместе со ссылкой, а не отдельно', async () => {
    // Отдельной репликой её прочитают уже после оплаты — то есть поздно.
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await buyMonthly(bot, 'r', 'with');

    expect(textOf(sent(calls)[1])).toContain(defaultTexts.billing.renewNote);
    // Экран согласия и ссылка — и ничего третьего.
    expect(sent(calls)).toHaveLength(2);
  });

  it('разовый платёж назван разовым', async () => {
    const { bot, calls } = createTestBot({
      'telegram:stars': fakeProvider({ name: 'telegram:stars', autoRenews: false }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}s:yearly`));

    expect(textOf(sent(calls)[0])).toContain(defaultTexts.billing.oneTimeNote);
    expect(textOf(sent(calls)[0])).not.toContain(defaultTexts.billing.renewNote);
  });

  it('кнопка выключенного рельса не роняет и не молчит', async () => {
    /**
     * Кнопка живёт в старом сообщении, а рельс с тех пор выключили.
     * Молчание здесь читается как поломка бота.
     */
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}s:monthly`));

    expect(textOf(sent(calls)[0])).toBe(defaultTexts.billing.checkoutFailed);
  });

  it('упавший провайдер не оставляет человека без ответа', async () => {
    const broken: PaymentProvider = {
      name: 'robokassa:smz',
      canRenew: () => true,
      createCheckout: () => Promise.reject(new Error('Робокасса молчит')),
      readEvent: () => Promise.resolve(undefined),
      stopRenewal: () => Promise.resolve(),
      statusOf: () => Promise.resolve(undefined),
    };

    const { bot, calls } = createTestBot({ 'robokassa:smz': broken });
    await bot.init();

    await buyMonthly(bot, 'r', 'with');

    // Экран согласия провайдера не трогает; падает только счёт.
    expect(textOf(sent(calls)[1])).toBe(defaultTexts.billing.checkoutFailed);
  });
});

describe('согласие на автосписания — §14, оферта п. 2.3 и 7.2', () => {
  /**
   * Требование Робокассы к форме оплаты: отметка согласия, не
   * проставленная заранее, текст «Я согласен на автоматические списания
   * согласно условиям оферты», кликабельная ссылка на оферту, сумма и
   * периодичность. Оферта добавляет дату первого списания и обещает: без
   * отметки платёж разовый.
   */
  beforeEach(async () => {
    await putSetting(testDb(), { name: 'priceMonthlyRub', value: '39900' });
    await putSetting(testDb(), { name: 'priceMonthlyStars', value: '250' });
  });

  it('нажатие на месяц показывает экран согласия, а не счёт', async () => {
    const provider = fakeProvider({ name: 'robokassa:smz', autoRenews: true });
    const { bot, calls } = createTestBot({ 'robokassa:smz': provider });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}r:monthly`));

    expect(provider.checkouts, 'счёт выставлен до согласия').toHaveLength(0);
    expect(await testDb().select().from(billingInvoices)).toHaveLength(0);

    const screen = sent(calls)[0];
    const text = textOf(screen);

    // Отметка не проставлена заранее — и в тексте, и на кнопке.
    expect(text).toContain(defaultTexts.billing.consentOff);
    expect(text).not.toContain(defaultTexts.billing.consentOn);
    expect(text).toContain('399 ₽');
    expect(text).toContain('раз в месяц');
    // Оферта п. 7.10: об иностранных картах сказано до оплаты картой.
    expect(text).toContain(defaultTexts.billing.foreignCardNote);

    const buttons = buttonsOf(screen);

    expect(buttons.map((b) => b.text)).toEqual([
      defaultTexts.billing.buttonConsentOff,
      defaultTexts.billing.buttonPay,
      defaultTexts.billing.buttonOffer,
    ]);
    expect(buttons[0]?.callback_data).toBe(`${BILLING_ACTION.consentPrefix}r:monthly:1`);
    expect(buttons[1]?.callback_data).toBe(`${BILLING_ACTION.goPrefix}r:monthly:0`);
    // Кликабельная ссылка на оферту — кнопкой, она ведёт на OFFER_URL.
    expect(buttons[2]?.url).toBe(OFFER_URL);
  });

  it('экран называет дату первого списания — ту, в которую спишет проход', async () => {
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}r:monthly`));

    /**
     * Ожидание считается **не той же функцией**, что в коде, а из двух
     * её составляющих порознь: конец первого периода и отступ списания.
     * Первый вариант этого стража брал `firstRenewalChargeAt` — и остался
     * зелёным, когда из неё убрали отступ: обе стороны сломались
     * одинаково. Страж, который не отличает починенное от сломанного,
     * хуже отсутствующего.
     */
    const periodEnd = periodEndAfter(new Date(), 'monthly');
    const charge = untilText(new Date(periodEnd.getTime() - RENEWAL_LEAD_MS));

    const firstChargeLabel = 'первое автосписание — ';
    const text = textOf(sent(calls)[0]);

    expect(text).toContain(`${firstChargeLabel}${charge}`);
    // И это именно день списания, а не конец периода.
    expect(text).not.toContain(`${firstChargeLabel}${untilText(periodEnd)}`);
  });

  it('у платящего первое списание считается от конца оплаченного, а не от сегодня', async () => {
    /**
     * Оферта п. 7.3.5: новый период идёт от конца предыдущего — оплаченные
     * дни не теряются. Значит и дата на экране обязана считаться от конца
     * нынешнего периода; «сегодня плюс месяц» назвало бы списание на три
     * недели раньше настоящего.
     */
    const until = new Date(Date.now() + 20 * 24 * 3_600_000);
    await payingPerson({ autoRenew: false, until, ref: 'платящий' });

    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}r:monthly`));

    const fromPeriodEnd = new Date(periodEndAfter(until, 'monthly').getTime() - RENEWAL_LEAD_MS);
    const fromToday = new Date(periodEndAfter(new Date(), 'monthly').getTime() - RENEWAL_LEAD_MS);

    // Проверяем дату именно после подписи: «1 ноября» входит в «21 ноября».
    const firstChargeLabel = 'первое автосписание — ';
    const text = textOf(sent(calls)[0]);

    expect(text).toContain(`${firstChargeLabel}${untilText(fromPeriodEnd)}`);
    expect(text).not.toContain(`${firstChargeLabel}${untilText(fromToday)}`);
  });

  it('переключатель правит тот же экран: отметка ставится и снимается', async () => {
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}r:monthly`));
    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.consentPrefix}r:monthly:1`));

    // Нового сообщения нет — правится прежнее.
    expect(sent(calls)).toHaveLength(1);

    const on = edited(calls)[0];

    expect(textOf(on)).toContain(defaultTexts.billing.consentOn);
    expect(buttonsOf(on)[0]?.text).toBe(defaultTexts.billing.buttonConsentOn);
    // Кнопка оплаты теперь несёт согласие, кнопка отметки — снятие.
    expect(buttonsOf(on)[1]?.callback_data).toBe(`${BILLING_ACTION.goPrefix}r:monthly:1`);
    expect(buttonsOf(on)[0]?.callback_data).toBe(`${BILLING_ACTION.consentPrefix}r:monthly:0`);

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.consentPrefix}r:monthly:0`));

    const off = edited(calls)[1];

    expect(textOf(off)).toContain(defaultTexts.billing.consentOff);
    expect(buttonsOf(off)[1]?.callback_data).toBe(`${BILLING_ACTION.goPrefix}r:monthly:0`);
  });

  it('с отметкой счёт просит автопродление, без отметки — разовый', async () => {
    const provider = fakeProvider({ name: 'robokassa:smz', autoRenews: true });
    const { bot } = createTestBot({ 'robokassa:smz': provider });
    await bot.init();

    await buyMonthly(bot, 'r', 'with');
    await buyMonthly(bot, 'r', 'without');

    const asked = provider.checkouts as { renewable?: boolean }[];

    expect(asked[0]?.renewable, 'согласие не дошло до провайдера').toBe(true);
    expect(asked[1]?.renewable, 'без отметки платёж обязан быть разовым').toBe(false);
  });

  it('согласие записывается с тем, что человек видел, и привязывается к счёту', async () => {
    /**
     * Оферта п. 7.2.2 и требование Робокассы «сохраняйте историю
     * согласий»: дата, тариф, сумма, валюта и рельс, периодичность,
     * редакция оферты (правка заказчицы 14.09.2026, п. 2.3: один состав
     * во всех документах) — и счёт, в который согласие вылилось.
     */
    const { bot } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await buyMonthly(bot, 'r', 'with');

    const consents = await testDb().select().from(billingConsents);
    const [invoice] = await testDb().select().from(billingInvoices);

    expect(consents).toHaveLength(1);
    expect(consents[0]).toMatchObject({
      userId,
      rail: 'robokassa:smz',
      plan: 'monthly',
      amountMinor: 39_900,
      // Валюта — как её пишет цена тарифа, а не как удобно тесту.
      currency: 'RUB',
      offerUrl: OFFER_URL,
      // Периодичность — записью, а не выводом из тарифа: строка должна
      // читаться сама по себе (ISO 8601: раз в месяц).
      period: 'P1M',
      offerEdition: OFFER_EDITION,
    });
    expect(consents[0]?.invoiceId, 'согласие не привязано к счёту').toBe(invoice?.id);
  });

  it('без отметки согласие не пишется', async () => {
    const { bot } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await buyMonthly(bot, 'r', 'without');

    expect(await testDb().select().from(billingConsents)).toHaveLength(0);
    expect(await testDb().select().from(billingInvoices)).toHaveLength(1);
  });

  it('провайдер отказал — согласие остаётся, но без счёта', async () => {
    // Согласие дано до счёта; отказ провайдера его не отменяет.
    const broken: PaymentProvider = {
      name: 'robokassa:smz',
      canRenew: () => true,
      createCheckout: () => Promise.reject(new Error('Робокасса молчит')),
      readEvent: () => Promise.resolve(undefined),
      stopRenewal: () => Promise.resolve(),
      statusOf: () => Promise.resolve(undefined),
    };
    const { bot } = createTestBot({ 'robokassa:smz': broken });
    await bot.init();

    await buyMonthly(bot, 'r', 'with');

    const consents = await testDb().select().from(billingConsents);

    expect(consents).toHaveLength(1);
    expect(consents[0]?.invoiceId).toBeNull();
  });

  it('без отметки человеку сказано, что платёж разовый', async () => {
    /**
     * Провайдер-заглушка отвечает «продлевается» на всё подряд — как и
     * настоящий, которому не сказали «не проси». Оговорка обязана идти от
     * решения человека, а не от того, что рельс умеет.
     */
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: false }),
    });
    await bot.init();

    await buyMonthly(bot, 'r', 'without');

    expect(textOf(sent(calls)[1])).toContain(defaultTexts.billing.oneTimeNote);
    expect(textOf(sent(calls)[1])).not.toContain(defaultTexts.billing.renewNote);
  });

  it('звёзды идут тем же путём', async () => {
    const provider = fakeProvider({ name: 'telegram:stars', autoRenews: true });
    const { bot, calls } = createTestBot({ 'telegram:stars': provider });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}s:monthly`));

    expect(textOf(sent(calls)[0])).toContain(defaultTexts.billing.consentOff);
    expect(textOf(sent(calls)[0])).toContain('250 ⭐');
    // У звёзд карты нет — оговорка про иностранные карты не к месту.
    expect(textOf(sent(calls)[0])).not.toContain(defaultTexts.billing.foreignCardNote);

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.goPrefix}s:monthly:0`));

    expect((provider.checkouts as { renewable?: boolean }[])[0]?.renewable).toBe(false);
  });

  it('год продлевается так же: согласие, дата через год, запись P1Y', async () => {
    await putSetting(testDb(), { name: 'priceYearlyRub', value: '349000' });
    const provider = fakeProvider({ name: 'robokassa:smz', autoRenews: true });
    const { bot, calls } = createTestBot({ 'robokassa:smz': provider });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}r:yearly`));

    const text = textOf(sent(calls)[0]);
    const charge = new Date(periodEndAfter(new Date(), 'yearly').getTime() - RENEWAL_LEAD_MS);

    expect(provider.checkouts, 'счёт выставлен до согласия').toHaveLength(0);
    expect(text).toContain('Подписка на год — 3490 ₽');
    expect(text).toContain('раз в год');
    expect(text).toContain(`первое автосписание — ${untilText(charge)}`);

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.consentPrefix}r:yearly:1`));
    expect(buttonsOf(edited(calls)[0])[1]?.callback_data).toBe(
      `${BILLING_ACTION.goPrefix}r:yearly:1`,
    );

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.goPrefix}r:yearly:1`));

    expect((provider.checkouts as { renewable?: boolean; plan: string }[])[0]).toMatchObject({
      plan: 'yearly',
      renewable: true,
    });
    const [consent] = await testDb().select().from(billingConsents);
    expect(consent).toMatchObject({ plan: 'yearly', amountMinor: 349_000, period: 'P1Y' });
  });

  it('рельс не умеет продлевать — месяц сразу разовый, согласия не просим', async () => {
    const provider = fakeProvider({ name: 'robokassa:smz', autoRenews: false });
    const { bot, calls } = createTestBot({ 'robokassa:smz': provider });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}r:monthly`));
    // Старые кнопки: согласие на списания, которых не будет.
    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.goPrefix}r:1`));
    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.consentPrefix}r:1`));

    expect(edited(calls)).toHaveLength(0);

    expect(textOf(sent(calls)[0])).toContain(defaultTexts.billing.oneTimeNote);
    expect(textOf(sent(calls)[0])).not.toContain(defaultTexts.billing.consentOff);
    expect((provider.checkouts as { renewable?: boolean }[]).map((c) => c.renewable)).toEqual([
      false,
      false,
      false,
    ]);
    expect(await testDb().select().from(billingConsents)).toHaveLength(0);
  });

  it('кнопка старого вида, без тарифа, — это месяц', async () => {
    const provider = fakeProvider({ name: 'robokassa:smz', autoRenews: true });
    const { bot } = createTestBot({ 'robokassa:smz': provider });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.goPrefix}r:1`));

    expect((provider.checkouts as object[])[0]).toMatchObject({ plan: 'monthly', renewable: true });
  });

  it('годовой тариф согласия не спрашивает: рельс его не продлевает', async () => {
    await putSetting(testDb(), { name: 'priceYearlyRub', value: '299900' });
    const provider = fakeProvider({ name: 'robokassa:smz', autoRenews: false });
    const { bot, calls } = createTestBot({ 'robokassa:smz': provider });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}r:yearly`));

    expect(provider.checkouts).toHaveLength(1);
    expect(textOf(sent(calls)[0])).not.toContain(defaultTexts.billing.consentOff);
    expect(textOf(sent(calls)[0])).toContain(defaultTexts.billing.oneTimeNote);
  });

  it('кнопка согласия выключенного рельса не молчит', async () => {
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.consentPrefix}s:monthly:1`));
    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.goPrefix}s:monthly:1`));

    expect(sent(calls).map(textOf)).toEqual([
      defaultTexts.billing.checkoutFailed,
      defaultTexts.billing.checkoutFailed,
    ]);
  });
});

describe('отмена продления — §14 «в один тап»', () => {
  beforeEach(async () => {
    await putSetting(testDb(), { name: 'priceMonthlyRub', value: '39900' });

    await payingPerson({
      autoRenew: true,
      until: new Date('2036-10-07T10:00:00.000Z'),
      ref: 'отменяемый',
      subscriptionRef: 'способ-оплаты-1',
    });
  });

  it('один тап отключает продление и оставляет доступ до конца периода', async () => {
    let stopped = false;

    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({
        name: 'robokassa:smz',
        autoRenews: true,
        onStop: () => {
          stopped = true;
        },
      }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.cancel));

    expect(stopped).toBe(true);

    const subscription = await subscriptionOf(testDb(), { userId, provider: 'robokassa:smz' });

    expect(subscription?.autoRenew).toBe(false);
    // Срок не тронут: §14 велит сохранить оплаченное.
    expect(subscription?.currentPeriodEnd.toISOString()).toBe('2036-10-07T10:00:00.000Z');

    expect(textOf(sent(calls)[0])).toBe(defaultTexts.billing.renewalStopped('7 октября 2036 г.'));
  });

  it('молчащий провайдер НЕ даёт отменить у себя', async () => {
    /**
     * **Порядок здесь и есть проверка.** Отмени мы сначала у себя —
     * человек увидел бы «продление отключено» при живом автосписании, и
     * деньги ушли бы через месяц. Провайдер не смог — не отменяем и мы,
     * и говорим об этом, а не молчим.
     */
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({
        name: 'robokassa:smz',
        autoRenews: true,
        stopFails: true,
      }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.cancel));

    expect((await subscriptionOf(testDb(), { userId, provider: 'robokassa:smz' }))?.autoRenew).toBe(
      true,
    );

    expect(textOf(sent(calls)[0])).toBe(defaultTexts.billing.checkoutFailed);
  });

  it('отменять нечего — это не ошибка', async () => {
    await testDb().delete(billingSubscriptions);

    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.cancel));

    expect(textOf(sent(calls)[0])).toBe(defaultTexts.billing.nothingToCancel);
  });
});

describe('оплата звёздами приходит апдейтом', () => {
  const stars = () => createStarsProvider({ api: { createInvoiceLink: () => '' } as never });

  async function starsInvoice(ref: string): Promise<void> {
    await createInvoice(testDb(), {
      provider: 'telegram:stars',
      userId,
      plan: 'monthly',
      kind: 'initial',
      amountMinor: 150,
      currency: 'XTR',
      ref,
      autoRenew: true,
    });
  }

  function paymentUpdate(params: { readonly ref: string; readonly charge: string }): Update {
    seq += 1;

    return {
      update_id: 749_000 + seq,
      message: {
        message_id: seq,
        date: 0,
        chat: { id: TG_ID, type: 'private', first_name: 'Нина' },
        from: { id: TG_ID, is_bot: false, first_name: 'Нина' },
        successful_payment: {
          currency: 'XTR',
          total_amount: 150,
          invoice_payload: params.ref,
          telegram_payment_charge_id: params.charge,
          provider_payment_charge_id: params.charge,
          is_recurring: true,
          is_first_recurring: true,
        },
      },
    } as unknown as Update;
  }

  it('оплата при выключенном рельсе не исчезает: период выдан и след остался', async () => {
    /**
     * **Самый дорогой молчаливый отказ в продукте, найденный ревизией.**
     *
     * Рельс звёзд выключается переменной окружения — и выключить его
     * можно **после** того, как подписки уже созданы. Telegram при этом
     * продолжает списывать 150 звёзд каждый месяц и присылать нам
     * служебное сообщение. Прежде обработчик выходил первой же строкой
     * (`if (provider === undefined) return`): деньги списаны, периода
     * нет, счёт остался `created`, события нет, в журнале тишина,
     * человеку не сказано ничего. Узнать об этом можно было только от
     * него самого.
     *
     * Разбор для этого не нужен ключами, поэтому он и вынесен из
     * провайдера: человек получает то, за что заплатил.
     */
    await starsInvoice('звёздный-выключенный');

    const said: string[] = [];
    const { bot, calls } = createTestBot({});
    await bot.init();

    await bot.handleUpdate(
      paymentUpdate({ ref: 'звёздный-выключенный', charge: 'charge-выключенный' }),
    );

    said.push(
      ...calls
        .filter((call) => call.method === 'sendMessage')
        .map((call) => String(call.payload['text'])),
    );

    // Период выдан: подписка есть и живая.
    const live = await subscriptionOf(testDb(), { userId, provider: 'telegram:stars' });

    expect(live?.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now());

    // Счёт помечен оплаченным, а не оставлен «created».
    const paid = await invoiceByRef(testDb(), {
      provider: 'telegram:stars',
      ref: 'звёздный-выключенный',
    });

    expect(paid?.status).toBe('paid');

    // И человеку сказано, а не промолчано.
    expect(said.join('\n')).not.toBe('');
  });

  /** Месяц в звёздах оплачен, затем куплен год разовым платежом. */
  async function yearOverMonth(api: object): Promise<void> {
    await starsInvoice('месяц');
    await createInvoice(testDb(), {
      provider: 'telegram:stars',
      userId,
      plan: 'yearly',
      kind: 'initial',
      amountMinor: 1_699,
      currency: 'XTR',
      ref: 'год',
      autoRenew: false,
    });
    const { bot } = createTestBot({
      'telegram:stars': createStarsProvider({ api: api as never }),
    });
    await bot.init();
    await bot.handleUpdate(paymentUpdate({ ref: 'месяц', charge: 'charge-месяц' }));

    const year = paymentUpdate({ ref: 'год', charge: 'charge-год' }) as unknown as {
      message: { successful_payment: Record<string, unknown> };
    };
    year.message.successful_payment = {
      currency: 'XTR',
      total_amount: 1_699,
      invoice_payload: 'год',
      telegram_payment_charge_id: 'charge-год',
    };
    await bot.handleUpdate(year as never);

    // Списание, ушедшее до отмены: Telegram называет срок своего месяца.
    const late = paymentUpdate({ ref: 'месяц', charge: 'charge-поздний' }) as unknown as {
      message: { successful_payment: Record<string, unknown> };
    };
    delete late.message.successful_payment['is_first_recurring'];
    late.message.successful_payment['subscription_expiration_date'] =
      Math.floor(Date.now() / 1000) + 60 * 24 * 3_600;
    await bot.handleUpdate(late as never);
  }

  it('год поверх месяца: месячная подписка отменяется в Telegram, год не обрезается', async () => {
    const stopped: unknown[][] = [];
    await yearOverMonth({
      editUserStarSubscription: (...args: unknown[]) => {
        stopped.push(args);
        return Promise.resolve(true);
      },
    });

    expect(stopped).toEqual([[TG_ID, 'charge-месяц', true]]);

    const live = await subscriptionOf(testDb(), { userId, provider: 'telegram:stars' });
    expect(live?.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now() + 390 * 24 * 3_600_000);
  });

  it('Telegram не отменил прежнюю подписку — продление у нас не прячется', async () => {
    await yearOverMonth({
      editUserStarSubscription: () => Promise.reject(new Error('Telegram молчит')),
    });

    const live = await subscriptionOf(testDb(), { userId, provider: 'telegram:stars' });
    expect(live?.autoRenew).toBe(true);
    // Ключ отмены — прежней подписки: с номером годового платежа Telegram
    // отменять нечего.
    expect(live?.subscriptionRef).toBe('charge-месяц');
  });

  async function liveStars(autoRenew: boolean): Promise<void> {
    await testDb()
      .insert(billingSubscriptions)
      .values({
        provider: 'telegram:stars',
        userId,
        plan: 'monthly',
        autoRenew,
        currentPeriodEnd: new Date(Date.now() + 20 * 24 * 3_600_000),
        subscriptionRef: 'charge-живой',
      });
  }

  async function preCheckout(from: number): Promise<ApiCall | undefined> {
    const { bot, calls } = createTestBot({ 'telegram:stars': stars() });
    await bot.init();
    seq += 1;
    await bot.handleUpdate({
      update_id: 750_000 + seq,
      pre_checkout_query: {
        id: '9',
        from: { id: from, is_bot: false, first_name: 'Нина' },
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: 'счёт',
      },
    });
    return calls.find((call) => call.method === 'answerPreCheckoutQuery');
  }

  it('пересланный счёт чужой человек не оплатит', async () => {
    await starsInvoice('счёт');
    await upsertUser(testDb(), { tgId: TG_ID + 1, firstName: 'Чужая' });

    const answer = await preCheckout(TG_ID + 1);

    expect(answer?.payload['ok']).toBe(false);
    expect(answer?.payload['error_message']).toBe(defaultTexts.billing.invoiceOutdated);
  });

  it.each([true, false])(
    'старый счёт на подписку при живой подписке отклоняется (продлевается: %s)',
    async (autoRenew) => {
      await starsInvoice('счёт');
      await liveStars(autoRenew);

      expect((await preCheckout(TG_ID))?.payload['ok']).toBe(false);
    },
  );

  it('подписка продлевается — вторую не продаём, а предлагаем отключить', async () => {
    await putSetting(testDb(), { name: 'priceYearlyStars', value: '1699' });
    await liveStars(true);
    const provider = stars();
    const { bot, calls } = createTestBot({ 'telegram:stars': provider });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}s:yearly`));

    expect(textOf(sent(calls)[0])).toBe(defaultTexts.billing.starsAlreadyRenew);
    expect(buttonsOf(sent(calls)[0])[0]?.callback_data).toBe(BILLING_ACTION.cancel);
  });

  it('продление не прошло — заплатить снова можно', async () => {
    await starsInvoice('счёт');
    await liveStars(true);
    await testDb().update(billingSubscriptions).set({ status: 'past_due' });
    await testDb().update(billingInvoices).set({ autoRenew: false });

    expect((await preCheckout(TG_ID))?.payload['ok']).toBe(true);
  });

  it('срок оплачен, продление отключено — месяц продаётся разовым', async () => {
    await putSetting(testDb(), { name: 'priceMonthlyStars', value: '229' });
    await liveStars(false);
    const links: unknown[][] = [];
    const { bot, calls } = createTestBot({
      'telegram:stars': createStarsProvider({
        api: {
          createInvoiceLink: (...args: unknown[]) => {
            links.push(args);
            return Promise.resolve('https://t.me/$счёт');
          },
        } as never,
      }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.buyPrefix}s:monthly`));

    expect(textOf(sent(calls)[0])).toContain(defaultTexts.billing.oneTimeNote);
    expect(links[0]?.at(-1)).toEqual({});
  });

  it('возврат за прежний месяц не обрывает купленный позже год', async () => {
    await yearOverMonth({ editUserStarSubscription: () => Promise.resolve(true) });
    const before = await subscriptionOf(testDb(), { userId, provider: 'telegram:stars' });

    await applyPaymentEvent(testDb(), {
      provider: 'telegram:stars',
      event: {
        kind: 'refunded',
        externalId: 'charge-месяц:возврат',
        ref: 'месяц',
        amount: 150,
        currency: 'XTR',
      },
    });

    const after = await subscriptionOf(testDb(), { userId, provider: 'telegram:stars' });
    // Вычтен только возвращённый месяц, год цел.
    const cut =
      (before?.currentPeriodEnd.getTime() ?? 0) - (after?.currentPeriodEnd.getTime() ?? 0);
    expect(cut).toBeGreaterThan(27 * 24 * 3_600_000);
    expect(cut).toBeLessThan(32 * 24 * 3_600_000);
  });

  it('подтверждение платежа отвечает Telegram — иначе платежа не будет', async () => {
    /**
     * На `pre_checkout_query` надо ответить за десять секунд. Не ответили
     * — платёж не состоится вовсе, и человек увидит отказ без слов.
     */
    await starsInvoice('звёздный-1');

    const { bot, calls } = createTestBot({ 'telegram:stars': stars() });
    await bot.init();

    seq += 1;

    await bot.handleUpdate({
      update_id: 750_000 + seq,
      pre_checkout_query: {
        id: '1',
        from: { id: TG_ID, is_bot: false, first_name: 'Нина' },
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: 'звёздный-1',
      },
    });

    const answer = calls.find((call) => call.method === 'answerPreCheckoutQuery');

    expect(answer?.payload['ok']).toBe(true);
  });

  it('платёж по метке, которой нет в счетах, не подтверждается', async () => {
    /**
     * Метка случайна и неугадываема, но счёт по ней мог и не завестись —
     * например если ссылку сохранили, а данные удалили. Пропустить такой
     * платёж значило бы взять деньги, которые не к чему привязать.
     */
    const { bot, calls } = createTestBot({ 'telegram:stars': stars() });
    await bot.init();

    seq += 1;

    await bot.handleUpdate({
      update_id: 750_000 + seq,
      pre_checkout_query: {
        id: '2',
        from: { id: TG_ID, is_bot: false, first_name: 'Нина' },
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: 'ничей',
      },
    });

    const answer = calls.find((call) => call.method === 'answerPreCheckoutQuery');

    expect(answer?.payload['ok']).toBe(false);
  });

  it('уже оплаченный счёт второй раз не подтверждается: ссылка одноразовая', async () => {
    /**
     * Оферта: «одну ссылку можно оплатить один раз» — и код приводится к
     * оферте (правка заказчицы 14.09.2026, п. 2.5). Старое сообщение со
     * счётом остаётся в чате, кнопка на нём живая; второе нажатие
     * раньше принимало деньги, а разбирать их приходилось руками.
     */
    await starsInvoice('звёздный-повтор');
    const { bot, calls } = createTestBot({ 'telegram:stars': stars() });
    await bot.init();
    await bot.handleUpdate(paymentUpdate({ ref: 'звёздный-повтор', charge: 'charge-повтор' }));

    seq += 1;
    await bot.handleUpdate({
      update_id: 750_000 + seq,
      pre_checkout_query: {
        id: '3',
        from: { id: TG_ID, is_bot: false, first_name: 'Нина' },
        currency: 'XTR',
        total_amount: 150,
        invoice_payload: 'звёздный-повтор',
      },
    });

    const answer = calls.find((call) => call.method === 'answerPreCheckoutQuery');

    expect(answer?.payload['ok']).toBe(false);
    expect(answer?.payload['error_message']).toBe(defaultTexts.billing.invoiceAlreadyPaid);
  });

  it('успешная оплата продлевает подписку и человек об этом узнаёт', async () => {
    await starsInvoice('звёздный-2');

    const { bot, calls } = createTestBot({ 'telegram:stars': stars() });
    await bot.init();

    await bot.handleUpdate(paymentUpdate({ ref: 'звёздный-2', charge: 'charge-1' }));

    const subscription = await subscriptionOf(testDb(), { userId, provider: 'telegram:stars' });

    expect(subscription?.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now());
    // Ключ отмены — идентификатор первого платежа, так требует Telegram.
    expect(subscription?.subscriptionRef).toBe('charge-1');

    expect(textOf(sent(calls)[0])).toContain('Оплата прошла');
  });

  it('повторный апдейт не продлевает второй раз и не пишет второй раз', async () => {
    /**
     * Telegram повторяет апдейты при обрыве связи. Идемпотентность
     * держит уникальный ключ в базе, а человек не должен получить два
     * «спасибо» за один платёж.
     */
    await starsInvoice('звёздный-3');

    const { bot, calls } = createTestBot({ 'telegram:stars': stars() });
    await bot.init();

    const update = paymentUpdate({ ref: 'звёздный-3', charge: 'charge-2' });

    await bot.handleUpdate(update);
    await bot.handleUpdate({ ...update, update_id: 999_999 });

    expect(sent(calls)).toHaveLength(1);
    expect(await testDb().select().from(billingEvents)).toHaveLength(1);
  });

  it('звёзд пришло меньше, чем в счёте — доступа нет', async () => {
    /**
     * Через Telegram это почти невозможно: сумму называем мы. Но «почти»
     * здесь не аргумент — проверка стоит один разбор, а её отсутствие
     * однажды стоит месяца за одну звезду. Человеку отвечаем тем же,
     * чем при неудаче оплаты: разбирать будем руками.
     */
    await starsInvoice('звёздный-мало');

    const { bot, calls } = createTestBot({ 'telegram:stars': stars() });
    await bot.init();

    seq += 1;

    await bot.handleUpdate({
      update_id: 752_000 + seq,
      message: {
        message_id: seq,
        date: 0,
        chat: { id: TG_ID, type: 'private', first_name: 'Нина' },
        from: { id: TG_ID, is_bot: false, first_name: 'Нина' },
        successful_payment: {
          currency: 'XTR',
          total_amount: 1,
          invoice_payload: 'звёздный-мало',
          telegram_payment_charge_id: 'charge-мало',
          provider_payment_charge_id: 'charge-мало',
        },
      },
    } as unknown as Update);

    expect(await subscriptionOf(testDb(), { userId, provider: 'telegram:stars' })).toBeUndefined();
    expect(textOf(sent(calls)[0])).toBe(defaultTexts.billing.checkoutFailed);
  });

  it('отписка через Telegram снимает автопродление у нас', async () => {
    /**
     * Единственный способ узнать об отмене средствами Telegram —
     * отдельный апдейт `subscription`. Без него мы продолжали бы
     * показывать человеку «продлевается сама».
     */
    await starsInvoice('звёздный-4');

    const { bot } = createTestBot({ 'telegram:stars': stars() });
    await bot.init();

    await bot.handleUpdate(paymentUpdate({ ref: 'звёздный-4', charge: 'charge-3' }));

    seq += 1;

    await bot.handleUpdate({
      update_id: 751_000 + seq,
      subscription: {
        user: { id: TG_ID, is_bot: false, first_name: 'Нина' },
        invoice_payload: 'звёздный-4',
        state: 'canceled',
      },
    } as unknown as Update);

    const subscription = await subscriptionOf(testDb(), { userId, provider: 'telegram:stars' });

    expect(subscription?.autoRenew).toBe(false);
    // Доступ остаётся: человек заплатил за период.
    expect(subscription?.currentPeriodEnd.getTime()).toBeGreaterThan(Date.now());
  });
});

describe('промокод (§14, задача 4.4)', () => {
  beforeEach(async () => {
    await putSetting(testDb(), { name: 'priceMonthlyRub', value: '39900' });
    await putSetting(testDb(), { name: 'priceMonthlyStars', value: '150' });

    await savePromo(testDb(), {
      code: 'BLOGGER7',
      plan: 'monthly',
      priceRubMinor: 9_900,
      priceStars: 40,
    });
  });

  it('кнопка промокода есть у того, кто ещё не платил', async () => {
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.open));

    expect(buttonsOf(sent(calls)[0]).map((one) => one.text)).toContain(
      defaultTexts.billing.buttonPromo,
    );
  });

  it('у платившего кнопки промокода нет — скидка на первый период', async () => {
    /**
     * Кнопка обещала бы то, чего не будет, и человек получил бы отказ
     * уже после ввода кода.
     */
    const old = await createInvoice(testDb(), {
      provider: 'robokassa:smz',
      userId,
      plan: 'monthly',
      kind: 'initial',
      amountMinor: 39_900,
      currency: 'RUB',
      ref: 'старый',
    });

    await markInvoicePaid(testDb(), { id: old.id, now: new Date() });

    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.open));

    expect(buttonsOf(sent(calls)[0]).map((one) => one.text)).not.toContain(
      defaultTexts.billing.buttonPromo,
    );
  });

  it('нажатие ставит ожидание ответа словами, а не команду', async () => {
    /**
     * Ответом словами, а не командой: команда идёт мимо гейта доступа и
     * мимо потолка частоты, то есть даёт бесплатный неограниченный
     * перебор кодов, а публикация в списке команд объявляет о скидках
     * всем.
     */
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(BILLING_ACTION.promo));

    expect(textOf(sent(calls)[0])).toBe(defaultTexts.billing.promoAsk);
    expect((await awaitingOf(testDb(), userId)).awaiting?.kind).toBe('promo');
  });

  it('годный код перерисовывает кнопки со скидкой', async () => {
    /**
     * Кнопки, а не счёт: код может подойти к обоим рельсам, и выбор
     * рельса остаётся за человеком — плюс между вводом и нажатием он
     * ещё может передумать.
     */
    const consume = createPromoConsumer({
      db: testDb(),
      offerUrl: OFFER_URL,
      settings,
      logger,
      providers: {
        'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
        'telegram:stars': fakeProvider({ name: 'telegram:stars', autoRenews: true }),
      },
    });

    const said: { text: string; markup?: unknown }[] = [];

    const handled = await consume(fakeCtx(said), userId, ' blogger7 ');

    expect(handled).toBe(true);
    expect(said[0]?.text).toContain('Код подошёл');

    const buttons = keyboardIn(said[0]?.markup);

    expect(buttons.map((one) => one.text)).toEqual([
      `Месяц по коду — 99 ₽ · ${defaultTexts.billing.payByCard}`,
      `Месяц по коду — 40 ⭐ · ${defaultTexts.billing.payByStars}`,
    ]);

    // Код едет в кнопке уже приведённым к единому виду.
    expect(buttons[0]?.callback_data).toBe(`${BILLING_ACTION.promoBuyPrefix}r:monthly:BLOGGER7`);
  });

  it('непохожее на код не съедается: мысль уходит в разбор', async () => {
    /**
     * Человек мог вместо кода сказать мысль. Ровно тот дефект, что уже
     * был: «ответ съедал мысль».
     */
    const consume = createPromoConsumer({
      db: testDb(),
      offerUrl: OFFER_URL,
      settings,
      logger,
      providers: { 'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }) },
    });

    const said: { text: string; markup?: unknown }[] = [];

    const handled = await consume(fakeCtx(said), userId, 'надо записать сына к врачу в четверг');

    expect(handled).toBe(false);
    expect(said.map((one) => one.text)).toEqual([defaultTexts.billing.promoUnknown]);
  });

  it('покупка по коду проверяет код заново', async () => {
    /**
     * Между вводом и нажатием код может кончиться или быть выключен, а
     * строка кнопки подделывается тривиально. Решает проверка, а не
     * кнопка — потому код и может ехать в `callback_data`.
     */
    await setPromoEnabled(testDb(), { code: 'BLOGGER7', enabled: false });

    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.promoBuyPrefix}r:monthly:BLOGGER7`));

    expect(textOf(sent(calls)[0])).toBe(defaultTexts.billing.promoExpired);
    expect(await testDb().select().from(billingInvoices)).toHaveLength(0);
  });

  it('годный код выставляет счёт на цену по коду и без продления', async () => {
    const { bot, calls } = createTestBot({
      'robokassa:smz': fakeProvider({ name: 'robokassa:smz', autoRenews: true }),
    });
    await bot.init();

    await bot.handleUpdate(callbackUpdate(`${BILLING_ACTION.promoBuyPrefix}r:monthly:BLOGGER7`));

    const [invoice] = await testDb().select().from(billingInvoices);

    expect(invoice?.amountMinor).toBe(9_900);
    expect(invoice?.amountFullMinor).toBe(39_900);
    expect(invoice?.promoCode).toBe('BLOGGER7');
    // Промо-счёт разовый: иначе у звёзд скидка стала бы пожизненной.
    expect(invoice?.autoRenew).toBe(false);

    // И человеку сказано, что платёж разовый.
    expect(textOf(sent(calls)[0])).toContain(defaultTexts.billing.oneTimeNote);
  });
});

describe('команды, которых требуют правила Telegram', () => {
  it('/paysupport отвечает', async () => {
    const { bot, calls } = createTestBot({});
    await bot.init();

    await bot.handleUpdate(commandUpdate('/paysupport'));

    expect(textOf(sent(calls)[0])).toBe(defaultTexts.billing.paySupport);
  });

  it('/terms и /support отвечают об условиях', async () => {
    const { bot, calls } = createTestBot({});
    await bot.init();

    await bot.handleUpdate(commandUpdate('/terms'));
    await bot.handleUpdate(commandUpdate('/support'));

    expect(sent(calls).map(textOf)).toEqual([
      defaultTexts.billing.terms,
      defaultTexts.billing.terms,
    ]);
  });

  it('/terms про удаление говорит одно и то же с документами: по просьбе или после 24 месяцев', () => {
    // Правка заказчицы 15.09.2026: «данные удаляются только по просьбе» —
    // старая формулировка; везде одна логика — вручную или автоматически
    // после срока неактивности (Политика, п. 11.2).
    expect(defaultTexts.billing.terms).not.toMatch(/только по/iu);
    expect(defaultTexts.billing.terms).toMatch(/24 месяц/u);
    expect(defaultTexts.billing.terms).toContain('/delete_my_data');
  });
});
