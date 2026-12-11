import type { RoutingExplanation } from '@gateway/shared';
import { ApiError } from '../account/api.js';
import { readEvents } from './sse.js';

export interface StreamResult {
  /** The model that answered; differs from the request for `auto`. */
  model?: string;
  cached: boolean;
  usage?: { inputTokens: number; outputTokens: number };
  finishReason?: string;
  /** Why the gateway chose the model, from x-gateway-explain. */
  routing?: RoutingExplanation;
}

/** The x-gateway-explain header, with the fallback flag; undefined if absent or unreadable. */
export function readRouting(headers: Headers): RoutingExplanation | undefined {
  const raw = headers.get('x-gateway-explain');
  if (!raw) return undefined;
  try {
    const parsed = JSON.parse(decodeURIComponent(raw)) as RoutingExplanation;
    if (!parsed || typeof parsed !== 'object' || !parsed.task) return undefined;
    const fallback = headers.get('x-gateway-fallback');
    return fallback ? { ...parsed, fallback: fallback === 'true' } : parsed;
  } catch {
    return undefined;
  }
}

interface Chunk {
  model?: string;
  choices?: {
    delta?: { content?: string | null };
    finish_reason?: string | null;
  }[];
  usage?: {
    prompt_tokens?: number;
    completion_tokens?: number;
    total_tokens?: number;
  } | null;
  error?: { message?: string; code?: string };
}

/**
 * Stream a chat completion with the session cookie, calling onText for each
 * piece of the reply. Aborting the signal stops the stream; the result then
 * has whatever arrived. Usage is requested so the cost can be shown.
 */
export async function streamChat(
  request: {
    model: string;
    messages: { role: string; content: string }[];
    signal: AbortSignal;
  },
  onText: (text: string) => void,
  fetcher: typeof fetch = fetch,
): Promise<StreamResult> {
  let response: Response;
  try {
    response = await fetcher('/v1/chat/completions', {
      method: 'POST',
      credentials: 'same-origin',
      signal: request.signal,
      headers: {
        'content-type': 'application/json',
        accept: 'text/event-stream',
      },
      body: JSON.stringify({
        model: request.model,
        messages: request.messages,
        stream: true,
        stream_options: { include_usage: true },
      }),
    });
  } catch (error) {
    if (request.signal.aborted) return { cached: false };
    throw error instanceof Error && error.name === 'AbortError'
      ? error
      : new ApiError(0, 'offline', 'Cannot reach Vane. Check your connection.');
  }
  if (!response.ok || !response.body) {
    const body = (await response.json().catch(() => undefined)) as
      | Chunk
      | undefined;
    throw new ApiError(
      response.status,
      body?.error?.code ?? 'http_error',
      body?.error?.message ?? `Request failed (HTTP ${response.status})`,
    );
  }
  const result: StreamResult = {
    model: response.headers.get('x-gateway-model') ?? undefined,
    cached: response.headers.get('x-gateway-cache') === 'hit',
    routing: readRouting(response.headers),
  };
  try {
    for await (const event of readEvents(response.body)) {
      if (event.data === '[DONE]') break;
      let chunk: Chunk;
      try {
        chunk = JSON.parse(event.data) as Chunk;
      } catch {
        continue;
      }
      if (event.event === 'error' || chunk.error)
        throw new ApiError(
          502,
          chunk.error?.code ?? 'stream_error',
          chunk.error?.message ?? 'The reply was interrupted',
        );
      // The gateway's header names the routed model; chunks carry the
      // provider's own name, used only if the header is missing.
      result.model ??= chunk.model;
      for (const choice of chunk.choices ?? []) {
        if (choice.delta?.content) onText(choice.delta.content);
        if (choice.finish_reason) result.finishReason = choice.finish_reason;
      }
      if (chunk.usage) {
        const input = chunk.usage.prompt_tokens ?? 0;
        // Billed output includes thinking tokens, which only total_tokens counts.
        const output = Math.max(
          chunk.usage.completion_tokens ?? 0,
          (chunk.usage.total_tokens ?? 0) - input,
        );
        result.usage = { inputTokens: input, outputTokens: output };
      }
    }
  } catch (error) {
    if (request.signal.aborted) return result;
    throw error;
  }
  return result;
}
