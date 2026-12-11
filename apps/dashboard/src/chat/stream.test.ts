import { describe, expect, it, vi } from 'vitest';
import { streamChat } from './stream.js';

const sse = (events: string[], headers: Record<string, string> = {}) =>
  vi.fn(
    async () =>
      new Response(events.join(''), {
        status: 200,
        headers: { 'content-type': 'text/event-stream', ...headers },
      }),
  );
const chunk = (body: unknown) => `data: ${JSON.stringify(body)}\n\n`;

describe('streamChat', () => {
  it('streams text and reads the model and billed usage', async () => {
    const fetcher = sse(
      [
        chunk({ model: 'a', choices: [{ delta: { content: 'Hel' } }] }),
        chunk({
          choices: [{ delta: { content: 'lo' }, finish_reason: 'stop' }],
        }),
        chunk({
          choices: [],
          usage: { prompt_tokens: 5, completion_tokens: 2, total_tokens: 20 },
        }),
        'data: [DONE]\n\n',
      ],
      { 'x-gateway-model': 'g/a', 'x-gateway-cache': 'miss' },
    );
    let text = '';
    const result = await streamChat(
      {
        model: 'auto',
        messages: [{ role: 'user', content: 'hi' }],
        signal: new AbortController().signal,
      },
      (piece) => (text += piece),
      fetcher,
    );
    expect(text).toBe('Hello');
    expect(result).toEqual({
      model: 'g/a',
      cached: false,
      finishReason: 'stop',
      usage: { inputTokens: 5, outputTokens: 15 },
    });
    const body = JSON.parse(
      (fetcher.mock.calls[0] as unknown as [string, RequestInit])[1]
        .body as string,
    ) as Record<string, unknown>;
    expect(body).toMatchObject({
      stream: true,
      stream_options: { include_usage: true },
    });
  });

  it('falls back to the chunk model without the header', async () => {
    const result = await streamChat(
      { model: 'm', messages: [], signal: new AbortController().signal },
      () => {},
      sse([chunk({ model: 'upstream', choices: [] }), 'data: [DONE]\n\n']),
    );
    expect(result.model).toBe('upstream');
  });

  it('reports cache hits', async () => {
    const result = await streamChat(
      { model: 'm', messages: [], signal: new AbortController().signal },
      () => {},
      sse(['data: [DONE]\n\n'], { 'x-gateway-cache': 'hit' }),
    );
    expect(result.cached).toBe(true);
  });

  it('reads the routing explanation and the fallback flag', async () => {
    const routing = {
      requested: 'auto',
      task: 'code',
      taskSource: 'rule',
      signal: 'python',
      priority: 'balanced',
    };
    const result = await streamChat(
      { model: 'auto', messages: [], signal: new AbortController().signal },
      () => {},
      sse(['data: [DONE]\n\n'], {
        'x-gateway-explain': encodeURIComponent(JSON.stringify(routing)),
        'x-gateway-fallback': 'true',
      }),
    );
    expect(result.routing).toEqual({ ...routing, fallback: true });
    const garbled = await streamChat(
      { model: 'auto', messages: [], signal: new AbortController().signal },
      () => {},
      sse(['data: [DONE]\n\n'], { 'x-gateway-explain': '%E0%A4%A' }),
    );
    expect(garbled.routing).toBeUndefined();
  });

  it('turns error replies and mid-stream errors into ApiErrors', async () => {
    const refused = vi.fn(
      async () =>
        new Response(
          JSON.stringify({
            error: { code: 'insufficient_credits', message: 'Top up' },
          }),
          { status: 402 },
        ),
    );
    const request = {
      model: 'm',
      messages: [],
      signal: new AbortController().signal,
    };
    await expect(streamChat(request, () => {}, refused)).rejects.toMatchObject({
      status: 402,
      code: 'insufficient_credits',
      message: 'Top up',
    });
    await expect(
      streamChat(
        request,
        () => {},
        sse([
          `event: error\ndata: ${JSON.stringify({ error: { message: 'Worker failed' } })}\n\n`,
        ]),
      ),
    ).rejects.toMatchObject({ message: 'Worker failed' });
  });

  it('returns what arrived when stopped', async () => {
    const controller = new AbortController();
    const encoder = new TextEncoder();
    const fetcher = vi.fn(
      async () =>
        new Response(
          new ReadableStream({
            start(stream) {
              stream.enqueue(
                encoder.encode(
                  chunk({ choices: [{ delta: { content: 'par' } }] }),
                ),
              );
              controller.signal.addEventListener('abort', () =>
                stream.error(new DOMException('aborted', 'AbortError')),
              );
            },
          }),
        ),
    );
    let text = '';
    const result = await streamChat(
      { model: 'm', messages: [], signal: controller.signal },
      (piece) => {
        text += piece;
        controller.abort();
      },
      fetcher,
    );
    expect(text).toBe('par');
    expect(result.usage).toBeUndefined();
  });
});
