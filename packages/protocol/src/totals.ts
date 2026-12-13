import { LATENCY_BUCKET_COUNT } from './constants.js';
import type { MetricTotals } from './types.js';

/** A fresh all-zero totals value (the identity element of `addTotals`). */
export function emptyTotals(): MetricTotals {
  return {
    requests: 0,
    status4xx: 0,
    status5xx: 0,
    aborted: 0,
    durationSumUs: 0,
    latencyBuckets: new Array<number>(LATENCY_BUCKET_COUNT).fill(0),
  };
}

/** Throws `RangeError` unless `buckets` has exactly the histogram-v1 shape. */
export function assertHistogramShape(buckets: readonly number[]): void {
  if (buckets.length !== LATENCY_BUCKET_COUNT) {
    throw new RangeError(`latencyBuckets must have ${LATENCY_BUCKET_COUNT} entries`);
  }
}

function addSafe(a: number, b: number, field: string): number {
  const sum = a + b;
  if (!Number.isSafeInteger(sum)) {
    throw new RangeError(`${field} would leave the safe-integer range`);
  }
  return sum;
}

/**
 * Pure addition of two contributions: every counter, the duration sum, and the histogram
 * element-wise. It has no memory of what was added before, so adding the same contribution
 * twice doubles it. Replay protection is the collector's atomic write path, not this function.
 *
 * Throws `RangeError` on a histogram shape mismatch or when a sum would leave the safe-integer
 * range (a real merge result never should; failing loudly beats silent precision loss).
 */
export function addTotals(a: MetricTotals, b: MetricTotals): MetricTotals {
  assertHistogramShape(a.latencyBuckets);
  assertHistogramShape(b.latencyBuckets);
  const latencyBuckets: number[] = [];
  for (let i = 0; i < LATENCY_BUCKET_COUNT; i++) {
    latencyBuckets.push(addSafe(a.latencyBuckets[i] as number, b.latencyBuckets[i] as number, 'latencyBuckets'));
  }
  return {
    requests: addSafe(a.requests, b.requests, 'requests'),
    status4xx: addSafe(a.status4xx, b.status4xx, 'status4xx'),
    status5xx: addSafe(a.status5xx, b.status5xx, 'status5xx'),
    aborted: addSafe(a.aborted, b.aborted, 'aborted'),
    durationSumUs: addSafe(a.durationSumUs, b.durationSumUs, 'durationSumUs'),
    latencyBuckets,
  };
}

/** Sums any number of contributions. An empty input yields all-zero totals. */
export function sumTotals(items: Iterable<MetricTotals>): MetricTotals {
  let total = emptyTotals();
  for (const item of items) total = addTotals(total, item);
  return total;
}
