import { describe, expect, it } from 'vitest';
import {
  createFinalReport,
  encodeFinalReport,
  encodeHello,
  isValidRoute,
  MAX_BODY_CHARS,
  MAX_SUMMARIES_PER_REPORT,
  parseFinalReport,
  parseHello,
  parseMessage,
  parseMessageJson,
  type ValidationCode,
} from '../src/index.js';
import { INSTANCE_A, T_1200, summaryFromDurations, validReportObject } from './helpers.js';

function codes(result: { readonly ok: boolean; readonly issues?: readonly { readonly code: ValidationCode }[] }): ValidationCode[] {
  return result.issues?.map((i) => i.code) ?? [];
}

type Mutator = (report: Record<string, unknown>) => void;
const firstRoute = (report: Record<string, unknown>): Record<string, unknown> =>
  (report['routes'] as Record<string, unknown>[])[0] as Record<string, unknown>;

describe('a valid final report', () => {
  it('parses and is frozen', () => {
    const result = parseFinalReport(validReportObject());
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(result.value.routes).toHaveLength(1);
    expect(Object.isFrozen(result.value)).toBe(true);
    expect(Object.isFrozen(result.value.routes)).toBe(true);
    expect(Object.isFrozen(result.value.routes[0]?.latencyBuckets)).toBe(true);
  });

  it('accepts an empty heartbeat (a final report with no routes)', () => {
    const report = validReportObject();
    report['routes'] = [];
    expect(parseFinalReport(report).ok).toBe(true);
    expect(createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes: [] }).routes).toEqual([]);
  });

  it('accepts abort-only traffic (requests 0, aborted > 0)', () => {
    const report = validReportObject();
    report['routes'] = [summaryFromDurations('GET', '/x', [], { aborted: 4 })];
    expect(parseFinalReport(report).ok).toBe(true);
  });

  it('accepts a latency value exactly on a histogram boundary', () => {
    const report = validReportObject();
    report['routes'] = [summaryFromDurations('GET', '/x', [50_000])]; // bucket <=50, sum on its edge
    expect(parseFinalReport(report).ok).toBe(true);
  });
});

describe('rejecting bad reports', () => {
  const cases: readonly [string, Mutator, ValidationCode][] = [
    ['unsupported protocol version', (r) => (r['protocolVersion'] = 2), 'unsupported_protocol_version'],
    ['protocol version as a string', (r) => (r['protocolVersion'] = '1'), 'wrong_type'],
    ['unsupported histogram version', (r) => (r['histogramVersion'] = 2), 'unsupported_histogram_version'],
    ['project id in the body', (r) => (r['projectId'] = 'project-2'), 'unknown_field'],
    ['unknown field on a summary', (r) => (firstRoute(r)['url'] = '/orders/123'), 'unknown_field'],
    ['uppercase instance id', (r) => (r['instanceId'] = INSTANCE_A.toUpperCase()), 'invalid_instance_id'],
    ['non-uuid instance id', (r) => (r['instanceId'] = 'host-1'), 'invalid_instance_id'],
    ['interval start as ISO string', (r) => (r['intervalStart'] = '2026-12-13T12:00:00.000Z'), 'invalid_interval_start'],
    ['fractional interval start', (r) => (r['intervalStart'] = T_1200 + 0.5), 'invalid_interval_start'],
    ['negative interval start', (r) => (r['intervalStart'] = -300_000), 'invalid_interval_start'],
    ['interval start beyond Date range', (r) => (r['intervalStart'] = 8_640_000_000_300_000), 'invalid_interval_start'],
    ['interval one ms off the boundary', (r) => (r['intervalStart'] = T_1200 + 1), 'misaligned_interval'],
    ['missing routes', (r) => delete r['routes'], 'missing_field'],
    ['routes not an array', (r) => (r['routes'] = {}), 'wrong_type'],
    ['TRACE method', (r) => (firstRoute(r)['method'] = 'TRACE'), 'invalid_method'],
    ['lowercase method', (r) => (firstRoute(r)['method'] = 'get'), 'invalid_method'],
    ['route with a query string', (r) => (firstRoute(r)['route'] = '/a?x=1'), 'invalid_route'],
    ['route with a fragment', (r) => (firstRoute(r)['route'] = '/a#frag'), 'invalid_route'],
    ['route without leading slash', (r) => (firstRoute(r)['route'] = 'orders'), 'invalid_route'],
    ['route with doubled slash', (r) => (firstRoute(r)['route'] = '/a//b'), 'invalid_route'],
    ['route with trailing slash', (r) => (firstRoute(r)['route'] = '/a/'), 'invalid_route'],
    ['route with whitespace', (r) => (firstRoute(r)['route'] = '/a b'), 'invalid_route'],
    ['route with a control character', (r) => (firstRoute(r)['route'] = '/a\u0000b'), 'invalid_route'],
    ['route longer than 200 characters', (r) => (firstRoute(r)['route'] = `/${'a'.repeat(200)}`), 'invalid_route'],
    ['unknown fallback label', (r) => (firstRoute(r)['route'] = '<anything>'), 'invalid_route'],
    ['negative counter', (r) => (firstRoute(r)['requests'] = -1), 'invalid_counter'],
    ['fractional counter', (r) => (firstRoute(r)['aborted'] = 0.5), 'invalid_counter'],
    ['unsafe-integer counter', (r) => (firstRoute(r)['status4xx'] = Number.MAX_SAFE_INTEGER + 2), 'invalid_counter'],
    ['counter as a string', (r) => (firstRoute(r)['durationSumUs'] = '10'), 'invalid_counter'],
    ['histogram too short', (r) => (firstRoute(r)['latencyBuckets'] = [3]), 'invalid_histogram'],
    [
      'histogram too long',
      (r) => (firstRoute(r)['latencyBuckets'] = new Array<number>(13).fill(0)),
      'invalid_histogram',
    ],
    ['histogram with a negative entry', (r) => ((firstRoute(r)['latencyBuckets'] as number[])[0] = -1), 'invalid_histogram'],
    [
      'histogram sum differs from requests',
      (r) => ((firstRoute(r)['latencyBuckets'] as number[])[2] = 5),
      'histogram_sum_mismatch',
    ],
    ['4xx + 5xx above requests', (r) => (firstRoute(r)['status4xx'] = 3), 'status_exceeds_requests'],
    ['duration sum below the histogram minimum', (r) => (firstRoute(r)['durationSumUs'] = 1), 'duration_inconsistent'],
    ['duration sum above the histogram maximum', (r) => (firstRoute(r)['durationSumUs'] = 99_999_999), 'duration_inconsistent'],
    [
      'all-zero summary',
      (r) =>
        Object.assign(firstRoute(r), {
          requests: 0,
          status4xx: 0,
          status5xx: 0,
          aborted: 0,
          durationSumUs: 0,
          latencyBuckets: new Array<number>(12).fill(0),
        }),
      'empty_summary',
    ],
    [
      'duration with no requests',
      (r) =>
        Object.assign(firstRoute(r), {
          requests: 0,
          status4xx: 0,
          status5xx: 0,
          aborted: 2,
          durationSumUs: 5,
          latencyBuckets: new Array<number>(12).fill(0),
        }),
      'duration_inconsistent',
    ],
    [
      'duplicate route in one report',
      (r) => (r['routes'] as unknown[]).push(JSON.parse(JSON.stringify(firstRoute(r)))),
      'duplicate_route',
    ],
  ];

  it.each(cases)('%s', (_name, mutate, expected) => {
    const report = validReportObject();
    mutate(report);
    const result = parseFinalReport(report);
    expect(result.ok).toBe(false);
    expect(codes(result)).toContain(expected);
  });

  it('never echoes untrusted values in issues', () => {
    const report = validReportObject();
    firstRoute(report)['route'] = '/secret-token-abc?token=hunter2';
    const result = parseFinalReport(report);
    expect(JSON.stringify(result)).not.toContain('hunter2');
    expect(JSON.stringify(result)).not.toContain('secret-token');
  });

  it('rejects non-object input', () => {
    for (const input of [null, undefined, 'report', 7, [], [validReportObject()]]) {
      expect(parseFinalReport(input).ok).toBe(false);
    }
  });

  it('rejects objects with a hostile prototype key instead of carrying it along', () => {
    const parsed = JSON.parse(`{"__proto__":{"projectId":"p2"},"type":"report"}`) as unknown;
    expect(parseFinalReport(parsed).ok).toBe(false);
  });
});

describe('oversized reports', () => {
  it('rejects 26 distinct regular labels (the 25-label cap)', () => {
    const report = validReportObject();
    report['routes'] = Array.from({ length: 26 }, (_, i) => summaryFromDurations('GET', `/r${i}`, [10_000]));
    expect(codes(parseFinalReport(report))).toContain('too_many_labels');
  });

  it('accepts exactly 25 regular labels', () => {
    const report = validReportObject();
    report['routes'] = Array.from({ length: 25 }, (_, i) => summaryFromDurations('GET', `/r${i}`, [10_000]));
    expect(parseFinalReport(report).ok).toBe(true);
  });

  it('rejects more than 33 rows outright', () => {
    expect(MAX_SUMMARIES_PER_REPORT).toBe(33);
    const report = validReportObject();
    report['routes'] = Array.from({ length: 34 }, (_, i) => summaryFromDurations('GET', `/r${i}`, [10_000]));
    expect(codes(parseFinalReport(report))).toContain('too_many_routes');
  });

  it('rejects JSON text over the body limit before parsing it', () => {
    const result = parseMessageJson(' '.repeat(MAX_BODY_CHARS + 1));
    expect(codes(result)).toEqual(['body_too_large']);
  });

  it('rejects invalid JSON without throwing', () => {
    expect(codes(parseMessageJson('{nope'))).toEqual(['invalid_json']);
  });

  it('keeps a maximal 33-row report within the body limit', () => {
    const regular = Array.from({ length: 25 }, (_, i) =>
      summaryFromDurations('OPTIONS', `/${'x'.repeat(190)}${i}`, [10_000], { status5xx: 1, aborted: 1 }),
    );
    const overflow = (['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS', 'OTHER'] as const).map((m) =>
      summaryFromDurations(m, '<overflow>', [10_000]),
    );
    const report = createFinalReport({ instanceId: INSTANCE_A, intervalStart: T_1200, routes: [...regular, ...overflow] });
    expect(report.routes).toHaveLength(33);
    expect(encodeFinalReport(report).length).toBeLessThan(MAX_BODY_CHARS);
  });
});

describe('route grammar and its limits', () => {
  it('accepts templates and fallback labels', () => {
    for (const route of ['/', '/orders/:id', '/api/users/:id/posts', '/files/*splat', '/café/:id', '<unmatched>', '<unresolved>', '<overflow>']) {
      expect(isValidRoute(route)).toBe(true);
    }
  });

  it('cannot tell a raw path from a template: privacy depends on the SDK, not on ingestion', () => {
    // Both are syntactically legal. Keeping `/orders/123` out of telemetry is the SDK's job
    // (read the router template, never req.url); validation alone cannot establish it.
    expect(isValidRoute('/orders/:id')).toBe(true);
    expect(isValidRoute('/orders/123')).toBe(true);
  });
});

describe('startup hello', () => {
  const hello = { type: 'hello', protocolVersion: 1, instanceId: INSTANCE_A, sdkVersion: '0.1.0' };

  it('parses a valid hello and is small', () => {
    const result = parseHello(hello);
    expect(result.ok).toBe(true);
    if (!result.ok) return;
    expect(encodeHello(result.value).length).toBeLessThan(256);
  });

  it('cannot parse as a final report, and a report cannot parse as a hello', () => {
    expect(codes(parseFinalReport(hello))).toEqual(['wrong_message_type']);
    expect(codes(parseHello(validReportObject()))).toEqual(['wrong_message_type']);
    const viaDispatch = parseMessage(hello);
    expect(viaDispatch.ok && viaDispatch.value.type).toBe('hello');
  });

  it('carries no interval, project, or metrics: such fields are rejected', () => {
    for (const extra of [{ intervalStart: T_1200 }, { projectId: 'project-2' }, { routes: [] }, { requests: 1 }]) {
      expect(codes(parseHello({ ...hello, ...extra }))).toContain('unknown_field');
    }
  });

  it('rejects a bad version, bad instance id, and bad sdk version', () => {
    expect(codes(parseHello({ ...hello, protocolVersion: 2 }))).toContain('unsupported_protocol_version');
    expect(codes(parseHello({ ...hello, instanceId: 'x' }))).toContain('invalid_instance_id');
    expect(codes(parseHello({ ...hello, sdkVersion: '1.0 (beta)' }))).toContain('invalid_sdk_version');
    expect(codes(parseHello({ ...hello, sdkVersion: 'v'.repeat(33) }))).toContain('invalid_sdk_version');
    expect(codes(parseHello({ ...hello, sdkVersion: '' }))).toContain('invalid_sdk_version');
  });

  it('rejects unknown message types', () => {
    expect(parseMessage({ type: 'heartbeat' }).ok).toBe(false);
    expect(parseMessage({}).ok).toBe(false);
  });
});
