import { describe, expect, it } from 'vitest';
import type { RoutingExplanation } from '@gateway/shared';
import {
  choiceReason,
  perMillionTokens,
  taskReason,
  weightsReason,
} from './routing.js';

const auto: RoutingExplanation = {
  requested: 'auto',
  task: 'code',
  taskSource: 'rule',
  signal: 'python',
  priority: 'balanced',
  weights: { quality: 0.4, latency: 0.4, cost: 0.2 },
  candidates: [
    {
      model: 'openai/gpt-6.1-terra',
      score: 1,
      quality: 1,
      latencyMs: 6120,
      costPer1k: 0.003,
    },
    { model: 'openai/gpt-5-nano', score: 0.8, quality: 0.5, latencyMs: 6120 },
  ],
  considered: 38,
};

describe('routing explanation', () => {
  it('says why auto chose the model', () => {
    expect(choiceReason(auto, 'openai/gpt-6.1-terra')).toBe(
      'Auto picked the highest score of 38 models that can serve this request.',
    );
    expect(taskReason(auto)).toBe(
      'Treated as a code request because your message contains “python”.',
    );
    expect(weightsReason(auto)).toBe(
      'Priority balanced: each model is scored 40% on quality for this task, 40% on speed and 20% on price.',
    );
  });

  it('explains a fallback, a picked model and plain chat', () => {
    expect(
      choiceReason({ ...auto, fallback: true }, 'openai/gpt-5-nano'),
    ).toMatch(/^Auto ranked gpt-6\.1-terra first, but it failed or was busy/);
    expect(choiceReason({ ...auto, requested: 'openai/gpt-5-nano' })).toBe(
      'You picked this model, so the request went straight to it.',
    );
    expect(
      taskReason({ ...auto, task: 'chat', taskSource: 'default' }),
    ).toMatch(/treated as general chat/);
    expect(weightsReason({ ...auto, weights: undefined })).toBeUndefined();
  });

  it('formats prices per million tokens', () => {
    expect(perMillionTokens(0.003)).toBe('$3.00');
    expect(perMillionTokens(undefined)).toBe('—');
  });
});
