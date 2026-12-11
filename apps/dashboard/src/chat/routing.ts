import type { RoutingExplanation } from '@gateway/shared';

const TASKS: Record<RoutingExplanation['task'], string> = {
  chat: 'general chat',
  code: 'code',
  reasoning: 'reasoning',
  summarization: 'summarization',
  extraction: 'extraction',
  embedding: 'embedding',
  vision: 'vision',
  unknown: 'general',
};

export const shortModel = (id: string) => id.replace(/^[^/]+\//, '');

/** One sentence on how the task was decided. */
export function taskReason(routing: RoutingExplanation) {
  const task = TASKS[routing.task];
  switch (routing.taskSource) {
    case 'rule':
      return routing.signal
        ? `Treated as a ${task} request because your message contains “${routing.signal}”.`
        : `Treated as a ${task} request from the wording of your message.`;
    case 'hint':
      return `The request said it was a ${task} task.`;
    case 'classifier':
      return `Classified as a ${task} request.`;
    default:
      return 'Your message had no code, maths, summary or extraction cues, so it was treated as general chat.';
  }
}

/** One sentence on how candidates were weighed, for auto. */
export function weightsReason(routing: RoutingExplanation) {
  const { weights } = routing;
  if (!weights) return undefined;
  const pct = (value: number) => `${Math.round(value * 100)}%`;
  return `Priority ${routing.priority.replace('_', ' ')}: each model is scored ${pct(weights.quality)} on quality for this task, ${pct(weights.latency)} on speed and ${pct(weights.cost)} on price.`;
}

/** The headline: who chose the model. */
export function choiceReason(routing: RoutingExplanation, model?: string) {
  if (routing.requested !== 'auto')
    return 'You picked this model, so the request went straight to it.';
  const best = routing.candidates?.[0];
  if (routing.fallback && best && model && best.model !== model)
    return `Auto ranked ${shortModel(best.model)} first, but it failed or was busy, so the next model answered.`;
  if (best)
    return `Auto picked the highest score of ${routing.considered ?? routing.candidates!.length} models that can serve this request.`;
  return 'Auto picked this model.';
}

export const seconds = (ms: number) => `${(ms / 1000).toFixed(1)} s`;

/** Blended list price per million tokens, from the per-1K figure. */
export const perMillionTokens = (costPer1k?: number) =>
  costPer1k === undefined ? '—' : `$${(costPer1k * 1000).toFixed(2)}`;
