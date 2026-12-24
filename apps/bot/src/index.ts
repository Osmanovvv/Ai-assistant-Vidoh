import { readdir } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

import type { Server } from 'node:http';

import type { Worker } from 'bullmq';
import type { Api } from 'grammy';

import { createBot, createQuietApi } from './bot/bot.js';
import { flushCassette } from './modules/ai/cassette/session.js';
import { publishCommands } from './bot/commands.js';
import { consumeAwaited } from './bot/handlers/awaiting.js';
import {
  incomingMiddleware,
  releaseHeldMessages,
  type IncomingDeps,
} from './bot/handlers/incoming.js';
import { registerMembershipHandlers } from './bot/handlers/membership.js';
import { registerServiceMessageHandlers } from './bot/handlers/service-messages.js';
import { adminConfigFrom } from './http/admin/index.js';
import { createEvalRunner } from './modules/admin/eval-run.js';
import {
  finishBroadcast,
  runningBroadcasts,
  settleStopRequests,
} from './modules/broadcast/broadcast.repo.js';
import { sendChunk, type BroadcastSender } from './modules/broadcast/broadcast.service.js';
import { hasAnyRun } from './eval/freshness.js';
import {
  createPromoConsumer,
  registerBillingHandlers,
  registerPaySupportCommands,
} from './bot/handlers/billing.js';
import { createBillingRouter } from './http/billing.js';
import { createRobokassaProvider } from './modules/billing/providers/robokassa.js';
import { createStarsProvider } from './modules/billing/providers/stars.js';
import { documentsRouter } from './http/documents.js';
import { startRenewalNotices } from './modules/billing/notice.service.js';
import { startRenewals } from './modules/billing/renewal.service.js';
import { createPaymentNotifier } from './modules/billing/notify.js';
import type { PaymentProvider } from './modules/billing/provider.js';
import type { Rail } from './modules/billing/tariffs.js';
import { registerCardHandlers, registerPendingEditGuard } from './bot/handlers/card.js';
import { registerChecklistHandlers } from './bot/handlers/checklist.js';
import { effectiveLimits, SettingsRegistry } from './modules/settings/settings.repo.js';
import { TextsRegistry } from './texts/registry.js';
import { runCloseBatchJob } from './modules/pipeline/close-job.js';
import { registerProjectHandlers } from './bot/handlers/project.js';
import { MENU_ACTION, registerMenuHandlers } from './bot/handlers/menu.js';
import { registerOnboardingHandlers } from './bot/handlers/onboarding.js';
import { registerPrivacyHandlers } from './bot/handlers/privacy.js';
import { startInactivityLoop } from './modules/privacy/inactivity.service.js';
import { registerQuestionHandlers } from './bot/handlers/question.js';
import { registerReminderHandlers } from './bot/handlers/reminder.js';
import { registerReviewHandlers } from './bot/handlers/review.js';
import { registerReturningHandlers } from './bot/handlers/returning.js';
import { registerSuggestHandlers } from './bot/handlers/suggest.js';
import { registerUndoHandlers } from './bot/handlers/undo.js';
import { registerStartHandlers } from './bot/handlers/start.js';
import { registerWebhook } from './bot/register-webhook.js';
import { createWebhookHandler } from './bot/webhook.js';
import { WEBHOOK_PATH, getEnv, productionWarnings } from './config/env.js';
import { closeDb, getDb, pingDb } from './infra/db.js';
import { RedisLock } from './infra/lock.js';
import { createLogger, withRequestId } from './infra/logger.js';
import { isOwnOutage } from './infra/errors.js';
import { redisAlertMemory } from './infra/alert-memory.js';
import { Monitor, formatAlert, type AlertSink } from './infra/monitoring.js';
import { startBalanceWatch } from './modules/cloud/balance-watch.js';
import { startMisunderstoodDigest } from './modules/misunderstood/digest.js';
import { misunderstoodList } from './modules/misunderstood/misunderstood.repo.js';
import {
  createBroadcastQueue,
  createBroadcastWorker,
  createQueue,
  createWorker,
  enqueueBroadcast,
  enqueueUserProcessing,
  rescheduleBatchClose,
  type BroadcastJob,
  type PipelineJob,
} from './infra/queue.js';
import { closeRedis, createRedis, getRedis, pingRedis } from './infra/redis.js';
import { redisDialogStore } from './modules/dialog/dialog.store.js';
import { AccessDeniedError } from './infra/failures.js';
import { createServer, runHealthChecks, type HealthCheck } from './http/server.js';
import { DEFAULT_LIMITS } from './modules/buffer/buffer.service.js';
import { warnAboutUnpricedModels } from './modules/metering/pricing.js';
import { createCardSender } from './modules/cards/cards.js';
import { createQuestionSender, createTelegramSender } from './modules/presenter/telegram-sender.js';
import { startScheduler } from './modules/scheduler/scheduler.service.js';
import { findByTgId, touchActivity } from './modules/users/users.repo.js';
import { processUserBatches } from './modules/pipeline/pipeline.service.js';
import { recoverAfterRestart } from './modules/pipeline/recovery.js';
import { startRecoverySweep } from './modules/pipeline/sweeper.js';
import { createDumpHandler } from './modules/pipeline/dump.handler.js';
import { createFailureReporter } from './modules/pipeline/failure-notice.js';
import { ceilingFromEnv, rublesOf } from './modules/metering/account-spend.js';
import { limitFromEnv } from './modules/metering/limits.js';
import { createSpendGuard } from './modules/metering/spend-guard.js';
import { downloadTelegramFile, sweepAudioLeftovers } from './modules/speech/audio.service.js';
import { createSpeechProvider } from './modules/speech/providers/factory.js';
import { PromptRegistry } from './modules/ai/prompts/registry.js';
import { ModelVersionWatch } from './modules/ai/providers/versions.js';
import { createLlmProvider } from './modules/ai/providers/factory.js';
import { createEmbeddingProvider } from './modules/embedder/providers/factory.js';
import { createTopicGateway } from './modules/topics/gateway.js';

/** Точка входа. */

const env = getEnv();
const logger = createLogger({
  level: env.LOG_LEVEL,
  pretty: env.NODE_ENV === 'development',
  ...(env.LOG_FILE === undefined ? {} : { file: env.LOG_FILE }),
});

const SHUTDOWN_TIMEOUT_MS = 15_000;

/**
 * Последний рубеж: отказ без приёмника не должен убивать бота.
 *
 * Node с пятнадцатой версии выходит на необработанном отказе промиса, и
 * ревизия первого этапа показала, чем это кончается: падение на **одном**
 * апдейте уносило процесс целиком, а вместе с ним — разбор всех, кто в
 * этот миг говорил. Прямую причину убрали (свой срок ответа у вебхука,
 * см. `bot/webhook.ts`), но остаются пущенные и не дождавшиеся вызовы:
 * их в обработчиках десятки, и забыть `catch` у одного — вопрос времени.
 *
 * **Здесь не глушат, а докладывают.** Строка в журнале и оповещение
 * §18: молча съеденный отказ был бы ровно тем молчаливым сбоем, за
 * который проект платит дороже всего. Но бот остаётся жив: для продукта,
 * чей худший исход — тишина в ответ на сказанное, это верный обмен.
 *
 * `uncaughtException` сюда не добавлен нарочно: после него состояние
 * процесса неизвестно, и продолжать работу опаснее, чем упасть и
 * подняться заново — контейнер поднимет сам.
 */
process.on('unhandledRejection', (reason) => {
  logger.error({ err: reason }, 'Отказ промиса без приёмника — бот продолжает работу');
});

/** Оповещения в Telegram, если задан чат; иначе только в лог (§18 ТЗ). */
function createAlertSink(api: Api, chatId: number | undefined): AlertSink {
  if (chatId === undefined) {
    logger.warn('MONITORING_CHAT_ID не задан: оповещения будут только в логе');
    return {
      deliver: (alert) => {
        logger.error({ alert }, 'Оповещение мониторинга');
        return Promise.resolve();
      },
    };
  }

  return {
    deliver: async (alert) => {
      logger.error({ alert }, 'Оповещение мониторинга');
      try {
        await api.sendMessage(chatId, formatAlert(alert));
      } catch (error) {
        // Недоступный чат мониторинга не должен ронять обработку.
        logger.error({ err: error }, 'Не удалось доставить оповещение');
      }
    },
  };
}

/**
 * Сколько ждать зависимости при подъёме. Разбор — у самой проверки ниже.
 */
const STARTUP_HEALTH_TIMEOUT_MS = 10_000;

async function main(): Promise<void> {
  if (env.NODE_ENV === 'production') {
    for (const warning of productionWarnings(env)) {
      logger.error({ warning }, 'Небоевая настройка в боевом окружении');
    }
  }

  const db = getDb();

  /**
   * Один список — и подъёму, и готовности `/health/ready`.
   *
   * Разойдись они, и готовность стерегла бы не то, что проверено при
   * старте: одно и то же считалось бы двумя способами.
   */
  const healthChecks: readonly HealthCheck[] = [
    { name: 'postgres', check: () => pingDb(db) },
    { name: 'redis', check: () => pingRedis(getRedis()) },
  ];

  /**
   * У стартовой проверки обязан быть срок (ревизия этапов 1–2).
   *
   * Прежде здесь стоял голый `Promise.all` без срока — и проверка была
   * бесполезна ровно тогда, когда нужна. Клиент ioredis настроен копить
   * команды до возвращения связи (`infra/redis.ts`), поэтому `ping` при
   * мёртвом Redis не возвращается **никогда**. Процесс висел молча, не
   * подняв даже `/health`; `restart: unless-stopped` перезапускает по
   * выходу, а не по нездоровью, — значит не перезапускал вовсе. А
   * выкладка, не дождавшись здоровья, печатала хвост журнала, в котором
   * про этот запуск ничего и не было.
   *
   * Десять секунд, а не две как у готовности: там на другом конце ждёт
   * обратившийся, здесь не ждёт никто. Порог больше собственного срока
   * подключения Postgres (пять секунд), иначе наш общий «не ответил»
   * затирал бы причину, которую драйвер назвал бы сам.
   */
  const health = await runHealthChecks(healthChecks, STARTUP_HEALTH_TIMEOUT_MS);

  if (!health.ok) {
    /**
     * Отчёт уходит наверх **полем**, а не склеенной строкой.
     *
     * По нему в журнале отбирается «упало на redis», и он переживает
     * выкладку: журнал пишется в файл, а не только в вывод контейнера.
     * Дальше сработает общий приёмник `main` — `logger.fatal` и выход,
     * после которого контейнер поднимут заново.
     */
    logger.fatal({ checks: health.checks }, 'Зависимости не ответили при подъёме');
    process.exit(1);
  }

  logger.info('Postgres и Redis отвечают');

  /**
   * Хвост разговора (решение Никиты 24.09.2026, план docs/26): один на
   * процесс — его пишут перехват ответов бота и конвейер, читает конвейер.
   * Пишется всегда; модели показывается только при `DIALOG_CONTEXT=on`.
   */
  const dialog = redisDialogStore(getRedis());

  // TELEGRAM_API_ROOT задаётся только сквозным тестом (2.23); в бою
  // конфигурация его запрещает.
  const bot = createBot(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT, dialog, logger });

  /**
   * Тихий канал — для служебного, что разговором не является: сводки
   * веток, оповещения мониторинга, рассылки. Защиты те же, перехвата нет
   * (проверка на бою выключенным 24.09.2026: правки сводок вставали в
   * хвост последними «репликами бота»).
   */
  const quietApi = createQuietApi(env.BOT_TOKEN, { apiRoot: env.TELEGRAM_API_ROOT });
  await bot.init();
  logger.info(
    {
      username: bot.botInfo.username,
      // Видно при подъёме, как видно модель маршрутизатора: включён ли разговор.
      dialogContext: env.DIALOG_CONTEXT,
      // §8 ТЗ целиком зависит от этого флага: если режим тем выключен
      // в @BotFather, бот работает в плоском режиме, и это видно в логе.
      hasTopicsEnabled: bot.botInfo.has_topics_enabled,
      allowsUsersToCreateTopics: bot.botInfo.allows_users_to_create_topics,
    },
    'Бот инициализирован',
  );

  // §16 ТЗ: выгрузка и удаление данных должны быть доступны, а не спрятаны
  // за командой, которую надо знать наизусть. Отказ не мешает работе:
  // меню — удобство, приём сообщений — суть.
  try {
    await publishCommands(bot.api);
    logger.info('Меню команд опубликовано');
  } catch (error) {
    logger.error({ err: error }, 'Не удалось опубликовать меню команд');
  }

  /**
   * Дребезг оповещений помнится в Redis (бой 25.09.2026): «баланс ниже
   * порога» приходил после каждой выкладки — память была в процессе.
   */
  const monitor = new Monitor({
    sink: createAlertSink(quietApi, env.MONITORING_CHAT_ID),
    memory: redisAlertMemory(getRedis()),
    warn: (why) => {
      logger.warn(why);
    },
  });

  const speech = createSpeechProvider(env);
  logger.info({ provider: speech.name }, 'Провайдер расшифровки выбран');

  /**
   * Подмести чужой голос, оставшийся от убитого процесса (§16).
   *
   * Удаление временной папки живёт в `finally` одного вызова, и при
   * принудительном выходе оно не исполняется: остановка ждёт задание
   * пятнадцать секунд, а расшифровка идёт минутами. Значит любая
   * выкладка во время разбора оставляет голос человека на диске, а
   * контейнер поднимается на прежнем слое — файл лежал бы до пересборки
   * образа. §16 запрещает хранить аудио дольше обработки, и обрыв тут не
   * оправдание: он штатен.
   *
   * Старт — единственный момент, когда точно можно подметать: своих
   * папок ещё нет.
   */
  void sweepAudioLeftovers().then(
    (swept) => {
      if (swept > 0) logger.warn({ папок: swept }, 'Убран чужой голос от прерванной расшифровки');
    },
    (error: unknown) => {
      // Не поднимаемся хуже из-за уборки: она про опрятность, а не про работу.
      logger.error({ err: error }, 'Не удалось подмести временные папки расшифровки');
    },
  );

  // Полная модель разбирает смысл, лёгкая различает намерения (§7.1):
  // семь видов намерения проще, чем понять мысль, и полная модель здесь
  // дороже без выигрыша.
  //
  // Сторож сборки один на обе: он помнит, о каких сборках уже сказал.
  const versionWatch = new ModelVersionWatch(logger);
  const llm = createLlmProvider(env, { versionWatch });
  const llmLight = createLlmProvider(env, { light: true, versionWatch });
  // Маршрутизатор — своей моделью (решение Никиты 23.09.2026: Pro).
  const llmRouter = createLlmProvider(env, { router: true, versionWatch });
  const embedder = createEmbeddingProvider(env);

  /**
   * Страж расхода — один на процесс (задача 3.79).
   *
   * Один, потому что у него свой счёт между чтениями базы и своя память
   * о том, о чём уже предупредил: два стража предупредили бы дважды и
   * считали бы каждый своё.
   *
   * Потолки не заданы — страж пустой и на горячем пути не делает ничего.
   */
  const spendGuard = createSpendGuard({
    db,
    ceilings: {
      ...(ceilingFromEnv(env.ACCOUNT_SPEND_CEILING_RUB) === undefined
        ? {}
        : { total: ceilingFromEnv(env.ACCOUNT_SPEND_CEILING_RUB) }),
      ...(ceilingFromEnv(env.ACCOUNT_SPEND_DAILY_RUB) === undefined
        ? {}
        : { daily: ceilingFromEnv(env.ACCOUNT_SPEND_DAILY_RUB) }),
    },
    warnShare: env.ACCOUNT_SPEND_WARN_SHARE,
    logger,
    /**
     * Оповещение сразу, а не по доле ошибок.
     *
     * Доля считается по окну не меньше десяти наблюдений, а разборов у
     * бота один-два в час: о том, что деньги кончаются, мониторинг
     * молчал бы сутками (тот же довод, что в 3.72).
     */
    /**
     * Сломавшийся страж тоже слышен (находка встречной проверки).
     *
     * Мёртвый страж и страж под потолком снаружи выглядят одинаково:
     * тихо. Ровно так и потеряли деньги 05.09.2026.
     */
    onBroken: (window, error) => {
      void monitor.alert({
        key: `spend-broken-${window}`,
        title: 'Страж расхода не может прочитать расход — счёт без присмотра',
        details: {
          окно: window === 'day' ? 'сутки' : 'всё время',
          причина: error instanceof Error ? error.message.slice(0, 200) : String(error),
        },
      });
    },
    onWarn: (notice) => {
      void monitor.alert({
        key: `spend-${notice.window}-${notice.exceeded ? 'over' : 'warn'}`,
        title: notice.exceeded
          ? 'Потолок расхода перейдён — обращения к модели остановлены'
          : 'Расход подходит к потолку',
        details: {
          окно: notice.window === 'day' ? 'сутки' : 'всё время',
          потрачено: `${rublesOf(notice.verdict.spentMicros)} ₽`,
          потолок: `${rublesOf(notice.verdict.ceilingMicros)} ₽`,
        },
      });
    },
  });
  logger.info(
    { llm: llm.name, light: llmLight.name, router: llmRouter.name, embedder: embedder.name },
    'Провайдеры разбора выбраны',
  );

  // Один реестр промптов на процесс: он кэширует активные версии, и
  // отдельный на каждую выгрузку сводил бы кэш к нулю.
  const prompts = new PromptRegistry(db);

  /**
   * Системные значения продукта (§14, §15; задача 4.3).
   *
   * Один реестр на процесс по той же причине, что и у промптов: размер
   * пробного периода спрашивается на каждом входящем сообщении, и
   * отдельный реестр свёл бы кэш к нулю.
   */
  const settings = new SettingsRegistry({ db, logger });

  /**
   * Сторож баланса Yandex Cloud (проджект, 21.09.2026): плитка в панели
   * и оповещение ниже порога. Без файла ключа его нет, и это законно.
   */
  const balanceWatch = await startBalanceWatch({
    keyFile: env.YANDEX_SA_KEY_FILE,
    thresholdRub: async () => await settings.number('yandexBalanceAlertRub'),
    alert: async (alert) => await monitor.alert(alert),
    forget: async (key) => {
      await monitor.forget(key);
    },
    logger,
  });

  /**
   * Суточная сводка непонятого (22.09.2026). Журнал 16.09 смотрели
   * руками — то есть не смотрели: про «Напиши мне все, что накопилось»
   * узнали скриншотом на следующий день. Теперь он сам приходит в чат
   * мониторинга: разбор в тот же день, а не по жалобе.
   */
  const misunderstoodDigestWatch = startMisunderstoodDigest({
    list: async () => await misunderstoodList(db, { days: 1, limit: 50 }),
    alert: async (alert) => await monitor.alert(alert),
    logger,
  });

  /**
   * Реплики из базы поверх реплик из кода (§13.9, задача 4.13).
   *
   * §13.9 требует менять тексты без выкладки новой версии. Читается один
   * раз на старте и потом в фоне: `textsFor()` осталась синхронной, её
   * зовут из мест, где `await` взять негде.
   *
   * Отказ чтения не оставляет бота без слов — действуют реплики из кода.
   * Промолчать в ответ человеку было бы хуже, чем сказать прежними
   * словами, и об отказе есть строка в журнале.
   */
  const texts = new TextsRegistry({ db, logger });

  const editedReplies = await texts.refresh();

  logger.info(
    { edited: editedReplies < 0 ? 'не прочитаны' : editedReplies },
    'Правки реплик применены',
  );

  texts.start();

  /**
   * Рельсы оплаты (§14 ТЗ, задача 4.2).
   *
   * **Паритет — правило платформы, а не наше предпочтение.** Правила
   * Telegram требуют: если цифровую услугу можно купить снаружи, та же
   * услуга обязана продаваться и за звёзды. Санкция названа прямо — бота
   * делают недоступным из магазинных версий Telegram либо отключают от
   * платформы. Поэтому включённая Робокасса при выключенных звёздах —
   * не «неполная настройка», а нарушение, и старт говорит об этом вслух.
   *
   * Робокасса требует всех трёх значений сразу: логин без пароля даёт
   * подпись, которую она отвергнет на каждом платеже.
   */
  const rkLogin = env.RK_MERCHANT_LOGIN;
  const rkFirst = env.RK_PASSWORD1;
  const rkSecond = env.RK_PASSWORD2;

  const robokassaDeps =
    rkLogin !== undefined && rkFirst !== undefined && rkSecond !== undefined
      ? {
          merchantLogin: rkLogin,
          password1: rkFirst,
          password2: rkSecond,
          algo: env.RK_HASH_ALGO,
          isTest: env.RK_IS_TEST,
          // Списывать без предупреждения нельзя (оферта п. 7.4.1), а оно
          // уходит только вместе с напоминаниями.
          recurringApproved: env.RK_RECURRING && env.REMINDERS,
          logger,
        }
      : undefined;

  const providers: Partial<Record<Rail, PaymentProvider>> = {
    ...(robokassaDeps === undefined
      ? {}
      : { 'robokassa:smz': createRobokassaProvider(robokassaDeps) }),
    ...(env.STARS ? { 'telegram:stars': createStarsProvider({ api: bot.api, logger }) } : {}),
  };

  if (robokassaDeps !== undefined && !env.STARS) {
    logger.error(
      'Робокасса включена, а звёзды выключены: правила Telegram требуют паритета. ' +
        'Так бота отключают от платёжной платформы.',
    );
  }

  if (robokassaDeps === undefined) {
    logger.info('Робокасса выключена: не заданы RK_* — это нормально до согласования магазина');
  } else if (env.RK_RECURRING && !env.REMINDERS) {
    logger.error('RK_RECURRING=on при REMINDERS=off: автосписания выключены, предупреждать некому');
  } else if (!env.RK_RECURRING) {
    logger.warn(
      'Дочерние списания Робокассы не согласованы (RK_RECURRING=off): ' +
        'бот честно продаёт разовый платёж и не обещает продления',
    );
  }

  /**
   * §10.5 ТЗ: себестоимость выгрузки должна быть посчитана. Модель без
   * цены в прайс-листе даёт null вместо суммы, и узнать об этом лучше
   * при старте, а не из отчёта через месяц.
   *
   * **Спрашиваем у всех, кто берёт деньги, а не у одного.** Проверка
   * написана 25.08.2026, когда платный провайдер был один —
   * распознавание; полная модель, лёгкая и вектора приехали следующим
   * коммитом, а список остался прежним, и проверялась четверть расхода.
   * Имя модели приходит из окружения, значит смена ветки на ту, которой
   * нет в прайсе, уводила бы три четверти расхода на выгрузку в «цена
   * неизвестна» — ровно то, ради чего проверка и написана. Ниже по
   * течению об этом молчат оба: страж расхода ругается только при
   * заданном потолке, мягкий лимит — только у человека с лимитом.
   *
   * Имена берутся у самих провайдеров, а не переписываются сюда руками:
   * в учёт попадает то же `provider.name`, и второй список разошёлся бы
   * с первым молча.
   */
  warnAboutUnpricedModels(logger, [speech.name, llm.name, llmLight.name, embedder.name]);

  // Один отправитель на оба конца разговора: подтверждение приёма шлёт
  // обработчик входящих, результат — конвейер, но правят они одно и то
  // же сообщение (§9.2 и §10.2 ТЗ).
  const sender = createTelegramSender({ api: bot.api, db, logger });

  /**
   * §17: о сорвавшемся разборе человек обязан узнать. До 28.08.2026
   * выгрузка умирала молча — текст в словаре был, а звать его было
   * некому.
   */
  const onFailure = createFailureReporter({ db, sender, logger });

  // Вопросы онбординга живут своей репликой с кнопками, поэтому у них свой
  // отправитель: статусное сообщение правится по ходу разбора, и
  // клавиатура на нём мигала бы (§12.2, задача 2.13).
  const questions = createQuestionSender({ api: bot.api, db, logger });

  // Бренд-карточки (ТЗ по визуалам, проджект 18.09.2026): старт после
  // опроса, первое утро, неделя, закрытие дня. Один отправитель на всех:
  // он помнит file_id картинок, и файл уходит в Telegram один раз.
  const cards = createCardSender({ api: bot.api, db, logger });

  // Ветки личного чата. Проба 0.3 подтвердила, что в ЛС это работает;
  // если режим тем выключен в @BotFather, шлюз честно об этом скажет, и
  // продукт перейдёт в плоский режим §8.2.
  const topicGateway = createTopicGateway(quietApi);

  const handleBatch = createDumpHandler({
    speech: {
      provider: speech,
      download: (fileId, destPath) => downloadTelegramFile(bot.api, fileId, destPath),
      language: env.SPEECH_LANGUAGE,
      logger,
      spendGuard,
    },
    // Один реестр промптов на процесс: он кэширует активные версии, и
    // отдельный на каждую выгрузку сводил бы кэш к нулю.
    ai: { provider: llm, prompts, logger, spendGuard },
    aiLight: { provider: llmLight, prompts, logger, spendGuard },
    aiRouter: { provider: llmRouter, prompts, logger, spendGuard },
    // §10.5: мягкий лимит расхода. Не задан — ограничение выключено.
    spendLimit: limitFromEnv(env.SPEND_LIMIT_RUB),
    // §3.8в: выключено, пока порог «это одно и то же дело» не измерен на
    // живых данных тестовой группы.
    suggestRecurrence: env.RECURRENCE_SUGGESTIONS,
    embedder,
    logger,
    sender,
    cards,
    onboarding: questions,
    topics: topicGateway,
    /**
     * §15 и §19: предел пробного периода — чтобы момент его конца знал,
     * при каком числе он случился (задача 4.4).
     *
     * Забудь эту строку — и третий шаг воронки навсегда останется
     * пустым при зелёных тестах. Ровно тот класс отказа, что уже был:
     * «написано, покрыто тестами и недостижимо». За связку следит
     * страж `dump.wiring.test.ts`.
     */
    settings,
    // Хвост разговора: реплика человека пишется всегда, модели он виден
    // только при DIALOG_CONTEXT=on (план docs/26).
    dialog,
    useDialog: env.DIALOG_CONTEXT === 'on',
  });

  // BullMQ держит блокирующие соединения, поэтому у очереди и воркера
  // свои клиенты: общий с приложением они бы заняли надолго.
  const queueConnection = createRedis(env.REDIS_URL);
  const workerConnection = createRedis(env.REDIS_URL);

  // Без своего обработчика ioredis печатает «Unhandled error event»
  // мимо структурного лога, и обрыв связи теряется среди прочего вывода.
  for (const [name, connection] of [
    ['app', getRedis()],
    ['queue', queueConnection],
    ['worker', workerConnection],
  ] as const) {
    connection.on('error', (error: unknown) => {
      logger.warn({ err: error, connection: name }, 'Обрыв связи с Redis');
    });
  }
  const queue = createQueue(queueConnection);
  /**
   * Потерянный замок обязан быть слышен (ревизия этапов 1–2).
   *
   * Пока `renew` отдавал `false` в пустоту, самый дорогой отказ этой
   * области наступал бесшумно: досмотр возвращает выгрузку в очередь,
   * второй воркер разбирает её заново, человек получает ответ дважды, а
   * модель оплачена дважды. Ни строки в журнале, ни счёта в мониторинге.
   *
   * В журнал — всегда: разбирающему жалобу «бот ответил дважды» нужен
   * след причины. В мониторинг — тоже: про двойную оплату надо узнавать
   * в тот же час, а не из отчёта через месяц. Дребезг гасит сам монитор.
   */
  const lock = new RedisLock(getRedis(), 'lock:', (event) => {
    logger.warn(
      { замок: event.name, повод: event.reason, err: event.error },
      'Замок потерян: разбор мог пойти вторым заходом',
    );

    void monitor.alert({
      key: 'lock-lost',
      title: 'Замок пользователя потерян: возможен двойной разбор',
      details: { замок: event.name, повод: event.reason },
    });
  });

  /**
   * §9.1 правило 4 ТЗ: незавершённая обработка возобновляется, а не теряется.
   *
   * Своим входом, а не общим правилом досмотра: у того потолок обработки
   * три минуты, писавшиеся, чтобы не трогать идущий разбор. При подъёме
   * идущего разбора нет, и с общим порогом человек, чью выгрузку убила
   * выкладка, ждал бы ответа три минуты вместо секунд.
   *
   * Окно тишины — из панели, тем же сборщиком, что у досмотра ниже:
   * иначе восстановление закрывало бы забытые выгрузки по числу из кода,
   * а закрытие по тишине — по числу из админки.
   */
  const recovery = await recoverAfterRestart(db, {
    limits: await effectiveLimits(settings, DEFAULT_LIMITS),
  });
  if (recovery.userIds.length > 0) {
    logger.warn(
      {
        requeued: recovery.requeuedProcessing,
        closedOrphaned: recovery.closedOrphanedOpen,
        awaiting: recovery.awaitingUsers,
        users: recovery.userIds.length,
      },
      'Подхватываю незавершённые выгрузки после перезапуска',
    );
    for (const userId of recovery.userIds) {
      await enqueueUserProcessing(queue, userId);
    }
  }

  const worker = createWorker(workerConnection, async (job) => {
    const data: PipelineJob = job.data;

    if (data.kind === 'close-batch') {
      /**
       * Решение живёт в `close-job.ts`, а не здесь.
       *
       * Воркер поднимается вместе с ботом, очередью и Redis, и проверку
       * на него не написать. Ровно поэтому здесь и жил дефект ревизии
       * четвёртого этапа: окно ожидания тишины бралось константой из
       * кода, хотя задание ставилось значением из панели.
       */
      const outcome = await runCloseBatchJob(
        {
          db,
          settings,
          reschedule: async (again) => {
            /**
             * Изнутри активного задания — только в обход своего
             * идентификатора: на свой BullMQ молча не ставит ничего.
             *
             * Через `scheduleBatchClose` вышло бы то же самое — снять
             * своё же задание нельзя, и он ушёл бы сюда же, — но идти
             * туда за этим значит полагаться на длину чужого замка.
             */
            await rescheduleBatchClose(queue, again);
          },
          process: async (userId) => {
            await enqueueUserProcessing(queue, userId);
          },
        },
        { batchId: data.batchId, userId: data.userId },
      );

      /**
       * Исход задания читается и пишется.
       *
       * Прежде его не смотрел никто, и потерянная переставка не была
       * видна ни в журнале, ни на экране: о ней узнавали по чужой строке
       * досмотра «Подобрал выгрузки, о которых очередь забыла».
       *
       * Уровень разный по делу. Закрытие — обычный ход дела, оно и так
       * видно по разбору; а «человек ещё говорит» и «закрыли без нас» —
       * редкие ветки, за которыми и придут, разбирая жалобу. `debug` на
       * боевом молчит: умолчание уровня — `info`.
       */
      if (outcome.closed) {
        logger.debug({ batchId: data.batchId, ...outcome }, 'Выгрузка закрыта по тишине');
      } else {
        logger.info(
          { batchId: data.batchId, userId: data.userId, ...outcome },
          outcome.rescheduled
            ? 'Человек ещё говорит — жду тишины снова'
            : 'Выгрузку закрыло не это задание',
        );
      }

      return;
    }

    const result = await processUserBatches({ db, lock, handleBatch, onFailure }, data.userId);
    if (result.skipped) {
      logger.debug({ userId: data.userId }, 'Пользователь уже обрабатывается');
    }
  });

  /**
   * Рассылка (§15, задача 4.10) — **отдельная очередь и отдельный
   * воркер**, как требует план.
   *
   * Рассылка идёт минутами и занимает воркер целиком. В общей очереди
   * она съела бы места у разбора: человек сказал мысль и ждал бы,
   * пока кончится рассылка на тысячу адресов.
   *
   * Заход отправляет порцию и ставит себя снова, если осталось.
   * Задержка между заходами нулевая: темп выдерживается внутри, а
   * пауза здесь только удлиняла бы рассылку без причины.
   */
  const broadcastQueue = createBroadcastQueue(queueConnection);

  const broadcastSender: BroadcastSender = {
    send: async ({ tgId, text }) => {
      await quietApi.sendMessage(tgId, text);
    },
  };

  const broadcastWorker = createBroadcastWorker(workerConnection, async (job) => {
    const step = await sendChunk(
      {
        db,
        sender: broadcastSender,
        logger,
        perSecond: await settings.number('broadcastPerSecond'),
      },
      job.data.broadcastId,
    );

    logger.info({ broadcastId: job.data.broadcastId, ...step }, 'Порция рассылки отправлена');

    // Задержка — там, где остались только взятые строки: раньше срока
    // взятия их не перезахватить, и заход вернул бы пустую порцию.
    if (step.more) {
      await enqueueBroadcast(broadcastQueue, job.data.broadcastId, step.afterMs ?? 0);
    }
  });

  broadcastWorker.on('failed', (job, error) => {
    logger.error({ jobId: job?.id, err: error }, 'Заход рассылки не удался');

    /**
     * **Исчерпавшая попытки рассылка перестаёт числиться идущей.**
     *
     * Найдено ревизией четвёртого этапа: статус `failed` не ставил никто
     * — ни одной строкой кода, — и рассылка, чьё задание сгорело за три
     * попытки, вечно показывалась в панели как «идёт». Остановить её
     * нельзя (нечего останавливать), продолжить нельзя (не остановлена),
     * повторить неудачные нельзя (неудачных нет). Словарь панели слово
     * «сорвалась» держал, а получить его было нечем.
     *
     * Различаем последнюю попытку от промежуточной: после первой из трёх
     * задание вернётся само, и объявлять рассылку сорвавшейся рано.
     */
    const attempts = job?.opts.attempts ?? 1;
    const made = job?.attemptsMade ?? 0;
    const broadcastId = job?.data.broadcastId;

    if (broadcastId === undefined || made < attempts) return;

    void finishBroadcast(db, broadcastId, 'failed').then(
      (became) => {
        /**
         * Слово в журнале — то же, что увидит человек в панели.
         *
         * У рассылки с просьбой остановиться исчерпанные попытки дают
         * `stopped`, а не `failed`: слать больше некому, и выход у неё
         * «Продолжить». Одно слово на два исхода посылало бы
         * разбирающегося искать сорвавшуюся рассылку, которой нет.
         */
        logger.error(
          { broadcastId, became },
          became === 'stopped'
            ? 'Рассылка закрыта как остановленная: попытки исчерпаны после просьбы остановить'
            : 'Рассылка объявлена сорвавшейся: попытки исчерпаны',
        );
      },
      (problem: unknown) => {
        logger.error({ err: problem, broadcastId }, 'Не удалось отметить рассылку сорвавшейся');
      },
    );
  });

  /**
   * Просьба остановиться исполняется при старте (ревизия этапа 4).
   *
   * Метку ставит панель, исполняет воркер. Умри воркер между ними —
   * выкладка посреди рассылки штатное дело, — и рассылка остаётся
   * «идущей» с непустой меткой: подхват её пропускает, «Остановить»
   * заблокировано, «Продолжить» не показывается. Панель показывала
   * «останавливаю» навсегда.
   */
  const settled = await settleStopRequests(db);

  if (settled.length > 0) {
    logger.warn(
      { broadcasts: settled.length },
      'Рассылки с непрочитанной просьбой остановиться объявлены остановленными',
    );
  }

  /**
   * Рассылка, застрявшая на перезапуске, продолжается сама.
   *
   * Выкладка посреди рассылки убивает воркер, а задание из BullMQ
   * уходит вместе с ним. Без этого рассылка вставала бы навсегда в
   * состоянии «идёт», и половина людей не получила бы письма — молча.
   */
  for (const running of await runningBroadcasts(db)) {
    logger.warn({ broadcastId: running }, 'Продолжаю рассылку, прерванную перезапуском');
    await enqueueBroadcast(broadcastQueue, running);
  }

  // Последний рубеж на случай, если задание в очереди потерялось.
  // Перезапуск Redis на боевом сервере показал, что воркер BullMQ после
  // него отложенные задания больше не разбирает: выгрузка остаётся
  // открытой навсегда, человек получает «Слушаю.» и тишину.

  const stopSweep = startRecoverySweep({
    db,
    logger,
    // Окно — получателем: правка из панели действует без перезапуска.
    limits: async () => await effectiveLimits(settings, DEFAULT_LIMITS),
    process: (userId) => processUserBatches({ db, lock, handleBatch, onFailure }, userId),
    /**
     * Досмотр разбирает мимо очереди — значит и наблюдения §18 обязан
     * подавать сам. Прежде они висели только на событиях воркера, и в
     * деградированном режиме, ради которого досмотр и написан, доля
     * ошибок не считалась вовсе.
     *
     * Заход с занятым замком наблюдением не считается: разбора не было.
     */
    onOutcome: (outcome, error) => {
      if (outcome === 'skipped') return;

      void monitor.recordOutcome(outcome === 'ok');

      // Отказ в доступе оповещает сразу, минуя долю ошибок (3.72): у бота
      // один-два разбора в час, и окно наблюдений набралось бы к вечеру.
      if (outcome === 'failed' && error instanceof AccessDeniedError) {
        void monitor.alert({
          key: 'access-denied',
          title: 'Модель недоступна: разбор не работает',
          details: { где: 'досмотр' },
        });
      }
    },
  });

  worker.on('completed', () => {
    void monitor.recordOutcome(true);
  });
  worker.on('failed', (job, error) => {
    logger.error({ jobId: job?.id, err: error }, 'Задание не выполнено');
    void monitor.recordOutcome(false);

    /**
     * Отказ в доступе оповещает сразу, минуя долю ошибок (задача 3.72).
     *
     * Доля считается по окну не меньше десяти наблюдений — правило верное
     * для шума, но для отказа в доступе бесполезное: у бота один-два
     * разбора в час, десять наблюдений не набираются никогда, и о том,
     * что бот не разбирает вообще ничего, мы узнали бы от заказчика.
     *
     * Отказ в доступе шумом не бывает. Одного достаточно; дребезг
     * гасится общим правилом молчания по ключу.
     */
    if (isOwnOutage(error)) {
      void monitor.alert({
        key: 'access-denied',
        title: 'Модель недоступна — бот не разбирает выгрузки',
        details: { причина: error.message.slice(0, 200) },
      });
    }
  });

  /**
   * Оплата регистрируется **до** приёма входящего.
   *
   * Служебное сообщение об оплате звёздами приходит тем же потоком, что
   * и голосовые: не перехвати мы его здесь, оно поехало бы в буфер
   * выгрузки и разбиралось бы моделью как мысль человека. А
   * `pre_checkout_query` ждать нельзя вовсе — на него надо ответить за
   * десять секунд, иначе платёж не состоится.
   */
  registerBillingHandlers(bot, {
    db,
    settings,
    logger,
    providers,
    offerUrl: env.OFFER_URL,
    offerEdition: env.OFFER_EDITION,
  });

  /**
   * Команды `/paysupport`, `/terms` и `/support` — **после** приёма.
   *
   * Ревизия четвёртого этапа: они жили вместе с оплатой, а оплата
   * регистрируется до приёма сообщений. Обращение человека по
   * `/paysupport` из-за этого не попадало в базу вовсе — ответ уходил, а
   * сообщения не оставалось. Регистрация вынесена ниже, к остальным
   * командам: сперва сохраняем, потом отвечаем (инвариант 1).
   */

  /**
   * Нажатие кнопки отмечает активность (ревизия этапа 3, D13): серия
   * молчания §11 иначе не видит нажатий и снижает частоту тому, кто
   * отвечал кнопками. Отказ отметки обработчик не роняет.
   */
  bot.on('callback_query', async (ctx, next) => {
    const person = await findByTgId(db, ctx.from.id).catch(() => undefined);
    if (person !== undefined) await touchActivity(db, person.id).catch(() => undefined);
    await next();
  });

  // Порядок важен: приём и сохранение идут до любых обработчиков.
  // Зависимости приёма — отдельным значением: ими же выпускаются
  // сообщения, ждавшие нажатия «Согласна» (`registerStartHandlers`).
  const incoming: IncomingDeps = {
    db,
    queue,
    topics: topicGateway,
    sender,
    // §16: сообщение раньше нажатия «Согласна» встречает экран согласия.
    privacyPolicyUrl: env.PRIVACY_POLICY_URL,
    consentUrl: env.CONSENT_URL,
    // §14: конец пробного периода приглашает оплатить — но только там,
    // где оплата действительно есть (4.2).
    payRails: Object.keys(providers) as Rail[],
    // Ответ словами на вопрос опроса и правка записи из карточки
    // (задача 3.61). Ждёт бот чего-то или нет — решает база.
    consume: consumeAwaited({
      db,
      logger,
      // Сводка ветки после правки названия словами (30.09.2026).
      topics: topicGateway,
      // Вектор заголовка после правки словами из карточки (A5).
      embedder,
      spendGuard,
      /**
       * §14: промокод словами (задача 4.4).
       *
       * Приёмом ответа, а не командой: команда идёт мимо гейта и мимо
       * потолка частоты, то есть даёт бесплатный неограниченный
       * перебор кодов, а публикация в списке команд объявляет о
       * скидках всем.
       */
      promo: createPromoConsumer({ db, settings, logger, providers, offerUrl: env.OFFER_URL }),
    }),
    // §14: размер пробного периода задаётся без выкладки (4.3).
    settings,
  };
  bot.use(incomingMiddleware(incoming));
  registerStartHandlers(bot, {
    db,
    logger,
    privacyPolicyUrl: env.PRIVACY_POLICY_URL,
    consentUrl: env.CONSENT_URL,
    privacyPolicyEdition: env.PRIVACY_POLICY_EDITION,
    // После «Согласна» сказанное до кнопки уходит в выгрузку (§16).
    release: (userId, chatId) => releaseHeldMessages(incoming, { userId, chatId }),
    onboarding: questions,
    // Картинка приветствия — первой на экране согласия (30.09.2026).
    cards,
  });
  registerPrivacyHandlers(bot, {
    db,
    logger,
    topics: topicGateway,
    /**
     * §16 и §14: продление отменяется до удаления данных.
     *
     * Ключ отмены уходит каскадом вместе с человеком. Забудь эту
     * строку — и звёздная подписка будет списываться после «всё
     * удалено», а остановить её не сможет никто.
     */
    providers,
    // Хвост разговора стирается вместе с данными (план docs/26).
    dialog,
  });
  registerMembershipHandlers(bot, db, logger);
  // Служебные строки Telegram о наших ветках и закреплениях — прочь
  // (заказчица, 16.09.2026).
  registerServiceMessageHandlers(bot, logger);
  // Любое нажатие снимает ожидание заголовка — раньше всех кнопок.
  registerPendingEditGuard(bot, db);
  registerOnboardingHandlers(bot, db, logger);
  registerMenuHandlers(bot, db, logger, {
    cards,
    // Цель без шагов раскладывается при открытии (заказчица, 30.09.2026).
    goals: {
      ai: { db, provider: llm, prompts, logger, spendGuard },
      settings,
      embedder,
      topics: topicGateway,
    },
  });

  // Команды платёжной платформы — после приёма: сперва сохраняем
  // обращение человека, потом отвечаем (ревизия четвёртого этапа).
  registerPaySupportCommands(bot, {
    db,
    settings,
    logger,
    offerUrl: env.OFFER_URL,
    providers,
    /**
     * Обращение по оплате уходит оповещением (ревизия четвёртого этапа).
     *
     * Возврат денег делается руками и начинается с этого обращения. Без
     * оповещения оно доходило только до базы — то есть до никого:
     * реплика обещает «разберёмся и вернём деньги», а узнать о просьбе
     * было неоткуда.
     */
    onSupport: async (who) => {
      await monitor.alert({
        key: `paysupport:${String(who.tgId)}`,
        title: 'Обращение по оплате',
        details: {
          телеграм: who.tgId,
          ...(who.userId === undefined ? {} : { человек: who.userId }),
          где: 'карточка человека в панели: там его слова и его платежи',
        },
      });
    },
  });
  registerCardHandlers(bot, { db, logger, topics: topicGateway }, MENU_ACTION.root);
  // Галочки «Отметить сделанное» и ответ на «какое это дело?» (20.11.2026).
  registerChecklistHandlers(bot, { db, logger, topics: topicGateway }, MENU_ACTION.root);

  // §7.3: откат любого автоматического решения — за один тап, и
  // уточняющий вопрос с двумя кнопками. Резолвер к конвейеру ещё не
  // подключён (это 3.6 и далее), но кнопки обязаны работать в тот же
  // день, когда появится первая ревизия: иначе изменение окажется
  // необратимым, а вопрос — без ответа.
  // Вектор заголовка после отката — тот же провайдер, что у разбора (A5).
  registerUndoHandlers(bot, { db, logger, topics: topicGateway, embedder, spendGuard });
  registerSuggestHandlers(bot, db, logger);
  registerReminderHandlers(bot, db, logger);
  // Кнопки разбора вчерашнего под утренним (запрос на изменение №4).
  registerReviewHandlers(bot, db, logger);
  // §21 п.6: закрыть шаг проекта. До задачи 3.82 это было нельзя ничем,
  // и «Сделано» в ответе о проекте оставалось пустым навсегда.
  registerProjectHandlers(bot, db, logger);
  registerReturningHandlers(bot, db, logger);
  registerQuestionHandlers(bot, {
    db,
    ai: { db, provider: llm, prompts, logger, spendGuard },
    logger,
    // Вектор заголовка после «Добавить к прошлой» (A5).
    embedder,
    // Чтобы кнопка «это новое» не платила модели за человека,
    // которому гейт уже отказывает (ревизия четвёртого этапа).
    settings,
  });

  /*
    Обработчика ошибок бота здесь нет, и это не забывчивость.

    Свой обработчик ошибок grammY зовёт из одного места — разбора пачки
    апдейтов при длинных опросах. Мы работаем вебхуком: `webhookCallback`
    зовёт `handleUpdate`, тот перебрасывает отказ наружу обёрнутым в
    `BotError`, и обработчик бота не вызывается ни разу. Замерено
    09.09.2026 на нашем grammY 1.45.1: по пути вебхука «наружу вышло =
    BotError, обработчик звали = 0», по пути опросов — «звали = 1».

    Значит стоявшая здесь строка «Ошибка в обработчике апдейта» не
    писалась никогда — ни в бою, ни на стенде: длинных опросов у нас нет
    вовсе, а `webhookCallback` вдобавок подменяет `bot.start` на
    бросающую заглушку, так что и завести их в этом процессе нельзя.
    Хуже, чем бесполезно: читающий видел рубеж, которого нет, и за
    пропавшей ошибкой апдейта пошёл бы искать сюда.

    Живых рубежа два, и оба на месте:
      - отказ обработки апдейта ловит обработчик ошибок express
        (`http/server.ts`) и отдаёт в `onError` ниже — оттуда и журнал,
        и доля ошибок §18, то есть ровно то, что делали эти три строки;
      - отказ промиса без приёмника ловит `process.on('unhandledRejection')`
        в начале файла.

    Стражи: `http/server.test.ts` — поведение рубежа express,
    `bot/error-barrier.test.ts` — что мнимый рубеж не вернулся и что
    `onError` из этого файла никуда не пропал, `bot/webhook.test.ts` —
    последний рубеж процесса.

    Появятся длинные опросы — рубеж ставить там, где они запускаются, и
    закрывать поведенческой проверкой, а не строкой на этом месте.
  */

  if (env.BOT_SET_WEBHOOK_ON_BOOT) {
    const url = await registerWebhook(bot.api, env);
    logger.info(
      { webhookUrl: url, selfSigned: env.WEBHOOK_CERTIFICATE_PATH !== undefined },
      'Вебхук зарегистрирован',
    );
  }

  const rawWebhook = createWebhookHandler(bot, env.BOT_WEBHOOK_SECRET);

  /**
   * Админ-панель (§15, задача 4.5). Нет настроек — нет панели.
   *
   * Не «панель без пароля»: она показывает содержимое чужих выгрузок, и
   * забытая строка в `.env` не должна открывать их всему интернету.
   */
  const admin = adminConfigFrom(env);

  if (admin === undefined) {
    logger.info('Админ-панель выключена: не заданы ADMIN_* — это нормально до её настройки');
  }

  /**
   * Где лежит собранная панель.
   *
   * Путь от собранного кода бота: `apps/bot/dist/index.js` →
   * `apps/admin/dist`. Так он совпадает и в образе, и при запуске из
   * дерева после сборки. Нет папки — панель отдаст только API, и это
   * честнее, чем отдавать «не найдено» на её страницу: API как раз то,
   * что уже работает.
   */
  const adminDist =
    env.ADMIN_DIST ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../admin/dist');

  /**
   * Контрольный набор для раздела промптов (§10.3, задача 4.8).
   *
   * Набор живёт в `docs/` — вне публичного репозитория. В образ он не
   * попадает, а отчёты прогонов туда кладёт `./ops/seed-prompts.sh`:
   * это одни числа, ничего личного и ничего секретного.
   *
   * **Нет отчётов — нет и раздела.** Раздел, который умеет только
   * отказывать, приучил бы жать «включить без прогона» каждый раз, и
   * заслон §10.3 остался бы на бумаге. Лучше честное отсутствие.
   */
  const evalDir =
    env.ADMIN_EVAL_DIR ?? resolve(dirname(fileURLToPath(import.meta.url)), '../../../docs/eval');

  /**
   * Есть ли отчёты — вопрос **к диску на каждый запрос**, а не сюда.
   *
   * Отчёты кладёт в работающий сервер `./ops/seed-prompts.sh`, бота он
   * не перезапускает (поднимает разовый `migrate`), а свежесть тех же
   * отчётов панель и так читает с диска каждый раз. Признак,
   * посчитанный один раз при старте, был вторым способом счёта того же
   * числа — и раздел молчал до следующей выкладки, а рантбук лечил это
   * командой, которая помочь не могла.
   *
   * Здесь остаётся только то, что и правда решается один раз: есть ли
   * на этой машине сам набор, то есть кому прогонять.
   */
  const evalReady = await hasAnyRun(evalDir);

  /**
   * Кнопка прогона появляется только там, где есть **сам набор**.
   *
   * Отчёты — это числа, они на сервере есть. Набора там нет и быть не
   * должно: в нём живые расшифровки людей (§16). Кнопка, которая на
   * боевом всегда падала бы «набора нет», хуже отсутствующей — она
   * учит не верить панели.
   */
  const evalCases = evalReady
    ? (await readdir(evalDir).catch(() => [])).filter((name) => name.endsWith('.json')).length
    : 0;

  if (admin !== undefined) {
    logger.info(
      { папка: evalDir, отчёты: evalReady, случаев: evalCases },
      evalReady
        ? 'Отчёты прогона на месте: раздел промптов в панели работает'
        : 'Отчётов прогона по этому пути на старте нет: раздел включится сам, как только они появятся',
    );
  }

  /**
   * Оповещение об оплате и о неудачном продлении.
   *
   * Один на два вызывающих: уведомление Робокассы приходит в HTTP, а
   * неудачное продление находит суточный проход. Оба знают только наш
   * `userId`, и путь до чата у них обязан быть один.
   */
  const payNotifier = createPaymentNotifier({ api: bot.api, db, logger });

  /**
   * Приём уведомлений Робокассы (§14, задача 4.2).
   *
   * Только при готовом провайдере: адрес без проверки подписи — это
   * приглашение продлить себе подписку бесплатно, а адрес, отвечающий
   * отказом на настоящее уведомление, — копилка повторных доставок.
   */
  const robokassa = providers['robokassa:smz'];

  const billingRouter =
    robokassa === undefined
      ? undefined
      : createBillingRouter({
          db,
          robokassa,
          logger,
          onPaid: (params) => payNotifier.paid(params),
        });

  const app = createServer({
    ...(admin === undefined
      ? {}
      : {
          admin,
          adminStaticDir: adminDist,
          adminDb: db,
          adminSettings: settings,
          adminTexts: texts,
          adminPromptRegistry: prompts,
          ...(balanceWatch === undefined ? {} : { adminYandexBalance: balanceWatch.watch }),
          adminEnqueueBroadcast: async (broadcastId: string) => {
            await enqueueBroadcast(broadcastQueue, broadcastId);
          },
          adminEnqueueUser: async (userId: string) => {
            await enqueueUserProcessing(queue, userId);
          },
          /**
           * Путь отдаётся всегда: это путь, а не признак. Показывать ли
           * раздел, решает сама панель — вопросом к диску.
           */
          adminEvalDir: evalDir,
          ...(evalCases > 0
            ? {
                adminEvalRunner: createEvalRunner({
                  evalDir,
                  onError: (error: unknown) => {
                    logger.error({ err: error }, 'Прогон набора из панели не запустился');
                  },
                }),
              }
            : {}),
        }),
    // Тот же список, что проверялся при подъёме: готовность обязана
    // стеречь ровно то, без чего бот не поднялся бы.
    healthChecks,
    ...(billingRouter === undefined ? {} : { billingRouter }),
    // Публичные документы: правятся в панели, отдаются с этого же сервера.
    documentsRouter: documentsRouter({ db }),
    webhookPath: WEBHOOK_PATH,
    // Сквозной идентификатор запроса на весь конвейер обработки (§18 ТЗ).
    //
    // Промис возвращается наружу намеренно: express пятой версии сам
    // отправляет отказ в обработчик ошибок. Если его проглотить, отказ
    // становится необработанным и роняет процесс — так и было.
    webhookHandler: (req, res, next) => withRequestId(() => rawWebhook(req, res, next)),
    onError: (error) => {
      logger.error({ err: error }, 'Сбой обработки апдейта');
      void monitor.recordOutcome(false);
    },
    /**
     * Сбой раздела панели — **не** провал обработки апдейта (ревизия 4).
     *
     * Прежде приёмник был один: упавший запрос в панели считался
     * неудачной обработкой апдейта, поднимал долю ошибок §18 и двигал
     * окно оповещений. Люди при этом получали ответы как обычно, а
     * тревога уходила про них — то есть оповещение §18 переставало
     * значить то, ради чего написано.
     *
     * В журнал пишем: панель, упавшая молча, ничем не лучше.
     */
    adminOnError: (error) => {
      logger.error({ err: error }, 'Сбой раздела панели');
    },
  });

  const server: Server = app.listen(env.PORT, () => {
    logger.info({ port: env.PORT }, 'HTTP-сервер слушает');
  });

  /**
   * Планировщик напоминаний (§11 ТЗ, задачи 3.14–3.17).
   *
   * Живёт в том же процессе, что и бот, и это осознанно: отдельный
   * процесс потребовал бы второго деплоя, второго health-check и второго
   * места, где что-то может тихо не подняться. Дубли при двух живых
   * экземплярах — во время выкладки они бывают — исключает ключ задания,
   * а не единственность процесса.
   */
  const stopScheduler = env.REMINDERS
    ? startScheduler({
        db,
        sender: questions,
        cards,
        logger,
        suggestRecurrence: env.RECURRENCE_SUGGESTIONS,
        // Чтобы напоминание не приглашало выгружать того, кому бот в
        // ответ откажет (ревизия четвёртого этапа).
        settings,
      })
    : () => undefined;

  if (!env.REMINDERS) logger.warn('Напоминания выключены переменной REMINDERS');

  /**
   * Продление рублёвых подписок (§14, задача 4.2).
   *
   * Только на рельсе Робокассы: у звёзд продлевает Telegram, а мы лишь
   * получаем служебное сообщение. И только при согласованных дочерних
   * списаниях: до согласования каждая попытка падает кодом 34, а бот всё
   * равно обещал бы разовый платёж — ему и обещать нечего.
   */
  const stopRenewals =
    robokassaDeps?.recurringApproved === true
      ? startRenewals({
          db,
          logger,
          robokassa: robokassaDeps,
          settings,
          /**
           * Провайдер — чтобы спросить исход ушедшего списания.
           *
           * «OK<номер>» означает создание операции, а не списание
           * денег. Без этого вопроса счёт, не получивший уведомления,
           * висел бы навсегда, а человек не узнал бы, что доступ
           * кончится.
           */
          ...(robokassa === undefined ? {} : { provider: robokassa }),
          onFailed: (params) => payNotifier.renewalFailed(params),
          // Новая цена — подписчикам за 30 дней (оферта п. 7.8.2).
          onPriceChange: (notice) => payNotifier.priceChange(notice),
        })
      : () => undefined;

  /**
   * Предупреждение о предстоящем автосписании (оферта п. 7.4.1; письмо
   * Робокассы от 11.09.2026). На обоих рельсах — звёзды продлевает
   * Telegram и без Робокассы — поэтому не в проходе продлений, а своим,
   * и только вместе с напоминаниями: без них бот сам людям не пишет.
   */
  const stopRenewalNotices = env.REMINDERS
    ? startRenewalNotices({
        db,
        settings,
        logger,
        notify: (notice) => payNotifier.renewalAhead(notice),
      })
    : () => undefined;

  /**
   * Удаление после 24 месяцев тишины (§16; решение заказчицы 12.09.2026,
   * ответ 15; Политика п. 11.2): предупредить, через 30 дней без ответа
   * — стереть тем же путём, что /delete_my_data. Только вместе с
   * напоминаниями: без них бот и не пишет людям сам.
   */
  const stopInactivity = env.REMINDERS
    ? startInactivityLoop({
        db,
        logger,
        sender: questions,
        topics: topicGateway,
        providers,
        dialog,
      })
    : () => undefined;

  installShutdownHandlers(server, worker, broadcastWorker, async () => {
    // Все таймеры отключаются сразу, до ожидания любого прохода.
    const stopping = [
      Promise.resolve(stopSweep()),
      Promise.resolve(stopRenewals()),
      Promise.resolve(stopRenewalNotices()),
      Promise.resolve(stopInactivity()),
      Promise.resolve(stopScheduler()),
      Promise.resolve(balanceWatch?.stop()),
      Promise.resolve(misunderstoodDigestWatch.stop()),
    ];
    // Ошибка одного прохода не позволяет закрыть базу под остальными.
    const stopped = await Promise.allSettled(stopping);
    for (const result of stopped) {
      if (result.status === 'rejected') {
        logger.error({ err: result.reason }, 'Фоновый цикл не остановился чисто');
      }
    }
  });
}

function installShutdownHandlers(
  server: Server,
  worker: Worker<PipelineJob>,
  broadcastWorker: Worker<BroadcastJob>,
  /** Останавливает фоновые циклы; возвращается, когда идущее доработано. */
  stopLoops: () => Promise<void>,
): void {
  let shuttingDown = false;

  const shutdown = (signal: string): void => {
    if (shuttingDown) return;
    shuttingDown = true;
    logger.info({ signal }, 'Останавливаюсь');
    // Циклы встают сразу; их хвост дожидается ниже, до закрытия базы.
    const loopsStopped = stopLoops().catch((error: unknown) => {
      logger.error({ err: error }, 'Фоновый цикл не остановился чисто');
    });

    const forceExit = setTimeout(() => {
      logger.warn('Штатная остановка не уложилась в срок, выхожу принудительно');
      process.exit(1);
    }, SHUTDOWN_TIMEOUT_MS);
    forceExit.unref();

    server.close(() => {
      void (async () => {
        // Воркер закрывается первым и дорабатывает текущее задание:
        // выгрузка не должна остаться в статусе processing.
        await worker.close().catch(() => undefined);
        // Рассылка встаёт вместе со всеми: отправленное помечено, и
        // следующий запуск продолжит с того же места.
        await broadcastWorker.close().catch(() => undefined);

        await loopsStopped;

        /**
         * Запись ответов модели сохраняется на выходе (задача 3.80).
         *
         * В конце, а не на каждый ответ: иначе двести записей файла за
         * прогон. Сохранять после закрытия воркера — чтобы в запись
         * попали и ответы последней выгрузки.
         *
         * В бою этой ветки нет: запись запрещена схемой окружения.
         */
        if (env.AI_PROVIDER === 'cassette') {
          const summary = await flushCassette().catch((error: unknown) => {
            logger.error({ err: error }, 'Запись ответов модели не сохранилась');
            return undefined;
          });

          if (summary !== undefined) logger.info({ ...summary }, 'Запись ответов модели');
        }

        await Promise.allSettled([closeDb(), closeRedis()]);
        clearTimeout(forceExit);
        process.exit(0);
      })();
    });
  };

  process.on('SIGTERM', () => {
    shutdown('SIGTERM');
  });
  process.on('SIGINT', () => {
    shutdown('SIGINT');
  });
}

try {
  await main();
} catch (error) {
  logger.fatal({ err: error }, 'Не удалось запуститься');
  process.exit(1);
}
