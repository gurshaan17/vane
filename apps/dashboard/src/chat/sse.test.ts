import { describe, expect, it } from 'vitest';
import { readEvents } from './sse.js';

function stream(...chunks: string[]) {
  const encoder = new TextEncoder();
  return new ReadableStream<Uint8Array>({
    start(controller) {
      for (const chunk of chunks) controller.enqueue(encoder.encode(chunk));
      controller.close();
    },
  });
}

async function all(body: ReadableStream<Uint8Array>) {
  const events = [];
  for await (const event of readEvents(body)) events.push(event);
  return events;
}

describe('readEvents', () => {
  it('reassembles events split across chunks', async () => {
    expect(
      await all(stream('data: {"a"', ':1}\n', '\ndata: [DONE]\n\n')),
    ).toEqual([
      { event: 'message', data: '{"a":1}' },
      { event: 'message', data: '[DONE]' },
    ]);
  });
  it('reads named events, CRLF, comments and multi-line data', async () => {
    expect(
      await all(
        stream(
          ': keep-alive\r\n\r\nevent: error\r\ndata: one\r\ndata: two\r\n\r\n',
        ),
      ),
    ).toEqual([{ event: 'error', data: 'one\ntwo' }]);
  });
  it('keeps a final event without a trailing blank line', async () => {
    expect(await all(stream('data: last'))).toEqual([
      { event: 'message', data: 'last' },
    ]);
  });
});
