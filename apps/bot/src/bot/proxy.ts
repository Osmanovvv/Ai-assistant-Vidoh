import { Agent } from 'node:https';

import type { ApiClientOptions } from 'grammy';

/**
 * Канал к Bot API через HTTP-прокси, если он задан в окружении (14.11.2026).
 *
 * Сервер 31.192.111.33 до api.telegram.org напрямую не достаёт, и все
 * вызовы идут через прокси из `HTTPS_PROXY`. Глобальный `fetch` подхватывает
 * его сам при `NODE_USE_ENV_PROXY=1` (так качаются голосовые), а grammY
 * ходит через node-fetch со своим keep-alive агентом и прокси не видит:
 * проверено на образе — «Network request for 'getMe' failed!». Агент Node с
 * `proxyEnv` читает те же `HTTPS_PROXY`/`NO_PROXY`, так что настройка одна.
 *
 * Без прокси в окружении поведение прежнее: агент grammY по умолчанию.
 */
export function telegramClientOptions(
  apiRoot: string | undefined,
  env: NodeJS.ProcessEnv = process.env,
): ApiClientOptions | undefined {
  const proxy = env['HTTPS_PROXY'] ?? env['https_proxy'];
  const options: ApiClientOptions = {
    ...(apiRoot === undefined ? {} : { apiRoot }),
    ...(proxy === undefined || proxy === ''
      ? {}
      : {
          baseFetchConfig: {
            compress: true,
            agent: new Agent({ keepAlive: true, proxyEnv: env }),
          },
        }),
  };
  return Object.keys(options).length === 0 ? undefined : options;
}
