import { monitorEventLoopDelay } from 'node:perf_hooks';

export interface LoopSample {
  p50: number;
  p99: number;
  max: number;
}

/**
 * Samples event-loop delay on a fixed interval and decides when admission
 * should shed load. Shedding starts when the interval's p99 delay exceeds the
 * threshold and stops only once it falls below half of it, so a loop hovering
 * near the limit does not flap between states.
 */
export class LoopMonitor {
  private readonly histogram = monitorEventLoopDelay({ resolution: 10 });
  private timer?: NodeJS.Timeout;
  private last: LoopSample = { p50: 0, p99: 0, max: 0 };
  overloaded = false;
  /** Number of times shedding switched on. */
  trips = 0;

  constructor(
    /** Threshold in milliseconds; 0 disables shedding. */
    public thresholdMs: number,
    private readonly intervalMs = 500,
  ) {}

  start() {
    if (this.timer) return;
    this.histogram.enable();
    this.timer = setInterval(() => this.sample(), this.intervalMs);
    this.timer.unref();
  }

  private sample() {
    const ms = (ns: number) => Math.round(ns / 1e4) / 100;
    this.update({
      p50: ms(this.histogram.percentile(50)),
      p99: ms(this.histogram.percentile(99)),
      max: ms(this.histogram.max),
    });
    this.histogram.reset();
  }

  /** Apply one interval's measurement. Exposed so tests can drive it. */
  update(sample: LoopSample) {
    this.last = sample;
    if (this.thresholdMs <= 0) {
      this.overloaded = false;
      return;
    }
    if (!this.overloaded && sample.p99 > this.thresholdMs) {
      this.overloaded = true;
      this.trips++;
    } else if (this.overloaded && sample.p99 < this.thresholdMs / 2)
      this.overloaded = false;
  }

  /** Delay over the last completed interval, in milliseconds. */
  get delay(): LoopSample {
    return this.last;
  }

  stop() {
    clearInterval(this.timer);
    this.timer = undefined;
    this.histogram.disable();
  }
}
