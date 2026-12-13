import {
  HTTP_METHODS,
  MAX_ROUTE_LABELS,
  ROUTE_OVERFLOW,
} from './constants.js';
import { addTotals } from './totals.js';
import type { HttpMethod, RouteSummary } from './types.js';

const METHOD_SET: ReadonlySet<string> = new Set<string>(HTTP_METHODS);

export function isHttpMethod(value: string): value is HttpMethod {
  return METHOD_SET.has(value);
}

/**
 * Contract 2.1: `req.method` uppercased if it is one of the allowlisted methods, otherwise
 * `OTHER`. This is what keeps the label space bounded under arbitrary client-chosen methods.
 */
export function normalizeMethod(rawMethod: string): HttpMethod {
  const upper = rawMethod.toUpperCase();
  return isHttpMethod(upper) ? upper : 'OTHER';
}

/**
 * Label identity is the pair (method, route). Neither part may contain a space in a valid
 * report, so the joined string is unambiguous.
 */
export function labelKey(method: string, route: string): string {
  return `${method} ${route}`;
}

/** Total order on labels by plain UTF-16 code-unit comparison (locale independent). */
export function compareLabels(
  a: { readonly method: string; readonly route: string },
  b: { readonly method: string; readonly route: string },
): number {
  const ka = labelKey(a.method, a.route);
  const kb = labelKey(b.method, b.route);
  return ka < kb ? -1 : ka > kb ? 1 : 0;
}

function isEmptySummary(s: RouteSummary): boolean {
  return s.requests === 0 && s.aborted === 0;
}

function withLabel(s: RouteSummary, route: string): RouteSummary {
  return { ...s, route };
}

function mergeInto(map: Map<string, RouteSummary>, key: string, incoming: RouteSummary): void {
  const existing = map.get(key);
  map.set(
    key,
    existing === undefined
      ? { ...incoming, latencyBuckets: [...incoming.latencyBuckets] }
      : { ...addTotals(existing, incoming), method: existing.method, route: existing.route },
  );
}

/**
 * Adds together summaries that share a label (method + route) and returns one summary per
 * label, sorted by label. Pure addition: it does not deduplicate contributions.
 */
export function mergeRouteSummaries(items: Iterable<RouteSummary>): RouteSummary[] {
  const merged = new Map<string, RouteSummary>();
  for (const item of items) mergeInto(merged, labelKey(item.method, item.route), item);
  return [...merged.values()].sort(compareLabels);
}

/**
 * Applies the label cap to per-label summaries listed in FIRST-SEEN order (the order in which
 * each label first received an event during the interval). The SDK's streaming rule and this
 * after-the-fact fold give identical results for that order.
 *
 * - The first `cap` distinct non-overflow labels are admitted. Method is part of the identity,
 *   so `GET /a` and `POST /a` are two labels, and fallback labels such as `GET <unmatched>`
 *   consume capacity like any other label.
 * - Every later distinct label is folded into `<overflow>` for its own (normalized) method. All
 *   its counters, its duration sum and its histogram are added to that row, so request totals,
 *   status totals, aborts and latency data are preserved exactly.
 * - Rows already labeled `<overflow>` are merged into the same per-method overflow rows and do
 *   not consume capacity.
 * - All-zero summaries are dropped (the contract never sends them).
 *
 * Output size is at most `cap` plus one overflow row per method: 25 + 8 = 33 rows by default.
 * This bounds SDK memory and report size; it is not the collector's per-project budget.
 */
export function foldToLabelCap(
  summaries: readonly RouteSummary[],
  cap: number = MAX_ROUTE_LABELS,
): RouteSummary[] {
  const admitted = new Map<string, RouteSummary>();
  const overflow = new Map<string, RouteSummary>();

  for (const summary of summaries) {
    if (isEmptySummary(summary)) continue;

    if (summary.route === ROUTE_OVERFLOW) {
      mergeInto(overflow, summary.method, summary);
      continue;
    }

    const key = labelKey(summary.method, summary.route);
    if (admitted.has(key) || admitted.size < cap) {
      mergeInto(admitted, key, summary);
    } else {
      mergeInto(overflow, summary.method, withLabel(summary, ROUTE_OVERFLOW));
    }
  }

  return [...admitted.values(), ...overflow.values()];
}
