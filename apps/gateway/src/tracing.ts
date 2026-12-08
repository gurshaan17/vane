import {
  ROOT_CONTEXT,
  SpanKind,
  SpanStatusCode,
  trace,
  type Attributes,
  type Context,
  type Span,
  type Tracer,
} from '@opentelemetry/api';
import { W3CTraceContextPropagator } from '@opentelemetry/core';
import { resourceFromAttributes } from '@opentelemetry/resources';
import {
  BatchSpanProcessor,
  SimpleSpanProcessor,
  TracerProvider,
  type SpanExporter,
} from '@opentelemetry/sdk-trace';
import { OTLPTraceExporter } from '@opentelemetry/exporter-trace-otlp-http';
import type { GatewayMetrics, Stage } from './metrics.js';

const propagator = new W3CTraceContextPropagator();
type Carrier = Record<string, string | string[] | undefined>;
const getter = {
  get: (carrier: Carrier, key: string) => carrier[key],
  keys: (carrier: Carrier) => Object.keys(carrier),
};
const setter = {
  set: (carrier: Record<string, string>, key: string, value: string) => {
    carrier[key] = value;
  },
};

/** Resolve the configured OTLP base URL to its traces endpoint. */
export function tracesUrl(endpoint: string) {
  const url = new URL(endpoint);
  if (!url.pathname.endsWith('/v1/traces'))
    url.pathname = `${url.pathname.replace(/\/+$/, '')}/v1/traces`;
  return url.toString();
}

export interface TelemetryOptions {
  /** OTLP/HTTP collector base URL; tracing is off when absent. */
  otlpEndpoint?: string;
  /** Test hook: export spans synchronously to this exporter instead. */
  spanExporter?: SpanExporter;
  serviceName?: string;
}

/**
 * Tracing plus the stage timer shared with metrics. When tracing is off the
 * tracer is a no-op, but inbound trace context is still propagated upstream.
 */
export class Telemetry {
  private readonly provider?: TracerProvider;
  readonly tracer: Tracer;
  readonly enabled: boolean;

  constructor(
    readonly metrics: GatewayMetrics,
    options: TelemetryOptions = {},
  ) {
    const exporter =
      options.spanExporter ??
      (options.otlpEndpoint
        ? new OTLPTraceExporter({ url: tracesUrl(options.otlpEndpoint) })
        : undefined);
    this.enabled = exporter !== undefined;
    if (exporter) {
      this.provider = new TracerProvider({
        resource: resourceFromAttributes({
          'service.name': options.serviceName ?? 'inference-gateway',
        }),
        spanProcessors: [
          options.spanExporter
            ? new SimpleSpanProcessor({ exporter })
            : new BatchSpanProcessor({ exporter }),
        ],
      });
      this.tracer = this.provider.getTracer('inference-gateway');
    } else this.tracer = trace.getTracer('inference-gateway');
  }

  /** Root server span, continuing an inbound W3C traceparent when present. */
  startRequest(headers: Carrier, attributes: Attributes) {
    const parent = propagator.extract(ROOT_CONTEXT, headers, getter);
    const span = this.tracer.startSpan(
      'gateway.request',
      { kind: SpanKind.SERVER, attributes },
      parent,
    );
    return { span, context: trace.setSpan(parent, span) };
  }

  startSpan(
    name: string,
    parent: Context | undefined,
    attributes?: Attributes,
    kind: SpanKind = SpanKind.INTERNAL,
  ) {
    return this.tracer.startSpan(
      name,
      { kind, attributes },
      parent ?? ROOT_CONTEXT,
    );
  }

  /** Like stage, for a stage that waits on I/O such as a database lookup. */
  async stageAsync<T>(
    stage: Stage,
    spanName: string,
    parent: Context | undefined,
    fn: (span: Span) => Promise<T>,
  ): Promise<T> {
    const span = this.startSpan(spanName, parent);
    const started = process.hrtime.bigint();
    try {
      return await fn(span);
    } catch (error) {
      fail(span, error);
      throw error;
    } finally {
      this.metrics.observeStage(
        stage,
        Number(process.hrtime.bigint() - started) / 1e9,
      );
      span.end();
    }
  }

  /** Time a synchronous pipeline stage into the overhead histogram and a child span. */
  stage<T>(
    stage: Stage,
    spanName: string,
    parent: Context | undefined,
    fn: (span: Span) => T,
  ): T {
    const span = this.startSpan(spanName, parent);
    const started = process.hrtime.bigint();
    try {
      return fn(span);
    } catch (error) {
      fail(span, error);
      throw error;
    } finally {
      this.metrics.observeStage(
        stage,
        Number(process.hrtime.bigint() - started) / 1e9,
      );
      span.end();
    }
  }

  /** The traceparent header to send upstream for a span. */
  traceparent(span: Span): string | undefined {
    const carrier: Record<string, string> = {};
    propagator.inject(trace.setSpan(ROOT_CONTEXT, span), carrier, setter);
    return carrier.traceparent;
  }

  /** Export buffered spans; bounded so a dead collector cannot block shutdown. */
  async shutdown(timeoutMs = 5000) {
    if (!this.provider) return;
    let timer: NodeJS.Timeout | undefined;
    await Promise.race([
      this.provider.shutdown().catch(() => {}),
      new Promise<void>((resolve) => {
        timer = setTimeout(resolve, timeoutMs);
        timer.unref();
      }),
    ]);
    clearTimeout(timer);
  }
}

export function fail(span: Span, error: unknown) {
  const code = (error as { code?: unknown })?.code;
  span.setStatus({
    code: SpanStatusCode.ERROR,
    message: typeof code === 'string' ? code : 'error',
  });
}
