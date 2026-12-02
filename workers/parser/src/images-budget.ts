/**
 * Spend guard for the Cloudflare Images binding (decisions D20). Images bills every transform beyond 5,000 a month,
 * so the parser:
 * 1. stores an image as-is when it needs no resize (`.info()` is free): already ≤ the target width, a web format
 *    and small enough;
 * 2. counts every other transform against a per-user daily and a global monthly cap in D1 `render_budget`
 *    (fail closed: a D1 error means no transform);
 * 3. never transforms while the KV kill switch `images:off` is set (60 s isolate cache).
 * A skipped transform throws, so `processImages` falls back to the original (raster, ≤ 2 MB) or drops the image.
 */
import type { ImageTransform } from "@sroka/extractor";
import { log } from "@sroka/shared";
import { DAY, intVar, takeBoth } from "./budget.ts";
import type { ParserEnv } from "./env.ts";

/** KV `CONFIG` key: any value turns all Images transforms off. */
export const IMAGES_OFF_KEY = "images:off";
export const IMAGES_OFF_CACHE_TTL_MS = 60_000;
export const DEFAULT_IMAGES_DAILY_PER_USER = 300;
/** Under the 5,000 free transforms a month (the cap counts every call; Cloudflare bills unique ones). */
export const DEFAULT_IMAGES_MONTHLY_GLOBAL = 4000;

/** Formats stored without a transform when they need no resize. */
const PASSTHROUGH_FORMATS = new Set(["image/jpeg", "image/png", "image/webp", "image/gif"]);
/** Largest article image stored as-is (no resize needed). */
export const PASSTHROUGH_MAX_BYTES = 400 * 1024;
/** Thumbnails are stored as `thumb.webp`: only a small WebP is stored as-is. */
export const THUMB_WIDTH = 400;
export const THUMB_PASSTHROUGH_MAX_BYTES = 100 * 1024;

export type SkipReason = "off" | "budget" | "budget_error";

/** Thrown by the transform when it was skipped (not an Images failure). */
export class ImagesSkipped extends Error {
  constructor(readonly reason: SkipReason) {
    super(`images transform skipped: ${reason}`);
  }
}

export interface ImageStats {
  transforms: number;
  passthrough: number;
  skipped: number;
  skipReason: SkipReason | null;
}

export const newImageStats = (): ImageStats => ({ transforms: 0, passthrough: 0, skipped: 0, skipReason: null });

let offCache: { off: boolean; at: number } | null = null;

/** Tests: forget the cached kill-switch value. */
export function clearImagesOffCache(): void {
  offCache = null;
}

/** True while `images:off` is set. KV errors read as "on" (not cached; the D1 caps still apply). */
export async function imagesOff(kv: KVNamespace | undefined, now: number): Promise<boolean> {
  if (!kv) return false;
  if (offCache && now - offCache.at < IMAGES_OFF_CACHE_TTL_MS) return offCache.off;
  try {
    const off = (await kv.get(IMAGES_OFF_KEY)) !== null;
    offCache = { off, at: now };
    return off;
  } catch (e) {
    log.warnException("images kill switch read failed", e, { event: "images_off_read_failed" });
    return false;
  }
}

/** Global window: the UTC calendar month (Cloudflare's billing month). */
export function monthWindow(now: number): { id: string; expiresAt: number } {
  const d = new Date(now);
  const y = d.getUTCFullYear();
  const m = d.getUTCMonth();
  return { id: `${y}-${String(m + 1).padStart(2, "0")}`, expiresAt: Date.UTC(y, m + 1, 1) };
}

/** Takes one transform from the per-user daily and the global monthly cap. D1 errors propagate. */
export async function takeImagesBudget(env: ParserEnv, userHash: string, now: number): Promise<boolean> {
  const day = Math.floor(now / DAY);
  const month = monthWindow(now);
  return takeBoth(
    env.DB,
    { key: `img:u:${userHash}:${day}`, max: intVar(env.IMAGES_DAILY_PER_USER, DEFAULT_IMAGES_DAILY_PER_USER), expiresAt: (day + 1) * DAY },
    { key: `img:g:${month.id}`, max: intVar(env.IMAGES_MONTHLY_GLOBAL, DEFAULT_IMAGES_MONTHLY_GLOBAL), expiresAt: month.expiresAt },
  );
}

const streamOf = (bytes: Uint8Array) =>
  // Stream the bytes as-is (no Blob copy of a possibly 10 MB download).
  new ReadableStream<Uint8Array>({
    start(c) {
      c.enqueue(bytes);
      c.close();
    },
  });

/** `.info()` (free); null when it fails or the binding has none. */
async function info(env: ParserEnv, bytes: Uint8Array): Promise<{ format: string; width: number } | null> {
  try {
    const r = await env.IMAGES.info(streamOf(bytes));
    return "width" in r ? { format: r.format.toLowerCase(), width: r.width } : null;
  } catch {
    return null;
  }
}

function canPassThrough(i: { format: string; width: number }, size: number, width: number): boolean {
  if (!PASSTHROUGH_FORMATS.has(i.format) || i.width <= 0 || i.width > width) return false;
  if (width <= THUMB_WIDTH) return i.format === "image/webp" && size <= THUMB_PASSTHROUGH_MAX_BYTES;
  return size <= PASSTHROUGH_MAX_BYTES;
}

/** The raw Images call: WebP q80, `scale-down` to `width`. */
async function transformImage(env: ParserEnv, bytes: Uint8Array, width: number): Promise<{ bytes: Uint8Array; contentType: string }> {
  const out = await env.IMAGES.input(streamOf(bytes))
    .transform({ width, fit: "scale-down" })
    .output({ format: "image/webp", quality: 80 });
  const buf = await new Response(out.image()).arrayBuffer();
  return { bytes: new Uint8Array(buf), contentType: out.contentType() };
}

/**
 * The parser's `ImageTransform` for one job: pass-through, kill switch, budget, then Images. Once a job hits the
 * switch or a cap, its remaining images are skipped without asking again; a D1 error skips only that image.
 * The kill switch is read on the wall clock (a long job still sees it within 60 s); the cap windows use the job's time.
 */
export function budgetedTransform(env: ParserEnv, ctx: { userHash: string; now: number; itemId: string }, stats: ImageStats): ImageTransform {
  let sticky: SkipReason | null = null;
  const skip = (reason: SkipReason): never => {
    if (reason !== "budget_error") sticky = reason;
    if (stats.skipReason === null) {
      stats.skipReason = reason;
      log.warn("images transform skipped", { event: "images_skipped", reason, itemId: ctx.itemId });
    }
    stats.skipped++;
    throw new ImagesSkipped(reason);
  };
  return async (bytes, _type, { width }) => {
    const i = await info(env, bytes);
    if (i && canPassThrough(i, bytes.byteLength, width)) {
      stats.passthrough++;
      return { bytes, contentType: i.format };
    }
    if (sticky) return skip(sticky);
    if (await imagesOff(env.CONFIG, Date.now())) return skip("off");
    let ok: boolean;
    try {
      ok = await takeImagesBudget(env, ctx.userHash, ctx.now);
    } catch (e) {
      log.warnException("images budget check failed", e, { event: "images_budget_failed" });
      return skip("budget_error");
    }
    if (!ok) return skip("budget");
    stats.transforms++;
    return transformImage(env, bytes, width);
  };
}
