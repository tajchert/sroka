// Shared-content references (LibraryDO → D1 content_refs) and the parser GC, end to end against the real
// LibraryDO class (test/entry.ts) and the real D1 migrations. api.md §9 "Content references / GC".
import { runDurableObjectAlarm } from "cloudflare:test";
import { env as rawEnv } from "cloudflare:workers";
import { PARSER_VERSION, hashId, r2Keys, uuidv7, normalizeUrl, urlHash, type ParseResult } from "@sroka/shared";
import { beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import type { LibraryDO } from "../../api/src/library-do.ts";
import {
  CONTENT_GC_GRACE_MS,
  GC_KEYS,
  ORPHAN_MAX_USERS_PER_RUN,
  USER_ROOTS,
  backfillContentRefs,
  deletePrefix,
  sweepOrphanedUserData,
  sweepSharedContent,
} from "../src/gc.ts";
import type { ParserEnv } from "../src/env.ts";
import { processJob } from "../src/process.ts";
import { addUser, migrateD1 } from "./d1.ts";

const env = rawEnv as unknown as Omit<ParserEnv, "LIBRARY"> & { LIBRARY: DurableObjectNamespace<LibraryDO> };
const DB = env.DB;
const DAY = 86_400_000;
const OLD = Date.now() - CONTENT_GC_GRACE_MS - DAY;

let n = 0;
async function freshUser(prefix = "gc") {
  const userId = `${prefix}_${Date.now().toString(36)}_${++n}`;
  await addUser(DB, userId);
  return { userId, lib: env.LIBRARY.getByName(userId) };
}

/** Simulates the parser output: a content row + its R2 dir. */
async function makeContent(opts: { lastUsedAt?: number; url?: string } = {}): Promise<string> {
  const id = uuidv7();
  const canonical = normalizeUrl(opts.url ?? `https://example.com/${id}`);
  const at = opts.lastUsedAt ?? Date.now();
  await DB.prepare(
    `INSERT INTO content (id, url_hash, canonical_url, parser_version, status, parsed_at, cacheable, last_used_at)
     VALUES (?1, ?2, ?3, ?4, 'ok', ?5, 1, ?5)`,
  )
    .bind(id, await urlHash(canonical), canonical, PARSER_VERSION, at)
    .run();
  for (const f of ["article.html", "text.txt", "img/a.webp"]) await env.CONTENT.put(r2Keys.contentDir(id) + f, "x");
  await env.CONTENT.put(r2Keys.contentDir(id) + "meta.json", JSON.stringify({ status: "ok", title: "T", excerpt: null, siteName: null, author: null, lang: null, wordCount: 1, readingMinutes: 1 }));
  return id;
}

const ok = (parseGen: number, contentId: string, contentPrivate = false): ParseResult => ({
  status: "ok",
  parseGen,
  contentId,
  contentPrivate,
  title: "T",
  excerpt: null,
  siteName: null,
  author: null,
  lang: null,
  wordCount: 1,
  readingMinutes: 1,
  parserVersion: PARSER_VERSION,
});
const failed = (parseGen: number): ParseResult => ({ ...ok(parseGen, uuidv7()), status: "failed", contentId: undefined, error: "http_500" });

async function addItem(lib: DurableObjectStub<LibraryDO>, url: string, itemId = uuidv7()): Promise<{ itemId: string; gen: number }> {
  const r = await lib.applyOps("dev", [{ opId: uuidv7(), type: "item.add", itemId, url, at: Date.now() }]);
  return { itemId, gen: r.parseJobs[0]!.parseGen };
}
async function refresh(lib: DurableObjectStub<LibraryDO>, itemId: string): Promise<number> {
  // Not coalesced: the previous parse already finished (item not pending).
  const r = await lib.applyOps("dev", [{ opId: uuidv7(), type: "item.refresh", itemId, at: Date.now() }]);
  return r.parseJobs[0]!.parseGen;
}
async function del(lib: DurableObjectStub<LibraryDO>, itemId: string): Promise<void> {
  await lib.applyOps("dev", [{ opId: uuidv7(), type: "item.delete", itemId, at: Date.now() }]);
}
async function refs(contentId: string): Promise<string[]> {
  const r = await DB.prepare("SELECT user_id FROM content_refs WHERE content_id = ?1 ORDER BY user_id").bind(contentId).all<{ user_id: string }>();
  return r.results.map((x) => x.user_id);
}
async function row(contentId: string) {
  return DB.prepare("SELECT ref_count, last_used_at, gc_at FROM content WHERE id = ?1").bind(contentId).first<{ ref_count: number; last_used_at: number; gc_at: number | null }>();
}
async function r2Count(contentId: string): Promise<number> {
  return (await env.CONTENT.list({ prefix: r2Keys.contentDir(contentId) })).objects.length;
}
async function backfillDone(): Promise<void> {
  await DB.prepare("INSERT OR REPLACE INTO gc_state (k, v) VALUES (?1, '1')").bind(GC_KEYS.done).run();
}

beforeAll(async () => {
  await migrateD1(DB);
});
beforeEach(async () => {
  await DB.exec("DELETE FROM content");
  await DB.exec("DELETE FROM content_refs");
  await DB.exec("DELETE FROM gc_state");
});

describe("LibraryDO content refs (D1 content_refs)", () => {
  it("attaches on parse, moves on refresh, keeps on failed re-parse, detaches on delete", async () => {
    const { userId, lib } = await freshUser();
    const c1 = await makeContent({ lastUsedAt: OLD });
    const c2 = await makeContent();
    const { itemId, gen } = await addItem(lib, "https://example.com/a");
    expect(await lib.markParsed(itemId, ok(gen, c1))).toEqual({ ok: true });
    expect(await refs(c1)).toEqual([userId]);
    // attach refreshes the grace period and the ref_count cache
    expect((await row(c1))!.ref_count).toBe(1);
    expect((await row(c1))!.last_used_at).toBeGreaterThan(OLD);

    const g2 = await refresh(lib, itemId);
    expect(await refs(c1)).toEqual([userId]); // still readable while the refresh is pending
    await lib.markParsed(itemId, ok(g2, c2));
    expect(await refs(c1)).toEqual([]);
    expect((await row(c1))!.ref_count).toBe(0);
    expect(await refs(c2)).toEqual([userId]);

    const g3 = await refresh(lib, itemId);
    await lib.markParsed(itemId, failed(g3));
    expect(await refs(c2)).toEqual([userId]); // failed re-parse keeps the earlier content

    await del(lib, itemId);
    expect(await refs(c2)).toEqual([]);
  });

  it("private content never creates refs; switching public → private detaches", async () => {
    const { lib } = await freshUser();
    const pub = await makeContent();
    const { itemId, gen } = await addItem(lib, "https://example.com/p");
    await lib.markParsed(itemId, ok(gen, pub));
    expect(await refs(pub)).toHaveLength(1);
    const job = await lib.requestParse(itemId, { rawKey: `raw/x/${itemId}.html.gz` });
    const priv = uuidv7();
    await lib.markParsed(itemId, ok(job!.parseGen, priv, true));
    expect(await refs(pub)).toEqual([]);
    expect(await refs(priv)).toEqual([]);
  });

  it("refs are per user; a re-saved (new) item re-attaches the same cached content", async () => {
    const a = await freshUser();
    const b = await freshUser();
    const c = await makeContent();
    const ia = await addItem(a.lib, "https://example.com/shared");
    const ib = await addItem(b.lib, "https://example.com/shared");
    await a.lib.markParsed(ia.itemId, ok(ia.gen, c));
    await b.lib.markParsed(ib.itemId, ok(ib.gen, c));
    expect(await refs(c)).toEqual([a.userId, b.userId].sort());
    expect((await row(c))!.ref_count).toBe(2);
    await del(a.lib, ia.itemId);
    expect(await refs(c)).toEqual([b.userId]);
    // Items can't be undeleted; saving the URL again creates a new item that attaches again.
    const again = await addItem(a.lib, "https://example.com/shared");
    expect(again.itemId).not.toBe(ia.itemId);
    await a.lib.markParsed(again.itemId, ok(again.gen, c));
    expect(await refs(c)).toEqual([a.userId, b.userId].sort());
  });

  it("account destroy detaches every ref of the user", async () => {
    const { userId, lib } = await freshUser();
    const c = await makeContent();
    const { itemId, gen } = await addItem(lib, "https://example.com/d");
    await lib.markParsed(itemId, ok(gen, c));
    expect(await refs(c)).toEqual([userId]);
    await lib.destroy();
    expect(await refs(c)).toEqual([]);
    expect(await lib.reemitContentRefs()).toEqual({ refs: 0, pending: 0 });
  });

  it("outbox: a failed D1 flush is retried (next request / alarm) and re-emits are idempotent", async () => {
    const { userId, lib } = await freshUser();
    const c = await makeContent();
    const { itemId, gen } = await addItem(lib, "https://example.com/o");
    const err = vi.spyOn(console, "error").mockImplementation(() => {});
    await DB.exec("ALTER TABLE content_refs RENAME TO content_refs_off");
    try {
      expect(await lib.markParsed(itemId, ok(gen, c))).toEqual({ ok: true }); // the parse result still commits
    } finally {
      await DB.exec("ALTER TABLE content_refs_off RENAME TO content_refs");
      err.mockRestore();
    }
    expect(await refs(c)).toEqual([]);
    // The failed flush scheduled maintenance (REF_RETRY_MS = 10 min) via maint_due_at; since 8e56b22 the alarm
    // runs maintenance only when due, so fire it once that time has passed. The alarm flushes the outbox.
    const realNow = Date.now;
    const spy = vi.spyOn(Date, "now").mockImplementation(() => realNow() + 11 * 60_000);
    try {
      expect(await runDurableObjectAlarm(lib)).toBe(true);
    } finally {
      spy.mockRestore();
    }
    expect(await refs(c)).toEqual([userId]);
    // Re-emitting (backfill) twice is harmless.
    expect(await lib.reemitContentRefs()).toEqual({ refs: 1, pending: 0 });
    expect(await lib.reemitContentRefs()).toEqual({ refs: 1, pending: 0 });
    expect(await refs(c)).toEqual([userId]);
    expect((await row(c))!.ref_count).toBe(1);
  });
});

describe("shared-content GC (parser cron)", () => {
  it("is a no-op until the backfill is done", async () => {
    const c = await makeContent({ lastUsedAt: OLD });
    expect(await sweepSharedContent(env)).toMatchObject({ skipped: "backfill_pending", rows: 0 });
    expect(await r2Count(c)).toBe(4);
    expect(await row(c)).not.toBeNull();
    // Starting the backfill alone doesn't enable it either.
    await DB.prepare("INSERT INTO gc_state (k, v) VALUES (?1, 'start')").bind(GC_KEYS.start).run();
    expect(await sweepSharedContent(env)).toMatchObject({ skipped: "backfill_pending" });
    expect(await r2Count(c)).toBe(4);
  });

  it("backfill re-emits existing refs for every user, then enables GC (which keeps them)", async () => {
    const { userId, lib } = await freshUser("bf");
    const c = await makeContent({ lastUsedAt: OLD });
    const { itemId, gen } = await addItem(lib, "https://example.com/bf");
    await lib.markParsed(itemId, ok(gen, c));
    // Pre-feature state: the item references c, D1 has no ref row and an old last_used_at.
    await DB.exec("DELETE FROM content_refs");
    await DB.prepare("UPDATE content SET last_used_at = ?1").bind(OLD).run();

    expect(await backfillContentRefs(env)).toMatchObject({ state: "not_started" });
    await DB.prepare("INSERT INTO gc_state (k, v) VALUES (?1, 'start')").bind(GC_KEYS.start).run();
    // Paged: one user per run until the user table is exhausted.
    let r = await backfillContentRefs(env, 1);
    for (let i = 0; r.state === "in_progress" && i < 1000; i++) r = await backfillContentRefs(env, 1);
    expect(r.state).toBe("done");
    expect(await refs(c)).toEqual([userId]);
    expect(await backfillContentRefs(env)).toMatchObject({ state: "done", users: 0 });

    const g = await sweepSharedContent(env);
    expect(g.skipped).toBeUndefined();
    expect(await r2Count(c)).toBe(4);
  });

  it("deletes only unreferenced content past the grace period (R2 dir + row)", async () => {
    await backfillDone();
    const { lib } = await freshUser();
    const oldFree = await makeContent({ lastUsedAt: OLD });
    const newFree = await makeContent();
    const oldUsed = await makeContent({ lastUsedAt: OLD });
    const { itemId, gen } = await addItem(lib, "https://example.com/used");
    await lib.markParsed(itemId, ok(gen, oldUsed));
    await DB.prepare("UPDATE content SET last_used_at = ?1 WHERE id = ?2").bind(OLD, oldUsed).run();

    const r = await sweepSharedContent(env);
    expect(r).toMatchObject({ rows: 1, objects: 4, rescued: 0 });
    expect(await row(oldFree)).toBeNull();
    expect(await r2Count(oldFree)).toBe(0);
    expect(await r2Count(newFree)).toBe(4);
    expect(await r2Count(oldUsed)).toBe(4);

    // Once the last item is deleted, the content waits a full grace period from the detach.
    await del(lib, itemId);
    expect(await sweepSharedContent(env)).toMatchObject({ rows: 0 });
    expect(await r2Count(oldUsed)).toBe(4);
    expect(await sweepSharedContent(env, Date.now() + CONTENT_GC_GRACE_MS + DAY)).toMatchObject({ rows: 2 }); // oldUsed + newFree
    expect(await r2Count(oldUsed)).toBe(0);
  });

  it("drops refs of deleted users, bounds work per run and resumes marked rows", async () => {
    await backfillDone();
    const ids = [await makeContent({ lastUsedAt: OLD }), await makeContent({ lastUsedAt: OLD }), await makeContent({ lastUsedAt: OLD })];
    await DB.prepare("INSERT INTO content_refs (content_id, user_id, at) VALUES (?1, 'ghost-user', 1)").bind(ids[0]).run();
    const r1 = await sweepSharedContent(env, Date.now(), { rows: 2 });
    expect(r1).toMatchObject({ deadRefs: 1, rows: 2 });
    // Interrupted run: a marked row is resumed first next time.
    await DB.prepare("UPDATE content SET gc_at = 1 WHERE id IN (SELECT id FROM content)").run();
    const r2 = await sweepSharedContent(env, Date.now(), { rows: 2 });
    expect(r2).toMatchObject({ rows: 1 });
    expect((await DB.prepare("SELECT COUNT(*) AS n FROM content").first<{ n: number }>())!.n).toBe(0);
  });

  it("re-checks refs right before deleting: a marked row that got referenced is kept", async () => {
    await backfillDone();
    const { userId, lib } = await freshUser();
    const c = await makeContent({ lastUsedAt: OLD });
    const { itemId, gen } = await addItem(lib, "https://example.com/late");
    await DB.prepare("UPDATE content SET gc_at = 1 WHERE id = ?1").bind(c).run();
    await lib.markParsed(itemId, ok(gen, c)); // late DO flush after the mark
    const r = await sweepSharedContent(env);
    expect(r).toMatchObject({ rows: 0, rescued: 1 });
    expect(await r2Count(c)).toBe(4);
    expect((await row(c))!.gc_at).toBeNull();
    expect(await refs(c)).toEqual([userId]);
  });

  it("a shared-cache hit touches the row so the GC keeps it", async () => {
    await backfillDone();
    const url = "https://example.com/cached";
    const c = await makeContent({ url });
    // Parsed 2 days ago (still a valid cache entry) but last used long ago and unreferenced.
    await DB.prepare("UPDATE content SET parsed_at = ?1, last_used_at = ?2 WHERE id = ?3").bind(Date.now() - 2 * DAY, OLD, c).run();
    const res = await processJob(env, { userId: "u", itemId: uuidv7(), url, parseGen: 1 }, {
      fetch: async () => {
        throw new Error("no fetch on a cache hit");
      },
      now: () => Date.now(),
      newId: () => uuidv7(),
    });
    expect(res?.contentId).toBe(c);
    expect(await sweepSharedContent(env)).toMatchObject({ rows: 0 });
    expect(await r2Count(c)).toBe(4);
  });
});

describe("orphaned user data sweep fails closed", () => {
  const ghosts = (n: number, tag: string) => Array.from({ length: n }, (_, i) => `${tag}_${i}`);
  const putUserData = async (ids: string[]) => {
    for (const id of ids) await env.CONTENT.put(`private/${id}/c1/a.html`, "x");
  };
  const cleanRoots = async () => {
    for (const r of USER_ROOTS) await deletePrefix(env.CONTENT, r);
  };
  const exists = async (id: string) => (await env.CONTENT.head(`private/${id}/c1/a.html`)) !== null;
  const liveUsers = async (ids: string[]) => {
    for (const id of ids) await addUser(DB, id);
  };

  it("a failing user lookup aborts the sweep and deletes nothing", async () => {
    await cleanRoots();
    const ids = ghosts(3, "lookupfail");
    await putUserData(ids);
    const brokenDb = { prepare: () => ({ bind: () => ({ all: async () => { throw new Error("D1 down"); } }) }) } as unknown as D1Database;
    await expect(sweepOrphanedUserData({ DB: brokenDb, CONTENT: env.CONTENT })).rejects.toThrow("D1 down");
    for (const id of ids) expect(await exists(id)).toBe(true);
  });

  it("a lookup that finds (almost) nobody in a sizeable batch is not trusted: batch skipped, data kept", async () => {
    await cleanRoots();
    const ids = ghosts(12, "emptylookup"); // none in D1, as if the user table could not be read
    await putUserData(ids);
    const r = await sweepOrphanedUserData(env);
    expect(r).toMatchObject({ deleted: [], skippedBatches: 1 });
    for (const id of ids) expect(await exists(id)).toBe(true);
  });

  it("still cleans up a few deleted accounts next to many live ones", async () => {
    await cleanRoots();
    const live = ghosts(12, "fewlive");
    const gone = ghosts(2, "fewgone");
    await liveUsers(live);
    await putUserData([...live, ...gone]);
    const r = await sweepOrphanedUserData(env);
    expect(r.skippedBatches).toBe(0);
    expect(r.deleted.sort()).toEqual(gone.map((id) => `private/${id}/`).sort());
    for (const id of live) expect(await exists(id)).toBe(true);
    for (const id of gone) expect(await exists(id)).toBe(false);
  });

  it("deletes at most ORPHAN_MAX_USERS_PER_RUN users per run; the rest waits for the next run", async () => {
    await cleanRoots();
    const live = ghosts(ORPHAN_MAX_USERS_PER_RUN + 20, "caplive");
    const gone = ghosts(ORPHAN_MAX_USERS_PER_RUN + 5, "capgone");
    await liveUsers(live);
    await putUserData([...live, ...gone]);
    const first = await sweepOrphanedUserData(env);
    expect(first.deleted).toHaveLength(ORPHAN_MAX_USERS_PER_RUN);
    expect(first.capped).toBe(true);
    const second = await sweepOrphanedUserData(env);
    expect(second.deleted).toHaveLength(5);
    expect(second.capped).toBe(false);
    for (const id of live) expect(await exists(id)).toBe(true);
  });
});

describe("backfill never exposes raw user ids", () => {
  it("a blocked user is reported and logged by hash only", async () => {
    await DB.exec("DELETE FROM user");
    const id = "blocked_user_raw_id_0001";
    await addUser(DB, id);
    await DB.prepare("INSERT INTO gc_state (k, v) VALUES (?1, 'start')").bind(GC_KEYS.start).run();
    const logs: string[] = [];
    const spy = vi.spyOn(console, "error").mockImplementation((l: string) => void logs.push(String(l)));
    const failing = { getByName: () => ({ reemitContentRefs: async () => { throw new Error("DO down"); } }) } as unknown as ParserEnv["LIBRARY"];
    const r = await backfillContentRefs({ DB, LIBRARY: failing });
    spy.mockRestore();
    expect(r.blockedAt).toBe(await hashId(id));
    expect(r.blockedAt).not.toContain(id.slice(0, 8));
    expect(logs.join("\n")).not.toContain(id.slice(0, 8));
    expect(logs.join("\n")).toContain(await hashId(id));
  });
});
