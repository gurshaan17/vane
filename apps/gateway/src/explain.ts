import type {
  ModelSelection,
  Priority,
  RoutingExplanation,
  TaskAnalysis,
} from '@gateway/shared';

/** The response header that carries a request's RoutingExplanation. */
export const EXPLAIN_HEADER = 'x-gateway-explain';
/** Candidates shown to the caller; the full ranking stays in the decision log. */
const SHOWN_CANDIDATES = 3;

/** What is known before ranking: the request, its task and its priority. */
export function explainRequest(
  requested: string,
  analysis: TaskAnalysis,
  priority: Priority,
): RoutingExplanation {
  return {
    requested,
    task: analysis.task,
    taskSource: analysis.source,
    ...(analysis.signal !== undefined && { signal: analysis.signal }),
    priority,
  };
}

/** Adds auto's ranking: the weights, the leading candidates and their scores. */
export function explainSelection(
  base: RoutingExplanation,
  selection: ModelSelection,
): RoutingExplanation {
  const ranking = selection.modelRanking;
  return {
    ...base,
    weights: selection.modelWeights,
    candidates: ranking
      .slice(0, SHOWN_CANDIDATES)
      .map(({ model, score, quality, latencyMs, costPer1k }) => ({
        model,
        score: round(score),
        quality,
        latencyMs,
        ...(costPer1k !== undefined && { costPer1k: round(costPer1k) }),
      })),
    considered: ranking.length,
    placeholderQuality: ranking.some(
      ({ qualitySource }) => qualitySource === 'placeholder',
    ),
  };
}

/** URI-encoded JSON, so any model ID or signal text is a valid header value. */
export const encodeExplanation = (explanation: RoutingExplanation) =>
  encodeURIComponent(JSON.stringify(explanation));

const round = (value: number) => Math.round(value * 1e6) / 1e6;
