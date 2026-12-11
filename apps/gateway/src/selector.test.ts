import { describe, expect, it } from 'vitest';
import {
  validateConfig,
  type ModelSpec,
  type TaskAnalysis,
} from '@gateway/shared';
import { ModelRegistry } from './models.js';
import { ModelSelector } from './selector.js';

const model = (id: string, overrides: Partial<ModelSpec> = {}): ModelSpec => ({
  id,
  aliases: [],
  capabilities: ['chat'],
  contextWindow: 8192,
  quality: {},
  qualitySource: 'placeholder',
  baseline: { ttftMs: 0, tokensPerSec: 100 },
  ...overrides,
});
const analysis: TaskAnalysis = {
  task: 'code',
  requiredCapabilities: ['chat'],
  estimatedPromptTokens: 4,
  source: 'hint',
  confidence: 1,
};
function selector(
  models: ModelSpec[],
  keys: ConstructorParameters<typeof ModelRegistry>[1] = [],
  weights?: { quality: number; latency: number; cost: number },
) {
  const config = validateConfig({
    models,
    selector: { weights: { balanced: weights } },
    workers: [
      {
        id: 'worker',
        baseUrl: 'http://127.0.0.1',
        backend: 'mock',
        models: { [models[0].id]: models[0].id },
        maxConcurrency: 1,
      },
    ],
  });
  return new ModelSelector(
    new ModelRegistry(config.models, keys),
    config.selector,
  );
}
const available = () => ({});

it.each([
  ['low_latency', 'small-8b', 0.9557, 0.3625],
  ['balanced', 'small-8b', 0.8818, 0.55],
  ['high_quality', 'large-70b', 0.7784, 0.8125],
] as const)(
  'reproduces the worked example with %s priority',
  (priority, winner, small, large) => {
    const selection = selector([
      model('large-70b', {
        quality: { code: 0.88 },
        costPer1kTokens: 4,
        baseline: { ttftMs: 400, tokensPerSec: 50 },
      }),
      model('small-8b', {
        quality: { code: 0.62 },
        costPer1kTokens: 1,
        baseline: { ttftMs: 100, tokensPerSec: 200 },
      }),
    ]).rank('anonymous', priority, analysis, 100, available);
    expect(selection.modelRanking[0].model).toBe(winner);
    expect(
      selection.modelRanking.find(({ model }) => model === 'small-8b')!.score,
    ).toBeCloseTo(small, 4);
    expect(
      selection.modelRanking.find(({ model }) => model === 'large-70b')!.score,
    ).toBeCloseTo(large, 4);
  },
);

it('filters by permission, capability, context, availability and the low-latency quality floor', () => {
  const select = selector(
    [
      model('valid', { aliases: ['alias'], quality: { chat: 0.7 } }),
      model('low', { quality: { code: 0.49 } }),
      model('unserved', { quality: { code: 0.9 } }),
      model('small', { contextWindow: 14, quality: { code: 0.9 } }),
      model('vision', { capabilities: ['vision'], quality: { code: 0.9 } }),
      model('denied', { quality: { code: 1 } }),
    ],
    [
      {
        id: 'client',
        allowedModels: ['alias', 'low', 'unserved', 'small', 'vision'],
      },
    ],
  );
  const ranking = select.rank('client', 'low_latency', analysis, 10, (id) =>
    id === 'unserved' ? undefined : {},
  );
  expect(ranking.modelRanking).toEqual([
    {
      model: 'valid',
      score: 1,
      qualityFallback: true,
      qualitySource: 'placeholder',
      quality: 0.7,
      latencyMs: 100,
    },
  ]);
  expect(() =>
    select.rank('unknown', 'balanced', analysis, 10, available),
  ).toThrow(expect.objectContaining({ statusCode: 422 }));
  expect(() =>
    select.rank('client', 'balanced', analysis, 10, () => undefined),
  ).toThrow(expect.objectContaining({ statusCode: 503 }));
  expect(() =>
    select.rank('client', 'low_latency', analysis, 10, (id) =>
      id === 'low' ? {} : undefined,
    ),
  ).toThrow(expect.objectContaining({ statusCode: 422 }));
});

it('handles missing and zero scores and costs and breaks ties by cost then model ID', () => {
  const select = selector([
    model('paid', { costPer1kTokens: 5 }),
    model('free-b', { costPer1kTokens: 0 }),
    model('free-a'),
    model('free-c', { costPer1kTokens: 0 }),
  ]);
  const result = select.rank(
    'anonymous',
    'balanced',
    { ...analysis, task: 'embedding' },
    0,
    available,
  );
  expect(result.modelRanking.map(({ model, score }) => [model, score])).toEqual(
    [
      ['free-a', 1],
      ['free-b', 1],
      ['free-c', 1],
      ['paid', 0.8],
    ],
  );
  const weights = { quality: 0.5, latency: 0, cost: 0.5 };
  const close = selector(
    [
      model('a', { quality: { code: 1 }, costPer1kTokens: 2 }),
      model('z', { quality: { code: 0.5 }, costPer1kTokens: 1 }),
    ],
    [],
    weights,
  );
  const tied = close.rank('anonymous', 'balanced', analysis, 1, available);
  expect(tied.modelRanking.map(({ model, score }) => [model, score])).toEqual([
    ['z', 0.75],
    ['a', 0.75],
  ]);
  expect(tied.modelWeights).toEqual(weights);
});

it('caps latency estimates by task and uses live TTFT and throughput when available', () => {
  const select = selector([
    model('slow-start', {
      contextWindow: 131_072,
      quality: { code: 0.6 },
      baseline: { ttftMs: 500, tokensPerSec: 1000 },
    }),
    model('quick-start', {
      contextWindow: 131_072,
      quality: { code: 0.6 },
      baseline: { ttftMs: 0, tokensPerSec: 100 },
    }),
  ]);
  const ranking = (
    limit: number,
    performance: Parameters<ModelSelector['rank']>[4] = available,
  ) =>
    select.rank('anonymous', 'low_latency', analysis, limit, performance)
      .modelRanking;
  expect(ranking(1)[0].model).toBe('quick-start');
  expect(ranking(512)[0].model).toBe('slow-start');
  expect(ranking(100_000)).toEqual(ranking(512));
  expect(ranking(0)).toEqual(ranking(512));
  expect(
    ranking(1, (id) => ({
      live:
        id === 'quick-start' ? { ttftMs: 1000, tokensPerSec: 10 } : undefined,
    }))[0].model,
  ).toBe('slow-start');
});

describe('preferred model', () => {
  const models = [
    model('cheap', { quality: { code: 0.5 }, costPer1kTokens: 1 }),
    model('default', { quality: { code: 0.5 }, costPer1kTokens: 9 }),
    model('vision', {
      capabilities: ['chat', 'vision'],
      quality: { code: 0.9 },
      costPer1kTokens: 1,
    }),
  ];
  const preferring = (preferredModel?: string) => {
    const config = validateConfig({
      models,
      selector: { preferredModel },
      workers: [
        {
          id: 'worker',
          baseUrl: 'http://127.0.0.1',
          backend: 'mock',
          models: { cheap: 'cheap' },
          maxConcurrency: 1,
        },
      ],
    });
    return new ModelSelector(new ModelRegistry(config.models), config.selector);
  };
  const order = (select: ModelSelector, task = analysis) =>
    select
      .rank('anonymous', 'balanced', task, 10, available)
      .modelRanking.map((entry) => entry.model);

  it('leads the ranking and keeps the rest as fallbacks', () => {
    expect(order(preferring())[0]).not.toBe('default');
    expect(order(preferring('default'))).toEqual([
      'default',
      ...order(preferring()).filter((id) => id !== 'default'),
    ]);
  });

  it('steps aside when it cannot serve the request', () => {
    const select = preferring('default');
    const ranking = select.rank(
      'anonymous',
      'balanced',
      { ...analysis, requiredCapabilities: ['chat', 'vision'] },
      10,
      available,
    );
    expect(ranking.modelRanking.map((entry) => entry.model)).toEqual([
      'vision',
    ]);
    const unavailable = select.rank(
      'anonymous',
      'balanced',
      analysis,
      10,
      (id) => (id === 'default' ? undefined : {}),
    );
    expect(unavailable.modelRanking[0].model).not.toBe('default');
  });

  it('must name a configured model', () => {
    expect(() => preferring('missing')).toThrow(
      /selector\.preferredModel: Unknown canonical model ID/,
    );
  });
});
