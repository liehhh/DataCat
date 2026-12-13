import { latencyBucketIndex, LATENCY_BUCKET_COUNT } from '../src/index.js';
import type { HttpMethod, MetricTotals, RouteSummary } from '../src/index.js';

/** Synthetic identifiers. */
export const INSTANCE_A = '3f2b8c1e-5a4d-4e6f-9b7a-1c2d3e4f5a6b';
export const INSTANCE_B = '9d8c7b6a-5f4e-4d3c-8b2a-0f1e2d3c4b5a';
export const PROJECT_1 = 'project-1';
export const PROJECT_2 = 'project-2';

/** 2026-12-13T12:00:00.000Z, an interval boundary. */
export const T_1200 = Date.UTC(2026, 11, 13, 12, 0, 0, 0);
export const T_1205 = T_1200 + 300_000;

export interface SummaryOptions {
  readonly status4xx?: number;
  readonly status5xx?: number;
  readonly aborted?: number;
}

/** Builds a consistent summary from raw completed-request durations (microseconds). */
export function summaryFromDurations(
  method: HttpMethod,
  route: string,
  durationsUs: readonly number[],
  options: SummaryOptions = {},
): RouteSummary {
  const latencyBuckets = new Array<number>(LATENCY_BUCKET_COUNT).fill(0);
  let durationSumUs = 0;
  for (const d of durationsUs) {
    const index = latencyBucketIndex(d);
    latencyBuckets[index] = (latencyBuckets[index] as number) + 1;
    durationSumUs += d;
  }
  return {
    method,
    route,
    requests: durationsUs.length,
    status4xx: options.status4xx ?? 0,
    status5xx: options.status5xx ?? 0,
    aborted: options.aborted ?? 0,
    durationSumUs,
    latencyBuckets,
  };
}

/** `count` completed requests that all took `durationUs`. */
export function repeat(durationUs: number, count: number): number[] {
  return new Array<number>(count).fill(durationUs);
}

/** Totals with only a histogram filled in (for pure p95 checks). */
export function totalsFromBuckets(latencyBuckets: readonly number[]): MetricTotals {
  const requests = latencyBuckets.reduce((a, b) => a + b, 0);
  return { requests, status4xx: 0, status5xx: 0, aborted: 0, durationSumUs: 0, latencyBuckets };
}

/** A histogram with the given counts at the given bucket indexes. */
export function histogram(counts: Readonly<Record<number, number>>): number[] {
  const buckets = new Array<number>(LATENCY_BUCKET_COUNT).fill(0);
  for (const [index, count] of Object.entries(counts)) buckets[Number(index)] = count;
  return buckets;
}

/** A plain, mutable, JSON-shaped valid report for negative tests to modify. */
export function validReportObject(): Record<string, unknown> {
  const summary = summaryFromDurations('GET', '/orders/:id', [20_000, 20_000, 120_000], {
    status5xx: 1,
    aborted: 1,
  });
  return JSON.parse(
    JSON.stringify({
      type: 'report',
      protocolVersion: 1,
      histogramVersion: 1,
      instanceId: INSTANCE_A,
      intervalStart: T_1200,
      routes: [summary],
    }),
  ) as Record<string, unknown>;
}

/** Fresh plain summary objects `GET /r0 .. /r{count-1}`, one 10 ms request each. */
export function distinctSummaries(count: number, method: HttpMethod = 'GET', prefix = 'r'): RouteSummary[] {
  return Array.from({ length: count }, (_, i) => summaryFromDurations(method, `/${prefix}${i}`, [10_000]));
}
