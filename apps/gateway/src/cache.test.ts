import { describe, expect, it } from 'vitest';
import {
  MemoryCacheStore,
  StreamCapture,
  canonicalJson,
  entryFromCompletion,
  replayEvents,
  reuseKey,
  type ReuseInput,
} from './cache.js';
import { SSEInspector } from './streaming.js';

const input = (overrides: Partial<ReuseInput> = {}): ReuseInput => ({
  endpoint: 'chat',
  keyId: 'team',
  priority: 'balanced',
  body: {
    model: 'm',
    messages: [{ role: 'user', content: 'hi' }],
    temperature: 0,
  },
  bypass: false,
  routingOverride: false,
  requireDeterministic: true,
  revision: 'r1',
  ...overrides,
});
const keyOf = (overrides: Partial<ReuseInput> = {}) => {
  const result = reuseKey(input(overrides));
  if (!('key' in result)) throw new Error(`bypassed: ${result.bypass}`);
  return result.key;
};
const withBody = (extra: Record<string, unknown>) =>
  input({ body: { ...input().body, ...extra } });

const completion = (
  content = 'hello',
  extra: Record<string, unknown> = {},
) => ({
  id: 'c1',
  object: 'chat.completion',
  created: 1,
  model: 'm',
  choices: [
    {
      index: 0,
      message: { role: 'assistant', content },
      finish_reason: 'stop',
      ...extra,
    },
  ],
  usage: { prompt_tokens: 2, completion_tokens: 3, total_tokens: 5 },
});

describe('canonical keys', () => {
  it('sorts keys recursively and rejects unrepresentable values', () => {
    expect(
      canonicalJson({ b: 1, a: { d: [1, { f: 2, e: 3 }], c: null } }),
    ).toBe('{"a":{"c":null,"d":[1,{"e":3,"f":2}]},"b":1}');
    expect(canonicalJson({ a: undefined, b: 1 })).toBe('{"b":1}');
    expect(() => canonicalJson({ a: Number.NaN })).toThrow();
    expect(() => canonicalJson({ a: new Date(0) })).toThrow();
  });

  it('ignores member order and transport-only fields', () => {
    const base = keyOf();
    expect(
      keyOf({
        body: {
          temperature: 0,
          messages: [{ content: 'hi', role: 'user' }],
          model: 'm',
          stream: true,
          stream_options: { include_usage: true },
          gateway: { priority: 'balanced' },
        },
      }),
    ).toBe(base);
  });

  it('separates every output-affecting field, namespace and policy input', () => {
    const variants: Array<Partial<ReuseInput>> = [
      { keyId: 'other' },
      { priority: 'high_quality' },
      { task: 'code' },
      { endpoint: 'completion' },
      { revision: 'r2' },
      ...[
        { model: 'auto' },
        { messages: [{ role: 'user', content: 'hi!' }] },
        { temperature: 0, seed: 1 },
        { top_p: 0.5 },
        { max_tokens: 10 },
        { max_completion_tokens: 10 },
        { stop: ['x'] },
        { response_format: { type: 'json_object' } },
        // An unknown field might change output, so it is key material too.
        { some_new_param: true },
      ].map((extra) => ({ body: { ...input().body, ...extra } })),
    ];
    const keys = new Set([keyOf(), ...variants.map((v) => keyOf(v))]);
    expect(keys.size).toBe(variants.length + 1);
  });

  it('applies eligibility rules', () => {
    const bypass = (value: ReuseInput) => {
      const result = reuseKey(value);
      return 'bypass' in result ? result.bypass : undefined;
    };
    expect(bypass(input({ bypass: true }))).toBe('requested');
    expect(bypass(input({ routingOverride: true }))).toBe('routing_override');
    expect(bypass(withBody({ tools: [{ type: 'function' }] }))).toBe('tools');
    expect(bypass(withBody({ functions: [{ name: 'f' }] }))).toBe('tools');
    expect(
      bypass(
        withBody({
          messages: [
            { role: 'user', content: 'x' },
            { role: 'tool', content: 'y', tool_call_id: '1' },
          ],
        }),
      ),
    ).toBe('tools');
    expect(bypass(withBody({ tools: [] }))).toBeUndefined();
    expect(bypass(withBody({ n: 2 }))).toBe('multiple_choices');
    expect(bypass(withBody({ n: 1 }))).toBeUndefined();
    expect(bypass(withBody({ temperature: 0.7 }))).toBe('nondeterministic');
    expect(bypass(withBody({ temperature: 0.7, seed: 4 }))).toBeUndefined();
    expect(
      bypass({
        ...withBody({ temperature: 0.7 }),
        requireDeterministic: false,
      }),
    ).toBeUndefined();
  });
});

describe('entries and replay', () => {
  it('stores only complete successful completions', () => {
    expect(entryFromCompletion(completion(), 'm')).toMatchObject({
      model: 'm',
      finishReasons: ['stop'],
      usage: { total_tokens: 5 },
    });
    expect(
      entryFromCompletion(completion('x', { finish_reason: 'length' }), 'm'),
    ).toBeDefined();
    for (const finish of [null, 'tool_calls', 'content_filter'])
      expect(
        entryFromCompletion(completion('x', { finish_reason: finish }), 'm'),
      ).toBeUndefined();
    expect(entryFromCompletion({ choices: [] }, 'm')).toBeUndefined();
    expect(entryFromCompletion('text', 'm')).toBeUndefined();
  });

  it('replays a text completion as valid SSE with usage', () => {
    const entry = entryFromCompletion(completion('hello world'), 'm')!;
    const events = replayEvents(entry, true)!;
    const inspector = new SSEInspector();
    const capture = new StreamCapture(1 << 20);
    const collecting = new SSEInspector((data) => capture.push(data));
    for (const event of events) {
      inspector.push(Buffer.from(event));
      collecting.push(Buffer.from(event));
    }
    expect(inspector.done).toBe(true);
    expect(inspector.tokenSeen).toBe(true);
    expect(inspector.usage).toEqual(completion().usage);
    // Round trip: the replayed stream reconstructs the same answer.
    const rebuilt = capture.toEntry('m')!;
    expect(rebuilt.body.choices).toEqual([
      {
        index: 0,
        message: { role: 'assistant', content: 'hello world' },
        logprobs: null,
        finish_reason: 'stop',
      },
    ]);
    expect(rebuilt.usage).toEqual(entry.usage);
    // Without include_usage no usage chunk is sent.
    expect(replayEvents(entry, false)!.join('')).not.toContain('"usage"');
  });

  it('refuses lossy replay', () => {
    const tools = entryFromCompletion(
      completion('x', {
        message: {
          role: 'assistant',
          content: null,
          tool_calls: [{ id: '1' }],
        },
      }),
      'm',
    )!;
    expect(replayEvents(tools, false)).toBeUndefined();
    const logprobs = entryFromCompletion(
      completion('x', { logprobs: { content: [] } }),
      'm',
    )!;
    expect(replayEvents(logprobs, false)).toBeUndefined();
    // vLLM-style empty fields are fine.
    const empties = entryFromCompletion(
      completion('x', {
        logprobs: null,
        stop_reason: null,
        message: {
          role: 'assistant',
          content: 'x',
          tool_calls: [],
          reasoning_content: null,
        },
      }),
      'm',
    )!;
    expect(replayEvents(empties, false)).toBeDefined();
    const noUsage = entryFromCompletion(
      { ...completion(), usage: undefined },
      'm',
    )!;
    expect(replayEvents(noUsage, false)).toBeDefined();
    expect(replayEvents(noUsage, true)).toBeUndefined();
  });
});

describe('stream capture', () => {
  const chunk = (choices: unknown[], extra = {}) =>
    JSON.stringify({ id: 's', created: 2, model: 'm', choices, ...extra });

  it('reconstructs a clean text stream', () => {
    const capture = new StreamCapture(1 << 20);
    for (const data of [
      chunk([{ index: 0, delta: { role: 'assistant' }, finish_reason: null }]),
      chunk([{ index: 0, delta: { content: 'a' }, finish_reason: null }]),
      chunk([{ index: 0, delta: { content: 'b' }, finish_reason: null }]),
      chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]),
      chunk([], { usage: { total_tokens: 4 } }),
      '[DONE]',
    ])
      capture.push(data);
    const entry = capture.toEntry('canonical')!;
    expect(entry.model).toBe('canonical');
    expect(entry.body).toMatchObject({
      id: 's',
      object: 'chat.completion',
      choices: [{ message: { content: 'ab' }, finish_reason: 'stop' }],
      usage: { total_tokens: 4 },
    });
  });

  it('rejects tool deltas, extra choices, missing finish and oversize streams', () => {
    const build = (events: string[], max = 1 << 20) => {
      const capture = new StreamCapture(max);
      events.forEach((event) => capture.push(event));
      return capture.toEntry('m');
    };
    const stop = chunk([{ index: 0, delta: {}, finish_reason: 'stop' }]);
    expect(
      build([
        chunk([{ index: 0, delta: { tool_calls: [{ index: 0 }] } }]),
        stop,
      ]),
    ).toBeUndefined();
    expect(
      build([chunk([{ index: 1, delta: { content: 'x' } }]), stop]),
    ).toBeUndefined();
    expect(
      build([
        chunk([
          { index: 0, delta: { content: 'x' } },
          { index: 1, delta: {} },
        ]),
      ]),
    ).toBeUndefined();
    expect(
      build([chunk([{ index: 0, delta: { content: 'x' } }])]),
    ).toBeUndefined();
    expect(build(['not json', stop])).toBeUndefined();
    expect(
      build([chunk([{ index: 0, delta: { content: 'x' } }]), stop], 10),
    ).toBeUndefined();
    expect(
      build([chunk([{ index: 0, delta: { content: 'x' } }]), stop]),
    ).toBeDefined();
  });
});

describe('MemoryCacheStore', () => {
  const entry = (bytes: number) => ({
    ...entryFromCompletion(completion(), 'm')!,
    bytes,
  });
  const store = (overrides = {}) => {
    let now = 0;
    const cache = new MemoryCacheStore(
      {
        maxEntries: 3,
        maxEntryBytes: 100,
        maxTotalBytes: 250,
        ttlMs: 1000,
        ...overrides,
      },
      () => now,
    );
    return { cache, advance: (ms: number) => (now += ms) };
  };

  it('evicts least recently used entries by count', () => {
    const { cache } = store();
    for (const key of ['a', 'b', 'c']) cache.set(key, entry(10));
    cache.get('a'); // a becomes most recent; b is now oldest
    cache.set('d', entry(10));
    expect(cache.get('b')).toBeUndefined();
    expect(['a', 'c', 'd'].every((key) => cache.get(key))).toBe(true);
    expect(cache.size).toBe(3);
  });

  it('evicts by total bytes and refuses oversized entries', () => {
    const { cache } = store();
    expect(cache.set('big', entry(101))).toBe(false);
    cache.set('a', entry(100));
    cache.set('b', entry(100));
    cache.set('c', entry(100));
    expect(cache.get('a')).toBeUndefined();
    expect(cache.bytes).toBe(200);
    cache.set('b', entry(50)); // replacing an entry adjusts the byte total
    expect(cache.bytes).toBe(150);
  });

  it('expires entries after the TTL', () => {
    const { cache, advance } = store();
    cache.set('a', entry(10));
    advance(999);
    expect(cache.get('a')).toBeDefined();
    advance(1);
    expect(cache.get('a')).toBeUndefined();
    expect(cache.size).toBe(0);
    expect(cache.bytes).toBe(0);
  });
});
