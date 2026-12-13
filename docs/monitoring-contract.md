# v1 Monitoring Contract

Status: draft for implementation. Scope: observable behavior of the Express SDK and the hosted backend. Database schema, hosting and UI are out of scope. The v1 wire format and the pure metric operations are implemented in `packages/protocol` (`@datacat/protocol`), whose constants mirror section 0; if the two ever disagree, fix whichever is wrong and bump the contract version if compatibility changes.

Keywords MUST / SHOULD / MAY are used in their RFC 2119 sense. "Server clock" means the backend's UTC clock; "SDK clock" means the monitored process's wall clock.

## 0. Constants (contract version 1)

| Name | Value |
|---|---|
| Interval length | 300 000 ms (5 min), UTC-aligned |
| Freshness window | 900 000 ms (15 min) |
| Timely-report grace | 300 000 ms after interval end |
| Settling allowance | 60 000 ms after interval end |
| Future tolerance | 60 000 ms |
| Retention | 7 days of UTC intervals (section 5.4) |
| Histogram version | `1` |
| Label cap | 25 distinct non-overflow `(method, route)` labels per instance per interval (free beta; section 2.3) |
| Max summary rows per report | 33 (25 labels + at most 8 `<overflow>` rows) |
| Route length cap | 200 UTF-16 code units |
| Max request body | 32 768 characters of JSON text (transport SHOULD also cap raw bytes at 65 536) |
| Protocol version | `1` |

Assumptions that affect compatibility (change = contract version bump): Express 4.x and 5.x; Node.js LTS lines still in maintenance when the SDK ships; SDK middleware mounted before any other middleware; SDK clocks accurate to within the future tolerance.

## 1. Request lifecycle and timing

### 1.1 Events and outcomes

The SDK middleware attaches listeners for `finish` and `close` on the `ServerResponse` at middleware entry. Each request records **exactly one outcome**: the first of the two events to fire wins, and the other is ignored. A per-request `settled` flag enforces this.

| Event sequence | Outcome | Notes |
|---|---|---|
| `finish` | completed | |
| `finish`, `close` | completed | `close` ignored. Node normally emits both. |
| `close` | aborted | |
| `close`, `finish` | aborted | `finish` ignored. |
| neither (process exits, never responds) | none | In-flight requests at shutdown are not counted. |

**What `finish` tells us.** The server has handed the final byte of the response to the operating system. It proves the handler completed and the status code was final. It does **not** prove the client received or read the response (data may be in a socket buffer, lost, or dropped by a proxy). Docs and UI MUST say "completed" or "responded", never "delivered".

**What `close` before `finish` tells us.** The underlying connection ended before the response was fully written. The cause is unknown: client disconnect, client timeout, network failure, or a server-side socket destroy or timeout all look the same. The UI label is "aborted", not "client aborted".

The status code is `res.statusCode` at the terminal event. Only completed requests have a status.

### 1.2 Timing and interval assignment

- **Duration** = monotonic clock (`process.hrtime.bigint()`) at the terminal event minus monotonic clock at middleware entry. Stored as an integer number of **microseconds**, truncated toward zero. Time spent in middleware mounted before the SDK is not measured. The measure is server-side time to completion, not client-observed latency.
- **Event time** = `Date.now()` (integer epoch ms) read at the terminal event. Wall-clock steps are an accepted imprecision and do not affect durations.
- **Interval start** = `floor(event_time_ms / 300000) * 300000`. Intervals are half-open: `[start, start + 300000)`. An event at `12:05:00.000Z` belongs to the interval starting `12:05:00Z`; one at `12:04:59.999Z` belongs to `12:00:00Z`.
- Completed requests use the `finish` time. Aborted requests use the `close` time. The request start time never affects bucketing, so a request that starts in one interval and finishes in the next is counted entirely in the later one.

### 1.3 What aborted requests affect

| Quantity | Includes aborted? |
|---|---|
| Request volume | No |
| 4xx count, 5xx count | No (an aborted request has no status) |
| Server error rate (numerator and denominator) | No |
| Duration sum, average latency, histogram, p95 | No |
| Aborted count | Yes (only this) |

Rationale: an aborted request's duration measures when a peer or socket gave up, not how fast the server answered. Mixing them would distort latency.

## 2. Route identity and privacy

### 2.1 Label

A route label is `<METHOD> <route>`.

- **METHOD**: `req.method`, uppercased, if one of `GET HEAD POST PUT PATCH DELETE OPTIONS`; otherwise `OTHER`. `HEAD` is not folded into `GET`.
- **route**: resolved at the terminal event as follows, first match wins.

| Situation | route |
|---|---|
| `req.route` is absent (no route matched: 404 fallthrough, `express.static`, responses sent from plain `app.use` middleware, error handlers before routing) | `<unmatched>` |
| Matched route whose path cannot be turned into one stable string: `req.route.path` is a RegExp or an array, or any router in the chain is mounted on a **parameterized** path (see note) | `<unresolved>` |
| Matched route, static mounts only | normalized `req.baseUrl + req.route.path` |
| Result longer than 200 UTF-16 code units, or containing whitespace, control or format characters, `?` or `#` | `<unresolved>` |
| Label cap reached: this label is the 26th or later distinct non-overflow label for this instance and interval (section 2.3) | `<overflow>` (method retained) |

Normalization: collapse repeated `/`, ensure one leading `/`, strip a trailing `/` unless the whole path is `/`, preserve case. Template text such as `:id` is stored exactly as the developer wrote it.

Fallback labels are exactly `<unmatched>`, `<unresolved>`, `<overflow>`. Real templates always begin with `/`, so the sets cannot collide.

Note on nested routers: in Express, `req.baseUrl` contains the **concrete** mount path (for `app.use('/tenants/:tid', r)` it is `/tenants/42`). The SDK MUST NOT store it. Whenever it cannot prove every mount on the chain is static (for example by inspecting the router stack's layer keys), the label is `<unresolved>`. Static mounts (`app.use('/api', router)` plus `router.get('/users/:id')`) yield `GET /api/users/:id`.

Known quirk (accepted): `req.route` keeps the last matched route if its handler calls `next()` and nothing else responds, so such a 404 is labeled with that route.

### 2.2 Never collected

Telemetry MUST NOT contain, at any layer (including logs, error messages, and debug output): the raw URL or path, route parameter values, query strings, request or response bodies, cookies, `Authorization` or any raw header, client IP, user agent, or hostname. The only per-request inputs are method, matched template, status code class, duration, and outcome. The backend MUST reject a report whose route does not match the label grammar: method in the allowlist; route either a fallback label, or a normalized template that starts with `/`, has no `//`, has no trailing `/` (unless it is exactly `/`), is at most 200 UTF-16 code units, and contains no whitespace, control or format characters, lone surrogates, `?` or `#`. Non-ASCII template text is allowed. The backend also rejects unknown fields (including a `projectId`) rather than ignoring them, and its rejection messages carry paths and codes, never the rejected value.

**What ingestion cannot prove.** The grammar cannot distinguish the template `/orders/:id` from a raw path such as `/orders/123`: both are legal strings. Keeping parameter values, query strings and raw URLs out of `route` therefore depends entirely on the SDK reading the router's template and never `req.url` or `req.originalUrl`. That property is enforced by the SDK's route-extraction tests, not by validation, and SDK tests must assert it with parameterized requests.

### 2.3 Label cap (free beta: 25)

- **Identity.** A label is the pair `(method, route)`. Method is part of the identity: `GET /a` and `POST /a` are two labels. Methods outside the allowlist are `OTHER` (one method value), so arbitrary client-chosen methods cannot create labels.
- **Capacity.** At most **25** distinct non-overflow labels per instance per interval, admitted first-come in the order each label first receives an event in that interval. The set resets every interval. Fallback labels (`<unmatched>`, `<unresolved>`) are ordinary labels for this purpose: `GET <unmatched>` and `POST <unmatched>` each consume one slot.
- **Overflow.** A label that arrives when 25 are already admitted is folded, for the rest of that interval, into `<overflow>` for its method. All of its counters, duration sum and histogram are **added** to that row, so request totals, 4xx/5xx totals, aborts, average latency and the histogram are preserved exactly; only the per-route breakdown is lost. Overflow rows do not consume capacity.
- **Exact bound.** An interval's report has at most 25 + 8 = **33** summary rows (one `<overflow>` row per method value: the seven allowlisted methods and `OTHER`). Anything larger, or more than 25 non-overflow rows, is invalid.
- **Scope of the limit.** The cap bounds SDK memory and report size per instance. It is not the collector's per-project daily budget (architecture 4), which is a separate control with a different purpose.
- **Replicas.** Each instance applies the cap independently, so replicas can report disjoint label sets; a project's merged result for an interval may contain up to 25 labels per instance plus overflow rows, and merging is by label. Overflow rows merge across instances per method.

## 3. Metrics and aggregation

### 3.1 Definitions

All metrics are computed over a selected set of summaries (a route, a project, a time range) by summing, never by averaging derived values.

| Metric | Definition | Unit | Empty behavior |
|---|---|---|---|
| Request volume | `Σ requests` (completed requests, any status, including 1xx-3xx) | count | `0` if at least one report covers the range; otherwise "no data" (section 5.2) |
| 4xx count | completed requests with status 400-499 | count | same as volume |
| 5xx count | completed requests with status 500-599 | count | same as volume |
| Server error rate | `Σ status_5xx / Σ requests` | percent, 2 decimals when displayed | `null` ("no requests") if `Σ requests = 0`. Never `0%`. |
| Average latency | `Σ duration_sum_us / 1000 / Σ requests` | ms, 2 decimals when displayed | `null` if `Σ requests = 0` |
| Estimated p95 | section 3.3 | ms (upper bound) | `null` if `Σ requests = 0` |
| Aborted count | `Σ aborted` | count | same as volume |

Statuses outside 100-599 are not expected; they count toward requests only.

### 3.2 Latency histogram, version 1

Inclusive **upper bounds**, in milliseconds. Twelve buckets, indexed 0-11:

| Index | 0 | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 | 11 |
|---|---|---|---|---|---|---|---|---|---|---|---|---|
| Bucket | ≤5 | ≤10 | ≤25 | ≤50 | ≤100 | ≤250 | ≤500 | ≤1000 | ≤2500 | ≤5000 | ≤10000 | >10000 |

- A duration `d` (compared in microseconds against `bound * 1000`) goes to the first bucket with `d <= bound`. A value exactly on a boundary belongs to the bucket it closes: 50.000 ms goes in `≤50`; 50.001 ms goes in `≤100`.
- Anything above 10 000 ms (10 000 001 µs and up) goes in the last, overflow bucket (index 11).
- The array always has 12 integer counts and its sum MUST equal `requests`. Only completed requests are recorded.
- Histograms with different `histogram_version` values are never merged. Changing any boundary requires a new version.

### 3.3 Estimated p95

From the merged histogram with `N = Σ requests > 0`:

1. `rank = floor((95 * N + 99) / 100)` (integer arithmetic for `ceil(0.95 * N)`; no floating point).
2. Walk buckets in order accumulating counts; the p95 bucket is the first whose cumulative count is `>= rank`.
3. Report **the bucket's upper bound as an upper limit**: `p95 ≤ 250 ms`. For the overflow bucket report `p95 > 10 000 ms`. No interpolation.

The dashboard MUST present p95 as "≤ X ms" (or the bucket range, e.g. "100-250 ms"), never as a bare precise number, and MUST say it is estimated from buckets. Trend charts plot the bucket bound; changes smaller than a bucket width are not detectable.

### 3.4 Route summary: minimum mergeable fields

The unit of **contribution** is one route summary per `(project, instance, interval, method, route)`. A backend MAY store contributions already merged per `(project, interval, method, route)` (adding every field, per Merge below), provided it keeps the report identity from 3.5 for deduplication. Per-instance route breakdowns are not a v1 feature.

| Field | Meaning |
|---|---|
| `project_id` | Derived server-side from the project key; never trusted from the body |
| `instance_id` | Random UUID generated once per process start. Not derived from hostname, PID or IP. |
| `interval_start` | UTC epoch ms, a multiple of 300 000 |
| `method`, `route` | Label parts from section 2 |
| `histogram_version` | `1` |
| `requests` | Completed requests |
| `status_4xx`, `status_5xx` | Counts |
| `aborted` | Count |
| `duration_sum_us` | Integer sum of completed durations, µs |
| `latency_buckets` | 12 integer counts |

Validity (checked on untrusted input without reading any clock): protocol and histogram versions are supported; `instance_id` is a lowercase UUID; `interval_start` is a safe integer, within the `Date` range, and a multiple of 300 000; every counter is a non-negative **safe integer** (no fractions, no strings, no `-0`); `latency_buckets` has exactly 12 entries; `status_4xx + status_5xx <= requests`; `sum(latency_buckets) == requests`; the duration sum is achievable by the histogram (at least the sum of each bucket's smallest possible duration, and, if the overflow bucket is empty, at most the sum of each bucket's upper bound), which also forces `duration_sum_us == 0` when `requests == 0`; a summary with `requests == 0` and `aborted == 0` is invalid (never sent); each `(method, route)` appears at most once per report; at most 25 non-overflow labels and 33 rows (section 2.3). Decisions that need server time (timeliness, future intervals, retention) are not payload validity; see 3.5 and 4.1.

**Merge** (across instances, intervals, routes): add every count, add `duration_sum_us`, add histograms element-wise. Project-wide figures are computed from these combined sums with the formulas in 3.1 and 3.3.

### 3.5 Reports, idempotency, retransmission

An instance sends **one report per interval it was alive for**: `(project_id, instance_id, interval_start)` plus zero or more route summaries. A report with zero summaries is an **idle heartbeat**: an empty *final* report for that interval. Like every report it is sent only after its interval ends (or once at graceful shutdown), never at start-up or mid-interval, so it can never pre-empt later metrics for the same identity. A report's identity is that triple.

- The SDK sends a report after the interval ends (target: within 30 s of the boundary). It MAY send its current-interval report early exactly once on graceful shutdown, after which that instance records nothing further. It never sends the same interval twice with different content.
- The backend accepts the **first** report for an identity and atomically stores all of its summaries. Any later report with the same identity is a **retransmission**: it is acknowledged as success (so the SDK stops retrying), changes no stored data, and has no effect on freshness, whatever its content.
- Late events cannot corrupt a sent interval: events are bucketed by event time, and an interval is sent only once `now >= interval end`. If a backward clock step maps an event into an already sent interval, that event is dropped.
- Backend acceptance rules: valid project key; project not deleted or disabled; well-formed and valid per 3.4 and 2.2; `interval_start` aligned; `interval_start <= server_now + 60 000` (no future intervals); `interval_start >= retention cutoff` (5.4). A rejected report is stored nowhere and counts for nothing.
- The SDK retries failed sends from an in-memory queue only (bounded; oldest dropped first). A process restart loses unsent data; this is accepted in v1.
- A report is built once and is immutable. A retry re-sends the same report (same identity, byte-identical contents). The wire body never contains a project: the project comes from authenticating the write-only key.

### 3.6 Startup hello

A **hello** is a small, separate message, not a report. Its purpose is to let onboarding show "SDK connected" before the first five-minute report exists.

- **Content.** Message type, protocol version, `instance_id`, SDK version. No interval, no counters, no project.
- **When.** Once per process start, sent asynchronously after SDK initialization and never on the request-handling path; the host application never awaits it. At most 3 attempts within 60 s, and **never queued or replayed after that**.
- **Server effect.** Authenticate the key; validate; if the project has no `first_connected_at`, set it to the server-clock receipt time. Otherwise change nothing (a repeated hello writes nothing).
- **What a hello never does.** It does not reserve or touch any interval or report identity, contribute any metric, establish freshness, update any "last seen" or activity value, or make a project count toward `currently_monitoring`.
- **Delayed or replayed hello.** A replay changes nothing. A hello that is accepted late for the first time only sets `first_connected_at` to that late time, so it is evidence that setup worked, not that the app is running now.

## 4. Freshness and the public count

### 4.1 Timely reports

Let `R` be the server-clock time the backend accepted a report for an interval ending at `E = interval_start + 300 000`. The report is **timely** iff `R < E + 300 000`. A timely report, idle heartbeat or not, establishes freshness at time `R`. A non-timely report (a delayed retry) is stored and contributes metrics, but never establishes freshness. A retransmission (3.5) never does either, and neither does a hello (3.6). Only the server clock is used; the SDK clock is not trusted for freshness.

### 4.2 Currently monitoring

At server time `T`, a project is **currently monitoring** iff it has a timely accepted report with `R` such that `T - R < 900 000 ms`. Exactly 15 min 00.000 s old is **not** fresh. The cutoff is strict: fresh iff `R > T - 900 000`.

The count is the number of **distinct project ids** meeting this condition. Instances do not matter: any number of instances reporting for one project contribute 1. Deleted and disabled projects are excluded.

Consequence: a stopped project can remain counted for up to 15 minutes plus the report cadence after its last real activity (an early shutdown report is timely too). A project that is online but whose reports have not yet arrived, for under 15 minutes, still counts.

### 4.3 Public response

The public endpoint returns only an aggregate count and the time it was calculated:

```json
{ "currently_monitoring": 3, "calculated_at": "2026-12-13T12:20:00.000Z" }
```

`currently_monitoring` is an integer (0 is a valid value, never null). `calculated_at` is the `T` used. The response may be cached for up to 60 s. No project ids, names, keys, counts per project, or traffic figures appear in it.

## 5. Dashboard semantics

### 5.1 What the dashboard can know about instances

The backend sees only which `instance_id`s sent reports. It can show "N instances reported for this interval" and "instance X last reported at …". It cannot know how many instances *should* exist. If one of three instances stops, the project stays online and its metrics simply lack that instance's traffic. The dashboard cannot tell a stopped instance from an idle one, or from load shifting to other instances, and MUST NOT claim project-wide completeness.

### 5.2 Interval states

For a project interval `[s, e)` at read time `now` (server clock):

| State | Condition | Display |
|---|---|---|
| **Incomplete** | `now < e + 60 000` | Data so far (if any), marked partial. Never a zero and never a gap. |
| **Reported zero traffic** | `now >= e + 60 000`, at least one accepted report, `Σ requests = 0` and `Σ aborted = 0` | Zero requests. Error rate, average and p95 show "no requests". |
| **Has traffic** | `now >= e + 60 000`, at least one accepted report, `Σ requests + Σ aborted > 0` | Metrics per 3.1 (rate/average/p95 are `null` if `Σ requests = 0` but aborts exist). |
| **No telemetry received** | `now >= e + 60 000` and no accepted report | A gap. Distinct from zero. |

States are evaluated at read time. A late accepted report can change a historic interval from "no telemetry" to data. Project-wide status "online/offline" follows 4.2, not these interval states.

### 5.3 Dashboard range

"Last seven days" is the retained window in 5.4, in UTC. Per-route and project-wide views use the same merge rules. Trend points are computed per interval from combined sums.

### 5.4 Retention

An interval is retained iff `interval_start >= floor5(server_now) - 604 800 000 ms`, where `floor5` rounds down to the 5-minute UTC boundary. That is the current (incomplete) interval plus the 2016 intervals before it. Reads MUST apply this cutoff even if physical deletion lags (deletion MAY lag by up to 1 hour). Reports with an older `interval_start` are rejected (3.5).

### 5.5 Owner view: setup evidence versus current reporting

The owner sees two independent facts, never one merged "online" flag:

| Indicator | Value | Evidence |
|---|---|---|
| **Setup** | "Not yet connected" | No hello and no accepted report has ever been received. |
| | "SDK connected, first seen at `t`" | `first_connected_at` is set (3.6), or any report has been accepted (then `t` is the earlier of that and the first accepted report's receipt time). Permanent once true. It shows that the key works and the SDK ran once. It says nothing about the app running now. |
| **Reporting** | "Reporting" | The project is currently monitoring (4.2): a timely accepted report within the last 15 minutes. |
| | "Not reporting" (with last timely report time) | Otherwise. |

Setup is the only thing a hello can change. Reporting is decided only by timely reports.

## 6. Worked acceptance examples

Bounds and constants are from sections 0 and 3.2. Times are UTC. "Bucket" is the 5-minute interval start. Sum of µs is shown in ms for readability.

| # | Input | Exact expected outcome |
|---|---|---|
| E1 | 90 responses `200`, 10 responses `500` (all `finish`); 3 requests with `close` only | requests = 100; 4xx = 0; 5xx = 10; error rate = 10 / 100 = **10.00%**; aborted = **3**; latency histogram sums to 100 (aborts excluded) |
| E2 | One request: `finish`, then `close` | completed +1, aborted +0 |
| E3 | One request: `close`, then `finish` | aborted +1, requests +0, no status, no latency sample |
| E4 | Entry 12:04:59.900, `finish` at 12:05:00.000 (duration 100 ms) | counted in bucket **12:05:00**, not 12:00:00; latency 100 ms → `≤100` |
| E4b | Entry 12:04:59.900, `finish` at 12:04:59.999 | bucket 12:00:00. An abort whose `close` is at 12:05:00.000 → bucket 12:05:00 |
| E5 | Instance A: 1000 requests, 10 5xx, duration sum 50 000 ms. Instance B: 10 requests, 5 5xx, duration sum 5 000 ms | Project error rate = 15 / 1010 = **1.49%** (A 1.00%, B 50.00%; averaging the rates gives 25.50%, wrong). Average latency = 55 000 / 1010 = **54.46 ms** (A 50, B 500; averaging gives 275, wrong) |
| E6 | Histograms over buckets `≤10, ≤25, ≤50, ≤100, ≤250`. A = 20, 30, 10, 0, 0 (N = 60). B = 0, 10, 0, 20, 10 (N = 40) | Merged = 20, 40, 10, 20, 10 (N = 100). rank = floor((9500 + 99) / 100) = 95. Cumulative = 20, 60, 70, 90, 100; first ≥ 95 is `≤250`. Project **p95 ≤ 250 ms**. (A alone: rank 57 → `≤50`; B alone: rank 38 → `≤250`; "average of p95s" = 150 is wrong) |
| E7 | Durations 50.000 ms, 50.001 ms, 10 000.000 ms, 10 000.001 ms, 0.003 ms | buckets `≤50`, `≤100`, `≤10000`, overflow (`>10000`), `≤5` |
| E7b | N = 20; 19 requests ≤ 100 ms, 1 request 12 s | rank = floor((1900 + 99) / 100) = 19; cumulative reaches 19 in `≤100` → p95 ≤ 100 ms. With 18 fast + 2 slow: rank 19 → cumulative 18 at `≤100`, 20 in overflow → **p95 > 10 000 ms** |
| E8 | Idle project. One instance sends an empty report for 12:10-12:15, received 12:15:02. Server time T = 12:20:00 | Report timely (12:15:02 < 12:20:00). Age 4:58 < 15:00 → **counted** in `currently_monitoring`. Interval 12:10 shows **reported zero traffic** (read at T ≥ 12:16:00) |
| E9 | Stopped project. Last timely report received 12:15:02.000 | Counted at 12:30:01.999. **Not counted** at 12:30:02.000 (age exactly 15:00.000) |
| E10 | Same stopped project. At 12:40:00 a retry arrives for interval 12:05-12:10 that was never accepted | Accepted (inside retention, new identity): the 12:05 interval gains its metrics. Not timely (12:40:00 ≥ 12:10 + 5 min = 12:15), so freshness stays 12:15:02. Project **not counted**; `currently_monitoring` unchanged |
| E10b | Retry of an already accepted report (same project, instance, interval) arrives at any time | Acknowledged; stored data, metrics, freshness identical to before |
| E11 | Three instances share one project key and each sends a report for 12:10. Each has the same route `GET /orders/:id` | `currently_monitoring` rises by **1**, not 3. Route metrics for 12:10 are the element-wise sum of the three summaries (identical whether the backend stores them merged or per instance). Dashboard: "3 instances reported" |
| E11b | Of those three, instance 3 stops; instances 1 and 2 keep reporting | Project stays counted. The dashboard shows 2 instances in later intervals and can say instance 3 last reported at its last time. It cannot say instance 3 is "down" versus idle |
| E12 | Completed `GET /orders/123?token=abc&email=u@example.com` handled by `app.get('/orders/:id')` | Stored label **`GET /orders/:id`**. Nothing from `123`, `token`, or `email` is stored anywhere |
| E13 | Completed `GET /wp-admin/setup.php?api_key=EXAMPLE-NOT-REAL` with no matching route (404) | Stored label **`GET <unmatched>`**. The path and query are not recorded |
| E14 | `app.use('/api', r)`, `r.get('/users/:id')`, request `GET /api/users/7` | `GET /api/users/:id` |
| E14b | `app.use('/tenants/:tid', r)`, `r.get('/orders/:id')`, request `GET /tenants/42/orders/9` | **`GET <unresolved>`** (never `/tenants/42/orders/:id`) |
| E14c | `app.get(/^\/files\/.+/, …)` (RegExp route) | `GET <unresolved>` |
| E15 | Interval 12:10 viewed at 12:15:30; again at 12:17:00 with no reports; again after a late retry delivers a report for it | 12:15:30: **incomplete**. 12:17:00: **no telemetry received** (gap, not zero). After the retry: shows its data. A different interval with an empty accepted report shows **reported zero traffic** |
| E16 | Interval with 0 completed requests but 4 aborts | requests 0, aborted 4, error rate / average / p95 `null` ("no requests"); state **has traffic** |
| E17 | Report with `route` = `/a?x=1`, or `method` = `TRACE`, or `sum(latency_buckets) ≠ requests`, or two rows for the same `(method, route)`, or a `projectId` field | Entire report rejected; nothing stored; freshness unchanged |
| E19 | One instance, one interval: 25 distinct labels each seen first, then `GET /r25` (3 requests, one 5xx) and `POST /r26` (2 requests) | 25 rows unchanged + `GET <overflow>` (3 requests, 1 5xx) + `POST <overflow>` (2 requests): 27 rows. Request, 5xx, duration and histogram totals equal the sum of all 27 labels' inputs. If the 25th label were `GET <unmatched>`, it would still be one of the 25 |
| E20 | Maximum report: 25 labels, then one new label for each of the 8 method values | 25 + 8 `<overflow>` rows = **33** rows; a 34th row, or a 26th non-overflow label, is rejected |
| E21 | Two replicas in one interval: A reports labels `/a0..a24`, B reports `/b0..b24` | Each report is valid (25 labels each). The project-wide merge has 50 labels; the cap is per instance. The collector's per-project budget, not this cap, limits the total |
| E22 | A hello JSON body is sent to the report parser, and a report body to the hello parser | Both rejected as the wrong message type. A hello has no interval, so it cannot reserve one |

### 6.1 Worked timeline: first run

Interval `12:00:00-12:05:00` (E = 12:05:00). All times UTC, server clock unless noted.

| Time | Event | Setup indicator | Reporting indicator / metrics | Public `currently_monitoring` |
|---|---|---|---|---|
| 12:01:00.000 | App starts; SDK generates `instance_id`, sends hello asynchronously (off the request path) | "Not yet connected" | "Not reporting" | not counted |
| 12:01:00.300 | Hello accepted (valid key and body). `first_connected_at = 12:01:00.300` | **"SDK connected, first seen 12:01:00"**: onboarding changes here | "Not reporting"; no metrics yet | **not counted**: a hello never qualifies a project |
| 12:02:00.000 | A request completes | unchanged | unchanged. It exists only in the SDK's memory; nothing is sent | not counted |
| 12:05:00 to 12:05:30 | Interval closes; the SDK builds the final report (`GET /orders/:id`, 1 request) and sends it, e.g. at 12:05:10 | unchanged | | |
| 12:05:10.200 | Report accepted (R). Timely: `R < 12:10:00` | unchanged | **"Reporting"**; the 12:00 interval shows the request, marked **incomplete** (the settling allowance ends 12:06:00) | **first qualifies at R = 12:05:10.200**; counted while `T < R + 15 min = 12:20:10.200` |
| 12:06:00 | Settling allowance over | unchanged | Interval 12:00 shows as **has traffic** | counted |

So onboarding changes at the hello (about 12:01:00), metrics first appear when the report is accepted (about 12:05:10), and the project first qualifies for the homepage count at that same moment. Between 12:01 and 12:05 the owner sees setup succeeded but nothing about the app's current state.

Replays and failures:

| Case | Outcome |
|---|---|
| Hello replayed at 12:01:30, 12:30, or any later time | Changes nothing: `first_connected_at` stays 12:01:00.300; no activity value is refreshed; the public count is unaffected |
| First hello lost; one accepted for the first time at 12:07:00 | Setup shows "SDK connected" from 12:07:00 (or from the first accepted report's receipt time, whichever is earlier). No other effect |
| Report retransmitted at 12:05:25, or at 12:30 | Acknowledged. Stored data stays 1 request; freshness stays R = 12:05:10.200. A replay cannot extend the 15-minute window |
| First report copy lost; its retry accepted at 12:09:59.999 | Timely: the project qualifies from that receipt time. Metrics appear then |
| First report copy lost; its retry accepted at 12:10:00.000 or later | Stored and shown (the 12:00 interval changes from "no telemetry" to data) but **not timely**; the project does not qualify for the count |

## 7. v1 exclusions

- **Serverless and short-lived runtimes** (Lambda, Vercel/Netlify functions, edge workers, scale-to-zero containers): no delivery guarantee because the in-memory queue and the report schedule assume a process that lives across intervals. Supporting them needs a different flush model and a different freshness definition.
- **Request or response payload capture**: no bodies, headers, params or query values, in any form or sampling mode.
- **Per-request distributed tracing**: no trace or span ids, no per-request records, no cross-service correlation. Storage unit is the five-minute route summary only.
- Also out of scope: WebSocket and upgrade traffic, non-Express frameworks, persistent on-disk SDK queues, alerting, per-instance dashboards beyond section 5.1, and percentiles other than p95.

## 8. Open questions

1. **Parameterized mount paths** (`app.use('/tenants/:tid', r)`) yield `<unresolved>` in v1 because Express exposes only the concrete `baseUrl`. Whether the SDK can recover the template reliably on both Express 4 and 5 should be proven by the SDK spike. If it cannot, decide whether this limitation is acceptable for the target users.
2. **Capacity** (rows per project, report size, ingest rate on the free tier) is estimated, not measured (architecture 3). The 25-label cap per instance per interval is the approved free-beta value; it is revisited after the D1 measurements in architecture spike S2.

Everything else above (the 5-minute grace for timely reports, aborts excluded from latency, p95 as a bucket upper bound) is a reversible default and can change by bumping the contract version.
