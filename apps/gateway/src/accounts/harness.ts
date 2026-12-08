import { createApp } from '../app.js';
import { MemoryAccountStore } from './memory-store.js';
import type { AccountStore } from './store.js';
import { accountsConfig, fakeWorker, type FakeWorker } from './test-config.js';

type App = ReturnType<typeof createApp>;

export interface Harness {
  app: App;
  store: MemoryAccountStore;
  worker: FakeWorker;
  post(
    url: string,
    payload: unknown,
    headers?: Record<string, string | undefined>,
  ): Promise<Awaited<ReturnType<App['inject']>>>;
  /** Signs up and returns the session cookie. */
  signup(email: string): Promise<string>;
  close(): Promise<void>;
}

/** A gateway with accounts on the in-memory store and a fake worker. */
export async function harness(
  overrides: Record<string, unknown> = {},
  options: { store?: AccountStore } = {},
): Promise<Harness> {
  const worker = await fakeWorker();
  const store = new MemoryAccountStore();
  const app = createApp(accountsConfig(overrides, worker.url), {
    accountStore: options.store ?? store,
  });
  await app.ready();
  const post: Harness['post'] = (url, payload, headers = {}) =>
    app.inject({
      method: 'POST',
      url,
      payload: payload as object,
      headers: {
        'content-type': 'application/json',
        ...(headers as Record<string, string>),
      },
    });
  return {
    app,
    store,
    worker,
    post,
    async signup(email) {
      const response = await post('/account/signup', {
        email,
        password: 'long-enough-password',
      });
      if (response.statusCode !== 201)
        throw new Error(`signup failed: ${response.body}`);
      return String(response.headers['set-cookie']).split(';', 1)[0];
    },
    async close() {
      await app.close();
      await worker.close();
    },
  };
}
