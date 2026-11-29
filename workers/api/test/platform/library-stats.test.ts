import { runInDurableObject } from "cloudflare:test";
import { uuidv7 } from "@sroka/shared";
import { describe, expect, it } from "vitest";
import type { Env } from "../../src/env.ts";
import { LIBRARY_STATS_INTERVAL_MS, type LibraryDO } from "../../src/library-do.ts";
import { MAX_SAVE_POINTS } from "../../src/routes/sync.ts";
import { T0, add, delItem, freshLibrary, setFav, setStatus } from "../do/helpers.ts";
import { makeApp } from "../routes-library/app.ts";
import { call, migrate, signIn, testEnv } from "./helpers.ts";

type Lib = ReturnType<typeof freshLibrary>["lib"];
type StatsRow = { items: number; unread: number; archived: number; favorites: number; articles: number; pdfs: number; updated_at: number };

const setMeta = (lib: Lib, k: string, v: number) =>
  runInDurableObject(lib, (_i: LibraryDO, state) => {
    state.storage.sql.exec("INSERT INTO meta (k, v) VALUES (?, ?) ON CONFLICT(k) DO UPDATE SET v = excluded.v", k, v);
  });
/** Runs the alarm with maintenance due. */
async function maintain(lib: Lib): Promise<void> {
  await setMeta(lib, "maint_due_at", 0);
  await runInDurableObject(lib, (inst: LibraryDO) => inst.alarm());
}
const statsRow = (userId: string) =>
  testEnv.DB.prepare("SELECT items, unread, archived, favorites, articles, pdfs, updated_at FROM library_stats WHERE user_id = ?")
    .bind(userId)
    .first<StatsRow>();
async function insertUser(userId: string): Promise<void> {
  const now = Date.now();
  await testEnv.DB.prepare('INSERT INTO "user" (id, name, email, email_verified, created_at, updated_at) VALUES (?1, ?1, ?2, 1, ?3, ?3)')
    .bind(userId, `${userId}@example.com`, now)
    .run();
}

describe("D1 library_stats (alarm maintenance)", () => {
  it("upserts live-item counts, at most once per 6 h, and skips the write when nothing changed", async () => {
    await migrate();
    const { userId, lib } = freshLibrary("stats");
    await insertUser(userId);
    const [a, b, c] = [uuidv7(), uuidv7(), uuidv7()];
    await lib.applyOps("d", [
      add(a, "https://stats-a.example/", T0),
      add(b, "https://stats-b.example/", T0 + 1),
      add(c, "https://stats-c.example/", T0 + 2),
      setStatus(b, "archived", T0 + 3),
      setFav(a, true, T0 + 4),
      delItem(c, T0 + 5),
    ]);
    await maintain(lib);
    const first = await statsRow(userId);
    expect(first).toMatchObject({ items: 2, unread: 1, archived: 1, favorites: 1, articles: 2, pdfs: 0 });

    // Within 6 h: no flush even though the counts changed.
    await lib.applyOps("d", [add(uuidv7(), "https://stats-d.example/", T0 + 6)]);
    await maintain(lib);
    expect((await statsRow(userId))?.items).toBe(2);

    // 6 h later: flushed.
    await setMeta(lib, "stats_flushed_at", Date.now() - LIBRARY_STATS_INTERVAL_MS - 1);
    await maintain(lib);
    const second = await statsRow(userId);
    expect(second).toMatchObject({ items: 3, unread: 2 });

    // Unchanged counts: no D1 write (updated_at stays), but the 6 h window restarts.
    await testEnv.DB.prepare("UPDATE library_stats SET updated_at = 1 WHERE user_id = ?").bind(userId).run();
    await setMeta(lib, "stats_flushed_at", 0);
    await maintain(lib);
    expect((await statsRow(userId))?.updated_at).toBe(1);
  });

  it("writes no row for a user id that is not in D1 (e.g. a flush racing account deletion)", async () => {
    await migrate();
    const { userId, lib } = freshLibrary("stats_nouser");
    await lib.applyOps("d", [add(uuidv7(), "https://stats-nouser.example/", T0)]);
    await maintain(lib);
    expect(await statsRow(userId)).toBeNull();

    // The skipped write is not remembered: once the user exists, the same (unchanged) counts are written.
    await insertUser(userId);
    await setMeta(lib, "stats_flushed_at", 0);
    await maintain(lib);
    expect((await statsRow(userId))?.items).toBe(1);
  });

  it("a D1 failure is logged and never fails the alarm; the next maintenance retries", async () => {
    await migrate();
    const { userId, lib } = freshLibrary("stats_fail");
    await insertUser(userId);
    await lib.applyOps("d", [add(uuidv7(), "https://stats-fail.example/", T0)]);
    const realDb = testEnv.DB;
    await runInDurableObject(lib, (inst: LibraryDO) => {
      const e = (inst as unknown as { env: Env }).env;
      (inst as unknown as { env: Env }).env = {
        ...e,
        DB: {
          ...realDb,
          prepare: (sql: string) => {
            if (sql.includes("library_stats")) throw new Error("D1 down");
            return realDb.prepare(sql);
          },
        } as unknown as D1Database,
      };
    });
    await maintain(lib); // must not throw
    expect(await statsRow(userId)).toBeNull();
    await runInDurableObject(lib, (inst: LibraryDO) => {
      (inst as unknown as { env: Env }).env = { ...(inst as unknown as { env: Env }).env, DB: realDb };
    });
    await maintain(lib); // not marked flushed by the failure → retried
    expect((await statsRow(userId))?.items).toBe(1);
  });

  it("account deletion removes the row", async () => {
    const { token } = await signIn("stats-gone@example.com");
    const u = await testEnv.DB.prepare("SELECT id FROM user WHERE email = ?").bind("stats-gone@example.com").first<{ id: string }>();
    await testEnv.DB.prepare("INSERT INTO library_stats (user_id, items, updated_at) VALUES (?, 5, 1)").bind(u!.id).run();
    const res = await call("/v1/account", {
      method: "DELETE",
      headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ confirm: "DELETE" }),
    });
    expect(res.status).toBe(200);
    expect(await statsRow(u!.id)).toBeNull();
  });
});

describe("Analytics Engine save events from POST /v1/sync/push", () => {
  function recorder() {
    const points: { blobs: string[] }[] = [];
    const METRICS = { writeDataPoint: (p: { blobs: string[] }) => points.push(p) } as unknown as Env["METRICS"];
    return { points, METRICS, saves: () => points.filter((p) => p.blobs[0] === "save").map((p) => p.blobs.slice(1)) };
  }
  const push = (ops: unknown[]) => ({ deviceId: "dev1", ops });

  it("one save per applied item.add; replays, rejects and other ops don't count; source from the client", async () => {
    const m = recorder();
    const { call: req } = makeApp({ METRICS: m.METRICS });
    const id = uuidv7();
    const body = push([
      add(id, "https://sync-save-a.example/", T0),
      add(uuidv7(), "https://sync-save-b.example/", T0 + 1),
      add(uuidv7(), "not a url", T0 + 2), // rejected
      setFav(id, true, T0 + 3), // not a save
    ]);
    const res = await req("POST", "/v1/sync/push", body, { "user-agent": "Sroka-Android/1.6.0" });
    expect(res.status).toBe(200);
    expect(res.json.rejected).toHaveLength(1);
    expect(res.json).not.toHaveProperty("addsApplied");
    expect(m.saves()).toEqual([
      ["android", "ok"],
      ["android", "ok"],
    ]);

    // Retried push (same opIds): no new save events.
    await req("POST", "/v1/sync/push", body, { "user-agent": "Sroka-Android/1.6.0" });
    expect(m.saves()).toHaveLength(2);

    await req("POST", "/v1/sync/push", push([add(uuidv7(), "https://sync-save-c.example/", T0)]), { "user-agent": "Sroka-iOS/1.0" });
    await req("POST", "/v1/sync/push", push([add(uuidv7(), "https://sync-save-d.example/", T0)]));
    expect(m.saves().slice(2)).toEqual([
      ["ios", "ok"],
      ["sync", "ok"],
    ]);
  });

  it("caps the save points of one push", async () => {
    const m = recorder();
    const { call: req } = makeApp({ METRICS: m.METRICS });
    const ops = Array.from({ length: MAX_SAVE_POINTS + 5 }, (_, i) => add(uuidv7(), `https://sync-cap-${i}.example/`, T0 + i));
    const res = await req("POST", "/v1/sync/push", push(ops));
    expect(res.json.applied).toHaveLength(MAX_SAVE_POINTS + 5);
    expect(m.saves()).toHaveLength(MAX_SAVE_POINTS);
  });
});
