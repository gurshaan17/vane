import { afterEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './harness.js';
import { ADMIN_SECRET } from './test-config.js';

const open: Harness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});

/** m costs $1 in and $4 out per million tokens; the markup is 10%. */
const charge = (input: number, output: number) =>
  Math.ceil(Math.round((input * 1 + output * 4) * 1.1 * 1e6) / 1e6);

async function setup(overrides: Record<string, unknown> = {}) {
  const h = await harness(overrides);
  open.push(h);
  const cookie = await h.signup('ada@example.com');
  const [user] = h.store.users.values();
  const chat = async (
    body: Record<string, unknown> = {},
    headers: Record<string, string> = { cookie },
  ) => {
    const response = await h.post(
      '/v1/chat/completions',
      { model: 'm', messages: [{ role: 'user', content: 'hi' }], ...body },
      headers,
    );
    await h.app.runtime.billing!.idle();
    return response;
  };
  const charges = () =>
    h.store.ledger.filter((entry) => entry.reason === 'request');
  return { ...h, cookie, user, chat, charges };
}

describe('billing accounts per request', () => {
  it('charges actual usage plus markup and records it', async () => {
    const { chat, user, charges, store } = await setup();
    const response = await chat();
    expect(response.statusCode).toBe(200);
    const cost = charge(100, 50);
    expect(cost).toBe(330);
    expect(user.balance).toBe(1_000_000 - cost);
    expect(charges()).toEqual([
      expect.objectContaining({
        delta: -cost,
        model: 'm',
        inputTokens: 100,
        outputTokens: 50,
        balanceAfter: 1_000_000 - cost,
        requestId: response.headers['x-request-id'],
      }),
    ]);
    expect(store.holds.get(user.id)).toEqual([]);
  });

  it('charges streams from their final usage', async () => {
    const { chat, user, charges } = await setup();
    const response = await chat({ stream: true });
    expect(response.statusCode).toBe(200);
    expect(response.body).toContain('[DONE]');
    expect(user.balance).toBe(1_000_000 - charge(100, 50));
    expect(charges()).toHaveLength(1);
  });

  it('bills thinking tokens that only total_tokens counts', async () => {
    const { chat, user, worker } = await setup();
    worker.usage = {
      prompt_tokens: 100,
      completion_tokens: 50,
      total_tokens: 400,
    };
    await chat();
    expect(user.balance).toBe(1_000_000 - charge(100, 300));
  });

  it('estimates a stream that ends without usage from its text', async () => {
    const { chat, user, worker, charges } = await setup();
    worker.usage = null;
    worker.breakAfter = 2;
    const response = await chat({ stream: true });
    // The client got the first words, then an error event.
    expect(response.body).toContain('"lo"');
    expect(response.body).toContain('event: error');
    // "hel" + "lo" is 5 characters: 2 output tokens at four characters each.
    const [entry] = charges();
    expect(entry.outputTokens).toBe(2);
    expect(entry.inputTokens).toBeGreaterThan(0);
    expect(user.balance).toBe(
      1_000_000 - charge(entry.inputTokens!, entry.outputTokens!),
    );
  });

  it('refuses with 402 when the balance cannot cover the worst case', async () => {
    const { chat, user, worker, charges } = await setup();
    user.balance = 1_000;
    // Without max_tokens, 8192 output tokens are held: about $0.036.
    const refused = await chat();
    expect(refused.statusCode).toBe(402);
    expect(refused.json().error).toMatchObject({
      code: 'insufficient_credits',
      type: 'insufficient_quota',
    });
    expect(refused.json().error.message).toMatch(/up to \$0\.036/);
    expect(worker.calls).toHaveLength(0);
    expect(user.balance).toBe(1_000);
    // A small max_tokens fits; only the actual usage is charged.
    const allowed = await chat({ max_tokens: 60 });
    expect(allowed.statusCode).toBe(200);
    expect(user.balance).toBe(1_000 - charge(100, 50));
    expect(charges()).toHaveLength(1);
  });

  it('lets usage beyond the hold leave a small debt, then refuses', async () => {
    const { chat, user, worker } = await setup();
    user.balance = 2_000;
    worker.usage = {
      prompt_tokens: 100,
      completion_tokens: 1000,
      total_tokens: 1100,
    };
    expect((await chat({ max_tokens: 100 })).statusCode).toBe(200);
    expect(user.balance).toBe(2_000 - charge(100, 1000));
    expect(user.balance).toBeLessThan(0);
    expect((await chat({ max_tokens: 1 })).statusCode).toBe(402);
  });

  it('returns the hold in full when the request fails before any output', async () => {
    const { chat, user, charges, worker } = await setup();
    worker.usage = null;
    worker.breakAfter = 0;
    const broken = await chat({ stream: true });
    expect(broken.statusCode).toBe(502);
    worker.breakAfter = undefined;
    const unknown = await chat({ model: 'n' });
    expect(unknown.statusCode).toBe(403);
    const invalid = await chat({ messages: 'nope' });
    expect(invalid.statusCode).toBe(400);
    expect(user.balance).toBe(1_000_000);
    expect(charges()).toEqual([]);
  });

  it('does not bill configured keys', async () => {
    const { chat, user, store } = await setup();
    const response = await chat(
      {},
      { authorization: `Bearer ${ADMIN_SECRET}` },
    );
    expect(response.statusCode).toBe(200);
    expect(store.ledger.filter((e) => e.reason === 'request')).toEqual([]);
    expect(user.balance).toBe(1_000_000);
  });

  it('serves repeated deterministic requests from the cache for free', async () => {
    const { chat, user, worker, charges } = await setup();
    const first = await chat({ temperature: 0 });
    const second = await chat({ temperature: 0 });
    expect(first.headers['x-gateway-cache']).toBe('miss');
    expect(second.headers['x-gateway-cache']).toBe('hit');
    expect(worker.calls).toHaveLength(1);
    expect(charges()).toHaveLength(1);
    expect(user.balance).toBe(1_000_000 - charge(100, 50));
  });

  it('charges auto by the model it picked', async () => {
    const { chat, charges } = await setup();
    const response = await chat({ model: 'auto' });
    expect(response.headers['x-gateway-model']).toBe('m');
    expect(charges()[0].model).toBe('m');
  });
});
