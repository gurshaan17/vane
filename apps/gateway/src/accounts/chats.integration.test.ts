import { afterEach, describe, expect, it } from 'vitest';
import { harness, type Harness } from './harness.js';
import { CHAT_LIMITS } from './chats.js';

const open: Harness[] = [];
afterEach(async () => {
  for (const h of open.splice(0)) await h.close();
});
async function setup() {
  const h = await harness();
  open.push(h);
  return h;
}

const conversation = {
  title: '  Weather vanes  ',
  model: 'gemini/gemini-3.1-flash-lite',
  messages: [
    { role: 'user', content: 'What is a weather vane?' },
    {
      role: 'assistant',
      content: 'It shows the wind direction.',
      meta: {
        model: 'gemini/gemini-3.1-flash-lite',
        inputTokens: 12,
        outputTokens: 20,
        costMicros: 37,
        cached: false,
        // Unknown fields are dropped, never stored.
        secret: 'drop me',
      },
    },
  ],
};

describe('playground conversations', () => {
  it('saves, lists, opens, replaces and deletes a conversation', async () => {
    const { app, signup } = await setup();
    const cookie = await signup('ada@example.com');
    const put = (id: string, payload: unknown) =>
      app.inject({
        method: 'PUT',
        url: `/account/chats/${id}`,
        payload: payload as object,
        headers: { cookie, 'content-type': 'application/json' },
      });
    const get = (url: string) => app.inject({ url, headers: { cookie } });

    expect((await get('/account/chats')).json()).toEqual({ chats: [] });
    const saved = await put('3f1c-uuid', conversation);
    expect(saved.statusCode).toBe(200);
    expect(saved.headers['cache-control']).toBe('no-store');
    expect(saved.json().chat).toMatchObject({
      id: '3f1c-uuid',
      title: 'Weather vanes',
      model: 'gemini/gemini-3.1-flash-lite',
    });

    const listed = (await get('/account/chats')).json().chats;
    expect(listed).toHaveLength(1);
    expect(listed[0]).not.toHaveProperty('messages');

    const opened = (await get('/account/chats/3f1c-uuid')).json().chat;
    expect(opened.messages).toEqual([
      conversation.messages[0],
      {
        ...conversation.messages[1],
        meta: {
          model: 'gemini/gemini-3.1-flash-lite',
          inputTokens: 12,
          outputTokens: 20,
          costMicros: 37,
          cached: false,
        },
      },
    ]);

    const longer = {
      ...conversation,
      messages: [
        ...conversation.messages,
        { role: 'user', content: 'Thanks' },
        { role: 'assistant', content: '', meta: { error: 'The reply failed' } },
      ],
    };
    expect((await put('3f1c-uuid', longer)).statusCode).toBe(200);
    const reopened = (await get('/account/chats/3f1c-uuid')).json().chat;
    expect(reopened.messages).toHaveLength(4);
    expect(reopened.createdAt).toBe(opened.createdAt);

    const removed = await app.inject({
      method: 'DELETE',
      url: '/account/chats/3f1c-uuid',
      headers: { cookie },
    });
    expect(removed.statusCode).toBe(204);
    expect((await get('/account/chats/3f1c-uuid')).statusCode).toBe(404);
    expect(
      (
        await app.inject({
          method: 'DELETE',
          url: '/account/chats/3f1c-uuid',
          headers: { cookie },
        })
      ).json().error.code,
    ).toBe('chat_not_found');
  });

  it('keeps each account to its own conversations', async () => {
    const { app, signup } = await setup();
    const ada = await signup('ada@example.com');
    const bob = await signup('bob@example.com');
    await app.inject({
      method: 'PUT',
      url: '/account/chats/shared-id',
      payload: conversation,
      headers: { cookie: ada, 'content-type': 'application/json' },
    });
    expect(
      (
        await app.inject({ url: '/account/chats', headers: { cookie: bob } })
      ).json().chats,
    ).toEqual([]);
    const peek = await app.inject({
      url: '/account/chats/shared-id',
      headers: { cookie: bob },
    });
    expect(peek.statusCode).toBe(404);
    const wipe = await app.inject({
      method: 'DELETE',
      url: '/account/chats/shared-id',
      headers: { cookie: bob },
    });
    expect(wipe.statusCode).toBe(404);
  });

  it('needs a session, a JSON body and a valid conversation', async () => {
    const { app, signup } = await setup();
    expect((await app.inject({ url: '/account/chats' })).statusCode).toBe(401);
    const cookie = await signup('ada@example.com');
    const put = (id: string, payload: unknown, type = 'application/json') =>
      app.inject({
        method: 'PUT',
        url: `/account/chats/${id}`,
        payload:
          typeof payload === 'string' ? payload : JSON.stringify(payload),
        headers: { cookie, 'content-type': type },
      });
    expect((await put('ok', conversation, 'text/plain')).statusCode).toBe(415);
    const errors = async (id: string, payload: unknown) => {
      const response = await put(id, payload);
      return [response.statusCode, response.json().error.message];
    };
    expect((await errors('bad id!', conversation))[0]).toBe(400);
    expect(await errors('ok', { ...conversation, title: ' ' })).toEqual([
      400,
      'title must not be empty',
    ]);
    expect(await errors('ok', { ...conversation, messages: 'x' })).toEqual([
      400,
      'messages must be an array',
    ]);
    expect(
      await errors('ok', {
        ...conversation,
        messages: [{ role: 'system', content: 'x' }],
      }),
    ).toEqual([400, 'messages[0].role must be user or assistant']);
    expect(
      (
        await errors('ok', {
          ...conversation,
          messages: Array.from({ length: CHAT_LIMITS.messages + 1 }, () => ({
            role: 'user',
            content: 'x',
          })),
        })
      )[0],
    ).toBe(400);
  });

  it('accepts conversations larger than an API request, up to its own limit', async () => {
    const { app, signup } = await setup();
    const cookie = await signup('ada@example.com');
    // About 1.5 MB: over the 1 MiB API body limit, under the chat limit.
    const big = {
      ...conversation,
      messages: Array.from({ length: 10 }, (_, i) => ({
        role: i % 2 ? 'assistant' : 'user',
        content: 'x'.repeat(150_000),
      })),
    };
    const response = await app.inject({
      method: 'PUT',
      url: '/account/chats/big',
      payload: big,
      headers: { cookie, 'content-type': 'application/json' },
    });
    expect(response.statusCode).toBe(200);
  });
});
