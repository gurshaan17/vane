import { describe, expect, it } from 'vitest';
import { parseChat } from './chats.js';

const reply = (meta: unknown) =>
  parseChat({
    title: 'Routing',
    model: 'auto',
    messages: [
      { role: 'user', content: 'Prove it' },
      { role: 'assistant', content: 'Done', meta },
    ],
  }).messages[1].meta;

const routing = {
  requested: 'auto',
  task: 'reasoning',
  taskSource: 'rule',
  signal: 'prove',
  priority: 'balanced',
  weights: { quality: 0.4, latency: 0.4, cost: 0.2 },
  candidates: [
    {
      model: 'deepseek/deepseek-v4-pro',
      score: 1,
      quality: 1,
      latencyMs: 6120,
      costPer1k: 0.00264,
    },
  ],
  considered: 38,
  placeholderQuality: true,
  fallback: false,
};

describe('saved reply routing', () => {
  it('keeps a well-formed explanation', () => {
    expect(reply({ model: 'deepseek/deepseek-v4-pro', routing })).toEqual({
      model: 'deepseek/deepseek-v4-pro',
      routing,
    });
  });

  it('drops a malformed explanation and bad parts of a good one', () => {
    expect(reply({ routing: { ...routing, task: 'poetry' } })).toBeUndefined();
    expect(reply({ routing: 'auto' })).toBeUndefined();
    const saved = reply({
      routing: {
        ...routing,
        signal: 'x'.repeat(100),
        weights: { quality: 2, latency: 0, cost: 0 },
        candidates: [
          ...Array(5).fill(routing.candidates[0]),
          { model: 'bad', score: -1 },
        ],
        extra: 'dropped',
      },
    })?.routing;
    expect(saved?.signal).toHaveLength(40);
    expect(saved?.weights).toBeUndefined();
    expect(saved?.candidates).toHaveLength(3);
    expect(saved).not.toHaveProperty('extra');
  });
});
