# Observability

Cloudflare-native logs, traces, metrics and alerts for `sroka-api` and `sroka-parser`. Design: `docs/sroka-system-design.md` §16.

## What is wired

| Piece | Where | Notes |
|---|---|---|
| Workers Logs + invocation logs + traces | `observability` in `workers/{api,parser}/wrangler.jsonc` | `enabled`, `head_sampling_rate: 1`, `logs.{enabled,invocation_logs}`, `traces.enabled` |
| Structured logger | `packages/shared/src/log.ts` (`log.info/warn/error/exception`) | one JSON line per call; sensitive keys redacted, emails masked (`j***@example.com`), `Bearer ...` scrubbed |
| Metrics | Analytics Engine dataset `sroka_events`, binding `METRICS` (both Workers) | `packages/shared/src/metrics.ts` `writeMetric` — a missing binding is a no-op |
| Request logging + errors | `workers/api/src/middleware/logging.ts` | `http_request` line per request, `onError` -> `500 {error:"internal", requestId}` |
| Client errors | `POST /v1/client-errors` (docs/api.md §12), `apps/web/src/lib/error-reporting.ts` | window.onerror, unhandledrejection, React error boundary; max 10 per session, deduped |

Push tokens: never in logs, but an APNs device token is part of the outbound request URL (`/3/device/<token>`), so it appears in the Worker's outbound-fetch trace spans (`url.full`; tracing is on). Those stay inside the Cloudflare account and follow the trace retention.

Never logged: OTPs (except the `ENVIRONMENT=development` console line used by local e2e), secrets, cookies, full tokens, article content/HTML, clear-text emails, URL paths of saved articles (parser logs the domain only).

### Log events (field `event`)

API: `http_request` (api/auth routes always; assets, SPA, `/v1/health` and the content host only if status >= 500 or >= 1.5 s), `unhandled_error`, `client_error`, `otp_send_failed`, `account_delete` (`step`: start / library_destroyed / d1_deleted), `account_r2_wipe_failed`, `import_failed`, `import_upload_failed`, `import_workflow_create_failed`, `queue_send_failed`, `sweep_schedule_failed`, `sync_rejected` (count `byReason`), `do_op_failed`, `do_alarm_sweep`, `do_r2_cleanup_failed`, `do_content_refs_flush_failed` (error: D1 `content_refs` outbox flush failed; the alarm retries in 10 min, entries stay pending), `do_content_refs_cleanup_failed` (warn: deleting the user's `content_refs` rows during account destroy failed), `library_stats_flush_failed` (warn: the LibraryDO alarm could not upsert D1 `library_stats`; retried at the next maintenance), `turnstile_verify_failed` (error: Turnstile siteverify call threw; the request is rejected as `verify_unavailable`), `turnstile_rejected` (warn, field `reason` = siteverify error codes, `verify_unavailable`, or a local check result; the auth request gets `400 TURNSTILE_FAILED`), `config_read_failed`, `stats_failed`, `push_sent` (info, LibraryDO alarm, D17: `devices`, `fcm` / `apns` = delivered counts, `pruned` = dead tokens deleted, `failed` (+ `failures` by reason, e.g. `http_503`, `TooManyRequests`, `network`, `timeout` (10 s per provider/OAuth request), `auth`), `skipped` = platform without credentials, `durationMs`; never tokens), `push_config_missing` (warn, once per isolate and platform `fcm`/`apns`: its secrets are unset, pushes to it are skipped), `push_auth_failed` (warn: FCM OAuth token exchange failed; those sends count as `failed`), `push_send_failed` (error: unexpected exception around a push batch), `push_signout_cleanup_failed` (warn, `stage` = `session` / `delete`: the sign-out backstop could not resolve the session or delete this device's push row; sign-out itself succeeded). `do_alarm_sweep_failed` (error: alarm maintenance threw, e.g. the stale-pending re-enqueue; retried in 5 min via `retryInMs`).
Parser: `parse` (domain, status, error, errorDetail, destDomain (followed short-link destination, "" when none, and on shared-cache hits), source capture|refresh|fetch|dlq, method fetch|render|capture|cache|api|pdf (pdf: PDF job, or a fetched PDF link with its real domain, D18), fallbackOutcome none|ok|partial|failed|budget|disabled, ruleApplied, durationMs, renderMs, textChars, httpStatus, bytes, images, capturedImages (extension-sent images received with a capture), capturedImagesUsed (those used after our own download failed, D19), imageTransforms (Images binding calls), imagePassthrough (images stored without a transform), imagesSkipped (transforms skipped by the spend guard, D20), cacheHit, parserVersion, attempts), `render` (Browser Run call: domain, trigger, ok, ms), `render_failed` (warn; `status`, `message`; `message: render_too_large` = Browser Run response body over the size cap, also recorded as `parse_attempts.error_detail` `render_too_large`), `render_budget_failed`, `images_skipped` (warn, once per job: `reason` off|budget|budget_error — the KV kill switch `images:off` is set, a cap in `render_budget` (`img:u:{userHash}:{day}`, `img:g:{YYYY-MM}`) is spent, or D1 failed; the rest of that job's images keep their original (raster ≤ 2 MB) or are dropped), `images_budget_failed`, `images_off_read_failed`, `render_wall_marker_failed` (warn; `op` read|write: the per-host bot-wall marker `w:{host}` in `render_budget` could not be read/written; the job proceeds as if unmarked; a marked host is not rendered for 24 h when the trigger is itself wall-like (`challenge`, `http_403`, `http_429`, `http_503`; other triggers such as `short` or `extract_failed` still render) and ends with `error_detail = render_skipped_bot_wall`, `fallback_outcome = failed`), `site_rule_invalid` (warn: KV rule ignored), `site_rule_lookup_failed`, `parse_attempt_insert_failed`, `parse_retry` (warn), `dlq` (warn), `mark_parsed_failed`, `dlq_mark_failed`, `gc_sweep` (incl. `parseAnalytics` purge counts), `gc_throttle_cleanup_failed`, `gc_backfill_failed` (error: `reemitContentRefs` failed for one library; `userHash` = `hashId(userId)`, the same sha256 prefix as the other `userHash` fields, never the raw user id; the backfill stays `in_progress` and resumes there), `gc_orphan_sweep_skipped` (error: in one listing batch of an R2 user root (`root`) the share of user ids unknown to D1 (`missing` of `ids`, with `ids` >= 10 and share > 50%) looked implausible, so the batch was not deleted; investigate D1 before a manual run), `gc_orphan_sweep_capped` (warn: the weekly orphan sweep hit its per-run cap `cap` (50 users); the rest waits for the next run), `private_cleanup_failed` (warn: deleting a private content dir after a rejected/failed `markParsed` or a failed R2 put did not succeed; the dir may be left behind, and the orphan sweep only covers deleted accounts), `cache_lookup_failed`, `build_content_failed`.
Common fields: `level`, `msg`, `event`, `requestId` (= `cf-ray`, also in the `x-request-id` response header and in the 500 body), `userHash` (SHA-256 prefix of the user id), `route` (pattern, no ids), `colo`.

### Analytics Engine layout

`blob1` is always the event name; `index1` is the sampling key.

| event | blob2.. | double1.. | index |
|---|---|---|---|
| `parse` | blob2 domain, blob3 status (ok/partial/failed), blob4 error code, blob5 source (fetch/refresh/capture/dlq), blob6 cache (hit/miss), blob7 method (fetch/render/capture/cache/api/pdf), blob8 fallbackOutcome (none/ok/partial/failed/budget/disabled), blob9 ruleApplied (1/0), blob10 destDomain (domain a followed lnkd.in link led to; empty when none or on a shared-cache hit) | double1 durationMs, double2 bytes, double3 images, double4 renderMs, double5 textChars, double6 attempt, double7 imageTransforms, double8 imagePassthrough, double9 imagesSkipped | domain |
| `save` | source, result (ok / reject reason); see "Save sources" below | | `save` |
| `sync_push` | ok / rejected | ops, applied, rejected | `sync_push` |
| `otp_send` | otp type, ok / failed | | `otp_send` |
| `error` | route, error name | | route |
| `client_error` | path, release | | `client_error` |

## Viewing logs

- Dashboard: Workers & Pages -> `sroka-api` (or `sroka-parser`) -> **Observability** -> *Events* (log search) / *Investigate* (query builder) / *Traces*. Account-wide: Compute -> Workers -> **Observability**.
- Live tail: `npx wrangler tail sroka-api --format pretty` (add `--search "client_error"`, `--status error`, `--sampling-rate 0.1`). Parser: `npx wrangler tail sroka-parser --format pretty`.
- Support flow: the user quotes the `requestId` from the error (it is the cf-ray) -> Observability query `requestId = <id>`.

Query builder examples (Observability -> Investigate -> Add filter; keys are the JSON fields):

- All errors: `level = error`
- One request: `requestId = 8f1c2e3d4a5b6c7d-WAW`
- Parse failures for a site: `event = parse` AND `status = failed` AND `domain = example.com`
- Slow requests: `event = http_request` AND `durationMs > 1500`
- Rejected sync ops: `event = sync_rejected`
- Client JS errors: `event = client_error` (group by `release` or `clientPath`; `clientPath` is a screen name such as `library` or `other`, not the URL path, which would carry tag names and item ids)
- Visualise: Calculation `count`, Group by `route`, filter `level = error`.

## Analytics Engine SQL

Needs an API token with **Account Analytics: Read**. Dataset name = `sroka_events`.

```sh
export CF_ACCOUNT_ID=...; export CF_API_TOKEN=...
sql() { curl -s "https://api.cloudflare.com/client/v4/accounts/$CF_ACCOUNT_ID/analytics_engine/sql" \
  -H "Authorization: Bearer $CF_API_TOKEN" --data "$1"; }

# Parse success rate by domain, last 7 days (worst first, min 5 jobs)
sql "SELECT blob2 AS domain, SUM(_sample_interval) AS jobs,
       SUM(IF(blob3 = 'failed', _sample_interval, 0)) AS failed,
       round(100 * SUM(IF(blob3 = 'failed', 0, _sample_interval)) / SUM(_sample_interval), 1) AS success_pct
     FROM sroka_events
     WHERE blob1 = 'parse' AND timestamp > NOW() - INTERVAL '7' DAY
     GROUP BY domain HAVING jobs >= 5 ORDER BY success_pct ASC LIMIT 25 FORMAT JSON"

# Top parse error codes
sql "SELECT blob4 AS error, SUM(_sample_interval) AS n FROM sroka_events
     WHERE blob1 = 'parse' AND blob3 = 'failed' AND timestamp > NOW() - INTERVAL '7' DAY
     GROUP BY error ORDER BY n DESC LIMIT 20 FORMAT JSON"

# Parse p50/p95 duration (ms)
sql "SELECT quantileWeighted(0.5, double1, _sample_interval) AS p50, quantileWeighted(0.95, double1, _sample_interval) AS p95
     FROM sroka_events WHERE blob1 = 'parse' AND blob6 = 'miss' AND timestamp > NOW() - INTERVAL '1' DAY FORMAT JSON"

# Per-domain success + Browser Run fallback success rate, last 7 days (D10)
sql "SELECT blob2 AS domain, SUM(_sample_interval) AS jobs,
       round(100 * SUM(IF(blob3 = 'ok', _sample_interval, 0)) / SUM(_sample_interval), 1) AS ok_pct,
       SUM(IF(blob8 IN ('ok','partial','failed'), _sample_interval, 0)) AS renders,
       round(100 * SUM(IF(blob8 = 'ok', _sample_interval, 0)) / greatest(SUM(IF(blob8 IN ('ok','partial','failed'), _sample_interval, 0)), 1), 1) AS render_ok_pct,
       SUM(IF(blob8 = 'budget', _sample_interval, 0)) AS over_budget
     FROM sroka_events WHERE blob1 = 'parse' AND timestamp > NOW() - INTERVAL '7' DAY
     GROUP BY domain HAVING jobs >= 5 ORDER BY ok_pct ASC LIMIT 25 FORMAT JSON"

# Browser Run usage per day (renders, p95 render ms)
sql "SELECT toStartOfInterval(timestamp, INTERVAL '1' DAY) AS day, SUM(_sample_interval) AS renders,
       quantileWeighted(0.95, double4, _sample_interval) AS p95_render_ms
     FROM sroka_events WHERE blob1 = 'parse' AND double4 > 0 AND timestamp > NOW() - INTERVAL '14' DAY
     GROUP BY day ORDER BY day FORMAT JSON"

# Errors per route, last 24 h
sql "SELECT blob2 AS route, blob3 AS error, SUM(_sample_interval) AS n FROM sroka_events
     WHERE blob1 = 'error' AND timestamp > NOW() - INTERVAL '1' DAY GROUP BY route, error ORDER BY n DESC FORMAT JSON"

# OTP send failures per hour
sql "SELECT toStartOfInterval(timestamp, INTERVAL '1' HOUR) AS hour, SUM(_sample_interval) AS failed
     FROM sroka_events WHERE blob1 = 'otp_send' AND blob3 = 'failed' AND timestamp > NOW() - INTERVAL '3' DAY
     GROUP BY hour ORDER BY hour FORMAT JSON"

# Saves by source
sql "SELECT blob2 AS source, SUM(_sample_interval) AS saves FROM sroka_events
     WHERE blob1 = 'save' AND blob3 = 'ok' AND timestamp > NOW() - INTERVAL '7' DAY GROUP BY source FORMAT JSON"
```

Grafana can use the same SQL API (ClickHouse-style datasource) for dashboards.

## D1 `parse_attempts` (per-attempt detail, 30-day retention)

One row per finished parse job (final outcome of a delivery incl. cache hits, plus DLQ failures; transient retries are
not recorded). Columns: decisions D10 / `workers/api/src/db/schema.ts`. `url` is NULL for captured/private content;
`user_hash` = sha256(userId) prefix 16. The parser's weekly cron deletes rows older than 30 days and expired
`render_budget` rows. Query from `workers/api`:

```sh
q() { npx wrangler d1 execute sroka --remote --command "$1"; }
# Per-domain outcomes, last 7 days (worst first)
q "SELECT domain, COUNT(*) AS total, SUM(status='ok') AS ok, SUM(status='partial') AS partial, SUM(status='failed') AS failed,
     SUM(fallback_outcome IN ('ok','partial','failed')) AS render_tried, SUM(fallback_outcome='ok') AS render_ok,
     SUM(rule_applied) AS with_rule
   FROM parse_attempts WHERE created_at > (unixepoch() - 7*86400) * 1000
   GROUP BY domain HAVING total >= 3 ORDER BY 1.0 * ok / total ASC LIMIT 30"
# Top error codes / details for one domain
q "SELECT error_code, error_detail, http_status, method, COUNT(*) AS n FROM parse_attempts
   WHERE domain = 'example.com' AND status != 'ok' GROUP BY 1,2,3,4 ORDER BY n DESC LIMIT 20"
# Recent failures (with URL for public content) to try a site rule against
q "SELECT datetime(created_at/1000,'unixepoch') AS at, url, error_code, error_detail, fallback_outcome, text_chars
   FROM parse_attempts WHERE status = 'failed' ORDER BY created_at DESC LIMIT 20"
# Today's render budget use
q "SELECT key, count FROM render_budget WHERE key LIKE 'g:%' OR count >= 20 ORDER BY count DESC LIMIT 20"
```

## Usage analytics: saves and library sizes

### Save sources (Analytics Engine `save`, blob2)

- REST `POST /v1/items`: the request's `source` (`extension`, `web`, `share`, ... default `api`); blob3 `ok` (new or
  duplicate re-add) or the reject reason. `POST /v1/items/pdf`: `pdf:<source>`, blob3 `ok` / `duplicate` / error.
- `POST /v1/sync/push` (`workers/api/src/routes/sync.ts`): one point per applied `item.add` op (re-adding an already-saved URL counts too, as on the REST save route), blob3 `ok`.
  blob2 from the request `User-Agent`: `android` (`Sroka-Android/…`), `ios` (`Sroka-iOS/…`), else `sync`. Rejected
  ops and retried pushes (an opId already applied) emit nothing. At most 200 points per push (Analytics Engine allows
  250 per invocation); a bigger offline batch under-counts, `sync_push` double2 still has the applied-op total.
  The REST routes don't go through sync push, so no save is counted twice.

### D1 `library_stats` (one row per user with a library)

Columns: `user_id`, `items` (live items), `unread`, `archived`, `favorites`, `articles`, `pdfs`, `updated_at` (ms,
last write). Written by the user's LibraryDO from its daily alarm maintenance (`flushLibraryStats`), at most once per
6 h; the D1 write is skipped while the counts are unchanged since the last write, so an idle library costs nothing
and `updated_at` is when the counts last changed (as seen by maintenance). Counts lag up to ~1 day. A library that never had an op has
no alarm and no row. The row is written only while the D1 `user` exists, and account deletion deletes it with the
other D1 rows. A failed write logs `library_stats_flush_failed` (warn) and is retried at the next maintenance; it
never affects user requests.

```sh
q() { npx wrangler d1 execute sroka --remote --command "$1"; }
# Users with at least one item, and total live items
q "SELECT COUNT(*) AS users_with_items, SUM(items) AS items, SUM(articles) AS articles, SUM(pdfs) AS pdfs
   FROM library_stats WHERE items > 0"
# Total items by state
q "SELECT SUM(items) AS items, SUM(unread) AS unread, SUM(archived) AS archived, SUM(favorites) AS favorites FROM library_stats"
# Items-per-user distribution (buckets)
q "SELECT CASE WHEN items = 0 THEN '0' WHEN items < 10 THEN '1-9' WHEN items < 100 THEN '10-99'
              WHEN items < 1000 THEN '100-999' ELSE '1000+' END AS bucket, COUNT(*) AS users
   FROM library_stats GROUP BY bucket ORDER BY MIN(items)"
```

## Recommended alerts (dashboard steps)

1. **Worker error rate.** Dashboard -> Notifications (account home -> *Notifications*) -> **Add** -> product *Workers* -> **Workers Usage / Error rate** (name it `sroka-api errors`) -> choose Worker `sroka-api`, threshold e.g. error rate > 2% over 5 min -> add recipients (email / webhook / Slack) -> Save. Repeat for `sroka-parser`.
2. **Log-based alert (Observability).** Workers & Pages -> `sroka-api` -> Observability -> Investigate -> filter `level = error` -> *Create alert* (or save the query, then Notifications -> Add -> *Workers Observability*), condition `count > 10 in 5 min`. Suggested queries: `event = unhandled_error`; `event = otp_send_failed` (any in 15 min); `event = queue_send_failed`; `event = dlq`.
3. **Queue DLQ backlog.** Notifications -> Add -> product *Queues* -> **Queue backlog** (or *Queue consumer errors*) -> select queue `sroka-parse-dlq`, threshold backlog > 0 for 15 min (the DLQ consumer normally drains it, so a persistent backlog means the DLQ consumer is failing) and a second one on `sroka-parse` with backlog > 500 messages or oldest message age > 10 min.
4. **Parse failure rate.** Not a native alert: run the "parse success rate" SQL above from a scheduled job (cron or Grafana alert rule), alert when `success_pct` for all domains drops below ~85%.
5. Optional: Workers **Issues** (Observability -> Issues) groups errors automatically (`observability.issues` can be enabled in wrangler.jsonc if not on by default).

## Config notes

- `head_sampling_rate: 1` logs everything; lower it (e.g. 0.1) in `observability.logs` if Workers Logs volume/cost grows (invocation logs count too).
- Deploy: bindings + dataset are created on first `wrangler deploy` (Analytics Engine must be enabled once in the dashboard: Workers & Pages -> Analytics Engine -> Enable).
- Local dev / tests: no `METRICS` data is stored locally; `writeMetric` is a no-op when the binding is missing.
