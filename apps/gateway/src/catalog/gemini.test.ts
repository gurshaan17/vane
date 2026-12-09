import { describe, expect, it } from 'vitest';
import {
  buildCatalog,
  checkAvailability,
  listNativeModels,
  overridesSchema,
  selectCandidates,
  syncGemini,
  type Catalog,
  type NativeModel,
} from './gemini.js';

const API = 'https://gemini.test/v1beta';
const native = (
  name: string,
  extra: Partial<NativeModel> = {},
): NativeModel => ({
  name: `models/${name}`,
  displayName: name,
  description: name,
  inputTokenLimit: 1048576,
  outputTokenLimit: 65536,
  supportedGenerationMethods: ['generateContent', 'countTokens'],
  ...extra,
});
const noOverrides = overridesSchema.parse({});

/** A fetch stand-in: native listing pages plus per-model chat outcomes. */
function fakeApi(
  pages: NativeModel[][],
  chat: Record<string, number | 'network'> = {},
) {
  const calls: Array<{ url: string; headers: Record<string, string> }> = [];
  const fetcher = (async (input: string | URL, init?: RequestInit) => {
    const url = new URL(String(input));
    calls.push({
      url: url.toString(),
      headers: { ...(init?.headers as object) },
    });
    if (url.pathname.endsWith('/models')) {
      const index = Number(url.searchParams.get('pageToken') ?? 0);
      return Response.json({
        models: pages[index],
        ...(index + 1 < pages.length && { nextPageToken: String(index + 1) }),
      });
    }
    const { model } = JSON.parse(String(init?.body)) as { model: string };
    const outcome = chat[model] ?? 200;
    if (outcome === 'network') throw new TypeError('fetch failed');
    return outcome === 200
      ? Response.json({ choices: [{ message: { content: 'OK' } }] })
      : Response.json(
          [{ error: { code: outcome, message: `nope ${model}` } }],
          { status: outcome },
        );
  }) as typeof fetch;
  return { fetcher, calls };
}

describe('selecting candidates', () => {
  it('keeps a preview model only when it is named in include', () => {
    const models = [
      native('gemini-3.1-pro-preview'),
      native('gemini-3-flash-preview'),
    ];
    expect(selectCandidates(models, []).candidates).toEqual([]);
    const { candidates } = selectCandidates(
      models,
      [],
      ['gemini-3.1-pro-preview'],
    );
    expect(candidates.map((model) => model.name)).toEqual([
      'models/gemini-3.1-pro-preview',
    ]);
  });

  it('keeps stable chat models and says why the rest were skipped', () => {
    const { candidates, skipped } = selectCandidates(
      [
        native('gemini-3.5-flash'),
        native('gemma-4-31b-it'),
        native('gemini-3-flash-preview'),
        native('gemini-flash-latest'),
        native('gemini-2.0-flash-exp'),
        native('gemini-3.6-flash', { description: 'Experimental build' }),
        native('gemini-3.8-flash-tts'),
        native('gemini-3.1-flash-image'),
        native('lyria-3.5'),
        native('text-embedding-005', {
          supportedGenerationMethods: ['embedContent'],
        }),
        native('gemini-4-neon'),
        native('gemini-3.7-flash', { inputTokenLimit: undefined }),
      ],
      ['gemini-4-*'],
    );
    expect(candidates.map((model) => model.name)).toEqual([
      'models/gemini-3.5-flash',
      'models/gemma-4-31b-it',
    ]);
    expect(Object.fromEntries(skipped.map((s) => [s.name, s.reason]))).toEqual({
      'gemini-3-flash-preview': 'preview, experimental or moving alias',
      'gemini-flash-latest': 'preview, experimental or moving alias',
      'gemini-2.0-flash-exp': 'preview, experimental or moving alias',
      'gemini-3.6-flash': 'preview, experimental or moving alias',
      'gemini-3.8-flash-tts': 'not a chat model',
      'gemini-3.1-flash-image': 'not a chat model',
      'lyria-3.5': 'not a chat model',
      'text-embedding-005': 'does not generate content',
      'gemini-4-neon': 'excluded by gemini-4-*',
      'gemini-3.7-flash': 'no input token limit listed',
    });
  });
});

describe('talking to the Gemini API', () => {
  it('pages through the native list with the key in a header only', async () => {
    const { fetcher, calls } = fakeApi([[native('a')], [native('b')]]);
    const models = await listNativeModels('secret-key', API, fetcher);
    expect(models.map((model) => model.name)).toEqual(['models/a', 'models/b']);
    expect(calls).toHaveLength(2);
    for (const call of calls) {
      expect(call.url).not.toContain('secret-key');
      expect(call.headers['x-goog-api-key']).toBe('secret-key');
    }
  });

  it('explains a rejected key', async () => {
    const fetcher = (async () =>
      new Response('{}', { status: 403 })) as unknown as typeof fetch;
    await expect(listNativeModels('bad', API, fetcher)).rejects.toThrow(
      /HTTP 403 \(check GEMINI_API_KEY\)/,
    );
  });

  it.each([
    [200, 'available'],
    [400, 'unavailable'],
    [403, 'unavailable'],
    [404, 'unavailable'],
    [429, 'unknown'],
    [500, 'unknown'],
    ['network', 'unknown'],
  ] as const)('classifies a %s check as %s', async (outcome, status) => {
    const { fetcher, calls } = fakeApi([], { m: outcome });
    const result = await checkAvailability('m', 'secret-key', API, fetcher);
    expect(result.status).toBe(status);
    if (outcome === 404 && result.status !== 'available')
      expect(result.detail).toBe('HTTP 404: nope m');
    expect(calls[0].url).toBe(`${API}/openai/chat/completions`);
    expect(calls[0].headers.authorization).toBe('Bearer secret-key');
  });
});

describe('syncing the catalog', () => {
  const previousWith = (...names: string[]): Catalog =>
    buildCatalog(
      names.map((name) => ({
        id: `gemini/${name}`,
        aliases: [],
        capabilities: ['chat'],
        contextWindow: 1000,
        qualitySource: 'evaluation',
        quality: { chat: 0.9 },
        baseline: { ttftMs: 1, tokensPerSec: 1 },
      })),
      noOverrides,
    );

  it('prefixes IDs, maps them to Google names and applies overrides', async () => {
    const { fetcher } = fakeApi([
      [native('gemini-3.5-flash'), native('gemma-4-31b-it')],
    ]);
    const overrides = overridesSchema.parse({
      models: { 'gemini-3.5-flash': { quality: { chat: 0.8 } } },
      worker: { maxConcurrency: 2, health: { probeIntervalMs: 30000 } },
    });
    const { catalog, added } = await syncGemini({
      apiKey: 'k',
      overrides,
      apiBase: API,
      fetcher,
    });
    expect(added).toEqual(['gemini/gemini-3.5-flash', 'gemini/gemma-4-31b-it']);
    const [flash, gemma] = catalog.models;
    expect(flash).toMatchObject({
      id: 'gemini/gemini-3.5-flash',
      contextWindow: 1048576,
      quality: { chat: 0.8 },
      capabilities: ['chat', 'streaming', 'vision', 'tools', 'json_mode'],
    });
    expect(gemma.capabilities).toEqual(['chat', 'streaming']);
    expect(catalog.workers).toEqual([
      expect.objectContaining({
        id: 'gemini',
        backend: 'gemini',
        baseUrl: 'https://generativelanguage.googleapis.com/v1beta/openai',
        apiKeyEnv: 'GEMINI_API_KEY',
        maxConcurrency: 2,
        health: {
          probeIntervalMs: 30000,
          probeTimeoutMs: 10000,
          degradedLatencyMs: 5000,
        },
        models: {
          'gemini/gemini-3.5-flash': 'gemini-3.5-flash',
          'gemini/gemma-4-31b-it': 'gemma-4-31b-it',
        },
      }),
    ]);
  });

  it('removes retired, unlisted and newly filtered models automatically', async () => {
    const { fetcher } = fakeApi(
      [
        [
          native('keep'),
          native('retired'),
          native('excluded-now'),
          native('gemini-x-preview'),
        ],
      ],
      { retired: 404 },
    );
    const result = await syncGemini({
      apiKey: 'k',
      previous: previousWith(
        'keep',
        'retired',
        'gone',
        'excluded-now',
        'gemini-x-preview',
      ),
      overrides: overridesSchema.parse({ exclude: ['excluded-*'] }),
      apiBase: API,
      fetcher,
    });
    expect(result.catalog.models.map((model) => model.id)).toEqual([
      'gemini/keep',
    ]);
    expect(
      Object.fromEntries(result.removed.map((r) => [r.id, r.reason])),
    ).toEqual({
      'gemini/retired': 'HTTP 404: nope retired',
      'gemini/gone': 'no longer listed by Google',
      'gemini/excluded-now': 'excluded by excluded-*',
      'gemini/gemini-x-preview': 'preview, experimental or moving alias',
    });
    expect(result.added).toEqual([]);
  });

  it('keeps the previous entry on a transient failure but does not add new ones', async () => {
    const { fetcher } = fakeApi(
      [[native('ok'), native('busy'), native('new')]],
      {
        busy: 429,
        new: 503,
      },
    );
    const previous = previousWith('ok', 'busy');
    const result = await syncGemini({
      apiKey: 'k',
      previous,
      overrides: noOverrides,
      apiBase: API,
      fetcher,
    });
    expect(result.catalog.models.map((model) => model.id)).toEqual([
      'gemini/busy',
      'gemini/ok',
    ]);
    // Untouched, not regenerated.
    expect(result.catalog.models[0]).toEqual(previous.models[0]);
    expect(result.kept.map((entry) => entry.id)).toEqual(['gemini/busy']);
    expect(result.unchecked.map((entry) => entry.name)).toEqual(['new']);
    expect(result.removed).toEqual([]);
  });

  it('refuses to write an empty catalog or an invalid override', async () => {
    const { fetcher } = fakeApi([[native('a')]], { a: 404 });
    await expect(
      syncGemini({
        apiKey: 'k',
        overrides: noOverrides,
        apiBase: API,
        fetcher,
      }),
    ).rejects.toThrow(/No Gemini model passed verification/);
    // Rejected while reading overrides…
    expect(() =>
      overridesSchema.parse({ models: { a: { aliases: ['auto'] } } }),
    ).toThrow(/auto is reserved/);
    // …or, if only the merged catalog is wrong, before anything is written.
    const ok = fakeApi([[native('a'), native('b')]]);
    await expect(
      syncGemini({
        apiKey: 'k',
        overrides: overridesSchema.parse({
          models: { a: { aliases: ['gemini/b'] } },
        }),
        apiBase: API,
        fetcher: ok.fetcher,
      }),
    ).rejects.toThrow(/Duplicate model ID or alias/);
    expect(() =>
      overridesSchema.parse({ models: { a: { bogus: 1 } } }),
    ).toThrow();
  });
});
