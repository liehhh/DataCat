/**
 * Every v1 contract constant lives here (docs/monitoring-contract.md, section 0).
 * Changing any value that affects compatibility requires a contract version bump.
 */

export const PROTOCOL_VERSION = 1 as const;
export const HISTOGRAM_VERSION = 1 as const;

/** Report interval length: five minutes, UTC-aligned, half-open `[start, start + INTERVAL_MS)`. */
export const INTERVAL_MS = 300_000;

/** Largest epoch-ms value a JavaScript `Date` can represent; interval starts must not exceed it. */
export const MAX_INTERVAL_START_MS = 8_640_000_000_000_000;

/**
 * Latency histogram v1: inclusive upper bounds in milliseconds.
 * Bucket `i` (0..10) holds durations `d` with `bound[i-1] < d <= bound[i]`;
 * the final bucket (index 11) holds everything above the last bound.
 */
export const LATENCY_BOUNDS_MS = [5, 10, 25, 50, 100, 250, 500, 1000, 2500, 5000, 10000] as const;

/** The same bounds in microseconds, the unit durations are stored in. */
export const LATENCY_BOUNDS_US: readonly number[] = LATENCY_BOUNDS_MS.map((ms) => ms * 1000);

export const LATENCY_BUCKET_COUNT = LATENCY_BOUNDS_MS.length + 1;
export const OVERFLOW_BUCKET_INDEX = LATENCY_BUCKET_COUNT - 1;

/** HTTP methods that keep their own label; every other method is recorded as `OTHER`. */
export const HTTP_METHODS = [
  'GET',
  'HEAD',
  'POST',
  'PUT',
  'PATCH',
  'DELETE',
  'OPTIONS',
  'OTHER',
] as const;

/** Bounded fallback routes. Real templates always start with `/`, so these cannot collide. */
export const ROUTE_UNMATCHED = '<unmatched>';
export const ROUTE_UNRESOLVED = '<unresolved>';
export const ROUTE_OVERFLOW = '<overflow>';
export const FALLBACK_ROUTES: readonly string[] = [ROUTE_UNMATCHED, ROUTE_UNRESOLVED, ROUTE_OVERFLOW];

/**
 * Free-beta label cap: at most this many distinct NON-overflow `(method, route)` labels per
 * instance per interval. Fallback labels such as `GET <unmatched>` count. This is an SDK
 * memory and report-size bound, not the collector's per-project budget.
 */
export const MAX_ROUTE_LABELS = 25;

/** One `<overflow>` row per method at most, and there are only `HTTP_METHODS.length` methods. */
export const MAX_OVERFLOW_ROWS = HTTP_METHODS.length;

/** Exact maximum number of summary rows in one report: 25 labels + 8 overflow rows. */
export const MAX_SUMMARIES_PER_REPORT = MAX_ROUTE_LABELS + MAX_OVERFLOW_ROWS;

/** Maximum route length, counted in UTF-16 code units (`String.prototype.length`). */
export const MAX_ROUTE_LENGTH = 200;

export const MAX_SDK_VERSION_LENGTH = 32;

/**
 * Maximum JSON text length accepted by `parseMessageJson`, in UTF-16 code units. A maximal
 * 33-row report (200-character routes, maximal counters) encodes to about 10 000 characters;
 * 32 768 leaves headroom. Transports should also cap
 * the raw body in bytes (65 536 is comfortably above the worst case).
 */
export const MAX_BODY_CHARS = 32_768;

/*
 * Server-time policy (contract sections 4 and 5). These are shared so the collector and the
 * dashboard agree, but they are NOT used by payload validation: validation never reads a clock.
 */
export const FRESHNESS_WINDOW_MS = 900_000;
export const TIMELY_GRACE_MS = 300_000;
export const SETTLING_ALLOWANCE_MS = 60_000;
export const FUTURE_TOLERANCE_MS = 60_000;
export const RETENTION_MS = 604_800_000;
