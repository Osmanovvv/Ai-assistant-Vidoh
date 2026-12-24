/* eslint-disable no-console -- отдельный процесс без журнала бота: его журнал и есть вывод контейнера */
// Опросчик Telegram для сервера, до которого не доходят вебхуки.
//
// Забирает апдейты через getUpdates (исходящий трафик идёт через прокси из
// HTTPS_PROXY при NODE_USE_ENV_PROXY=1) и отдаёт каждый боту POST-ом на
// его же вебхук с секретом. Для бота это неотличимо от Telegram.
//
// Порядок: в пределах одного чата апдейты идут строго по очереди (как у
// Telegram), разные чаты — параллельно, чтобы долгий ответ одному не
// задерживал остальных. Неудачная передача повторяется; повтор безопасен —
// бот отбивает дубли по update_id.

const TOKEN = process.env.BOT_TOKEN;
const SECRET = process.env.BOT_WEBHOOK_SECRET;
const TARGET = process.env.BOT_LOCAL_WEBHOOK ?? 'http://bot:3000/telegram/webhook';
const API = `https://api.telegram.org/bot${TOKEN}`;
// Тот же список, что ALLOWED_UPDATES в apps/bot/src/bot/bot.ts.
const ALLOWED = (
  process.env.POLL_ALLOWED_UPDATES ??
  'message,edited_message,callback_query,my_chat_member,pre_checkout_query,subscription'
).split(',');
const MAX_ATTEMPTS = 30;

// Про деньги не сдаёмся: пропущенная оплата — это списание без доступа.
const aboutMoney = (u) =>
  Boolean(u.message?.successful_payment ?? u.message?.refunded_payment ?? u.subscription);

if (!TOKEN || !SECRET) {
  console.error('нужны BOT_TOKEN и BOT_WEBHOOK_SECRET');
  process.exit(1);
}

const log = (...a) => console.log(new Date().toISOString(), ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function tg(method, body, timeoutMs = 30_000) {
  const res = await fetch(`${API}/${method}`, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify(body ?? {}),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const json = await res.json();
  if (!json.ok) throw new Error(`${method}: ${json.error_code} ${json.description}`);
  return json.result;
}

function chatKey(u) {
  const inner =
    u.message ?? u.edited_message ?? u.callback_query?.message ?? u.my_chat_member ?? null;
  const chat = inner?.chat?.id;
  const from =
    u.callback_query?.from?.id ?? u.pre_checkout_query?.from?.id ?? u.subscription?.user?.id;
  return String(chat ?? from ?? 'other');
}

async function deliver(update) {
  for (let attempt = 1; attempt <= MAX_ATTEMPTS || aboutMoney(update); attempt++) {
    try {
      const res = await fetch(TARGET, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'x-telegram-bot-api-secret-token': SECRET,
        },
        body: JSON.stringify(update),
      });
      if (res.ok) {
        // Только тип и номер: текст человека в журнал не пишется.
        const kind = Object.keys(update).find((k) => k !== 'update_id');
        log(`апдейт ${update.update_id} (${kind}) → бот ${res.status}`);
        return;
      }
      if (res.status === 401) log('бот отверг секрет (401): BOT_WEBHOOK_SECRET не совпадает');
      else log(`апдейт ${update.update_id}: бот ответил ${res.status}, попытка ${attempt}`);
    } catch (err) {
      log(
        `апдейт ${update.update_id}: бот недоступен (${err.cause?.code ?? err.message}), попытка ${attempt}`,
      );
    }
    await sleep(Math.min(2_000 * attempt, 30_000));
  }
  log(`апдейт ${update.update_id} не доставлен за ${MAX_ATTEMPTS} попыток — пропущен`);
}

// Принятые от Telegram, но ещё не отданные боту. Подтверждаем Telegram
// только то, что бот принял: при падении опросчика остальное придёт снова.
const pending = new Set();
const chains = new Map();
function enqueue(update) {
  pending.add(update.update_id);
  const key = chatKey(update);
  const prev = chains.get(key) ?? Promise.resolve();
  const next = prev.then(() => deliver(update));
  chains.set(key, next);
  next.finally(() => {
    pending.delete(update.update_id);
    if (chains.get(key) === next) chains.delete(key);
  });
}

let stopping = false;
for (const sig of ['SIGTERM', 'SIGINT']) {
  process.on(sig, async () => {
    stopping = true;
    log('останавливаюсь, дожидаюсь передачи');
    await Promise.allSettled([...chains.values()]);
    process.exit(0);
  });
}

async function main() {
  for (;;) {
    try {
      const info = await tg('getWebhookInfo');
      if (info.url) {
        log(`снимаю вебхук ${info.url} (ожидает ${info.pending_update_count})`);
        await tg('deleteWebhook', { drop_pending_updates: false });
      }
      const me = await tg('getMe');
      log(`опрашиваю @${me.username} → ${TARGET}`);
      break;
    } catch (err) {
      log('нет связи с Telegram:', err.cause?.code ?? err.message);
      await sleep(10_000);
    }
  }

  let next = 0;
  while (!stopping) {
    try {
      const updates = await tg(
        'getUpdates',
        { offset: Math.min(next, ...pending), timeout: 50, allowed_updates: ALLOWED },
        65_000,
      );
      const fresh = updates.filter((u) => u.update_id >= next);
      for (const u of fresh) {
        next = u.update_id + 1;
        enqueue(u);
      }
      // Неподтверждённые Telegram отдаёт сразу и снова: не крутимся вхолостую.
      if (updates.length > 0 && fresh.length === 0) await sleep(1_000);
    } catch (err) {
      log('getUpdates:', err.cause?.code ?? err.message);
      await sleep(5_000);
    }
  }
}

main();
