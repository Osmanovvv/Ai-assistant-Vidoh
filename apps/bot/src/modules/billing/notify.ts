import { eq } from 'drizzle-orm';
import type { Api } from 'grammy';
import type { Logger } from 'pino';

import { users } from '../../db/schema.js';
import type { Executor } from '../../infra/db.js';
import { isBlockedError } from '../users/blocked.js';
import { outputContextOf } from '../users/state.repo.js';
import { markBlocked } from '../users/users.repo.js';
import { textsFor } from '../../texts/index.js';
import type { TextProfile } from '../../texts/types.js';
import { priceText, untilText } from './checkout.service.js';
import { periodWord } from './tariffs.js';
import type { RenewalNotice } from './notice.service.js';
import type { PriceChangeNotice } from './price-change.service.js';

/**
 * Сказать человеку про его деньги (§14 ТЗ, задача 4.2).
 *
 * Отдельным модулем, потому что зовут его двое и с разных сторон:
 * уведомление Робокассы приходит в HTTP, а неудачное продление находит
 * суточный проход. Оба знают только наш `userId` — до чата отсюда ещё
 * один запрос, и делать его дважды в двух местах значило бы однажды
 * разойтись в том, что человек услышит.
 *
 * **Оплата звёздами сюда не идёт.** Она приходит апдейтом в тот же чат,
 * где человек нажал кнопку, и отвечать ей надо туда же — иначе
 * подтверждение уедет в другую ветку, а не под сам платёж.
 *
 * Отказ здесь никогда не поднимается наверх: и продлению, и ответу
 * Робокассе он безразличен. Молчаливое продление хуже громкого, но
 * несостоявшееся продление хуже обоих.
 */

export interface NotifierDeps {
  readonly api: Pick<Api, 'sendMessage'>;
  readonly db: Executor;
  readonly logger: Logger;
}

export interface PaymentNotifier {
  /** Оплата прошла: до какого числа теперь оплачено. */
  paid(params: { readonly userId: string; readonly paidUntil: Date }): Promise<void>;
  /** Продление не прошло: доступ пока есть, но кончится. */
  renewalFailed(params: { readonly userId: string; readonly paidUntil: Date }): Promise<void>;
  /** За несколько дней до автосписания: сумма, дата, кнопка отключить (п. 7.4.1). */
  renewalAhead(notice: RenewalNotice): Promise<void>;
  /** Новая цена для действующих подписок: прежняя, новая, дата (п. 7.8.2). */
  priceChange(notice: PriceChangeNotice): Promise<void>;
}

async function chatOf(db: Executor, userId: string): Promise<number | undefined> {
  const [row] = await db
    .select({ tgId: users.tgId, blockedAt: users.blockedAt })
    .from(users)
    .where(eq(users.id, userId))
    .limit(1);

  // Заблокировавшему бота не пишем: отправка всё равно отобьётся, а
  // счётчик отказов в мониторинге вырастет на пустом месте.
  return row?.blockedAt == null ? row?.tgId : undefined;
}

/**
 * Действие «открыть экран подписки» — строкой, а не импортом.
 *
 * Обработчики кнопок живут в `bot/handlers/billing.ts`, а этот модуль —
 * в `modules/billing`: импорт оттуда сюда развернул бы зависимость
 * наоборот (обработчики зависят от служб, не наоборот). Значение
 * сверяется проверкой, чтобы строка не разошлась с обработчиком.
 */
const BILLING_ACTION_OPEN = 'pay:open';
/** «Отключить продление» — то же действие, что на экране подписки. */
const BILLING_ACTION_STOP = 'pay:stop';

export function createPaymentNotifier(deps: NotifierDeps): PaymentNotifier {
  /** Отправка одной репликой: чат, профиль текста, отказ. */
  const say = async (
    userId: string,
    pick: (texts: TextProfile, until: string) => string,
    until: Date,
    /**
     * Показать кнопку оплаты (ревизия четвёртого этапа).
     *
     * План обещал «сообщение с кнопкой оплаты», а кнопки не было ни в
     * одном из двух путей: человек читал «продление не прошло» и должен
     * был сам вспомнить про `/menu`. Обещание либо исполняется, либо
     * снимается — здесь исполняется.
     */
    button: 'pay' | 'stop' | 'none' = 'none',
    /**
     * Сбой отправки — вызывающему, а не только в журнал.
     *
     * Для предупреждений о списании и о цене: их проходы отмечают «сказано»
     * по отсутствию ошибки, и проглоченный сбой значил бы списание без
     * предупреждения (оферта п. 7.4.1).
     */
    mustReach = false,
  ) => {
    const chatId = await chatOf(deps.db, userId);
    if (chatId === undefined) return;

    const context = await outputContextOf(deps.db, userId);
    const texts = textsFor(context.textProfile);

    // «Отключить продление» — под предупреждениями о списании и о новой
    // цене (оферта 7.4.1, 7.8.2): отказ должен быть в одно нажатие.
    const markup =
      button === 'none'
        ? {}
        : {
            reply_markup: {
              inline_keyboard: [
                [
                  button === 'pay'
                    ? { text: texts.billing.buttonPay, callback_data: BILLING_ACTION_OPEN }
                    : { text: texts.billing.buttonCancel, callback_data: BILLING_ACTION_STOP },
                ],
              ],
            },
          };

    try {
      await deps.api.sendMessage(chatId, pick(texts, untilText(until)), markup);
    } catch (error) {
      if (isBlockedError(error)) {
        deps.logger.info({ userId }, 'Оплативший заблокировал бота, помечаю');
        await markBlocked(deps.db, chatId);
        return;
      }

      deps.logger.error({ err: error, userId }, 'Не удалось сказать человеку про оплату');
      if (mustReach) throw error;
    }
  };

  return {
    async paid(params) {
      await say(params.userId, (texts, until) => texts.billing.paid(until), params.paidUntil);
    },

    async renewalFailed(params) {
      await say(
        params.userId,
        (texts, until) => texts.billing.renewalFailed(until),
        params.paidUntil,
        // С кнопкой оплаты — как обещает план: человеку надо заплатить,
        // а не искать, где это сделать.
        'pay',
      );
    },

    async renewalAhead(notice) {
      // Дата — день списания, не конец периода: обещание про списание.
      await say(
        notice.userId,
        (texts, chargeDay) =>
          texts.billing.renewalAhead(priceText(notice.price), chargeDay, periodWord(notice.plan)),
        notice.chargeAt,
        'stop',
        true,
      );
    },

    async priceChange(notice) {
      await say(
        notice.userId,
        (texts, fromDay) =>
          texts.billing.priceChange(
            priceText(notice.oldPrice),
            priceText(notice.newPrice),
            fromDay,
            periodWord(notice.plan),
          ),
        notice.effectiveAt,
        'stop',
        true,
      );
    },
  };
}
