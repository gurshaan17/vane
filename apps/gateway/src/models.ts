import type { ModelSpec, TaskAnalysis } from '@gateway/shared';
import { GatewayError } from './errors.js';

/** Key ids of account principals; configuration keys cannot use this prefix. */
const ACCOUNT_PREFIX = 'user:';

interface KeyLimit {
  id: string;
  allowedModels: readonly string[];
}

/** Canonical model lookup plus the Phase 12 explicit-model checks. */
export class ModelRegistry {
  private readonly byName = new Map<string, ModelSpec>();
  private readonly limits = new Map<string, ReadonlySet<string> | undefined>();
  private readonly keysConfigured: boolean;

  constructor(
    readonly all: readonly ModelSpec[],
    keys: readonly KeyLimit[] = [],
    /** Models open to account principals (`user:` key ids); undefined means all. */
    private readonly accountModels?: ReadonlySet<string>,
  ) {
    for (const model of all) {
      this.byName.set(model.id, model);
      for (const alias of model.aliases) this.byName.set(alias, model);
    }
    this.keysConfigured = keys.length > 0;
    for (const key of keys)
      this.limits.set(
        key.id,
        key.allowedModels.includes('*')
          ? undefined
          : new Set(
              key.allowedModels.flatMap((name) => {
                const model = this.byName.get(name);
                return model ? [model.id] : [];
              }),
            ),
      );
  }

  /** A model by canonical id or alias. */
  find(name: string): ModelSpec | undefined {
    return this.byName.get(name);
  }

  /** Undefined means every configured model is permitted. */
  permitted(keyId: string): ReadonlySet<string> | undefined {
    if (keyId.startsWith(ACCOUNT_PREFIX)) return this.accountModels;
    if (!this.keysConfigured) return undefined;
    // An unknown key is denied rather than treated as unrestricted.
    if (!this.limits.has(keyId)) return new Set();
    return this.limits.get(keyId);
  }

  /**
   * Explicit models are validated and returned as-is. There is no substitution,
   * and permission is checked before capability details are revealed.
   */
  resolveExplicit(
    requested: string,
    keyId: string,
    analysis: TaskAnalysis,
    maxOutputTokens: number,
  ) {
    const model = this.byName.get(requested);
    if (!model)
      throw new GatewayError(
        404,
        'model_not_found',
        'Unknown model ID or alias',
      );
    const permitted = this.permitted(keyId);
    if (permitted && !permitted.has(model.id))
      throw new GatewayError(
        403,
        'model_not_permitted',
        `Model '${model.id}' is not permitted for this key`,
      );
    this.checkCompatible(model, analysis, maxOutputTokens);
    return model;
  }

  incompatibility(
    model: ModelSpec,
    analysis: TaskAnalysis,
    maxOutputTokens: number,
  ) {
    const missing = analysis.requiredCapabilities.filter(
      (capability) => !model.capabilities.includes(capability),
    );
    if (missing.length)
      return `Model '${model.id}' lacks required capabilities: ${missing.join(', ')}`;
    const required = analysis.estimatedPromptTokens + maxOutputTokens;
    // The context window must be strictly larger than prompt plus output budget.
    if (required >= model.contextWindow)
      return `Estimated prompt tokens (${analysis.estimatedPromptTokens}) plus max_tokens (${maxOutputTokens}) exceed model '${model.id}' context window (${model.contextWindow})`;
    return undefined;
  }

  private checkCompatible(
    model: ModelSpec,
    analysis: TaskAnalysis,
    maxOutputTokens: number,
  ) {
    const reason = this.incompatibility(model, analysis, maxOutputTokens);
    if (reason) throw new GatewayError(422, 'no_compatible_model', reason);
  }
}
