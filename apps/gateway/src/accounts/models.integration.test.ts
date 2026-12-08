import { afterEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './harness.js';
import { ADMIN_SECRET } from './test-config.js';

const open: Harness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});

describe('models for accounts', () => {
  it('lists only priced models, with marked-up prices', async () => {
    const h = await harness();
    open.push(h);
    const cookie = await h.signup('ada@example.com');
    await h.app.runtime.current.dispatch.registry.start();
    const listed = await h.app.inject({
      url: '/v1/models',
      headers: { cookie },
    });
    expect(listed.json().data).toEqual([
      {
        id: 'm',
        object: 'model',
        created: 0,
        owned_by: 'gateway',
        pricing: { input_per_1m_usd: 1.1, output_per_1m_usd: 4.4 },
      },
      { id: 'auto', object: 'model', created: 0, owned_by: 'gateway' },
    ]);
    // A configured key still sees every model.
    const admin = await h.app.inject({
      url: '/v1/models',
      headers: { authorization: `Bearer ${ADMIN_SECRET}` },
    });
    expect(admin.json().data.map((model: { id: string }) => model.id)).toEqual([
      'm',
      'n',
      'auto',
    ]);
  });

  it('refuses unpriced models to accounts, and auto picks a priced one', async () => {
    const h = await harness();
    open.push(h);
    const cookie = await h.signup('ada@example.com');
    const ask = (model: string) =>
      h.post(
        '/v1/chat/completions',
        { model, messages: [{ role: 'user', content: 'hi' }] },
        { cookie },
      );
    const unpriced = await ask('n');
    expect(unpriced.statusCode).toBe(403);
    expect(unpriced.json().error.code).toBe('model_not_permitted');
    const auto = await ask('auto');
    expect(auto.statusCode).toBe(200);
    expect(auto.headers['x-gateway-model']).toBe('m');
  });
});
