import { describe, expect, it } from 'vitest';
import {
  addTotals,
  createFinalReport,
  encodeFinalReport,
  foldToLabelCap,
  HTTP_METHODS,
  MAX_OVERFLOW_ROWS,
  MAX_ROUTE_LABELS,
  MAX_SUMMARIES_PER_REPORT,
  mergeReportRoutes,
  normalizeMethod,
  parseFinalReport,
  parseMessageJson,
  ProtocolError,
  reportIdentity,
  reportIdentityKey,
  sumTotals,
  type RouteSummary,
} from '../src/index.js';
import {
  distinctSummaries,
  INSTANCE_A,
  INSTANCE_B,
  PROJECT_1,
  PROJECT_2,
  summaryFromDurations,
  T_1200,
  T_1205,
} from './helpers.js';

const isOverflow = (s: RouteSummary): boolean => s.route === '<overflow>';
const totalOf = (rows: readonly RouteSummary[]) => sumTotals(rows);

describe('25-label cap (contract 2.3)', () => {
  it('has the documented limits: 25 labels + 8 overflow rows = 33', () => {
    expect(MAX_ROUTE_LABELS).toBe(25);
    expect(MAX_OVERFLOW_ROWS).toBe(8);
    expect(MAX_SUMMARIES_PER_REPORT).toBe(33);
  });

  it('boundary: 25 labels pass through untouched, the 26th folds into <overflow>', () => {
    const exactly25 = distinctSummaries(25);
    expect(foldToLabelCap(exactly25)).toHaveLength(25);
    expect(foldToLabelCap(exactly25).some(isOverflow)).toBe(false);

    const withExtra = [...exactly25, summaryFromDurations('GET', '/r25', [30_000, 30_000, 30_000], { status5xx: 1 })];
    const folded = foldToLabelCap(withExtra);
    expect(folded).toHaveLength(26);
    const overflowRow = folded.find(isOverflow);
    expect(overflowRow).toMatchObject({ method: 'GET', route: '<overflow>', requests: 3, status5xx: 1 });
  });

  it('preserves every total when folding (requests, statuses, aborts, duration, histogram)', () => {
    const rows = [
      ...distinctSummaries(30),
      summaryFromDurations('POST', '/late', [4_000_000, 20_000_000], { status4xx: 1, aborted: 2 }),
    ];
    const before = totalOf(rows);
    const after = totalOf(foldToLabelCap(rows));
    expect(after).toEqual(before);
    expect(after.requests).toBe(32);
    expect(after.aborted).toBe(2);
  });

  it('method is part of the identity: GET /a and POST /a are two labels', () => {
    const rows = [
      ...distinctSummaries(24),
      summaryFromDurations('GET', '/a', [10_000]),
      summaryFromDurations('POST', '/a', [10_000]),
    ];
    const folded = foldToLabelCap(rows);
    expect(folded.filter((r) => !isOverflow(r))).toHaveLength(25);
    expect(folded.filter(isOverflow)).toEqual([expect.objectContaining({ method: 'POST', requests: 1 })]);
  });

  it('fallback labels consume capacity like any other label', () => {
    const rows = [
      ...distinctSummaries(24),
      summaryFromDurations('GET', '<unmatched>', [10_000]), // the 25th label
      summaryFromDurations('GET', '/one-more', [10_000]), // therefore overflows
      summaryFromDurations('POST', '<unmatched>', [10_000]), // a different label (method differs), overflows too
    ];
    const folded = foldToLabelCap(rows);
    expect(folded.some((r) => r.method === 'GET' && r.route === '<unmatched>')).toBe(true);
    expect(folded.find((r) => r.method === 'GET' && isOverflow(r))?.requests).toBe(1);
    expect(folded.find((r) => r.method === 'POST' && isOverflow(r))?.requests).toBe(1);
  });

  it('<overflow> rows do not consume capacity and merge per method', () => {
    const rows = [
      summaryFromDurations('GET', '<overflow>', [10_000]),
      ...distinctSummaries(25),
      summaryFromDurations('GET', '<overflow>', [10_000]),
    ];
    const folded = foldToLabelCap(rows);
    expect(folded.filter((r) => !isOverflow(r))).toHaveLength(25);
    expect(folded.filter(isOverflow)).toEqual([expect.objectContaining({ method: 'GET', requests: 2 })]);
  });

  it('stays bounded under arbitrary HTTP methods (everything unknown is OTHER)', () => {
    const rawMethods = ['get', 'PROPFIND', 'PURGE', 'LINK', 'x-evil', 'M0', 'M1', ...Array.from({ length: 200 }, (_, i) => `M${i}`)];
    expect(new Set(rawMethods.map(normalizeMethod)).size).toBeLessThanOrEqual(HTTP_METHODS.length);
    const rows = rawMethods.map((m, i) => summaryFromDurations(normalizeMethod(m), `/m${i}`, [10_000]));
    const folded = foldToLabelCap(rows);
    expect(folded.length).toBeLessThanOrEqual(MAX_SUMMARIES_PER_REPORT);
    expect(totalOf(folded).requests).toBe(rows.length);
  });

  it('maximum case: 25 labels plus an overflow row for each of the 8 methods is exactly 33 rows and valid', () => {
    const labels = distinctSummaries(25);
    const overflowing = HTTP_METHODS.map((m) => summaryFromDurations(m, `/extra-${m}`, [10_000]));
    const report = createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes: [...labels, ...overflowing] });
    expect(report.routes).toHaveLength(33);
    expect(report.routes.filter(isOverflow)).toHaveLength(8);
    expect(totalOf(report.routes).requests).toBe(33);
    expect(parseFinalReport(JSON.parse(encodeFinalReport(report))).ok).toBe(true);
  });

  it('replicas may report disjoint label sets; the project-wide merge can exceed 25 labels', () => {
    const a = createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes: distinctSummaries(25, 'GET', 'a') });
    const b = createFinalReport({ instanceId: INSTANCE_B, intervalStart: T_1200, routes: distinctSummaries(25, 'GET', 'b') });
    expect(mergeReportRoutes([a, b])).toHaveLength(50); // 25 per instance; the cap is per instance
  });

  it('drops all-zero summaries and merges duplicate labels in the input', () => {
    const empty = summaryFromDurations('GET', '/idle', []);
    const twice = [summaryFromDurations('GET', '/a', [10_000]), summaryFromDurations('GET', '/a', [10_000, 10_000])];
    const folded = foldToLabelCap([empty, ...twice]);
    expect(folded).toHaveLength(1);
    expect(folded[0]?.requests).toBe(3);
  });
});

describe('identity, retries and merging responsibilities', () => {
  const routes = [summaryFromDurations('GET', '/orders/:id', [20_000, 20_000], { status5xx: 1 })];

  it('a retry keeps identity and byte-identical contents', () => {
    const report = createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes });
    const first = encodeFinalReport(report);
    const retry = encodeFinalReport(report);
    expect(retry).toBe(first);
    const reparsed = parseMessageJson(first);
    expect(reparsed.ok && reparsed.value.type === 'report' && encodeFinalReport(reparsed.value)).toBe(first);
    expect(Object.isFrozen(report)).toBe(true);
  });

  it('encoding is canonical regardless of the order routes were seen', () => {
    const r1 = summaryFromDurations('GET', '/a', [10_000]);
    const r2 = summaryFromDurations('POST', '/b', [10_000]);
    const one = createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes: [r1, r2] });
    const two = createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes: [r2, r1] });
    expect(encodeFinalReport(one)).toBe(encodeFinalReport(two));
  });

  it('identity is project (from auth) + instance + interval, and ignores contents', () => {
    const report = createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes });
    const otherContents = createFinalReport({
      instanceId: INSTANCE_A,
      intervalStart: T_1200,
      routes: [summaryFromDurations('GET', '/different', [10_000])],
    });
    const key = reportIdentityKey(reportIdentity(PROJECT_1, report));
    expect(reportIdentityKey(reportIdentity(PROJECT_1, otherContents))).toBe(key); // retransmission
    expect(reportIdentityKey(reportIdentity(PROJECT_2, report))).not.toBe(key); // other project
    const nextInterval = createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1205, routes });
    expect(reportIdentityKey(reportIdentity(PROJECT_1, nextInterval))).not.toBe(key);
    const otherInstance = createFinalReport({ instanceId: INSTANCE_B, intervalStart: T_1200, routes });
    expect(reportIdentityKey(reportIdentity(PROJECT_1, otherInstance))).not.toBe(key);
  });

  it('an idle heartbeat has a normal identity and no routes', () => {
    const heartbeat = createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes: [] });
    expect(heartbeat.routes).toHaveLength(0);
    expect(reportIdentityKey(reportIdentity(PROJECT_1, heartbeat))).toBe(
      reportIdentityKey(reportIdentity(PROJECT_1, createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes }))),
    );
  });

  it('pure merge adds contributions and does NOT deduplicate: replay protection is the collector\'s job', () => {
    const report = createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes });
    const once = totalOf(mergeReportRoutes([report]));
    const replayedTwice = totalOf(mergeReportRoutes([report, report]));
    expect(once.requests).toBe(2);
    expect(replayedTwice.requests).toBe(4); // documents the responsibility split
    expect(replayedTwice).toEqual(addTotals(once, once));
  });

  it('createFinalReport throws a ProtocolError for an invalid interval, with codes and no values', () => {
    try {
      createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200 + 7, routes });
      expect.unreachable();
    } catch (error) {
      expect(error).toBeInstanceOf(ProtocolError);
      expect((error as ProtocolError).issues.map((i) => i.code)).toContain('misaligned_interval');
    }
  });

  it('keeps replica traffic additive: unequal replicas merge by label', () => {
    const a = createFinalReport({
      instanceId: INSTANCE_A,
      intervalStart: T_1200,
      routes: [summaryFromDurations('GET', '/orders/:id', new Array<number>(1000).fill(50_000), { status5xx: 10 })],
    });
    const b = createFinalReport({
      instanceId: INSTANCE_B,
      intervalStart: T_1200,
      routes: [summaryFromDurations('GET', '/orders/:id', new Array<number>(10).fill(500_000), { status5xx: 5 })],
    });
    const merged = mergeReportRoutes([a, b]);
    expect(merged).toHaveLength(1);
    expect(merged[0]).toMatchObject({ requests: 1010, status5xx: 15, durationSumUs: 55_000_000 });
  });
});
