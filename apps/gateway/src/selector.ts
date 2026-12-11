import { blendedCostPer1k } from './billing/pricing.js';
import type {
  ModelSelection,
  Priority,
  Task,
  TaskAnalysis,
} from '@gateway/shared';
import type { ResolvedConfig } from './config.js';
import { GatewayError } from './errors.js';
import type { ModelRegistry } from './models.js';

const outputCaps: Record<Task, number> = {
  chat: 256,
  code: 512,
  reasoning: 512,
  summarization: 512,
  extraction: 256,
  embedding: 0,
  vision: 256,
  unknown: 256,
};

interface ModelPerformance {
  ttftMs: number;
  tokensPerSec: number;
}

export class ModelSelector {
  constructor(
    private readonly models: ModelRegistry,
    private readonly config: ResolvedConfig['selector'],
  ) {}

  rank(
    keyId: string,
    priority: Priority,
    analysis: TaskAnalysis,
    maxOutputTokens: number,
    availability: (model: string) => { live?: ModelPerformance } | undefined,
  ): ModelSelection {
    const permitted = this.models.permitted(keyId);
    const cap = outputCaps[analysis.task];
    const expectedOutput = Math.min(maxOutputTokens || cap, cap);
    const compatible = this.models.all.filter(
      (model) =>
        (!permitted || permitted.has(model.id)) &&
        !this.models.incompatibility(model, analysis, maxOutputTokens),
    );
    const available = compatible.flatMap((model) => {
      const serving = availability(model.id);
      if (!serving) return [];
      const performance = serving.live ?? model.baseline;
      const quality = model.quality[analysis.task];
      return [
        {
          model: model.id,
          quality: quality ?? model.quality.chat ?? 0,
          qualityFallback: quality === undefined,
          qualitySource: model.qualitySource,
          cost: blendedCostPer1k(model),
          latency:
            performance.ttftMs +
            (expectedOutput / performance.tokensPerSec) * 1_000,
        },
      ];
    });
    if (compatible.length && !available.length)
      throw new GatewayError(
        503,
        'no_healthy_worker',
        'No eligible worker serves a compatible model',
        'server_error',
      );

    const ranked = available.filter(
      ({ quality }) =>
        priority !== 'low_latency' || quality >= this.config.minQuality,
    );
    if (!ranked.length)
      throw new GatewayError(
        422,
        'no_compatible_model',
        'No available model meets the request requirements and quality floor',
      );

    const best = ranked.reduce(
      (best, candidate) => ({
        quality: Math.max(best.quality, candidate.quality),
        latency: Math.min(best.latency, candidate.latency),
        cost: Math.min(best.cost, candidate.cost ?? Infinity),
      }),
      { quality: 0, latency: Infinity, cost: Infinity },
    );
    const weights = this.config.weights[priority];
    const scored = ranked.map(
      ({ model, quality, qualityFallback, qualitySource, cost, latency }) => {
        const effectiveCost = cost ?? best.cost;
        return {
          cost: effectiveCost,
          entry: {
            model,
            qualityFallback,
            qualitySource,
            quality,
            latencyMs: Math.round(latency),
            ...(cost !== undefined && { costPer1k: cost }),
            score:
              weights.quality * ratio(quality, best.quality) +
              weights.latency * ratio(best.latency, latency) +
              weights.cost * ratio(best.cost, effectiveCost),
          },
        };
      },
    );
    scored.sort(
      (a, b) =>
        b.entry.score - a.entry.score ||
        a.cost - b.cost ||
        (a.entry.model < b.entry.model
          ? -1
          : Number(a.entry.model > b.entry.model)),
    );
    // The operator's default leads whenever it survived the filters above.
    const preferred = scored.findIndex(
      ({ entry }) => entry.model === this.config.preferredModel,
    );
    if (preferred > 0) scored.unshift(...scored.splice(preferred, 1));
    return {
      modelRanking: scored.map(({ entry }) => entry),
      modelWeights: weights,
    };
  }
}

function ratio(numerator: number, denominator: number) {
  return numerator === denominator ? 1 : numerator / denominator;
}
