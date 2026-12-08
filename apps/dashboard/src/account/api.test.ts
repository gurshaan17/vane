import { describe, expect, it, vi } from 'vitest';
import { ApiError, call } from './api.js';

const respond = (status: number, body?: unknown) =>
  vi.fn(
    async () =>
      new Response(body === undefined ? null : JSON.stringify(body), {
        status,
      }),
  );

describe('account API client', () => {
  it('sends JSON with the session cookie and parses the reply', async () => {
    const fetch = respond(200, { ok: 1 });
    expect(await call('POST', '/account/x', { a: 1 }, { fetch })).toEqual({
      ok: 1,
    });
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(init).toMatchObject({
      method: 'POST',
      credentials: 'same-origin',
      body: '{"a":1}',
      headers: { 'content-type': 'application/json' },
    });
  });
  it('sends no body or content type without a payload', async () => {
    const fetch = respond(204);
    expect(await call('DELETE', '/account/keys/1', undefined, { fetch })).toBe(
      undefined,
    );
    const [, init] = fetch.mock.calls[0] as unknown as [string, RequestInit];
    expect(init.body).toBeUndefined();
    expect(init.headers).not.toHaveProperty('content-type');
  });
  it('surfaces the gateway error code and message', async () => {
    const fetch = respond(409, {
      error: { code: 'email_taken', message: 'An account exists' },
    });
    await expect(call('POST', '/x', {}, { fetch })).rejects.toMatchObject({
      status: 409,
      code: 'email_taken',
      message: 'An account exists',
    });
  });
  it('explains server errors and lost connections plainly', async () => {
    await expect(
      call('GET', '/x', undefined, { fetch: respond(502, 'oops') }),
    ).rejects.toMatchObject({ status: 502, message: /unavailable/ });
    const offline = vi.fn(async () => {
      throw new TypeError('fetch failed');
    });
    const error = await call('GET', '/x', undefined, { fetch: offline }).catch(
      (e: unknown) => e,
    );
    expect(error).toBeInstanceOf(ApiError);
    expect(error).toMatchObject({ code: 'offline' });
  });
});
