// Per-host bot-wall marker: a render that ends in a challenge page blocks renders of that host for 24 h.
import { env as rawEnv } from "cloudflare:workers";
import { siteRuleKey, type ParseJob, type ParseResult } from "@sroka/shared";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import type { ParserEnv } from "../src/env.ts";
import { clearSiteRuleCache } from "../src/site-rules.ts";
import { WALL_MARKER_TTL_MS } from "../src/render.ts";
import { migrateD1 } from "./d1.ts";

const base = rawEnv as unknown as ParserEnv;
const CHALLENGE = `<!doctype html><html><head><title>Just a moment...</title></head><body><script src="/cdn-cgi/challenge-platform/h/b/x.js"></script></body></html>`;
const para = "The quick brown fox jumps over the lazy dog while reading a long and interesting article. ";
const RENDERED = `<!doctype html><html><head><title>Rendered</title></head><body><article><h1>Rendered</h1><p>RENDERED ${para.repeat(12)}</p></article></body></html>`;

const URL1 = "https://www.example.com/post";
const URL2 = "https://example.com/other";
const ITEM = "0192f3c4-2222-7000-8000-0000000000aa";
const job = (over: Partial<ParseJob> = {}): ParseJob => ({ userId: "u1", itemId: ITEM, url: URL1, parseGen: 1, ...over });

let marked: ParseResult[];
let quickAction: ReturnType<typeof vi.fn>;
let renderHtml: string;

function mkEnv(over: Partial<ParserEnv> = {}): ParserEnv {
  return {
    ...base,
    BROWSER_RENDER_ENABLED: "true",
    BROWSER: { quickAction } as never,
    METRICS: { writeDataPoint: () => undefined } as never,
    IMAGES: {} as never,
    LIBRARY: {
      getByName: () => ({
        markParsed: async (_i: string, r: ParseResult) => {
          marked.push(r);
          return { ok: true };
        },
        parseWanted: async () => true,
        reemitContentRefs: async () => ({ refs: 0, pending: 0 }),
      }),
    },
    ...over,
  };
}
const run = (j: ParseJob, env = mkEnv()) =>
  worker.queue({ queue: "sroka-parse", messages: [{ body: j, attempts: 1, ack: vi.fn(), retry: vi.fn() }] } as never, env);
const markers = async () =>
  (await base.DB.prepare("SELECT key, count, expires_at FROM render_budget WHERE key LIKE 'w:%'").all<{ key: string; count: number; expires_at: number }>()).results;
const budgetRows = async () => (await base.DB.prepare("SELECT key FROM render_budget WHERE key NOT LIKE 'w:%'").all()).results;
const lastAttempt = async () =>
  (await base.DB.prepare("SELECT * FROM parse_attempts ORDER BY created_at DESC, id DESC LIMIT 1").first<Record<string, unknown>>())!;

beforeAll(async () => {
  await migrateD1(base.DB);
});
beforeEach(async () => {
  marked = [];
  renderHtml = CHALLENGE;
  quickAction = vi.fn(async (_a: string, o: { url: string }) =>
    Response.json({ success: true, result: renderHtml, meta: { status: 200, title: "x", finalUrl: o.url } }),
  );
  clearSiteRuleCache();
  for (const k of (await base.CONFIG.list()).keys) await base.CONFIG.delete(k.name);
  await base.DB.exec("DELETE FROM content");
  await base.DB.exec("DELETE FROM parse_attempts");
  await base.DB.exec("DELETE FROM render_budget");
  vi.spyOn(globalThis, "fetch").mockImplementation((async () =>
    new Response("denied", { status: 403, headers: { "content-type": "text/html" } })) as never);
});
afterEach(() => vi.restoreAllMocks());

describe("render bot-wall marker", () => {
  it("a render ending in a bot wall writes a 24 h marker for the www-stripped host", async () => {
    const t0 = Date.now();
    await run(job());
    expect(quickAction).toHaveBeenCalledTimes(1);
    const [m] = await markers();
    expect(m).toMatchObject({ key: "w:example.com", count: 1 });
    expect(m!.expires_at).toBeGreaterThanOrEqual(t0 + WALL_MARKER_TTL_MS);
    expect(m!.expires_at).toBeLessThanOrEqual(Date.now() + WALL_MARKER_TTL_MS);
    expect((await lastAttempt()).error_detail).toBe("render_bot_wall");
  });

  it("a second job on the same host skips Browser Run and the budget, ends like before", async () => {
    await run(job());
    const first = marked[0]!;
    const before = await budgetRows();
    await run(job({ url: URL2, itemId: "0192f3c4-2222-7000-8000-0000000000ab" }));
    expect(quickAction).toHaveBeenCalledTimes(1);
    expect(await budgetRows()).toEqual(before);
    const row = await lastAttempt();
    expect(row).toMatchObject({ fallback_outcome: "failed", error_detail: "render_skipped_bot_wall", status: "failed" });
    expect(marked[1]).toMatchObject({ status: first.status, error: first.error });
  });

  it("an expired marker renders again", async () => {
    await base.DB.prepare("INSERT INTO render_budget (key, count, expires_at) VALUES ('w:example.com', 1, ?1)").bind(Date.now() - 1000).run();
    renderHtml = RENDERED;
    await run(job());
    expect(quickAction).toHaveBeenCalledTimes(1);
    expect(marked[0]).toMatchObject({ status: "ok" });
  });

  it("a site rule render:always overrides the marker", async () => {
    await base.CONFIG.put(siteRuleKey("www.example.com"), JSON.stringify({ render: "always" }));
    await base.DB.prepare("INSERT INTO render_budget (key, count, expires_at) VALUES ('w:example.com', 1, ?1)").bind(Date.now() + 3_600_000).run();
    renderHtml = RENDERED;
    await run(job());
    expect(quickAction).toHaveBeenCalledTimes(1);
    expect(marked[0]).toMatchObject({ status: "ok" });
  });

  it("D1 errors on the marker never fail the job: it proceeds as if unmarked", async () => {
    const failing = new Proxy(base.DB, {
      get(t, p) {
        if (p === "prepare") {
          return (sql: string) => {
            if (sql.includes("render_budget") && (sql.includes("expires_at >") || sql.includes("count = 1"))) throw new Error("d1 down");
            return t.prepare(sql);
          };
        }
        const v = Reflect.get(t, p) as unknown;
        return typeof v === "function" ? (v as (...a: unknown[]) => unknown).bind(t) : v;
      },
    });
    await run(job(), mkEnv({ DB: failing as never }));
    expect(quickAction).toHaveBeenCalledTimes(1);
    expect(marked).toHaveLength(1);
    expect(await markers()).toEqual([]);
  });

  it("a marked host still renders when the trigger is not wall-like (short page)", async () => {
    await base.DB.prepare("INSERT INTO render_budget (key, count, expires_at) VALUES ('w:example.com', 1, ?1)").bind(Date.now() + 3_600_000).run();
    vi.spyOn(globalThis, "fetch").mockImplementation((async () =>
      new Response("<html><body><article><p>tiny</p></article></body></html>", { status: 200, headers: { "content-type": "text/html" } })) as never);
    renderHtml = RENDERED;
    await run(job());
    expect(quickAction).toHaveBeenCalledTimes(1);
    expect(marked[0]).toMatchObject({ status: "ok" });
  });

  it("a marked host is skipped for a 403 trigger", async () => {
    await base.DB.prepare("INSERT INTO render_budget (key, count, expires_at) VALUES ('w:example.com', 1, ?1)").bind(Date.now() + 3_600_000).run();
    await run(job());
    expect(quickAction).not.toHaveBeenCalled();
    expect((await lastAttempt()).error_detail).toBe("render_skipped_bot_wall");
  });

  it("no marker on render_extract_failed (render ok, no challenge, nothing extracted)", async () => {
    renderHtml = "<html><body></body></html>";
    await run(job());
    expect(quickAction).toHaveBeenCalledTimes(1);
    expect((await lastAttempt()).error_detail).toBe("render_extract_failed");
    expect(await markers()).toEqual([]);
  });

  it("no marker when the render itself fails (r.ok === false)", async () => {
    quickAction.mockImplementation(async () => Response.json({ success: false, errors: [{ message: "boom" }] }, { status: 500 }));
    await run(job());
    expect(quickAction).toHaveBeenCalledTimes(1);
    expect((await lastAttempt()).fallback_outcome).toBe("failed");
    expect((await lastAttempt()).error_detail).not.toBe("render_bot_wall");
    expect(await markers()).toEqual([]);
  });
});
