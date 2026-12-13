import {
  INTERVAL_MS,
  LATENCY_BOUNDS_MS,
  LATENCY_BOUNDS_US,
  OVERFLOW_BUCKET_INDEX,
} from './constants.js';
import { assertHistogramShape } from './totals.js';
import type { MetricTotals, P95Estimate } from './types.js';

/**
 * UTC interval start for an event time: `floor(t / 300000) * 300000`, half-open. An event at
 * exactly 12:05:00.000 belongs to the interval starting 12:05:00.000. Uses integer modulo so it
 * stays exact for any safe-integer epoch value.
 */
export function intervalStartOf(epochMs: number): number {
  if (!Number.isSafeInteger(epochMs)) {
    throw new RangeError('epochMs must be a safe integer');
  }
  const remainder = ((epochMs % INTERVAL_MS) + INTERVAL_MS) % INTERVAL_MS;
  return epochMs - remainder;
}

/** Exclusive end of the interval that starts at `intervalStart`. */
export function intervalEndOf(intervalStart: number): number {
  return intervalStart + INTERVAL_MS;
}

/**
 * Histogram bucket for a duration in integer microseconds: the first bucket whose inclusive
 * upper bound is `>= d`. 50 000 us lands in `<=50 ms`; 50 001 us in `<=100 ms`; anything above
 * 10 000 000 us lands in the overflow bucket.
 */
export function latencyBucketIndex(durationUs: number): number {
  if (!Number.isSafeInteger(durationUs) || durationUs < 0) {
    throw new RangeError('durationUs must be a non-negative safe integer');
  }
  for (let i = 0; i < LATENCY_BOUNDS_US.length; i++) {
    if (durationUs <= (LATENCY_BOUNDS_US[i] as number)) return i;
  }
  return OVERFLOW_BUCKET_INDEX;
}

/**
 * Weighted average latency in milliseconds: `durationSumUs / 1000 / requests`. Aborted
 * requests are excluded by construction. Returns null when there are no completed requests.
 */
export function averageLatencyMs(totals: MetricTotals): number | null {
  if (totals.requests === 0) return null;
  return totals.durationSumUs / 1000 / totals.requests;
}

/**
 * Server error rate as a percentage (10 means 10%): `status5xx * 100 / requests`. Aborted
 * requests are in neither numerator nor denominator. Returns null, never 0, when there are no
 * completed requests. Formatting (decimals, a percent sign) belongs to the UI.
 */
export function serverErrorRatePercent(totals: MetricTotals): number | null {
  if (totals.requests === 0) return null;
  return (totals.status5xx * 100) / totals.requests;
}

/**
 * Estimated p95 from a merged histogram, as a bucket (never an interpolated point).
 *
 * rank = ceil(0.95 * N), computed as `N - floor(N / 20)` so it needs no floating point and
 * cannot overflow. It equals the contract's `floor((95 * N + 99) / 100)` for every N >= 0.
 * The estimate is the first bucket whose cumulative count reaches the rank. Returns null when
 * N = 0.
 */
export function estimateP95(latencyBuckets: readonly number[]): P95Estimate | null {
  assertHistogramShape(latencyBuckets);
  let n = 0;
  for (const count of latencyBuckets) {
    if (!Number.isSafeInteger(count) || count < 0) {
      throw new RangeError('latencyBuckets entries must be non-negative safe integers');
    }
    n += count;
    if (!Number.isSafeInteger(n)) throw new RangeError('histogram total leaves the safe-integer range');
  }
  if (n === 0) return null;

  const rank = n - Math.floor(n / 20);
  let cumulative = 0;
  for (let i = 0; i < latencyBuckets.length; i++) {
    cumulative += latencyBuckets[i] as number;
    if (cumulative >= rank) {
      const isOverflow = i === OVERFLOW_BUCKET_INDEX;
      return {
        bucketIndex: i,
        lowerExclusiveMs: i === 0 ? 0 : (LATENCY_BOUNDS_MS[i - 1] as number),
        upperBoundMs: isOverflow ? null : (LATENCY_BOUNDS_MS[i] as number),
        isOverflow,
      };
    }
  }
  /* c8 ignore next: unreachable, cumulative reaches n >= rank at the last bucket */
  throw new Error('unreachable');
}
