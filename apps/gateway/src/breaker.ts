import type { BreakerState } from '@gateway/shared';
import type { WorkerEntry } from './registry.js';

export interface BreakerSettings {
  consecutiveFailures: number;
  errorRate: number;
  minRequests: number;
  windowMs: number;
  openMs: number;
  maxOpenMs: number;
  halfOpenMax: number;
}

export interface BreakerOutcome {
  failed?: boolean;
  cancelled?: boolean;
}

export interface BreakerAdmission {
  /** Pure eligibility check. Half-open workers require an explicit trial policy. */
  canAdmit(entry: WorkerEntry): boolean;
  /** Synchronous trial reservation, called only for the selected worker. */
  admit(entry: WorkerEntry): boolean;
}

const HALF_OPEN_SUCCESSES = 2;
const MAX_WINDOW_SAMPLES = 1000;

/** One per worker. Cancellations release half-open seats without counting as outcomes. */
export class CircuitBreaker {
  private current: BreakerState = 'closed';
  private consecutiveFailures = 0;
  private outcomes: Array<{ at: number; failed: boolean }> = [];
  private openUntil = 0;
  private nextOpenMs: number;
  private halfOpenInFlight = 0;
  private halfOpenSuccesses = 0;

  constructor(
    private readonly settings: BreakerSettings,
    private readonly now: () => number = Date.now,
    private readonly onStateChange?: (state: BreakerState) => void,
  ) {
    this.nextOpenMs = settings.openMs;
  }

  get state() {
    return this.current;
  }

  canAdmit() {
    if (this.current === 'closed') return true;
    if (this.current === 'open') return this.now() >= this.openUntil;
    return this.halfOpenInFlight < this.settings.halfOpenMax;
  }

  admit() {
    if (this.current === 'open') {
      if (this.now() < this.openUntil) return false;
      this.halfOpenInFlight = 0;
      this.halfOpenSuccesses = 0;
      this.transition('half_open');
    }
    if (this.current === 'closed') return true;
    if (this.halfOpenInFlight >= this.settings.halfOpenMax) return false;
    this.halfOpenInFlight++;
    return true;
  }

  record(outcome: BreakerOutcome) {
    if (outcome.cancelled) {
      if (this.current === 'half_open' && this.halfOpenInFlight > 0)
        this.halfOpenInFlight--;
      return;
    }
    const now = this.now();
    // Late outcomes from trials that overlapped a reopen cannot close the breaker.
    if (this.current === 'open') return;
    if (this.current === 'half_open') {
      if (this.halfOpenInFlight > 0) this.halfOpenInFlight--;
      if (outcome.failed) {
        this.trip(now);
        return;
      }
      if (++this.halfOpenSuccesses >= HALF_OPEN_SUCCESSES) this.close();
      return;
    }
    this.outcomes.push({ at: now, failed: outcome.failed === true });
    this.prune(now);
    if (outcome.failed) this.consecutiveFailures++;
    else this.consecutiveFailures = 0;
    if (
      this.consecutiveFailures >= this.settings.consecutiveFailures ||
      (this.outcomes.length >= this.settings.minRequests &&
        this.errorRate() >= this.settings.errorRate)
    )
      this.trip(now);
  }

  private errorRate() {
    return (
      this.outcomes.filter((outcome) => outcome.failed).length /
      this.outcomes.length
    );
  }

  private prune(now: number) {
    const cutoff = now - this.settings.windowMs;
    this.outcomes = this.outcomes
      .filter((outcome) => outcome.at > cutoff)
      .slice(-MAX_WINDOW_SAMPLES);
  }

  private trip(now: number) {
    this.consecutiveFailures = 0;
    this.outcomes = [];
    this.halfOpenInFlight = 0;
    this.halfOpenSuccesses = 0;
    this.openUntil = now + this.nextOpenMs;
    this.nextOpenMs = Math.min(this.settings.maxOpenMs, this.nextOpenMs * 2);
    this.transition('open');
  }

  private close() {
    this.consecutiveFailures = 0;
    this.outcomes = [];
    this.halfOpenInFlight = 0;
    this.halfOpenSuccesses = 0;
    this.nextOpenMs = this.settings.openMs;
    this.transition('closed');
  }

  private transition(state: BreakerState) {
    if (this.current === state) return;
    this.current = state;
    this.onStateChange?.(state);
  }
}
