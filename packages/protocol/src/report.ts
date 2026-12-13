import { HISTOGRAM_VERSION, PROTOCOL_VERSION } from './constants.js';
import { compareLabels, foldToLabelCap, mergeRouteSummaries } from './labels.js';
import type { FinalReport, HelloMessage, ReportIdentity, RouteSummary } from './types.js';
import { parseFinalReport, type ValidationIssue } from './validate.js';

/** Thrown when a locally built message does not satisfy the contract. Carries paths and codes only. */
export class ProtocolError extends Error {
  readonly issues: readonly ValidationIssue[];
  constructor(issues: readonly ValidationIssue[]) {
    super(`invalid protocol message: ${issues.map((i) => `${i.path || '(root)'}:${i.code}`).join(', ')}`);
    this.name = 'ProtocolError';
    this.issues = issues;
  }
}

export interface FinalReportInput {
  readonly instanceId: string;
  /** UTC epoch ms of the interval start; must be a multiple of the interval length. */
  readonly intervalStart: number;
  /** Per-label summaries in first-seen order. Empty for an idle heartbeat. */
  readonly routes: readonly RouteSummary[];
}

/**
 * Builds the one immutable final report for an interval: applies the label cap (folding extra
 * labels into `<overflow>` without losing any totals), puts routes in canonical order, validates
 * the result against the same rules the collector applies, and deep-freezes it. Build it once
 * and resend the SAME object (or its encoding) on retries so identity and contents never change.
 * Throws `ProtocolError` if the input cannot form a valid report.
 */
export function createFinalReport(input: FinalReportInput): FinalReport {
  const routes = foldToLabelCap(input.routes).sort(compareLabels);
  const result = parseFinalReport({
    type: 'report',
    protocolVersion: PROTOCOL_VERSION,
    histogramVersion: HISTOGRAM_VERSION,
    instanceId: input.instanceId,
    intervalStart: input.intervalStart,
    routes,
  });
  if (!result.ok) throw new ProtocolError(result.issues);
  return result.value;
}

/** Canonical JSON for a hello: fixed key order. */
export function encodeHello(hello: HelloMessage): string {
  return JSON.stringify({
    type: 'hello',
    protocolVersion: hello.protocolVersion,
    instanceId: hello.instanceId,
    sdkVersion: hello.sdkVersion,
  });
}

/**
 * Canonical JSON for a final report: fixed key order, routes sorted by label, only known
 * fields copied. Encoding the same report always yields the same text, so a retry carries
 * byte-identical contents.
 */
export function encodeFinalReport(report: FinalReport): string {
  const routes = [...report.routes].sort(compareLabels).map((r) => ({
    method: r.method,
    route: r.route,
    requests: r.requests,
    status4xx: r.status4xx,
    status5xx: r.status5xx,
    aborted: r.aborted,
    durationSumUs: r.durationSumUs,
    latencyBuckets: [...r.latencyBuckets],
  }));
  return JSON.stringify({
    type: 'report',
    protocolVersion: report.protocolVersion,
    histogramVersion: report.histogramVersion,
    instanceId: report.instanceId,
    intervalStart: report.intervalStart,
    routes,
  });
}

/**
 * Deduplication identity: authenticated project + instance + interval. `projectId` MUST come
 * from authentication (the key lookup), never from the message body, which cannot carry one.
 * Contents are not part of the identity: a later report with the same identity is a
 * retransmission whatever its content.
 */
export function reportIdentity(projectId: string, report: FinalReport): ReportIdentity {
  return { projectId, instanceId: report.instanceId, intervalStart: report.intervalStart };
}

/** Stable string form of an identity, suitable as a map key. */
export function reportIdentityKey(identity: ReportIdentity): string {
  return JSON.stringify([identity.projectId, identity.instanceId, identity.intervalStart]);
}

/**
 * Pure addition of route summaries across reports (replicas, intervals), merged per label.
 * Only reports with the supported histogram version can be merged. This function does NOT
 * deduplicate: passing the same report twice doubles its counts. Replay protection belongs to
 * the collector's atomic write path, keyed by `reportIdentity`.
 */
export function mergeReportRoutes(reports: Iterable<FinalReport>): RouteSummary[] {
  const all: RouteSummary[] = [];
  for (const report of reports) {
    if (report.histogramVersion !== HISTOGRAM_VERSION) {
      throw new RangeError('cannot merge reports with different histogram versions');
    }
    all.push(...report.routes);
  }
  return mergeRouteSummaries(all);
}
