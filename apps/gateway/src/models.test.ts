import { describe, expect, it } from 'vitest';
import type { ModelSpec, TaskAnalysis } from '@gateway/shared';
import { ModelRegistry } from './models.js';
import type { GatewayError } from './errors.js';

const spec = (id: string, overrides: Partial<ModelSpec> = {}): ModelSpec => ({
  id,
  aliases: [],
  capabilities: ['chat'],
  contextWindow: 8192,
  qualitySource: 'placeholder',
  quality: {},
  baseline: { ttftMs: 0, tokensPerSec: 100 },
  ...overrides,
});
const analysis = (overrides: Partial<TaskAnalysis> = {}): TaskAnalysis => ({
  task: 'chat',
  requiredCapabilities: ['chat'],
  estimatedPromptTokens: 10,
  confidence: 0.1,
  source: 'default',
  ...overrides,
});
function failure(run: () => unknown) {
  try {
    run();
  } catch (error) {
    return error as GatewayError;
  }
  throw new Error('Expected the call to fail');
}
const publicModel = spec('public-model', { aliases: ['friendly'] });

describe('explicit model resolution', () => {
  it('resolves aliases to the canonical model without substitution', () => {
    const registry = new ModelRegistry([publicModel, spec('other-model')]);
    expect(
      registry.resolveExplicit('friendly', 'anonymous', analysis(), 0).id,
    ).toBe('public-model');
    expect(
      registry.resolveExplicit('public-model', 'anonymous', analysis(), 0).id,
    ).toBe('public-model');
  });

  it('rejects unknown IDs and aliases with 404', () => {
    const registry = new ModelRegistry([publicModel]);
    expect(
      failure(() =>
        registry.resolveExplicit('missing', 'anonymous', analysis(), 0),
      ),
    ).toMatchObject({ statusCode: 404, code: 'model_not_found' });
  });

  it('checks permission before revealing capability details', () => {
    const registry = new ModelRegistry(
      [publicModel, spec('other-model')],
      [{ id: 'k1', allowedModels: ['other-model'] }],
    );
    const error = failure(() =>
      registry.resolveExplicit(
        'friendly',
        'k1',
        analysis({ requiredCapabilities: ['chat', 'vision'] }),
        0,
      ),
    );
    expect(error).toMatchObject({
      statusCode: 403,
      code: 'model_not_permitted',
    });
    expect(error.message).not.toContain('vision');
  });

  it('treats a permitted alias as its canonical model', () => {
    const registry = new ModelRegistry(
      [publicModel],
      [{ id: 'k1', allowedModels: ['friendly'] }],
    );
    expect(
      registry.resolveExplicit('public-model', 'k1', analysis(), 0).id,
    ).toBe('public-model');
  });

  it('permits every model when no keys are configured or the key uses *', () => {
    expect(
      new ModelRegistry([publicModel]).permitted('anonymous'),
    ).toBeUndefined();
    expect(
      new ModelRegistry(
        [publicModel],
        [{ id: 'k1', allowedModels: ['*'] }],
      ).permitted('k1'),
    ).toBeUndefined();
  });

  it('denies unknown keys once keys are configured', () => {
    const registry = new ModelRegistry(
      [publicModel],
      [{ id: 'k1', allowedModels: ['*'] }],
    );
    expect(
      failure(() =>
        registry.resolveExplicit('public-model', 'anonymous', analysis(), 0),
      ),
    ).toMatchObject({ statusCode: 403, code: 'model_not_permitted' });
  });
});

describe('compatibility checks', () => {
  it('rejects missing capabilities with 422', () => {
    const registry = new ModelRegistry([publicModel]);
    const error = failure(() =>
      registry.resolveExplicit(
        'friendly',
        'anonymous',
        analysis({ requiredCapabilities: ['chat', 'vision', 'tools'] }),
        0,
      ),
    );
    expect(error).toMatchObject({
      statusCode: 422,
      code: 'no_compatible_model',
    });
    expect(error.message).toContain('vision, tools');
  });

  it('requires the context window to exceed prompt plus output budget', () => {
    const registry = new ModelRegistry([
      spec('small-model', { contextWindow: 100 }),
    ]);
    expect(
      registry.resolveExplicit(
        'small-model',
        'anonymous',
        analysis({ estimatedPromptTokens: 90 }),
        9,
      ).id,
    ).toBe('small-model');
    expect(
      failure(() =>
        registry.resolveExplicit(
          'small-model',
          'anonymous',
          analysis({ estimatedPromptTokens: 90 }),
          10,
        ),
      ),
    ).toMatchObject({ statusCode: 422, code: 'no_compatible_model' });
  });

  it('leaves worker availability to dispatch', () => {
    const registry = new ModelRegistry([publicModel]);
    expect(
      registry.incompatibility(publicModel, analysis(), 0),
    ).toBeUndefined();
  });
});
