import { randomUUID } from 'node:crypto';
import type { ModelSpec } from '@gateway/shared';
import type { Principal } from '../auth.js';
import { GatewayError } from '../errors.js';
import type { AccountStore, Hold } from '../accounts/store.js';
import { chargeMicros, usd, type Pricing } from './pricing.js';

export interface BillingLog {
  error(object: unknown, message: string): void;
  warn(object: unknown, message: string): void;
}

/** Token counts a charge is based on. */
export interface Metered {
  inputTokens: number;
  outputTokens: number;
}

/** Settlement retries before a hold is left for the sweep. */
const SETTLE_ATTEMPTS = 3;
const SWEEP_INTERVAL_MS = 60_000;

const formatUsd = (micros: number) =>
  `$${usd(micros).toFixed(micros < 10_000 ? 6 : 4)}`;

/**
 * Charges accounts for requests: a hold for the worst case before dispatch,
 * then a settlement at the actual usage when the request ends.
 */
export class BillingService {
  private readonly pending = new Set<Promise<void>>();
  private sweeper?: NodeJS.Timeout;

  constructor(
    private readonly store: AccountStore,
    private readonly log: BillingLog,
    /** Holds older than this are treated as abandoned. */
    private readonly holdTimeoutMs: number,
    private readonly now: () => number = Date.now,
  ) {}

  /** Set aside the worst-case cost. Throws 402 when the balance cannot cover it. */
  async hold(principal: Principal, amount: number) {
    const userId = principal.account!.userId;
    const hold: Hold = {
      id: randomUUID(),
      amount: Math.max(1, Math.ceil(amount)),
      at: new Date(this.now()),
    };
    let held;
    try {
      held = await this.store.hold(userId, hold);
    } catch (error) {
      this.log.error({ err: error }, 'credit hold failed');
      throw new GatewayError(
        503,
        'billing_unavailable',
        'Credit checks are temporarily unavailable',
        'server_error',
      );
    }
    if (!held)
      throw new GatewayError(
        402,
        'insufficient_credits',
        `Your balance is too low for this request, which can cost up to ${formatUsd(hold.amount)}. ` +
          'Lower max_tokens, shorten the prompt or add credit.',
        'insufficient_quota',
      );
    return hold;
  }

  /**
   * End a hold at the actual charge. Runs in the background, retries a few
   * times, and is awaited on shutdown through drain().
   */
  settle(
    principal: Principal,
    hold: Hold,
    charge: number,
    details: { requestId: string; model?: string } & Partial<Metered>,
  ) {
    const userId = principal.account!.userId;
    const amount = Math.max(0, Math.ceil(charge));
    const task = (async () => {
      for (let attempt = 1; ; attempt++)
        try {
          await this.store.settle(userId, hold, amount, {
            at: new Date(this.now()),
            ...details,
          });
          return;
        } catch (error) {
          if (attempt >= SETTLE_ATTEMPTS) {
            // The sweep returns the hold later; this charge is lost.
            this.log.error(
              {
                err: error,
                userId,
                requestId: details.requestId,
                holdId: hold.id,
                charge: amount,
              },
              'credit settlement failed',
            );
            return;
          }
          await new Promise((resolve) => setTimeout(resolve, 200 * attempt));
        }
    })();
    this.pending.add(task);
    void task.finally(() => this.pending.delete(task));
    return task;
  }

  /** Return holds abandoned by a crash, uncharged: the usage is unknown. */
  async sweep() {
    const stale = await this.store.staleHolds(
      new Date(this.now() - this.holdTimeoutMs),
      100,
    );
    for (const { userId, hold } of stale) {
      await this.store.settle(userId, hold, 0, { at: new Date(this.now()) });
      this.log.warn(
        { userId, holdId: hold.id, amount: hold.amount },
        'returned an abandoned credit hold',
      );
    }
    return stale.length;
  }

  start() {
    this.sweeper ??= setInterval(() => {
      this.sweep().catch((error: unknown) =>
        this.log.error({ err: error }, 'credit hold sweep failed'),
      );
    }, SWEEP_INTERVAL_MS);
    this.sweeper.unref();
  }

  /** Wait for settlements in progress. */
  async idle() {
    while (this.pending.size) await Promise.all([...this.pending]);
  }

  /** Stop sweeping and wait for settlements in progress. */
  async drain() {
    clearInterval(this.sweeper);
    this.sweeper = undefined;
    while (this.pending.size) await Promise.all([...this.pending]);
  }
}

/** Highest input and output prices among the given models; undefined when none is priced. */
export function maxPricing(models: Iterable<ModelSpec>): Pricing | undefined {
  let max: Pricing | undefined;
  for (const { pricing } of models)
    if (pricing)
      max = {
        inputPer1M: Math.max(max?.inputPer1M ?? 0, pricing.inputPer1M),
        outputPer1M: Math.max(max?.outputPer1M ?? 0, pricing.outputPer1M),
      };
  return max;
}

/**
 * Tokens to bill from a response's usage. Thinking models may count their
 * reasoning only in total_tokens, so output is whatever total exceeds input.
 */
export function meteredUsage(
  usage: Record<string, unknown> | undefined,
): Metered | undefined {
  const count = (value: unknown) =>
    typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
      ? value
      : undefined;
  if (!usage) return undefined;
  const input = count(usage.prompt_tokens);
  const output = count(usage.completion_tokens);
  const total = count(usage.total_tokens);
  if (input === undefined || (output === undefined && total === undefined))
    return undefined;
  return {
    inputTokens: input,
    outputTokens: Math.max(output ?? 0, (total ?? 0) - input),
  };
}

export { chargeMicros };
