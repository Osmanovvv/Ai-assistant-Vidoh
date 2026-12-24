import { Agent } from 'node:https';

import { describe, expect, it } from 'vitest';

import { telegramClientOptions } from './proxy.js';

describe('telegramClientOptions', () => {
  it('без прокси и адреса — настройки grammY по умолчанию', () => {
    expect(telegramClientOptions(undefined, {})).toBeUndefined();
  });

  it('адрес Bot API передаётся как есть', () => {
    expect(telegramClientOptions('http://stub', {})).toEqual({ apiRoot: 'http://stub' });
  });

  it('с HTTPS_PROXY grammY получает агент, знающий прокси', () => {
    const options = telegramClientOptions(undefined, { HTTPS_PROXY: 'http://proxy:8888' });
    expect(options?.baseFetchConfig?.['agent']).toBeInstanceOf(Agent);
  });
});
