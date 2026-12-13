# DataCat v1 Architecture and $0 Viability

Status: decision document, step 2; reconciled in step 3. Builds on `docs/monitoring-contract.md` (the "contract"). The shared protocol package now exists in `packages/protocol`; there is still no SDK, Worker, schema or cloud resource.

## 0. Approved decisions

| # | Decision | Where it lands |
|---|---|---|
| Q1 | **Startup hello: approved.** It is evidence that setup succeeded, never that the app is currently reporting. It reserves no interval, carries no metrics, cannot refresh activity, and does not qualify a project for the public count. | Contract 3.6, 5.5, 6.1; section 2 below |
| Q2 | **Cloudflare Worker + D1: approved** for the hosted beta. The installable SDK runs in Node.js. The protocol package is runtime-neutral (Node.js and Workers) and independent of Express, Cloudflare bindings and database code. | Section 1; `packages/protocol` |
| Q3 | **25 route labels per instance per interval: approved** for the free beta. Method is part of label identity; fallback labels consume capacity; at most 8 extra `<overflow>` rows give an exact maximum of 33 rows per report. | Contract 2.3; section 3 |

Contract edits made earlier (not user-visible): 3.4 says the unit of *contribution* is per instance and a backend MAY store merged rows; 3.5 states that an idle heartbeat is an empty *final* report sent only after its interval ends.

## 1. Where each component runs

| Component | Runtime | Notes |
|---|---|---|
| `@datacat/node` SDK (TypeScript) | **Node.js**, inside the customer's process | Express 4/5 middleware, in-memory aggregator, interval timer, resilient uploader |
| `@datacat/protocol` (`packages/protocol`, TypeScript) | **Node.js and Workers** | Wire types, runtime validation, contract constants, label cap, histogram, p95, merge. Uses only ECMAScript built-ins (compiled with no Node or DOM types), so one copy serves both sides. No Express, Cloudflare or database code. |
| Ingest and dashboard API | **Workers runtime** (V8 isolate, not a Node process) | Key check, validation, quota, D1 batch; session-authenticated reads |
| D1 (SQLite) | Cloudflare-managed | Reports ledger, merged route rows, projects |
| React dashboard + homepage | **Browser**; built by Node tooling, served as Workers static assets | Static asset requests are free and unlimited per the pricing page |
| Cron Triggers (retention deletes, quota evaluation) | Workers runtime | 5 per account on Free |
| Conformance suite, Express 4/5 fixtures, workload simulator, spike harnesses | **Node.js** (dev/CI) | Replays workloads A/B/C against local and remote targets |

Honest split: the Node.js-heavy engineering is the SDK (request hooks, bounded memory, backpressure, never throwing into the host app), the shared protocol package, and the test and measurement tooling. The server request handlers run in Workers, not Node.

**Alternative: hosted Node collector** (Express/Fastify plus a hosted SQL database).

| | Worker + D1 (baseline) | Hosted Node collector |
|---|---|---|
| Cost | $0 within the limits in section 3 | Depends on host free tiers; **unverified**: free web services commonly sleep when idle and free databases commonly have size or expiry limits |
| Telemetry availability | Always-on edge; no cold-start sleeping | A sleeping collector adds wake-up latency to every first upload. The SDK's retries cover it, but late first uploads are non-timely (contract 4.1) |
| Operational complexity | Managed: no servers, TLS, patching | You run the process, migrations, backups, TLS, scaling |
| Developer integration | npm install + key | Same (only the collector URL differs) |
| Node in the portfolio | SDK, core, tooling | Also the collector |

**Decision: Worker + D1** (approved, Q2). It is the only option where all four criteria are plausibly met at $0. The choice is reversible: the SDK-to-ingest protocol is plain HTTPS and `@datacat/protocol` runs in both runtimes, so a Node collector can replace the Worker later without touching the SDK.

**Path from an Express request to the dashboard**

1. Express request enters the SDK middleware (Node): monotonic start time, `finish`/`close` listeners.
2. On the first terminal event: resolve the label (contract 2), update an in-memory map. Nothing is sent and nothing awaits.
3. At the interval boundary (+ up to 30 s jitter), an unref'd timer builds one report and hands it to the uploader.
4. Uploader POSTs to the Worker with the write-only key, with a timeout, bounded in-memory queue and backoff.
5. Worker: hash the key to find the project, validate with `@datacat/protocol`, check quota, then one atomic D1 batch (ledger + merged rows).
6. Dashboard (React, browser) calls the Worker with a session cookie; the Worker checks ownership, runs aggregation in SQL, computes p95 from 12 summed buckets, returns JSON.

Constraint: Free Workers get **10 ms CPU per request**, so dashboard aggregation must run in SQL, not in JavaScript over raw rows. Ingest validation of a full report must also fit (measured in spike S2).

## 2. Onboarding, heartbeats and immutable reports

### 2.1 Why a hello was needed (timeline without one)

The full first-run timeline with the approved hello, including replays, is contract 6.1. This table shows the gap the hello closes.

| Time | Event | Wire | UI |
|---|---|---|---|
| 12:01:00 | SDK starts, generates `instance_id` | nothing | "Waiting for first report" |
| 12:02:00 | A request completes | nothing (in-memory only) | unchanged |
| 12:05:00 to 12:05:30 | Boundary timer fires; report for interval 12:00 `{1 summary}` | one POST | Accepted at R (timely: R < 12:10). "Reporting"; metrics visible, marked partial until 12:06:00 (contract 5.2) |
| any retry | Response lost or timeout, SDK resends the same report | same identity | Ledger already has it: acknowledged, **nothing changes**. If the first copy never arrived and the retry lands at or after 12:10: stored, but non-timely, so freshness is unchanged |

The earliest the UI can show metrics is the first accepted report, about 12:05:00 to 12:05:30 here. Without a hello, "connected" and "metrics" appear together, so a developer who starts the app at 12:00:01 would wait up to ~5.5 min with no signal at all.

**Hazard (why the contract was clarified):** if an implementation sent an empty "heartbeat" report for `(instance, 12:00)` at 12:01, it would take the identity and the real 12:05 report would be discarded as a retransmission: the 12:02 request would vanish. Reports are therefore final and sent only after their interval ends.

### 2.2 Options

| Option | Result |
|---|---|
| A. Separate connection signal + one immutable report per completed interval | No dedupe interaction; no extra metrics writes; replay-safe (below). **Adopted** |
| B. Mutable/upsertable reports with sequence numbers | Several uploads per interval (more writes), weaker replay safety, breaks "first accepted wins" |
| C. Early heartbeat as a report with its own identity kind | Works, but writes ledger rows that carry no metrics and cannot be told apart from final reports in freshness queries |
| D. No change | Simple; poor first-run experience |

### 2.3 Startup hello (approved; contract 3.6)

- Sent once per process start, asynchronously, off the request path: `{type: "hello", protocolVersion, instanceId, sdkVersion}`. At most 3 attempts within 60 s, **never queued or replayed later**.
- Not a report: no interval, no deduplication identity, no metrics, no project in the body (the key identifies the project).
- Server effect: set `first_connected_at` **once**; every later hello writes nothing. There is no `last_hello_at`, so a crash loop or replay cannot refresh anything and costs no D1 writes after the first. (This replaces the step-2 draft that coalesced a `last_hello_at`.)
- A hello never establishes freshness, never touches an activity value and never counts toward the public total. Only timely reports do (contract 4.1).
- Owner view (contract 5.5): **Setup** ("SDK connected, first seen at t", permanent) is separate from **Reporting** (timely report within 15 min). Setup is evidence that the key and SDK work once; Reporting is evidence that the app is currently sending.
- Applied to the contract: sections 3.6 and 5.5, examples E17 to E22, and the first-run timeline in 6.1.

## 3. The $0 operating envelope

### 3.1 Limits and sources

Checked **2026-12-13** by fetching the official pages (page metadata dates shown). Free-plan values only.

| Resource | Free limit | Source |
|---|---|---|
| Worker requests | 100,000/day; resets 00:00 UTC; error 1027 beyond | [Workers limits](https://developers.cloudflare.com/workers/platform/limits/) (modified 2026-11-25) |
| Worker CPU | 10 ms per request; 50 subrequests | same |
| Static asset requests | free and unlimited | [Workers pricing](https://developers.cloudflare.com/workers/platform/pricing/) (modified 2026-12-08) |
| Cron Triggers | 5 per account | Workers limits |
| D1 rows read | 5,000,000/day | [D1 pricing](https://developers.cloudflare.com/d1/platform/pricing/) (modified 2026-10-30) |
| D1 rows written | 100,000/day (insert, update and delete all count) | D1 pricing |
| D1 storage | 5 GB account; 500 MB per database; 10 databases | D1 pricing and [limits](https://developers.cloudflare.com/d1/platform/limits/) (modified 2026-11-30) |
| D1 per invocation | 50 queries (a `batch()` counts as one); 100 bound parameters per statement | D1 limits |
| Counting rules | Rows read = rows scanned; a row written to an indexed column adds one index row; limits reset 00:00 UTC; **when a daily limit is hit, queries fail until the reset** | D1 pricing |

**Unverified**: how D1 counts a `WITHOUT ROWID` table write, an upsert that updates, and index-assisted lookups; Worker CPU for a full report; free-tier terms of any Node host. These are spike items.

### 3.2 Cost model (assumptions, not measurements)

- **Intervals:** 288 per day; the 7-day window is 2,016 intervals (+1 current).
- **Tables:** `reports` ledger, one row per `(project, instance, interval)`, stores `fresh_at` (receipt time if timely, else null) and summary count. `routes`, one **merged** row per `(project, interval, method, route)`, `WITHOUT ROWID`, primary key starting with `project_id`. **No secondary indexes** (each would add a written row per insert and per delete).
- **Freshness costs no extra write:** the public count and owner status read `fresh_at` from recent ledger rows (about the last 25 minutes of intervals per project). A metrics report and an idle heartbeat each write exactly one ledger row; there is no separate heartbeat write when a report proves freshness.
- **Dedupe:** one atomic batch per report: route upserts guarded by "ledger row absent", then the ledger insert. A retransmission writes zero rows.
- **Retention:** hourly cron, per-project range deletes on the primary key. Each retained row costs one insert/upsert write and one delete write.
- **Writes per day (steady, day 8)** = incoming summary contributions + ledger inserts + merged-row deletes + ledger deletes + ~400 overhead (quota state and admin; assumed; a hello writes once per project lifetime).
- **Reads per day** = ingest (3 per report: key lookup 2, ledger check 1; plus 1 per summary for the upsert) + delete scans (rows deleted) + public count (worst case recomputed every 60 s: 1,440 times) + hourly quota scan of the day's ledger rows + dashboards.
- **Dashboard:** 100 views/day (10 per project), each view = 2 queries (time series, route table) scanning the project's rows for the default 7-day window. **This view rate is an assumption.**
- **Requests:** 1 per report; plus 1,000 homepage count calls, 300 dashboard API calls, 50 other.
- **Row size:** 200 B per route row, 80 B per ledger row (assumed, incl. page overhead).
- **Workloads:** every label active in every interval (worst case within the stated label count).

### 3.3 Worked calculation: workload B (10 projects × 3 replicas × 5 labels)

Incoming contributions per day: reports = 10 × 3 × 288 = **8,640**; summaries = 8,640 × 5 = **43,200**.
Rows retained after merging (replicas share labels): per project 5 × 288 = 1,440 route rows/day, so 10 × 1,440 = **14,400/day**, 100,800 over 7 days; ledger 8,640/day, 60,480 over 7 days.

Writes (day 8):
- route upserts (first insert + two updates per merged row): 43,200
- ledger inserts: 8,640
- deletes: 14,400 route rows + 8,640 ledger rows = 23,040
- overhead: 400
- **Total = 43,200 + 8,640 + 23,040 + 400 = 75,280 (75.3% of 100,000).**

Without merging (per-instance rows), the deletes become 43,200 + 8,640 = 51,840 and the total **104,080 (104%)**, which fails; merging is therefore required at 3 replicas.

Reads: ingest 8,640 × 3 + 43,200 = 69,120; deletes 23,040; public 1,440 × (10 + 10 × 5 × 3) = 230,400; quota scan 24 × 8,640 = 207,360; dashboards 100 × 2 × 10,080 = 2,016,000. **Total 2,545,920 (50.9% of 5,000,000).**

Requests: 8,640 + 1,350 = **9,990 (10.0%)**; worst case with 3 retries on every report: 4 × 8,640 + 1,350 = 35,910 (35.9%).

Stored: 100,800 × 200 B + 60,480 × 80 B = 20.2 + 4.8 = **25.0 MB** (5% of one 500 MB database).

### 3.4 Comparison (steady-state day 8)

| Workload | Worker req/day | D1 writes/day | D1 reads/day | Stored | Retained rows (routes + ledger) | Writes if table writes cost 2× |
|---|---|---|---|---|---|---|
| A: 10 × 1 process × 5 labels | 4,230 (4.2%) | 34,960 (35%) | 2.21 M (44%) | 21.8 MB | 100,800 + 20,160 | 69,520 (70%) |
| B: 10 × 3 replicas × 5 labels, merged | 9,990 (10.0%) | 75,280 (75%) | 2.55 M (51%) | 25.0 MB | 100,800 + 60,480 | 150,160 (150%) |
| B, not merged (for contrast) | 9,990 | 104,080 (104%) | 6.61 M (132%) | 65.3 MB | 302,400 + 60,480 | n/a |
| C: 1 noisy at 100 labels (the pre-approval cap, kept for contrast) + 9 × 5 labels | 4,230 | 89,680 (90%) | 6.10 M (122%) | 60.1 MB | 292,320 + 20,160 | 178,960 (179%) |
| C′: same, approved cap of 25 labels (noisy project uses all 25, no overflow rows) | 4,230 | 46,480 (46%) | 3.03 M (61%) | 29.8 MB | 141,120 + 20,160 | 92,560 (93%) |

Workload A arithmetic: reports 2,880; summaries 14,400; writes = 14,400 + 2,880 + (14,400 + 2,880) + 400 = 34,960. Workload C: summaries 28,800 + 12,960 = 41,760; writes = 41,760 + 2,880 + 41,760 + 2,880 + 400 = 89,680; its dashboard reads dominate (noisy project: 10 views × 2 × 201,600 = 4,032,000).

**Maximum-report variant of C′ (estimate).** A noisy instance can send up to 33 rows per interval (25 labels + 8 overflow rows) instead of 25. Then noisy summaries = 33 × 288 = 9,504/day, all summaries = 9,504 + 12,960 = 22,464, and writes = 22,464 + 2,880 + 22,464 + 2,880 + 400 = **51,088 (51%)**; reads = 31,104 (ingest) + 25,344 (deletes) + 86,400 + 69,120 + (1,814,400 + 1,330,560 dashboards) = **3,356,928 (67%)**. This is the worst case the approved cap allows for one single-process noisy project.

**The 25-label cap is not the project budget.** The cap bounds one instance's memory and one report's size. A project with several replicas can legitimately send up to 25 labels per instance (replicas may report disjoint sets), and the number of replicas is not capped by it. What limits a project's total D1 writes is the collector-side per-project budget in section 4, a separate control that acts on the collector's side of the wire and can throttle a project whose cap-compliant reports still add up to too much.

### 3.5 Findings

- **First likely limit: D1 rows written**, once replicas or label counts grow (B 75%, C 90%). The reads budget is the first limit if dashboards are opened often: workload A can serve about 238 seven-day views/day before reads run out (5,000,000 − 195,840 non-dashboard reads, ÷ 20,160 per view), or ~1,670 views/day on a 24-hour default window. Worker requests and storage are not limiting (≤ 36% and ≤ 12%).
- **10 projects fit** workloads A and B under these assumptions, provided rows are merged on write and the table design costs one written row per row. They do **not** fit with one project at 100 labels (C), and not at all if D1 charges 2× per table write (B 150%).
- **Adopted adjustment (Q3, approved):** cap labels at 25 in the free beta; C′ fits at an estimated 46% (51% with the maximum 33-row report). If the 2× case is real, workload A still fits (70%) but B (150%) does not: with 3 replicas the beta would have to shrink to 6 projects (6 × 14,976 + 400 = 90,256, 90%), or ask owners to run one process per project. Also switch the dashboard default window to 24 h to protect reads. Writes cannot be rescued by caching.
- Day 8 is the first day with full deletes; days 1 to 7 have lower writes.
- These are model estimates, not benchmarks. Capacity is unproven until S2 and S3 run.

### 3.6 Measurements needed to confirm

`meta.rows_read`, `meta.rows_written` and `size_after` from every D1 statement (spike S2); D1 and Workers analytics for daily totals; Worker CPU time per ingest request (p50/p99); real route row size; dashboard views per project per day from beta use.

## 4. Operational boundaries

| Concern | Protection |
|---|---|
| **Project isolation** | `project_id` comes only from the ingestion key, never from the body. Every table's primary key begins with `project_id`; every query is parameterized with it. Dashboard queries additionally require `owner_id = session user`. The only cross-project query is the public distinct-project count, which returns an integer. |
| **Write-only keys** | Key format has a checksum so malformed keys are rejected without touching D1. Only a hash is stored; shown once at creation. A key can call `/v1/ingest` and `/v1/hello` and nothing else. Two active keys per project allow rotation. Revoked key: 401, SDK disables itself until restart. |
| **Authenticated reads** | Session cookie (HttpOnly, Secure, SameSite) for all `/api/*` dashboard routes; the sign-in method (GitHub OAuth assumed, free) is a later routine choice. Ingestion keys are never accepted for reads. |
| **Duplicate uploads** | Ledger identity gates every write (contract 3.5): retransmissions acknowledged, zero rows written, no effect on totals or freshness. |
| **Temporary collector failure** | SDK retries from a bounded in-memory queue (about 12 reports, oldest dropped), exponential backoff with jitter, honoring `Retry-After`. Late reports are stored but non-timely (contract 4.1). |
| **Per-project quota** | Hard caps per request (enforced by `@datacat/protocol` validation): at most 25 non-overflow labels and 33 summary rows per report, body size; plus instances per project per interval (5). Daily budget of 15,000 write units per project, evaluated hourly by cron from ledger rows (no per-report counter write). Over quota: ingest returns 429 with a reason and `Retry-After` until 00:00 UTC. |
| **Global budget** | The same cron projects the day's total writes. Above 80% of 100,000: shed in this order: (1) late and non-timely reports, (2) projects above their fair share (80,000 ÷ active projects), (3) all ingest except the public count. Capacity is oversubscribed on purpose (10 × 15,000 > 100,000): typical load is 3,500 to 7,500 per project, and the global gate catches the rest. |
| **Unauthenticated abuse** | Invalid keys and public endpoints can burn the read budget. Mitigate with key-checksum precheck, a short in-isolate negative cache for unknown keys, a 60 s in-isolate cache of the public count, and Cloudflare-level rate limiting if available on the free plan (**unverified**). |
| **Hard provider limit reached** | D1 returns errors and the Worker answers 503 with `Retry-After` set to the next 00:00 UTC. The homepage serves the last count with its true `calculated_at`. |
| **Request path independence** | The customer's request does only: read the monotonic clock, register two listeners, update an in-memory map. Uploads run from unref'd timers with a hard fetch timeout. All SDK errors are caught and swallowed; memory is bounded (label cap × active intervals + queue); there is a `DATACAT_DISABLED` switch. A dead or throttled collector cannot slow, fail or keep alive the host app. |

**What an installed SDK does when limits hit**

| Server answer | SDK behavior |
|---|---|
| 429 / 503 + `Retry-After` | Pause uploads until then (capped at 24 h), keep the bounded queue, drop oldest when full; log one warning per hour with no data in it |
| 401 / 403 / 410 (revoked, disabled, deleted) | Stop sending until restart; log once |
| Timeout / network error | Backoff and retry; never block |

**What the owner sees.** A banner from the project's status row (written only when the state changes, so it costs almost no writes): "Ingestion paused: daily free budget reached; resumes at 00:00 UTC" with the reason (quota, global budget, or key revoked). Affected intervals show "No telemetry received" (contract 5.2); they are never shown as zero. If D1 itself is exhausted, the dashboard shows a static "service at capacity" page.

## 5. Spikes (design only)

| # | Question | Smallest experiment | Decision it drives |
|---|---|---|---|
| S1 | Can the SDK recover templates for parameterized router mounts on Express 4 and 5? | A fixture matrix run on the latest 4.x and 5.x: static mount; parameterized mount; two-level nesting; `app.use('/x', subApp)`; RegExp route; array path; wildcard (`*splat` on 5); optional segments. At `finish`, log `baseUrl`, `route.path`, and the router stack (`layer.keys` / `layer.matchers`). Hypothesis: derive the mount template from the mount layer's matcher plus key names, cached per layer. Fallback hypothesis: record mount paths by wrapping `app.use`/`Router.use` via an explicit `instrument(app)` call. No SDK package needed; a plain Node script with a custom middleware. | All cases correct with zero setup: ship auto-recovery with the matrix as conformance tests. Correct only with `instrument(app)`: decide whether that extra integration step is acceptable. Neither: parameterized mounts stay `<unresolved>` in v1 and are documented. **Until the matrix passes, the SDK emits `<unresolved>` for any mount it cannot prove static; never `baseUrl`.** |
| S2 | What do D1 reads and writes really cost? | One throwaway D1 database with three schema variants (`WITHOUT ROWID` composite key; rowid + key index; plus a secondary index). Run a Node script that executes each statement kind and records `meta.rows_read/rows_written/size_after`: route insert, upsert on conflict, ledger insert, gated duplicate (should be 0), range delete of N rows, time-series and route-table scans, key lookup, public-count query. Then replay about 20% of one day of workload B against the remote DB, and measure Worker CPU p99 on a 25-label report and on the 33-row maximum report. Stay under 25% of the daily budget; do not try to exceed limits deliberately. | Confirms the 1×-per-row model or the 2× pessimistic case; chooses schema and merge-on-write, confirms or revises the approved 25-label cap, and sets the dashboard default window; confirms the ingest path fits 10 ms CPU. |
| S3 | What overhead does the SDK add to the host app? | A Node harness: Express hello-world under `autocannon`, four configs: no SDK; SDK with uploads disabled; SDK uploading to a local stub that is fast, slow, black-holed, or returning 500/429. Fuzz random URLs to exercise `<unmatched>` and the label cap. Record p50/p99 added latency, throughput loss, event-loop delay during flush (`monitorEventLoopDelay`), heap after 1 h with a black-holed collector, and report size at 25 labels and at the 33-row maximum. Proposed pass thresholds (adjustable): ≤ 5% throughput loss, ≤ 0.1 ms added p99 at 5,000 req/s, flat heap. | Pass: keep the design. Fail: optimize the hot path (precomputed label cache per layer, typed-array histograms) or reduce hook work. Sampling is not an option because the contract requires exact counts. |

## 6. Invariant checks

| Property | Why it holds |
|---|---|
| Retries cannot inflate totals | Ledger identity gates all writes in one atomic batch; a repeat writes zero rows (S2 verifies the zero) |
| Replicas cannot inflate the public count | Count is `DISTINCT project_id` over timely ledger rows within 15 min (strict `>`); three instances give 1 |
| Replicas sum, not double-count, metrics | Each `(project, instance, interval)` contributes once; merge is addition; error rate and p95 come from combined sums |
| Idle heartbeats cannot inflate metrics | An empty final report writes one ledger row and no route rows |
| Heartbeats do not double-write freshness | Freshness is a column on the ledger row that a report already writes; there is no separate heartbeat write |
| A stale retry cannot revive a stopped project | Non-timely reports have `fresh_at = null`; a retransmission never gets a second chance because identity is taken at first acceptance |
| Hello cannot affect the homepage or refresh activity | It sets `projects.first_connected_at` once and nothing else; no public query reads it and no "last seen" value exists for a hello to refresh. A replayed or delayed hello changes nothing |
| Early heartbeat cannot erase counts | Heartbeats are final reports after interval end; start-up signals use hello, which has no report identity |

## 7. Assumptions and unknowns

- Every figure in section 3 is a model. The volume of dashboard use, route-row size, and the 2× write case are unknown until S2 and beta use.
- Nothing here was benchmarked. The free tier is a shared daily budget, not unlimited monitoring, and the product should say so.
- Provider limits and terms can change; section 3.1 is dated 2026-12-13 and must be rechecked before launch.
- Hosted-Node free-tier terms and Cloudflare free-plan rate limiting were not verified.
