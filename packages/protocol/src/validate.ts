import {
  FALLBACK_ROUTES,
  HISTOGRAM_VERSION,
  INTERVAL_MS,
  LATENCY_BOUNDS_US,
  LATENCY_BUCKET_COUNT,
  MAX_BODY_CHARS,
  MAX_INTERVAL_START_MS,
  MAX_ROUTE_LABELS,
  MAX_ROUTE_LENGTH,
  MAX_SDK_VERSION_LENGTH,
  MAX_SUMMARIES_PER_REPORT,
  OVERFLOW_BUCKET_INDEX,
  PROTOCOL_VERSION,
  ROUTE_OVERFLOW,
} from './constants.js';
import { isHttpMethod, labelKey } from './labels.js';
import type { FinalReport, HelloMessage, ProtocolMessage, RouteSummary } from './types.js';

/*
 * Payload validation for UNTRUSTED input. It checks shape, bounds and internal consistency
 * only. It never reads a clock: freshness, timeliness, future-interval and retention decisions
 * need server time and live in the collector (see FRESHNESS_WINDOW_MS and friends).
 *
 * Issues carry a path and a code, never the offending value, so rejecting a bad report cannot
 * copy untrusted (possibly sensitive) text into logs or error responses.
 */

export type ValidationCode =
  | 'invalid_json'
  | 'body_too_large'
  | 'not_object'
  | 'wrong_type'
  | 'wrong_message_type'
  | 'unknown_field'
  | 'missing_field'
  | 'unsupported_protocol_version'
  | 'unsupported_histogram_version'
  | 'invalid_instance_id'
  | 'invalid_sdk_version'
  | 'invalid_interval_start'
  | 'misaligned_interval'
  | 'too_many_routes'
  | 'too_many_labels'
  | 'invalid_method'
  | 'invalid_route'
  | 'duplicate_route'
  | 'invalid_counter'
  | 'invalid_histogram'
  | 'histogram_sum_mismatch'
  | 'status_exceeds_requests'
  | 'duration_inconsistent'
  | 'empty_summary';

export interface ValidationIssue {
  readonly path: string;
  readonly code: ValidationCode;
}

export type ParseResult<T> =
  | { readonly ok: true; readonly value: T }
  | { readonly ok: false; readonly issues: readonly ValidationIssue[] };

const MAX_ISSUES = 20;

class Issues {
  readonly list: ValidationIssue[] = [];
  count = 0;
  add(path: string, code: ValidationCode): void {
    this.count += 1;
    if (this.list.length < MAX_ISSUES) this.list.push({ path, code });
  }
}

function fail<T>(issues: Issues): ParseResult<T> {
  return { ok: false, issues: issues.list };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return false;
  const proto: unknown = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
}

function isCounter(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 && !Object.is(value, -0);
}

/** Unknown properties are rejected (not ignored): this is how a body `projectId`, or any
 *  accidentally attached field, is refused instead of being silently carried along. */
function checkKnownFields(
  record: Record<string, unknown>,
  allowed: readonly string[],
  path: string,
  issues: Issues,
): void {
  for (const key of Object.keys(record)) {
    if (!allowed.includes(key)) issues.add(path, 'unknown_field');
  }
}

function readField(
  record: Record<string, unknown>,
  key: string,
  path: string,
  issues: Issues,
): unknown {
  if (!Object.prototype.hasOwnProperty.call(record, key)) {
    issues.add(path === '' ? key : `${path}.${key}`, 'missing_field');
    return undefined;
  }
  return record[key];
}

const subPath = (path: string, key: string): string => (path === '' ? key : `${path}.${key}`);

/*
 * Instance ids are lowercase canonical UUIDs. Requiring lowercase matters: the instance id is
 * part of the deduplication identity, so case variants must not be distinct identities.
 */
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const SDK_VERSION_PATTERN = /^[0-9A-Za-z][0-9A-Za-z.+-]*$/;

/**
 * Characters never allowed in a route: any whitespace, control or format character, lone
 * surrogates, and `?` / `#` (query and fragment delimiters). Non-ASCII template text is allowed.
 */
const ROUTE_FORBIDDEN_PATTERN = /[\s\p{Cc}\p{Cf}\p{Cs}?#]/u;

/**
 * Grammar check for a route string (contract 2.2). Accepts a fallback label, or a normalized
 * template: starts with `/`, no `//`, no trailing `/` unless exactly `/`, at most 200 UTF-16
 * code units, none of the forbidden characters.
 *
 * LIMIT, by design: this cannot tell `/orders/:id` from a raw path such as `/orders/123`. Both
 * are legal strings. Keeping parameter values, query strings and raw URLs out of `route`
 * depends on the SDK reading the router's TEMPLATE, never `req.url`. Ingestion can only
 * enforce the grammar; the SDK's route-extraction tests enforce the privacy property.
 */
export function isValidRoute(route: string): boolean {
  if (route.length === 0 || route.length > MAX_ROUTE_LENGTH) return false;
  if (FALLBACK_ROUTES.includes(route)) return true;
  if (!route.startsWith('/')) return false;
  if (route.includes('//')) return false;
  if (route.length > 1 && route.endsWith('/')) return false;
  return !ROUTE_FORBIDDEN_PATTERN.test(route);
}

function checkProtocolVersion(record: Record<string, unknown>, issues: Issues): void {
  const value = readField(record, 'protocolVersion', '', issues);
  if (value === undefined) return;
  if (typeof value !== 'number' || !Number.isInteger(value)) issues.add('protocolVersion', 'wrong_type');
  else if (value !== PROTOCOL_VERSION) issues.add('protocolVersion', 'unsupported_protocol_version');
}

function checkInstanceId(record: Record<string, unknown>, issues: Issues): string | undefined {
  const value = readField(record, 'instanceId', '', issues);
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !UUID_PATTERN.test(value)) {
    issues.add('instanceId', 'invalid_instance_id');
    return undefined;
  }
  return value;
}

const HELLO_FIELDS = ['type', 'protocolVersion', 'instanceId', 'sdkVersion'] as const;
const REPORT_FIELDS = [
  'type',
  'protocolVersion',
  'histogramVersion',
  'instanceId',
  'intervalStart',
  'routes',
] as const;
const SUMMARY_FIELDS = [
  'method',
  'route',
  'requests',
  'status4xx',
  'status5xx',
  'aborted',
  'durationSumUs',
  'latencyBuckets',
] as const;
const COUNTER_FIELDS = ['requests', 'status4xx', 'status5xx', 'aborted', 'durationSumUs'] as const;

/** Validates a startup hello. A final report (or anything else) never parses as a hello. */
export function parseHello(input: unknown): ParseResult<HelloMessage> {
  const issues = new Issues();
  if (!isPlainRecord(input)) {
    issues.add('', 'not_object');
    return fail(issues);
  }
  if (input['type'] !== 'hello') {
    issues.add('type', 'wrong_message_type');
    return fail(issues);
  }
  checkKnownFields(input, HELLO_FIELDS, '', issues);
  checkProtocolVersion(input, issues);
  const instanceId = checkInstanceId(input, issues);

  const sdkVersion = readField(input, 'sdkVersion', '', issues);
  let validSdkVersion: string | undefined;
  if (sdkVersion !== undefined) {
    if (
      typeof sdkVersion !== 'string' ||
      sdkVersion.length === 0 ||
      sdkVersion.length > MAX_SDK_VERSION_LENGTH ||
      !SDK_VERSION_PATTERN.test(sdkVersion)
    ) {
      issues.add('sdkVersion', 'invalid_sdk_version');
    } else {
      validSdkVersion = sdkVersion;
    }
  }

  if (issues.count > 0 || instanceId === undefined || validSdkVersion === undefined) return fail(issues);
  return {
    ok: true,
    value: Object.freeze({
      type: 'hello',
      protocolVersion: PROTOCOL_VERSION,
      instanceId,
      sdkVersion: validSdkVersion,
    }),
  };
}

function validateSummary(raw: unknown, path: string, issues: Issues): RouteSummary | undefined {
  if (!isPlainRecord(raw)) {
    issues.add(path, 'not_object');
    return undefined;
  }
  const before = issues.count;
  checkKnownFields(raw, SUMMARY_FIELDS, path, issues);

  const method = readField(raw, 'method', path, issues);
  if (method !== undefined && (typeof method !== 'string' || !isHttpMethod(method))) {
    issues.add(subPath(path, 'method'), 'invalid_method');
  }
  const route = readField(raw, 'route', path, issues);
  if (route !== undefined && (typeof route !== 'string' || !isValidRoute(route))) {
    issues.add(subPath(path, 'route'), 'invalid_route');
  }

  const counters: Record<string, number> = {};
  for (const field of COUNTER_FIELDS) {
    const value = readField(raw, field, path, issues);
    if (value === undefined) continue;
    if (isCounter(value)) counters[field] = value;
    else issues.add(subPath(path, field), 'invalid_counter');
  }

  const rawBuckets = readField(raw, 'latencyBuckets', path, issues);
  let buckets: number[] | undefined;
  if (rawBuckets !== undefined) {
    if (
      !Array.isArray(rawBuckets) ||
      rawBuckets.length !== LATENCY_BUCKET_COUNT ||
      !rawBuckets.every(isCounter)
    ) {
      issues.add(subPath(path, 'latencyBuckets'), 'invalid_histogram');
    } else {
      buckets = [...(rawBuckets as number[])];
    }
  }

  // Relationship checks only make sense once every individual field is well-formed.
  if (issues.count > before || buckets === undefined) return undefined;
  const requests = counters['requests'] as number;
  const status4xx = counters['status4xx'] as number;
  const status5xx = counters['status5xx'] as number;
  const aborted = counters['aborted'] as number;
  const durationSumUs = counters['durationSumUs'] as number;

  if (requests === 0 && aborted === 0) issues.add(path, 'empty_summary');
  if (status4xx + status5xx > requests) issues.add(path, 'status_exceeds_requests');

  let bucketTotal = 0;
  for (const count of buckets) {
    bucketTotal += count;
    if (bucketTotal > requests) break;
  }
  if (bucketTotal !== requests) issues.add(subPath(path, 'latencyBuckets'), 'histogram_sum_mismatch');

  if (!durationFitsHistogram(durationSumUs, buckets)) {
    issues.add(subPath(path, 'durationSumUs'), 'duration_inconsistent');
  }

  if (issues.count > before) return undefined;
  return Object.freeze({
    method: method as RouteSummary['method'],
    route: route as string,
    requests,
    status4xx,
    status5xx,
    aborted,
    durationSumUs,
    latencyBuckets: Object.freeze(buckets),
  });
}

/**
 * The duration sum must be achievable by the histogram: bucket i holds durations in
 * (bound[i-1], bound[i]] microseconds, so the sum lies between the sum of each bucket's
 * smallest possible duration and (when nothing is in the overflow bucket) the sum of each
 * bucket's upper bound. This also forces durationSumUs = 0 when requests = 0. BigInt keeps the
 * arithmetic exact for any counter magnitude.
 */
function durationFitsHistogram(durationSumUs: number, buckets: readonly number[]): boolean {
  let minimum = 0n;
  let maximum = 0n;
  for (let i = 0; i < buckets.length; i++) {
    const count = BigInt(buckets[i] as number);
    const lowerExclusive = i === 0 ? -1 : (LATENCY_BOUNDS_US[i - 1] as number);
    minimum += count * BigInt(lowerExclusive + 1);
    if (i < OVERFLOW_BUCKET_INDEX) maximum += count * BigInt(LATENCY_BOUNDS_US[i] as number);
  }
  const duration = BigInt(durationSumUs);
  if (duration < minimum) return false;
  const overflowCount = buckets[OVERFLOW_BUCKET_INDEX] as number;
  return overflowCount > 0 || duration <= maximum;
}

/**
 * Validates an immutable final report. The result deliberately has no project: the project
 * comes from authentication, and a `projectId` in the body is rejected as an unknown field.
 */
export function parseFinalReport(input: unknown): ParseResult<FinalReport> {
  const issues = new Issues();
  if (!isPlainRecord(input)) {
    issues.add('', 'not_object');
    return fail(issues);
  }
  if (input['type'] !== 'report') {
    issues.add('type', 'wrong_message_type');
    return fail(issues);
  }
  checkKnownFields(input, REPORT_FIELDS, '', issues);
  checkProtocolVersion(input, issues);

  const histogramVersion = readField(input, 'histogramVersion', '', issues);
  if (histogramVersion !== undefined) {
    if (typeof histogramVersion !== 'number' || !Number.isInteger(histogramVersion)) {
      issues.add('histogramVersion', 'wrong_type');
    } else if (histogramVersion !== HISTOGRAM_VERSION) {
      issues.add('histogramVersion', 'unsupported_histogram_version');
    }
  }

  const instanceId = checkInstanceId(input, issues);

  const intervalStart = readField(input, 'intervalStart', '', issues);
  let validIntervalStart: number | undefined;
  if (intervalStart !== undefined) {
    if (!isCounter(intervalStart) || intervalStart > MAX_INTERVAL_START_MS) {
      issues.add('intervalStart', 'invalid_interval_start');
    } else if (intervalStart % INTERVAL_MS !== 0) {
      issues.add('intervalStart', 'misaligned_interval');
    } else {
      validIntervalStart = intervalStart;
    }
  }

  const rawRoutes = readField(input, 'routes', '', issues);
  const routes: RouteSummary[] = [];
  if (rawRoutes !== undefined) {
    if (!Array.isArray(rawRoutes)) {
      issues.add('routes', 'wrong_type');
    } else if (rawRoutes.length > MAX_SUMMARIES_PER_REPORT) {
      issues.add('routes', 'too_many_routes');
    } else {
      const seen = new Set<string>();
      let regularLabels = 0;
      rawRoutes.forEach((raw: unknown, index: number) => {
        const path = `routes[${index}]`;
        const summary = validateSummary(raw, path, issues);
        if (summary === undefined) return;
        const key = labelKey(summary.method, summary.route);
        if (seen.has(key)) {
          issues.add(path, 'duplicate_route');
          return;
        }
        seen.add(key);
        if (summary.route !== ROUTE_OVERFLOW) regularLabels += 1;
        routes.push(summary);
      });
      if (regularLabels > MAX_ROUTE_LABELS) issues.add('routes', 'too_many_labels');
    }
  }

  if (issues.count > 0 || instanceId === undefined || validIntervalStart === undefined) {
    return fail(issues);
  }
  return {
    ok: true,
    value: Object.freeze({
      type: 'report',
      protocolVersion: PROTOCOL_VERSION,
      histogramVersion: HISTOGRAM_VERSION,
      instanceId,
      intervalStart: validIntervalStart,
      routes: Object.freeze(routes),
    }),
  };
}

/** Dispatches on `type`. Unknown or missing types are rejected. */
export function parseMessage(input: unknown): ParseResult<ProtocolMessage> {
  if (isPlainRecord(input)) {
    if (input['type'] === 'hello') return parseHello(input);
    if (input['type'] === 'report') return parseFinalReport(input);
    const issues = new Issues();
    issues.add('type', Object.prototype.hasOwnProperty.call(input, 'type') ? 'wrong_message_type' : 'missing_field');
    return fail(issues);
  }
  const issues = new Issues();
  issues.add('', 'not_object');
  return fail(issues);
}

/** Parses JSON text with a length bound, then validates it. Never throws. */
export function parseMessageJson(text: string): ParseResult<ProtocolMessage> {
  const issues = new Issues();
  if (typeof text !== 'string') {
    issues.add('', 'wrong_type');
    return fail(issues);
  }
  if (text.length > MAX_BODY_CHARS) {
    issues.add('', 'body_too_large');
    return fail(issues);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    issues.add('', 'invalid_json');
    return fail(issues);
  }
  return parseMessage(parsed);
}
