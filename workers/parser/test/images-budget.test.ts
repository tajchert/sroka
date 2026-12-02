// Images spend guard (decisions D20): pass-through via the free .info(), per-user/global caps, kill switch.
import { env as rawEnv } from "cloudflare:workers";
import { processImages } from "@sroka/extractor";
import { afterEach, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ParserEnv } from "../src/env.ts";
import {
  budgetedTransform,
  clearImagesOffCache,
  IMAGES_OFF_KEY,
  ImagesSkipped,
  monthWindow,
  newImageStats,
} from "../src/images-budget.ts";
import { migrateD1 } from "./d1.ts";

const base = rawEnv as unknown as ParserEnv;

let infoResult: { format: string; width: number; height: number; fileSize: number } | Error;
let transforms: number[];

const fakeImages = {
  info: async () => {
    if (infoResult instanceof Error) throw infoResult;
    return infoResult;
  },
  input: () => ({
    transform: ({ width }: { width: number }) => ({
      output: async () => {
        transforms.push(width);
        const bytes = new Uint8Array([9, 9, width & 255, width >> 8]);
        return { image: () => new Blob([bytes]).stream(), contentType: () => "image/webp" };
      },
    }),
  }),
};

const mkEnv = (over: Partial<ParserEnv> = {}): ParserEnv => ({ ...base, IMAGES: fakeImages as never, ...over });
const bytes = (n: number) => new Uint8Array(n).fill(7);
// Each test uses its own month so the global counters never collide.
let month = 0;
const nextNow = () => Date.UTC(2030, month++, 15, 12);

async function expectSkipped(p: Promise<unknown>, reason: string) {
  const e = await p.then(
    () => null,
    (x: unknown) => x,
  );
  expect(e).toBeInstanceOf(ImagesSkipped);
  expect((e as ImagesSkipped).reason).toBe(reason);
}

beforeAll(async () => {
  await migrateD1(base.DB);
});
beforeEach(() => {
  infoResult = { format: "image/jpeg", width: 3000, height: 2000, fileSize: 1 };
  transforms = [];
  clearImagesOffCache();
});
afterEach(async () => {
  await base.CONFIG.delete(IMAGES_OFF_KEY);
  clearImagesOffCache();
});

describe("budgetedTransform", () => {
  it("stores a small image that needs no resize as-is, without a transform or a budget unit", async () => {
    const now = nextNow();
    infoResult = { format: "image/jpeg", width: 1200, height: 800, fileSize: 1 };
    const stats = newImageStats();
    const t = budgetedTransform(mkEnv(), { userHash: "u-pass", now, itemId: "i" }, stats);
    const src = bytes(1000);
    const out = await t(src, "image/jpeg", { width: 1600 });
    expect(out.bytes).toBe(src);
    expect(out.contentType).toBe("image/jpeg");
    expect(transforms).toEqual([]);
    expect(stats).toMatchObject({ transforms: 0, passthrough: 1, skipped: 0 });
    const row = await base.DB.prepare("SELECT count FROM render_budget WHERE key = ?1").bind(`img:g:${monthWindow(now).id}`).first();
    expect(row).toBeNull();
  });

  it("transforms wide, large or non-web images, and only passes a small WebP through as a thumbnail", async () => {
    const t = budgetedTransform(mkEnv(), { userHash: "u-mix", now: nextNow(), itemId: "i" }, newImageStats());
    await t(bytes(10), "image/jpeg", { width: 1600 }); // 3000 px wide
    infoResult = { format: "image/jpeg", width: 1000, height: 500, fileSize: 1 };
    await t(bytes(500 * 1024), "image/jpeg", { width: 1600 }); // over 400 KB
    infoResult = { format: "image/avif", width: 1000, height: 500, fileSize: 1 };
    await t(bytes(10), "image/avif", { width: 1600 }); // not a pass-through format
    infoResult = { format: "image/jpeg", width: 300, height: 200, fileSize: 1 };
    await t(bytes(10), "image/jpeg", { width: 400 }); // thumbnail must be webp (stored as thumb.webp)
    infoResult = { format: "image/webp", width: 300, height: 200, fileSize: 1 };
    const thumb = await t(bytes(10), "image/webp", { width: 400 });
    expect(thumb.contentType).toBe("image/webp");
    expect(transforms).toEqual([1600, 1600, 1600, 400]);
  });

  it("transforms when .info() fails", async () => {
    infoResult = new Error("9412: not an image");
    const t = budgetedTransform(mkEnv(), { userHash: "u-info", now: nextNow(), itemId: "i" }, newImageStats());
    await t(bytes(10), "image/png", { width: 1600 });
    expect(transforms).toEqual([1600]);
  });

  it("stops at the global monthly cap, then skips the job's remaining images without asking D1", async () => {
    const now = nextNow();
    const env = mkEnv({ IMAGES_MONTHLY_GLOBAL: "2" });
    const stats = newImageStats();
    const t = budgetedTransform(env, { userHash: "u-global", now, itemId: "i" }, stats);
    await t(bytes(10), "image/jpeg", { width: 1600 });
    await t(bytes(10), "image/jpeg", { width: 1600 });
    await expectSkipped(t(bytes(10), "image/jpeg", { width: 1600 }), "budget");
    await expectSkipped(t(bytes(10), "image/jpeg", { width: 1600 }), "budget");
    expect(transforms).toHaveLength(2);
    expect(stats).toMatchObject({ transforms: 2, skipped: 2, skipReason: "budget" });
    // The user unit taken before the global check failed was given back.
    const user = await base.DB.prepare("SELECT count FROM render_budget WHERE key LIKE 'img:u:u-global:%'").first<{ count: number }>();
    expect(user!.count).toBe(2);
    // Another user is capped by the same global window.
    const t2 = budgetedTransform(env, { userHash: "u-global-2", now, itemId: "j" }, newImageStats());
    await expectSkipped(t2(bytes(10), "image/jpeg", { width: 1600 }), "budget");
  });

  it("stops at the per-user daily cap without blocking other users", async () => {
    const now = nextNow();
    const env = mkEnv({ IMAGES_DAILY_PER_USER: "1" });
    const t = budgetedTransform(env, { userHash: "u-daily", now, itemId: "i" }, newImageStats());
    await t(bytes(10), "image/jpeg", { width: 1600 });
    await expectSkipped(t(bytes(10), "image/jpeg", { width: 1600 }), "budget");
    const other = budgetedTransform(env, { userHash: "u-daily-2", now, itemId: "j" }, newImageStats());
    await other(bytes(10), "image/jpeg", { width: 1600 });
    expect(transforms).toEqual([1600, 1600]);
  });

  it("fails closed when D1 fails, for that image only", async () => {
    let d1Down = true;
    const db = base.DB;
    const env = mkEnv({ DB: { prepare: (q: string) => { if (d1Down) throw new Error("d1 down"); return db.prepare(q); } } as never });
    const stats = newImageStats();
    const t = budgetedTransform(env, { userHash: "u-d1", now: nextNow(), itemId: "i" }, stats);
    await expectSkipped(t(bytes(10), "image/jpeg", { width: 1600 }), "budget_error");
    expect(transforms).toEqual([]);
    d1Down = false;
    await t(bytes(10), "image/jpeg", { width: 1600 });
    expect(transforms).toEqual([1600]);
  });

  it("reads an empty cap var as the default, not 0", async () => {
    const t = budgetedTransform(mkEnv({ IMAGES_MONTHLY_GLOBAL: "", IMAGES_DAILY_PER_USER: " " }), { userHash: "u-empty", now: nextNow(), itemId: "i" }, newImageStats());
    await t(bytes(10), "image/jpeg", { width: 1600 });
    expect(transforms).toEqual([1600]);
  });

  it("never transforms while the KV kill switch is set, but still passes small images through", async () => {
    await base.CONFIG.put(IMAGES_OFF_KEY, "1");
    const stats = newImageStats();
    const t = budgetedTransform(mkEnv(), { userHash: "u-off", now: nextNow(), itemId: "i" }, stats);
    await expectSkipped(t(bytes(10), "image/jpeg", { width: 1600 }), "off");
    infoResult = { format: "image/png", width: 800, height: 600, fileSize: 1 };
    const out = await t(bytes(10), "image/png", { width: 1600 });
    expect(out.contentType).toBe("image/png");
    expect(transforms).toEqual([]);
    expect(stats).toMatchObject({ passthrough: 1, skipped: 1, skipReason: "off" });
  });
});

describe("monthWindow", () => {
  it("names the UTC month and ends at the next one", () => {
    expect(monthWindow(Date.UTC(2026, 11, 31, 23, 59))).toEqual({ id: "2026-12", expiresAt: Date.UTC(2027, 0, 1) });
    expect(monthWindow(Date.UTC(2026, 0, 1))).toEqual({ id: "2026-01", expiresAt: Date.UTC(2026, 1, 1) });
  });
});

describe("processImages with the guard", () => {
  it("keeps a passed-through image's real extension, and the original when the budget is spent", async () => {
    infoResult = { format: "image/jpeg", width: 800, height: 600, fileSize: 1 };
    const jpeg = () => new Response(new Uint8Array([1, 2, 3]), { headers: { "content-type": "image/jpeg" } });
    const png = () => new Response(new Uint8Array([4, 5, 6]), { headers: { "content-type": "image/png" } });
    const routes: Record<string, () => Response> = { "https://a.com/small.jpg": jpeg, "https://a.com/big.png": png };
    const f = (async (u: string) => (routes[u] ?? (() => new Response("nf", { status: 404 })))()) as typeof fetch;
    const env = mkEnv({ IMAGES_MONTHLY_GLOBAL: "0" });
    const t = budgetedTransform(env, { userHash: "u-proc", now: nextNow(), itemId: "i" }, newImageStats());
    let first = true;
    const tr: typeof t = async (b, ct, o) => {
      if (!first) infoResult = { format: "image/png", width: 3000, height: 2000, fileSize: 1 };
      first = false;
      return t(b, ct, o);
    };
    const r = await processImages({ urls: ["https://a.com/small.jpg", "https://a.com/big.png"], leadCandidates: [], transform: tr, fetchOptions: { fetch: f }, concurrency: 1 });
    expect(r.byUrl.get("https://a.com/small.jpg")!.path).toMatch(/^img\/[0-9a-f]{64}\.jpg$/);
    expect(r.byUrl.get("https://a.com/small.jpg")!.contentType).toBe("image/jpeg");
    // Over budget: the original is kept by the existing fallback (raster ≤ 2 MB).
    expect(r.byUrl.get("https://a.com/big.png")!.path).toMatch(/\.png$/);
    expect(transforms).toEqual([]);
  });
});
