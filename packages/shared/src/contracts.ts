import { z } from 'zod';

export const prioritySchema = z.enum([
  'low_latency',
  'balanced',
  'high_quality',
]);
export const taskSchema = z.enum([
  'chat',
  'code',
  'reasoning',
  'summarization',
  'extraction',
  'embedding',
  'vision',
  'unknown',
]);
export const capabilitySchema = z.enum([
  'chat',
  'completion',
  'embedding',
  'vision',
  'tools',
  'json_mode',
  'streaming',
]);
export const routingNameSchema = z.enum([
  'round_robin',
  'least_in_flight',
  'power_of_two',
  'adaptive',
]);
export type Priority = z.infer<typeof prioritySchema>;
export type Task = z.infer<typeof taskSchema>;
export type Capability = z.infer<typeof capabilitySchema>;
export const requestExtensionsSchema = z
  .object({
    priority: prioritySchema.optional(),
    task: taskSchema.exclude(['unknown']).optional(),
    cache: z.literal('bypass').optional(),
    timeoutMs: z.number().int().positive().optional(),
    routing: routingNameSchema.optional(),
  })
  .strict();
export type RequestExtensions = z.infer<typeof requestExtensionsSchema>;
export type Health = 'healthy' | 'degraded' | 'unhealthy' | 'draining';
export type BreakerState = 'closed' | 'open' | 'half_open';
export interface WorkerState {
  id: string;
  health: Health;
  breaker: BreakerState;
  inFlight: number;
  queueDepth?: number;
  ewmaLatencyMs: number;
  ewmaTtftMs: number;
  recentErrorRate: number;
  sampleCount: number;
  loadedModels: Set<string>;
  lastProbeAt: number;
}
export interface GatewayRequest {
  id: string;
  keyId: string;
  endpoint: 'chat' | 'completion' | 'embedding';
  body: unknown;
  stream: boolean;
  model: string;
  priority: Priority;
  taskHint?: Task;
  signal: AbortSignal;
  deadlineAt: number;
  analysis?: TaskAnalysis;
}
export interface TaskAnalysis {
  task: Task;
  requiredCapabilities: Capability[];
  estimatedPromptTokens: number;
  confidence: number;
  source: 'hint' | 'rule' | 'classifier' | 'default';
  /** For a rule match, the text in the latest user message that set the task. */
  signal?: string;
}
export interface RouteContext {
  request: GatewayRequest;
  model: string;
  triedWorkerIds: Set<string>;
  attempt: number;
}
export interface RoutingStrategy {
  readonly name: z.infer<typeof routingNameSchema>;
  pick(candidates: WorkerState[], ctx: RouteContext): WorkerState | undefined;
  onComplete?(
    worker: WorkerState,
    outcome: { ok: boolean; latencyMs: number; ttftMs?: number },
  ): void;
}
export interface ModelScore {
  model: string;
  score: number;
  qualityFallback: boolean;
  qualitySource: 'placeholder' | 'evaluation';
  /** The quality score used for the request's task (0–1). */
  quality: number;
  /** Expected time to the end of a typical reply, in milliseconds. */
  latencyMs: number;
  /** Blended list price per 1,000 tokens in USD; absent when unpriced. */
  costPer1k?: number;
}
/**
 * Why a request went to its model, sent to callers in the x-gateway-explain
 * header (URI-encoded JSON) so the playground can show it.
 */
export interface RoutingExplanation {
  /** The model the caller asked for: `auto` or a model ID. */
  requested: string;
  task: Task;
  taskSource: TaskAnalysis['source'];
  signal?: string;
  priority: Priority;
  /** auto only: how quality, latency and cost were weighed. */
  weights?: ModelSelection['modelWeights'];
  /** auto only: the best-scoring models, best first. */
  candidates?: Array<
    Pick<ModelScore, 'model' | 'score' | 'quality' | 'latencyMs' | 'costPer1k'>
  >;
  /** auto only: how many models were able to serve the request. */
  considered?: number;
  /** True when any quality score used was a placeholder, not an evaluation. */
  placeholderQuality?: boolean;
  /** Set by the client from x-gateway-fallback: a lower-ranked model answered. */
  fallback?: boolean;
}
export interface ModelSelection {
  modelRanking: ModelScore[];
  modelWeights: { quality: number; latency: number; cost: number };
}
/**
 * One record per API request. Requests rejected before analysis (authentication,
 * schema, admission) carry only the identifying and outcome fields.
 */
export interface DecisionRecord {
  requestId: string;
  at: number;
  /** Absent when the request failed authentication. */
  keyId?: string;
  /** Normalized route, e.g. /v1/chat/completions. */
  route?: string;
  /** Configuration generation that served the request. */
  configVersion?: number;
  outcome?: 'completed' | 'rejected' | 'cancelled' | 'timeout';
  task?: Task;
  taskSource?: 'hint' | 'rule' | 'classifier' | 'default';
  priority?: Priority;
  modelRequested?: string;
  modelSelected?: string;
  modelRanking?: ModelScore[];
  modelWeights?: ModelSelection['modelWeights'];
  modelFallback?: boolean;
  strategy?: string;
  workerId?: string;
  attempts: number;
  cache: 'hit' | 'miss' | 'bypass';
  coalesced: boolean;
  status: number;
  errorCode?: string;
  latencyMs: number;
  ttftMs?: number;
  promptTokens?: number;
  completionTokens?: number;
}
