import { log, r2Keys } from "@sroka/shared";
import { DurableObject } from "cloudflare:workers";
import {
  type Item,
  type ListItemsQuery,
  type Op,
  type ParseJob,
  type ParseResult,
  type PullResponse,
  type PushTokenRequest,
  type UpdateItemRequest,
  Op as OpSchema,
  ParseResultSchema,
  normalizeUrl,
  uuidv7,
  urlHash,
} from "@sroka/shared";
import type { Env } from "./env.ts";
import { CLIENT_KINDS, type ClientKind } from "./clients.ts";
import { patchToOps } from "./do/rest.ts";
import { migrate } from "./do/schema.ts";
import { deletePushDevice, expirePushDevices, hasPushDevices, listPushDevices, prunePushDevice, putPushDevice, setPushApnsEnv } from "./do/push-store.ts";
import { PushSender } from "./push/index.ts";
import { deletePrefix } from "./r2.ts";
import { withLeadImageUrls } from "./do/sign.ts";
import { type AddInfo, type ApplyResult, LibraryStore, type TagWithCount } from "./do/store.ts";

export type { ApplyResult, TagWithCount } from "./do/store.ts";

export type PullResult = { ok: true; data: PullResponse } | { ok: false; error: "resync_required" };
export type ListItemsResult = { ok: true; items: Item[]; nextCursor: string | null } | { ok: false; error: "bad_cursor" };
export type AddPdfRequest = {
  itemId: string;
  /** `${APP_ORIGIN}/pdf/{sha256hex}` — the dedupe key. */
  url: string;
  title: string;
  fileName: string;
  fileSize: number;
  contentId: string;
  tags: string[];
  source: string;
  at: number;
};
export type AddPdfResult =
  | { ok: true; item: Item; created: boolean; parseJobs: ParseJob[] }
  | { ok: false; error: "storage_full" | "invalid_url" | "invalid_request"; message?: string };
export interface RestResult extends ApplyResult {
  /** The (alias-resolved) item after applying, or null if unknown/deleted. */
  item: Item | null;
}

const DAY_MS = 24 * 60 * 60 * 1000;
/** Items `pending` longer than this are re-enqueued by the alarm sweep. */
const STALE_PENDING_MS = 30 * 60 * 1000;
/** Delay of the extra alarm scheduled when a route failed to enqueue parse jobs. */
const SWEEP_DELAY_MS = STALE_PENDING_MS + 60 * 1000;
const SWEEP_BATCH = 100;
/**
 * Per-user parse budget (token bucket): at most PARSE_BURST jobs at once, refilled at PARSE_BURST per hour.
 * Jobs over budget stay `pending` and are sent by the sweep later (DEFERRED_SWEEP_MS cadence).
 */
export const PARSE_BURST = 1000;
const PARSE_REFILL_PER_MS = PARSE_BURST / (60 * 60 * 1000);
const DEFERRED_SWEEP_MS = 10 * 60 * 1000;
/** Marker table created by destroy(): the library of a deleted account must never be recreated. */
const DESTROYED_TABLE = "_destroyed";
/** Content-ref outbox entries per D1 batch, and the alarm delay after a failed flush. */
const REF_BATCH = 50;
/** A PDF upload reservation older than this without a referencing item is reclaimed by the alarm. */
const PDF_RESERVATION_MS = 60 * 60 * 1000;
const REF_RETRY_MS = 10 * 60 * 1000;
/**
 * Silent sync push coalescing (D17): content becoming ready sets `push_due_at` = max(now + PUSH_DELAY_MS,
 * push_last_sent_at + PUSH_INTERVAL_MS) unless one is pending, so a big import sends at most one push a minute.
 */
const PUSH_DELAY_MS = 10 * 1000;
const PUSH_INTERVAL_MS = 60 * 1000;
/** An alarm firing this close before the maintenance due time runs it (not applied to pushes: keeps the 60 s floor). */
const ALARM_SLACK_MS = 1000;
/** Retry delay after alarm maintenance threw (queue send, D1). */
const MAINT_RETRY_MS = 5 * 60 * 1000;
/** D1 `library_stats` is refreshed from alarm maintenance at most this often (usage analytics). */
export const LIBRARY_STATS_INTERVAL_MS = 6 * 60 * 60 * 1000;

export class LibraryDestroyedError extends Error {
  constructor() {
    super("library_destroyed");
  }
}

/**
 * Per-user library (SQLite DO, decisions D5). Addressed with `env.LIBRARY.getByName(userId)`.
 * All mutations go through `applyOps` (REST helpers translate to ops first). Logic: `do/store.ts`.
 */
export class LibraryDO extends DurableObject<Env> {
  private store: LibraryStore;
  private ready = false;
  private alarmChecked = false;
  private destroyed: boolean | null = null;
  /** Serializes content-ref flushes (flushContentRefs). */
  private refChain: Promise<unknown> = Promise.resolve();
  /** Lazily built from env secrets; tests replace it (runInDurableObject) to inject fetch/credentials. */
  private pusher: PushSender | null = null;

  constructor(ctx: DurableObjectState, env: Env) {
    super(ctx, env);
    this.store = new LibraryStore(ctx.storage, () => this.userId(), () => this.env.APP_ORIGIN);
    void ctx.blockConcurrencyWhile(async () => {
      if (!this.isDestroyed()) this.ensureSchema();
    });
  }

  private isDestroyed(): boolean {
    if (this.destroyed === null) {
      this.destroyed =
        this.ctx.storage.sql.exec("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?", DESTROYED_TABLE).toArray().length > 0;
    }
    return this.destroyed;
  }

  /** Migrates on first use. Throws LibraryDestroyedError for a wiped (deleted-account) library. */
  private ensureSchema(): void {
    if (this.ready) return;
    if (this.isDestroyed()) throw new LibraryDestroyedError();
    migrate(this.ctx.storage);
    this.ready = true;
  }

  /** Deletes R2 objects freed by committed ops (raw captures, private content). Best effort. */
  private async flushCleanup(): Promise<void> {
    const keys = this.store.takeCleanup();
    if (keys.length === 0) return;
    const exact = keys.filter((k) => !k.endsWith("/"));
    const prefixes = keys.filter((k) => k.endsWith("/"));
    try {
      await Promise.all([
        exact.length ? this.env.CONTENT.delete(exact) : Promise.resolve(),
        ...prefixes.map((p) => deletePrefix(this.env.CONTENT, p)),
      ]);
    } catch (e) {
      log.exception("LibraryDO R2 cleanup failed", e, { event: "do_r2_cleanup_failed", keyCount: keys.length });
    }
  }

  /**
   * Flushes the content-ref outbox to D1 `content_refs` (api.md §9 "Content references"). Serialized per
   * instance: the desired state is computed right before each D1 batch, and an entry re-marked while its
   * batch was in flight keeps its row (gen mismatch) and is flushed again — so concurrent flushes can never
   * write an older state over a newer one. On failure the alarm retries (REF_RETRY_MS). Returns the number of
   * entries still pending.
   */
  private flushContentRefs(): Promise<number> {
    const run = this.refChain.then(() => this.flushRefsNow());
    this.refChain = run.catch(() => undefined);
    return run;
  }

  private async flushRefsNow(): Promise<number> {
    if (this.isDestroyed()) return 0;
    const db = this.env.DB;
    const userId = this.userId();
    for (;;) {
      const batch = this.store.refBatch(REF_BATCH);
      if (batch.length === 0) return 0;
      const now = Date.now();
      const stmts: D1PreparedStatement[] = [];
      for (const r of batch) {
        stmts.push(
          r.live
            ? db.prepare("INSERT INTO content_refs (content_id, user_id, at) VALUES (?1, ?2, ?3) ON CONFLICT DO NOTHING").bind(r.contentId, userId, now)
            : db.prepare("DELETE FROM content_refs WHERE content_id = ?1 AND user_id = ?2").bind(r.contentId, userId),
          // Attach/detach restarts the GC grace period; ref_count is only a cache of COUNT(content_refs).
          db
            .prepare(
              "UPDATE content SET last_used_at = MAX(last_used_at, ?2), ref_count = (SELECT COUNT(*) FROM content_refs WHERE content_id = ?1) WHERE id = ?1",
            )
            .bind(r.contentId, now),
        );
      }
      try {
        await db.batch(stmts);
      } catch (e) {
        log.exception("LibraryDO content_refs flush failed", e, { event: "do_content_refs_flush_failed" });
        await this.scheduleSweepIn(REF_RETRY_MS).catch(() => undefined);
        return this.store.pendingRefCount();
      }
      this.store.clearRefs(batch);
    }
  }

  /** Flushes the outbox if it has entries (cheap check on the hot paths). */
  private async flushRefsIfPending(): Promise<void> {
    if (this.store.pendingRefCount() > 0) await this.flushContentRefs();
  }

  /** Takes up to `n` tokens of the parse budget; returns how many were granted. */
  private takeParseTokens(n: number, now = Date.now()): number {
    if (n <= 0) return 0;
    const last = this.store.getMeta("parse_budget_at");
    const stored = last === 0 ? PARSE_BURST : this.store.getMeta("parse_budget");
    const tokens = Math.min(PARSE_BURST, stored + Math.max(0, now - last) * PARSE_REFILL_PER_MS);
    const granted = Math.min(n, Math.floor(tokens));
    this.store.setMetaNumber("parse_budget", tokens - granted);
    this.store.setMetaNumber("parse_budget_at", now);
    return granted;
  }

  /** Applies the parse budget: returns the jobs to send now; the rest are deferred to the sweep. */
  private async budgetJobs(jobs: ParseJob[]): Promise<ParseJob[]> {
    if (jobs.length === 0) return jobs;
    const granted = this.takeParseTokens(jobs.length);
    if (granted === jobs.length) return jobs;
    this.store.deferParse(jobs.slice(granted).map((j) => j.itemId));
    await this.scheduleSweepIn(DEFERRED_SWEEP_MS);
    return jobs.slice(0, granted);
  }

  /** Arms the (single) alarm at `at` unless it already fires earlier. */
  private async armAlarm(at: number): Promise<void> {
    const cur = await this.ctx.storage.getAlarm();
    if (cur === null || cur > at) await this.ctx.storage.setAlarm(at);
  }

  /**
   * Maintenance (prune + sweeps) is due at meta `maint_due_at`; push-only alarm firings skip it. 0 = unknown
   * (libraries from before schema v7) and counts as due.
   */
  private async scheduleSweepIn(ms: number): Promise<void> {
    const at = Date.now() + ms;
    const due = this.store.getMeta("maint_due_at");
    if (due === 0) {
      // First time on a pre-v7 library: an existing (legacy) alarm may be a sooner sweep — keep it as maintenance.
      const cur = await this.ctx.storage.getAlarm();
      this.store.setMetaNumber("maint_due_at", cur !== null ? Math.min(cur, at) : at);
    } else if (due > at) this.store.setMetaNumber("maint_due_at", at);
    await this.armAlarm(at);
    this.alarmChecked = true;
  }

  /** Content became downloadable: coalesce one silent sync push to the user's phones (D17). */
  private async schedulePush(now = Date.now()): Promise<void> {
    if (!hasPushDevices(this.ctx.storage)) return;
    let due = this.store.getMeta("push_due_at");
    if (due === 0) {
      // A dispatch in progress (push_sending_at) counts as the last send for the 60 s floor.
      const last = Math.max(this.store.getMeta("push_last_sent_at"), this.store.getMeta("push_sending_at"));
      due = Math.max(now + PUSH_DELAY_MS, last + PUSH_INTERVAL_MS);
      this.store.setMetaNumber("push_due_at", due);
    }
    await this.armAlarm(due);
  }

  /**
   * Next alarm time: maintenance, a pending push, and — while a dispatch is marked in progress (push_sending_at,
   * e.g. the instance was reset mid-send) — a recovery firing one interval after it started.
   */
  private nextAlarmAt(): number {
    const times = [this.store.getMeta("maint_due_at") || Date.now() + DAY_MS];
    const push = this.store.getMeta("push_due_at");
    if (push > 0) times.push(push);
    const sending = this.store.getMeta("push_sending_at");
    if (sending > 0) times.push(sending + PUSH_INTERVAL_MS);
    return Math.min(...times);
  }

  /** Sends the pending push to every device with a live lease (expired rows are deleted first), prunes dead tokens. Never throws. */
  private async sendPush(): Promise<void> {
    try {
      expirePushDevices(this.ctx.storage, Date.now()); // never wake a phone whose registration lapsed
      const devices = listPushDevices(this.ctx.storage);
      if (devices.length === 0) return;
      this.pusher ??= new PushSender(this.env);
      const t0 = Date.now();
      const r = await this.pusher.send(devices, () => !this.isDestroyed());
      if (this.isDestroyed()) return;
      for (const { device, outcome } of r.outcomes) {
        if (outcome.status === "prune") prunePushDevice(this.ctx.storage, device);
        else if (outcome.status === "sent" && outcome.apnsEnv) setPushApnsEnv(this.ctx.storage, device, outcome.apnsEnv);
      }
      const failures: Record<string, number> = {};
      for (const { outcome } of r.outcomes) if (outcome.status === "failed") failures[outcome.reason] = (failures[outcome.reason] ?? 0) + 1;
      log.info("push sent", {
        event: "push_sent",
        devices: devices.length,
        fcm: r.fcm,
        apns: r.apns,
        pruned: r.pruned,
        failed: r.failed,
        skipped: r.skipped,
        ...(r.failed ? { failures } : {}),
        durationMs: Date.now() - t0,
      });
    } catch (e) {
      log.exception("push send failed", e, { event: "push_send_failed" });
    }
  }

  private userId(): string {
    const name = this.ctx.id.name;
    if (name) {
      if (this.store.getMetaText("user_id") !== name) this.store.setMetaText("user_id", name);
      return name;
    }
    const stored = this.store.getMetaText("user_id");
    if (!stored) throw new Error("LibraryDO: unknown user id (use getByName(userId))");
    return stored;
  }

  private async ensureAlarm(): Promise<void> {
    if (this.alarmChecked) return;
    this.alarmChecked = true;
    if ((await this.ctx.storage.getAlarm()) === null) {
      const at = Date.now() + DAY_MS;
      this.store.setMetaNumber("maint_due_at", at);
      await this.ctx.storage.setAlarm(at);
    }
  }

  private sign(items: Parameters<typeof withLeadImageUrls>[2]): Promise<Item[]> {
    return withLeadImageUrls(this.env, this.userId(), items);
  }

  private async signOne(item: ReturnType<LibraryStore["getItem"]>): Promise<Item | null> {
    return item ? (await this.sign([item]))[0]! : null;
  }

  /** Validates ops (invalid → rejected invalid_op) and precomputes canonical URLs/hashes, then applies. */
  private async apply(deviceId: string, raw: readonly unknown[], atomic = false): Promise<ApplyResult> {
    this.ensureSchema();
    const ops: Op[] = [];
    const invalid: { opId: string; reason: "invalid_op" }[] = [];
    for (const r of raw) {
      const p = OpSchema.safeParse(r);
      if (p.success) ops.push(p.data);
      else {
        const opId = r && typeof r === "object" && "opId" in r && typeof r.opId === "string" ? r.opId : "";
        invalid.push({ opId, reason: "invalid_op" });
      }
    }
    const info: AddInfo[] = [];
    for (const op of ops) {
      if (op.type !== "item.add") {
        info.push(null);
        continue;
      }
      let canonical: string;
      try {
        canonical = normalizeUrl(op.url);
      } catch {
        info.push(null);
        continue;
      }
      info.push({ canonical, hash: await urlHash(canonical) });
    }
    // Everything below is synchronous (no interleaving with other requests).
    const res = atomic ? this.store.applyOpsAtomic(deviceId, ops, info) : this.store.applyOps(deviceId, ops, info);
    res.response.rejected.unshift(...invalid);
    if (ops.length > 0) await this.ensureAlarm();
    res.parseJobs = await this.budgetJobs(res.parseJobs);
    await this.flushCleanup();
    await this.flushRefsIfPending();
    return res;
  }

  // ---------- public RPC surface (api.md §15) ----------

  /** Liveness probe (used by the parser test harness). */
  ping(): string {
    return "pong";
  }

  /** Sync push / single mutation path. Returns the PushResponse and parse jobs for the caller to enqueue. */
  async applyOps(deviceId: string, ops: readonly unknown[]): Promise<ApplyResult> {
    return this.apply(deviceId, ops);
  }

  /**
   * POST /v1/items/pdf commit: the file is already in R2 at private/{userId}/{contentId}/document.pdf. One transaction:
   * duplicate → re-add (created:false), quota exceeded → storage_full, else a new pdf item + its parse job. The
   * route deletes the uploaded object on every outcome except `created: true`.
   */
  async addPdf(deviceId: string, req: AddPdfRequest): Promise<AddPdfResult> {
    this.ensureSchema();
    let canonical: string;
    try {
      canonical = normalizeUrl(req.url);
    } catch {
      return { ok: false, error: "invalid_url" };
    }
    const hash = await urlHash(canonical);
    // Synchronous from here on (no interleaving with other requests).
    const r = this.store.addPdf({ ...req, deviceId, canonical, hash });
    if (r.kind === "storage_full") return { ok: false, error: "storage_full" };
    if (r.kind === "rejected") return { ok: false, error: "invalid_request", message: r.reason };
    await this.ensureAlarm();
    const parseJobs = await this.budgetJobs(r.jobs);
    await this.flushCleanup();
    const item = await this.signOne(this.store.getItem(r.id));
    if (!item) throw new Error("addPdf: item vanished");
    return { ok: true, item, created: r.kind === "created", parseJobs };
  }

  /** Reserves a content id before the route writes its R2 object; the alarm reclaims objects never committed (api.md §9). */
  async reservePdfUpload(contentId: string): Promise<void> {
    this.ensureSchema();
    this.store.reservePdfUpload(contentId, Date.now());
    await this.scheduleSweepIn(PDF_RESERVATION_MS + 60_000);
  }

  /**
   * Duplicate upload whose stored original is gone: points the existing item at the new copy (see store.repointPdf).
   * `ok:false` = the item changed meanwhile; the route then deletes the new copy.
   */
  async repointPdf(
    deviceId: string,
    req: { itemId: string; expectContentId: string | null; contentId: string; fileName: string; fileSize: number },
  ): Promise<{ ok: true; item: Item; parseJobs: ParseJob[] } | { ok: false }> {
    void deviceId;
    this.ensureSchema();
    const r = this.store.repointPdf(req);
    if (!r) return { ok: false };
    await this.ensureAlarm();
    const parseJobs = await this.budgetJobs(r.jobs);
    await this.flushCleanup();
    await this.flushRefsIfPending();
    const item = await this.signOne(this.store.getItem(req.itemId));
    if (!item) throw new Error("repointPdf: item vanished");
    return { ok: true, item, parseJobs };
  }

  /** Sets the client-uploaded first-page preview of a pdf item (`PUT /v1/items/:id/thumbnail`). */
  async setPdfThumbnail(
    itemId: string,
    contentId: string,
    key: string,
  ): Promise<{ ok: true; item: Item; previousKey: string | null } | { ok: false }> {
    this.ensureSchema();
    const r = this.store.setPdfThumbnail(itemId, contentId, key);
    if (!r.ok) return r;
    const item = await this.signOne(this.store.getItem(itemId));
    if (!item) throw new Error("setPdfThumbnail: item vanished");
    return { ok: true, item, previousKey: r.previousKey };
  }

  /** Alarm: deletes R2 dirs of upload reservations older than 1 hour that no live item references, then the rows. */
  async sweepPdfUploads(now: number = Date.now()): Promise<number> {
    this.ensureSchema();
    const { stale, orphans } = this.store.staleOrphanReservations(now - PDF_RESERVATION_MS, 100);
    const done: string[] = stale.filter((id) => !orphans.includes(id));
    for (const id of orphans) {
      try {
        await deletePrefix(this.env.CONTENT, r2Keys.contentDir(id, this.userId()));
        done.push(id);
      } catch (e) {
        log.exception("pdf reservation sweep failed", e, { event: "pdf_reservation_sweep_failed" });
      }
    }
    this.store.dropPdfReservations(done);
    return orphans.length;
  }

  /** Bumps parse_gen and returns the job to enqueue (html save path), or null if the item is unknown/deleted. */
  async requestParse(itemId: string, opts: { rawKey?: string; force?: boolean } = {}): Promise<ParseJob | null> {
    this.ensureSchema();
    const job = this.store.requestParse(itemId, opts);
    await this.flushCleanup();
    return job ? ((await this.budgetJobs([job]))[0] ?? null) : null;
  }

  /**
   * Parser result. `{ok:false}` for unknown/deleted items, stale parseGen, a result already applied for this
   * gen, or a destroyed library (the parser then deletes private content it wrote); `{ok:false, error:"storage_full"}`
   * for a fetched PDF over the quota (D18).
   */
  async markParsed(itemId: string, result: ParseResult): Promise<{ ok: boolean; error?: "storage_full" }> {
    if (this.isDestroyed()) return { ok: false };
    this.ensureSchema();
    const p = ParseResultSchema.safeParse(result);
    if (!p.success) return { ok: false };
    const r = this.store.markParsed(itemId, p.data);
    if (r.ok && p.data.status !== "failed") await this.schedulePush();
    await this.flushCleanup();
    await this.flushRefsIfPending();
    return r;
  }

  /** PUT /v1/push-token (api.md §17). */
  putPushToken(deviceId: string, req: PushTokenRequest, now: number = Date.now()): void {
    this.ensureSchema();
    putPushDevice(this.ctx.storage, deviceId, req, now);
  }

  /** DELETE /v1/push-token: idempotent. */
  deletePushToken(deviceId: string): void {
    this.ensureSchema();
    deletePushDevice(this.ctx.storage, deviceId);
  }

  /**
   * One-time backfill (parser GC, api.md §9): re-emits every public content reference of this library to D1
   * `content_refs` and flushes. `pending` > 0 means the flush failed (retry later). A destroyed library has none.
   */
  async reemitContentRefs(): Promise<{ refs: number; pending: number }> {
    if (this.isDestroyed()) return { refs: 0, pending: 0 };
    this.ensureSchema();
    const refs = this.store.markAllRefsDirty();
    const pending = await this.flushContentRefs();
    return { refs, pending };
  }

  /** Parser pre-check: false when the job is superseded / already done / the item or library is gone. */
  parseWanted(itemId: string, parseGen: number): boolean {
    if (this.isDestroyed()) return false;
    this.ensureSchema();
    return this.store.parseWanted(itemId, parseGen);
  }

  async pull(cursor: number, limit: number, full = false): Promise<PullResult> {
    this.ensureSchema();
    const page = this.store.pull(cursor, limit, full);
    if ("error" in page) return { ok: false, error: page.error };
    return { ok: true, data: { ...page.data, items: await this.sign(page.data.items) } };
  }

  /** Account wipe: deletes the whole library (SQL, FTS, alarm). */
  async destroy(): Promise<void> {
    await this.ctx.storage.deleteAlarm();
    await this.ctx.storage.deleteAll();
    // Tombstone: later RPCs (in-flight pushes, import steps, parser results, a retried alarm) must not
    // migrate a fresh schema and recreate the deleted user's library.
    this.ctx.storage.sql.exec(`CREATE TABLE IF NOT EXISTS ${DESTROYED_TABLE} (at INTEGER)`);
    this.ctx.storage.sql.exec(`INSERT INTO ${DESTROYED_TABLE} (at) VALUES (?)`, Date.now());
    this.destroyed = true;
    this.ready = false;
    this.alarmChecked = true;
    // Detach all shared content of this user. Best effort: the parser GC also ignores (and purges) refs of
    // user ids no longer in D1, which covers a failure here and a flush that was in flight during the wipe.
    try {
      await this.env.DB.prepare("DELETE FROM content_refs WHERE user_id = ?1").bind(this.ctx.id.name ?? "").run();
    } catch (e) {
      log.warnException("LibraryDO content_refs cleanup on destroy failed", e, { event: "do_content_refs_cleanup_failed" });
    }
  }

  // ---------- internal helpers for workers/api routes ----------

  /**
   * Applies REST-synthesized ops and returns the resulting item. With `requireLive`, returns
   * `{item:null}` without applying anything when the item is unknown or deleted (→ 404).
   */
  async applyRest(deviceId: string, ops: Op[], opts: { itemId: string; requireLive?: boolean }): Promise<RestResult> {
    this.ensureSchema();
    if (opts.requireLive && !this.store.getItem(opts.itemId)) {
      return { response: { applied: [], rejected: [], aliases: {}, cursor: this.store.getMeta("seq") }, parseJobs: [], item: null };
    }
    const res = await this.apply(deviceId, ops);
    const id = res.response.aliases[opts.itemId] ?? opts.itemId;
    return { ...res, item: await this.signOne(this.store.getItem(id)) };
  }

  /** PATCH /v1/items/:id — diffed into ops inside the DO (atomic w.r.t. the current tag set). */
  async patchItem(deviceId: string, itemId: string, patch: UpdateItemRequest, at: number): Promise<RestResult> {
    this.ensureSchema();
    const current = this.store.getItem(itemId);
    if (!current) return { response: { applied: [], rejected: [], aliases: {}, cursor: this.store.getMeta("seq") }, parseJobs: [], item: null };
    // All-or-nothing: a PATCH is one request, it must not be half-applied and reported as failed.
    const res = await this.apply(deviceId, patchToOps(patch, current, at), true);
    return { ...res, item: await this.signOne(this.store.getItem(current.id)) };
  }

  async requestParseAndGet(itemId: string, opts: { rawKey?: string; force?: boolean }): Promise<{ job: ParseJob | null; item: Item | null }> {
    const job = await this.requestParse(itemId, opts);
    return { job, item: await this.signOne(this.store.getItem(itemId)) };
  }

  async getItem(itemId: string): Promise<Item | null> {
    this.ensureSchema();
    return this.signOne(this.store.getItem(itemId));
  }

  /** GET /v1/items. `canonicalUrl` = normalizeUrl(q.url) computed by the route (null if q.url didn't normalize). */
  async listItems(q: ListItemsQuery, canonicalUrl: string | null = null): Promise<ListItemsResult> {
    this.ensureSchema();
    const r = this.store.list(q, canonicalUrl);
    if ("error" in r) return { ok: false, error: r.error };
    return { ok: true, items: await this.sign(r.items), nextCursor: r.nextCursor };
  }

  listTags(): TagWithCount[] {
    this.ensureSchema();
    return this.store.listTags();
  }

  suggestions(canonicalUrl: string | null): { recent: string[]; frequent: string[]; current: string[] } {
    this.ensureSchema();
    return this.store.suggestions(canonicalUrl);
  }

  /** PATCH /v1/tags/:id → tag.rename; returns the surviving tag (merge target if merged) or null (404). */
  async renameTag(deviceId: string, tagId: string, name: string, at: number): Promise<TagWithCount | null> {
    this.ensureSchema();
    const tag = this.store.liveTag(tagId);
    if (!tag) return null;
    await this.apply(deviceId, [{ opId: uuidv7(), at, type: "tag.rename", from: tag.name, to: name }]);
    const survivor = this.store.liveTagIdByName(name) ?? tagId;
    return this.store.tagWithCount(survivor);
  }

  /** DELETE /v1/tags/:id → tag.delete; false if unknown/deleted (404). */
  async deleteTag(deviceId: string, tagId: string, at: number): Promise<boolean> {
    this.ensureSchema();
    const tag = this.store.liveTag(tagId);
    if (!tag) return false;
    await this.apply(deviceId, [{ opId: uuidv7(), at, type: "tag.delete", tag: tag.name }]);
    return true;
  }

  /** GET /v1/me stats. */
  stats(): { unread: number; archived: number; favorites: number; tags: number } {
    this.ensureSchema();
    return this.store.stats();
  }

  /**
   * Write-once client flag for `/v1/me` `clients` (DO KV storage `client:<kind>` = first-seen ms; no SQL
   * schema). Skipped for a destroyed library so a late request can't leave data behind after account deletion.
   */
  async noteClient(kind: ClientKind): Promise<void> {
    if (!CLIENT_KINDS.includes(kind) || this.isDestroyed()) return;
    const key = `client:${kind}`;
    if ((await this.ctx.storage.get<number>(key)) === undefined) await this.ctx.storage.put(key, Date.now());
  }

  /** GET /v1/me clients. */
  async clients(): Promise<Record<ClientKind, boolean>> {
    const out = { extension: false, android: false };
    if (this.isDestroyed()) return out;
    const got = await this.ctx.storage.get<number>(CLIENT_KINDS.map((k) => `client:${k}`));
    for (const k of CLIENT_KINDS) out[k] = got.has(`client:${k}`);
    return out;
  }

  /** All live items (export), savedAt ascending. */
  async exportItems(): Promise<Item[]> {
    this.ensureSchema();
    return this.sign(this.store.exportItems());
  }

  /** Export page, newest first, unsigned (no image URLs). Pass the last item of the previous page as `after`. */
  exportPage(after: { savedAt: number; id: string } | null, limit: number): Omit<Item, "leadImageUrl">[] {
    this.ensureSchema();
    return this.store.exportPage(after, Math.min(Math.max(1, limit), 1000));
  }

  /**
   * Called by a route whose queue send failed after the ops were committed: schedules an earlier alarm so the
   * stuck-pending sweep re-enqueues those items soon (the client's idempotent retry returns no jobs).
   */
  async scheduleParseSweep(): Promise<void> {
    this.ensureSchema();
    await this.scheduleSweepIn(SWEEP_DELAY_MS);
  }

  /**
   * Re-sends parse jobs of items stuck in `pending` (lost queue sends, budget-deferred jobs), within the parse
   * budget. Returns the number re-sent; schedules another sweep when the budget ran out first.
   */
  async sweepStalePending(now: number = Date.now()): Promise<number> {
    this.ensureSchema();
    let total = 0;
    for (;;) {
      const budget = this.takeParseTokens(SWEEP_BATCH, now);
      const jobs = budget > 0 ? this.store.requeueStalePending(now - STALE_PENDING_MS, budget, now) : [];
      // Return unused tokens.
      if (budget > jobs.length) this.store.setMetaNumber("parse_budget", this.store.getMeta("parse_budget") + budget - jobs.length);
      if (budget === 0) {
        await this.scheduleSweepIn(DEFERRED_SWEEP_MS);
        break;
      }
      if (jobs.length === 0) break;
      try {
        if (jobs.length === 1) await this.env.PARSE_QUEUE.send(jobs[0]!);
        else await this.env.PARSE_QUEUE.sendBatch(jobs.map((body) => ({ body })));
      } catch (e) {
        // Not sent: don't leave the rows looking freshly attempted (the retry should pick them up first).
        this.store.unmarkRequeued(jobs, now);
        throw e;
      }
      total += jobs.length;
      if (jobs.length < budget) break;
    }
    return total;
  }

  /**
   * Upserts this library's live-item counts into D1 `library_stats` (usage analytics, docs/observability.md).
   * Runs from alarm maintenance, at most once per LIBRARY_STATS_INTERVAL_MS, and skips the D1 write when the
   * counts are unchanged since the last successful write (so an idle library costs no D1 writes). The row is
   * only written while the D1 user exists, so a flush racing an account deletion can't leave an orphan row.
   * Never throws: a failure is logged and retried at the next maintenance.
   */
  private async flushLibraryStats(now: number): Promise<void> {
    if (this.isDestroyed() || now - this.store.getMeta("stats_flushed_at") < LIBRARY_STATS_INTERVAL_MS) return;
    try {
      const c = this.store.libraryCounts();
      const snapshot = JSON.stringify(c);
      if (snapshot !== this.store.getMetaText("stats_last")) {
        const res = await this.env.DB.prepare(
          `INSERT INTO library_stats (user_id, items, unread, archived, favorites, articles, pdfs, updated_at)
           SELECT ?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8 WHERE EXISTS (SELECT 1 FROM "user" WHERE id = ?1)
           ON CONFLICT (user_id) DO UPDATE SET items = excluded.items, unread = excluded.unread, archived = excluded.archived,
             favorites = excluded.favorites, articles = excluded.articles, pdfs = excluded.pdfs, updated_at = excluded.updated_at`,
        )
          .bind(this.userId(), c.items, c.unread, c.archived, c.favorites, c.articles, c.pdfs, now)
          .run();
        if (this.isDestroyed()) return;
        // Only remember the snapshot once a row exists (0 changes = D1 user missing): otherwise unchanged counts would
        // never write the row later.
        if ((res.meta?.changes ?? 0) > 0) this.store.setMetaText("stats_last", snapshot);
      }
      this.store.setMetaNumber("stats_flushed_at", now);
    } catch (e) {
      log.warnException("LibraryDO library_stats flush failed", e, { event: "library_stats_flush_failed" });
    }
  }

  /**
   * One alarm, two jobs: maintenance (prune, content-ref retry, PDF + stale-pending sweeps; daily or earlier via
   * scheduleSweepIn, meta `maint_due_at`) and the coalesced sync push (meta `push_due_at`). It always re-arms at
   * the earliest remaining due time, so push firings never lose the daily maintenance.
   */
  override async alarm(info?: { retryCount: number; isRetry: boolean }): Promise<void> {
    if (this.isDestroyed()) {
      await this.ctx.storage.deleteAlarm();
      return;
    }
    this.ensureSchema();
    const now = Date.now();
    const maintDue = this.store.getMeta("maint_due_at");
    const pushDue = this.store.getMeta("push_due_at");
    const sendingAt = this.store.getMeta("push_sending_at");
    // A retry (the previous run threw or the instance was reset) repeats the maintenance it was meant to do.
    const doMaint = maintDue === 0 || maintDue <= now + ALARM_SLACK_MS || info?.isRetry === true;
    // sendingAt > 0 at alarm start = a dispatch never finished (alarms don't overlap): send that batch again.
    const doPush = (pushDue > 0 && pushDue <= now) || sendingAt > 0;
    if (doMaint) {
      this.store.prune();
      expirePushDevices(this.ctx.storage, now);
      this.store.setMetaNumber("maint_due_at", now + DAY_MS);
    }
    if (doPush) {
      // push_due_at is free again (content ready during the send schedules the next push); the batch stays
      // marked in push_sending_at until dispatch completes, so a reset mid-send resends it (duplicates are harmless).
      if (pushDue > 0 && pushDue <= now) this.store.setMetaNumber("push_due_at", 0); // a later one (recovery case) stays
      this.store.setMetaNumber("push_sending_at", now);
    }
    // Re-arm before any network work: a failing queue send makes the alarm retry, but the cadence stays.
    await this.ctx.storage.setAlarm(this.nextAlarmAt());
    if (doPush) {
      await this.sendPush();
      if (this.isDestroyed()) return;
      this.store.setMetaNumber("push_sending_at", 0);
      this.store.setMetaNumber("push_last_sent_at", now);
      await this.ctx.storage.setAlarm(this.nextAlarmAt());
    }
    if (!doMaint || this.isDestroyed()) return;
    try {
      await this.flushRefsIfPending(); // retries failed content-ref flushes (errors are swallowed)
      const t0 = Date.now();
      try {
        await this.sweepPdfUploads();
      } catch (e) {
        log.exception("pdf upload sweep failed", e, { event: "pdf_reservation_sweep_failed" });
      }
      const resent = await this.sweepStalePending();
      log.info("LibraryDO alarm sweep", { event: "do_alarm_sweep", resent, durationMs: Date.now() - t0 });
    } catch (e) {
      if (this.isDestroyed()) return;
      // Don't wait a day: retry the maintenance soon.
      const retryAt = Date.now() + MAINT_RETRY_MS;
      this.store.setMetaNumber("maint_due_at", retryAt);
      await this.armAlarm(retryAt);
      log.exception("LibraryDO alarm maintenance failed", e, { event: "do_alarm_sweep_failed", retryInMs: MAINT_RETRY_MS });
    }
    // Last, so a slow D1 write never delays the content-ref retry or the sweeps (never throws).
    if (!this.isDestroyed()) await this.flushLibraryStats(now);
  }
}
