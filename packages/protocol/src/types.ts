import type { HISTOGRAM_VERSION, HTTP_METHODS, PROTOCOL_VERSION } from './constants.js';

export type HttpMethod = (typeof HTTP_METHODS)[number];

/** Additive counters shared by a route summary and any merged result. All values are numeric. */
export interface MetricTotals {
  /** Completed requests (`finish`), any status. */
  readonly requests: number;
  /** Completed requests with status 400-499. */
  readonly status4xx: number;
  /** Completed requests with status 500-599. */
  readonly status5xx: number;
  /** Requests that saw `close` before `finish`. Not part of `requests` or latency. */
  readonly aborted: number;
  /** Sum of completed-request durations, integer microseconds. */
  readonly durationSumUs: number;
  /** Twelve counts, histogram version 1; sums to `requests`. */
  readonly latencyBuckets: readonly number[];
}

/** One route's contribution from one instance for one interval. */
export interface RouteSummary extends MetricTotals {
  readonly method: HttpMethod;
  /** A normalized route template or one of the fallback labels. Never a raw URL. */
  readonly route: string;
}

/**
 * Startup hello. Carries no interval, no identity for deduplication and no metrics, so it can
 * never reserve an interval, contribute metrics, or establish freshness.
 */
export interface HelloMessage {
  readonly type: 'hello';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  /** Random lowercase UUID generated once per process start. */
  readonly instanceId: string;
  readonly sdkVersion: string;
}

/**
 * Immutable final report for one completed interval. An idle heartbeat is a final report with
 * zero routes. The project is never in the body: it comes from authentication.
 */
export interface FinalReport {
  readonly type: 'report';
  readonly protocolVersion: typeof PROTOCOL_VERSION;
  readonly histogramVersion: typeof HISTOGRAM_VERSION;
  readonly instanceId: string;
  /** UTC epoch milliseconds, a multiple of `INTERVAL_MS`. */
  readonly intervalStart: number;
  readonly routes: readonly RouteSummary[];
}

export type ProtocolMessage = HelloMessage | FinalReport;

/** The deduplication identity of a final report: authenticated project + instance + interval. */
export interface ReportIdentity {
  readonly projectId: string;
  readonly instanceId: string;
  readonly intervalStart: number;
}

/** Bucket-level p95 estimate. `upperBoundMs` is null for the overflow bucket (`> 10 000 ms`). */
export interface P95Estimate {
  readonly bucketIndex: number;
  /** Exclusive lower edge of the bucket in ms (0 for the first bucket). */
  readonly lowerExclusiveMs: number;
  /** Inclusive upper edge in ms, or null when the estimate falls in the overflow bucket. */
  readonly upperBoundMs: number | null;
  readonly isOverflow: boolean;
}
