import { describe, expect, it } from 'vitest';
import {
  addTotals,
  averageLatencyMs,
  estimateP95,
  intervalEndOf,
  intervalStartOf,
  latencyBucketIndex,
  LATENCY_BOUNDS_MS,
  LATENCY_BUCKET_COUNT,
  serverErrorRatePercent,
  sumTotals,
} from '../src/index.js';
import { histogram, repeat, summaryFromDurations, totalsFromBuckets, T_1200, T_1205 } from './helpers.js';

describe('interval assignment (contract 1.2, E4, E4b)', () => {
  it('assigns an event exactly on the boundary to the later interval', () => {
    expect(intervalStartOf(T_1205)).toBe(T_1205); // 12:05:00.000 -> 12:05
    expect(intervalStartOf(T_1205 - 1)).toBe(T_1200); // 12:04:59.999 -> 12:00
    expect(intervalStartOf(T_1200)).toBe(T_1200);
  });

  it('uses half-open intervals', () => {
    expect(intervalEndOf(T_1200)).toBe(T_1205);
    expect(intervalStartOf(intervalEndOf(T_1200))).toBe(T_1205);
  });

  it('handles pre-epoch values with exact integer arithmetic', () => {
    expect(intervalStartOf(-1)).toBe(-300_000);
    expect(intervalStartOf(-300_000)).toBe(-300_000);
  });

  it('rejects non-integer input', () => {
    expect(() => intervalStartOf(1.5)).toThrow(RangeError);
    expect(() => intervalStartOf(Number.NaN)).toThrow(RangeError);
  });
});

describe('latency bucket selection (contract 3.2, E7)', () => {
  it('uses the contract boundaries', () => {
    expect([...LATENCY_BOUNDS_MS]).toEqual([5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000]);
    expect(LATENCY_BUCKET_COUNT).toBe(12);
  });

  it.each([
    [3, 0], // 0.003 ms
    [0, 0],
    [5_000, 0], // exactly 5 ms
    [5_001, 1],
    [50_000, 3], // exactly on a boundary: closes the lower bucket
    [50_001, 4], // just above: next bucket
    [10_000_000, 10], // exactly 10 000 ms
    [10_000_001, 11], // above the highest bound: overflow
    [9_000_000_000, 11],
  ])('%i us -> bucket %i', (durationUs, expected) => {
    expect(latencyBucketIndex(durationUs)).toBe(expected);
  });

  it('rejects negative, fractional and unsafe durations', () => {
    expect(() => latencyBucketIndex(-1)).toThrow(RangeError);
    expect(() => latencyBucketIndex(0.5)).toThrow(RangeError);
    expect(() => latencyBucketIndex(Number.MAX_SAFE_INTEGER + 2)).toThrow(RangeError);
  });
});

describe('metric definitions (contract 3.1, E1, E16)', () => {
  it('E1: 90 x 200, 10 x 500, 3 aborts -> 100 requests, 10% error rate, 3 aborted', () => {
    const route = summaryFromDurations('GET', '/orders/:id', repeat(20_000, 100), {
      status5xx: 10,
      aborted: 3,
    });
    const totals = sumTotals([route]);
    expect(totals.requests).toBe(100);
    expect(totals.status4xx).toBe(0);
    expect(totals.status5xx).toBe(10);
    expect(totals.aborted).toBe(3);
    expect(serverErrorRatePercent(totals)).toBe(10);
    expect(totals.latencyBuckets.reduce((a, b) => a + b, 0)).toBe(100); // aborts not in latency
  });

  it('E16: abort-only traffic has no error rate, average, or p95', () => {
    const route = summaryFromDurations('GET', '/x', [], { aborted: 4 });
    const totals = sumTotals([route]);
    expect(totals.requests).toBe(0);
    expect(totals.aborted).toBe(4);
    expect(serverErrorRatePercent(totals)).toBeNull();
    expect(averageLatencyMs(totals)).toBeNull();
    expect(estimateP95(totals.latencyBuckets)).toBeNull();
  });

  it('returns null, never 0, for empty data', () => {
    const empty = sumTotals([]);
    expect(empty.requests).toBe(0);
    expect(serverErrorRatePercent(empty)).toBeNull();
    expect(averageLatencyMs(empty)).toBeNull();
    expect(estimateP95(empty.latencyBuckets)).toBeNull();
  });

  it('keeps stored values numeric (no display strings)', () => {
    const totals = sumTotals([summaryFromDurations('GET', '/a', repeat(50_000, 3), { status5xx: 1 })]);
    expect(typeof serverErrorRatePercent(totals)).toBe('number');
    expect(typeof averageLatencyMs(totals)).toBe('number');
  });
});

describe('merging replicas (contract 3.4, E5)', () => {
  // A: 1000 requests of 50 ms, 10 5xx. B: 10 requests of 500 ms, 5 5xx.
  const a = summaryFromDurations('GET', '/orders/:id', repeat(50_000, 1000), { status5xx: 10 });
  const b = summaryFromDurations('GET', '/orders/:id', repeat(500_000, 10), { status5xx: 5 });

  it('computes project rates from combined totals, not by averaging rates', () => {
    expect(serverErrorRatePercent(a)).toBe(1);
    expect(serverErrorRatePercent(b)).toBe(50);
    const combined = addTotals(a, b);
    expect(combined.requests).toBe(1010);
    expect(combined.status5xx).toBe(15);
    expect(serverErrorRatePercent(combined)).toBeCloseTo(1.485148, 5); // 15 / 1010
    expect(serverErrorRatePercent(combined)).not.toBeCloseTo(25.5, 1); // mean of rates: wrong
  });

  it('computes weighted average latency from the duration total', () => {
    expect(averageLatencyMs(a)).toBe(50);
    expect(averageLatencyMs(b)).toBe(500);
    const combined = addTotals(a, b);
    expect(combined.durationSumUs).toBe(55_000_000);
    expect(averageLatencyMs(combined)).toBeCloseTo(54.455446, 5); // 55 000 ms / 1010
    expect(averageLatencyMs(combined)).not.toBeCloseTo(275, 0); // mean of averages: wrong
  });

  it('is order independent and has an identity element', () => {
    expect(addTotals(a, b)).toEqual(addTotals(b, a));
    const withEmpty = addTotals(a, sumTotals([]));
    expect(withEmpty.requests).toBe(a.requests);
    expect(withEmpty.durationSumUs).toBe(a.durationSumUs);
    expect(withEmpty.latencyBuckets).toEqual(a.latencyBuckets);
  });

  it('throws when a sum would leave the safe-integer range or shapes differ', () => {
    const big = { ...a, requests: Number.MAX_SAFE_INTEGER };
    expect(() => addTotals(big, a)).toThrow(RangeError);
    expect(() => addTotals(a, { ...b, latencyBuckets: [1, 2, 3] })).toThrow(RangeError);
  });
});

describe('estimated p95 (contract 3.3, E6, E7b)', () => {
  it('E6: merging two histograms gives p95 <= 250 ms', () => {
    // contract buckets <=10,<=25,<=50,<=100,<=250 are indexes 1..5
    const aBuckets = histogram({ 1: 20, 2: 30, 3: 10 }); // N = 60
    const bBuckets = histogram({ 2: 10, 4: 20, 5: 10 }); // N = 40
    const merged = addTotals(totalsFromBuckets(aBuckets), totalsFromBuckets(bBuckets));
    expect(merged.latencyBuckets.slice(1, 6)).toEqual([20, 40, 10, 20, 10]);
    expect(merged.requests).toBe(100);
    expect(estimateP95(merged.latencyBuckets)).toEqual({
      bucketIndex: 5,
      lowerExclusiveMs: 100,
      upperBoundMs: 250,
      isOverflow: false,
    });
    expect(estimateP95(aBuckets)?.upperBoundMs).toBe(50); // A alone
    expect(estimateP95(bBuckets)?.upperBoundMs).toBe(250); // B alone
  });

  it('E7b: 19 fast + 1 slow stays in <=100; 18 fast + 2 slow is overflow', () => {
    expect(estimateP95(histogram({ 4: 19, 11: 1 }))?.upperBoundMs).toBe(100);
    const overflow = estimateP95(histogram({ 4: 18, 11: 2 }));
    expect(overflow).toEqual({
      bucketIndex: 11,
      lowerExclusiveMs: 10000,
      upperBoundMs: null, // reported as "> 10 000 ms"
      isOverflow: true,
    });
  });

  it('reports a bucket bound, not an interpolated value, for a boundary-exact sample', () => {
    // a single 50.000 ms request sits in the <=50 bucket
    expect(estimateP95(histogram({ 3: 1 }))?.upperBoundMs).toBe(50);
  });

  it('rank N - floor(N/20) equals the contract formula floor((95N+99)/100) for N = 0..5000', () => {
    for (let n = 0; n <= 5000; n++) {
      const contract = Number((95n * BigInt(n) + 99n) / 100n);
      expect(n - Math.floor(n / 20)).toBe(contract);
    }
  });

  it('rejects malformed histograms', () => {
    expect(() => estimateP95([1, 2, 3])).toThrow(RangeError);
    expect(() => estimateP95(histogram({ 0: -1 }))).toThrow(RangeError);
  });
});
