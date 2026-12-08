import { validateConfig } from '@gateway/shared';
import { resolveSecrets } from '../config.js';

/** A small accounts-enabled configuration for tests; the worker is unreachable. */
export function accountsConfig(overrides: Record<string, unknown> = {}) {
  return resolveSecrets(
    validateConfig({
      logging: { level: 'silent' },
      health: { probeTimeoutMs: 50 },
      database: {},
      accounts: { session: { secureCookie: false } },
      models: [
        {
          id: 'm',
          capabilities: ['chat', 'streaming'],
          contextWindow: 8192,
          qualitySource: 'placeholder',
          quality: {},
          baseline: { ttftMs: 0, tokensPerSec: 1 },
        },
      ],
      workers: [
        {
          id: 'w',
          baseUrl: 'http://127.0.0.1:1',
          backend: 'mock',
          models: { m: 'm' },
          maxConcurrency: 1,
        },
      ],
      ...overrides,
    }),
    { MONGODB_URI: 'mongodb://unused' },
  );
}
