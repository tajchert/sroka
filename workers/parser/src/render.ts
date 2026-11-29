/**
 * Browser Run fallback (decisions D10): daily render budgets in D1 `render_budget` and the
 * `env.BROWSER.quickAction("content")` call. The binding returns a Response: 200 →
 * `{ success: true, result: "<html>", meta: { status, title, finalUrl?, headers? } }`, errors →
 * `{ success: false, errors: [{ message, code? }] }` with 4xx/5xx (workers-types `BrowserRun`).
 */
import { assertFetchable, BROWSER_UA } from "@sroka/extractor";
import { log } from "@sroka/shared";
import type { ParserEnv } from "./env.ts";

export const RENDER_TIMEOUT_MS = 30_000;
/** Cap on the Browser Run JSON response (the HTML is a JSON string inside it). Plain fetches cap at 5 MB (D6). */
export const MAX_RENDER_BYTES = 8 * 1024 * 1024;

/** Reads a response body as text, stopping at `max` bytes. null = over the cap (the rest is cancelled). */
async function readTextCapped(res: Response, max: number): Promise<string | null> {
  const declared = Number(res.headers.get("content-length"));
  if (Number.isFinite(declared) && declared > max) {
    await res.body?.cancel().catch(() => undefined);
    return null;
  }
  if (!res.body) return "";
  const reader = res.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel().catch(() => undefined);
      return null;
    }
    chunks.push(value);
  }
  const all = new Uint8Array(total);
  let at = 0;
  for (const c of chunks) {
    all.set(c, at);
    at += c.byteLength;
  }
  return new TextDecoder().decode(all);
}
const DAY = 24 * 60 * 60 * 1000;

function intVar(v: string | undefined, dflt: number): number {
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
}

export function renderEnabled(env: ParserEnv): boolean {
  return env.BROWSER_RENDER_ENABLED === "true" && !!env.BROWSER;
}

/** Atomically takes one unit of a fixed-window counter if it is below `max`; false when exhausted. */
async function take(db: D1Database, key: string, max: number, expiresAt: number): Promise<boolean> {
  const row = await db
    .prepare(
      `INSERT INTO render_budget (key, count, expires_at) VALUES (?1, 1, ?3)
       ON CONFLICT(key) DO UPDATE SET count = count + 1 WHERE count < ?2 RETURNING count`,
    )
    .bind(key, max, expiresAt)
    .first<{ count: number }>();
  return !!row && row.count <= max;
}

/**
 * Takes one render from the per-user and the global daily budget (UTC day). False when either is exhausted or
 * D1 fails (fail closed: renders cost money). A user unit taken before the global check failed is given back.
 */
export async function takeRenderBudget(env: ParserEnv, userHash: string, now: number): Promise<boolean> {
  const day = Math.floor(now / DAY);
  const expiresAt = (day + 1) * DAY;
  const perUser = intVar(env.BROWSER_RENDER_DAILY_PER_USER, 30);
  const global = intVar(env.BROWSER_RENDER_DAILY_GLOBAL, 500);
  const userKey = `u:${userHash}:${day}`;
  try {
    if (!(await take(env.DB, userKey, perUser, expiresAt))) return false;
    if (await take(env.DB, `g:${day}`, global, expiresAt)) return true;
    await env.DB.prepare("UPDATE render_budget SET count = count - 1 WHERE key = ?1 AND count > 0").bind(userKey).run();
    return false;
  } catch (e) {
    log.warnException("render budget check failed", e, { event: "render_budget_failed" });
    return false;
  }
}

/** How long a host that bot-walled a render is not rendered again (decisions D10). */
export const WALL_MARKER_TTL_MS = DAY;

/** True when `w:{host}` is a live marker. D1 errors are logged and read as "no marker". */
export async function hasWallMarker(env: ParserEnv, host: string, now: number): Promise<boolean> {
  if (!host) return false;
  try {
    const row = await env.DB.prepare("SELECT 1 AS hit FROM render_budget WHERE key = ?1 AND expires_at > ?2")
      .bind(`w:${host}`, now)
      .first<{ hit: number }>();
    return !!row;
  } catch (e) {
    log.warnException("render wall marker read failed", e, { event: "render_wall_marker_failed", op: "read" });
    return false;
  }
}

/** Marks `host` as bot-walled for 24 h. Never throws. */
export async function setWallMarker(env: ParserEnv, host: string, now: number): Promise<void> {
  if (!host) return;
  try {
    await env.DB.prepare(
      `INSERT INTO render_budget (key, count, expires_at) VALUES (?1, 1, ?2)
       ON CONFLICT(key) DO UPDATE SET count = 1, expires_at = ?2`,
    )
      .bind(`w:${host}`, now + WALL_MARKER_TTL_MS)
      .run();
  } catch (e) {
    log.warnException("render wall marker write failed", e, { event: "render_wall_marker_failed", op: "write" });
  }
}

export interface RenderOptions {
  waitForSelector?: string;
  /** Rule `userAgent: "browser"` → explicit realistic UA (Browser Run's default is already a Chrome UA). */
  browserUa?: boolean;
  ownHosts: readonly string[];
}

export type RenderOutcome =
  | { ok: true; html: string; finalUrl: string; httpStatus: number | null; ms: number }
  | { ok: false; error: string; httpStatus: number | null; ms: number };

/** Renders `url` with Browser Run (30 s cap). Never throws. */
export async function renderPage(env: ParserEnv, url: string, o: RenderOptions): Promise<RenderOutcome> {
  const t0 = Date.now();
  const ms = () => Date.now() - t0;
  if (!env.BROWSER) return { ok: false, error: "render_unavailable", httpStatus: null, ms: 0 };
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const call = env.BROWSER.quickAction("content", {
      url,
      rejectResourceTypes: ["image", "media", "font"],
      gotoOptions: { waitUntil: "networkidle2", timeout: RENDER_TIMEOUT_MS - 5_000 },
      ...(o.waitForSelector ? { waitForSelector: { selector: o.waitForSelector, timeout: 10_000 } } : {}),
      ...(o.browserUa ? { userAgent: BROWSER_UA } : {}),
      bestAttempt: true,
    });
    const timeout = new Promise<never>((_, rej) => {
      timer = setTimeout(() => rej(new Error("render_timeout")), RENDER_TIMEOUT_MS);
    });
    const res = await Promise.race([call, timeout]);
    const raw = await Promise.race([readTextCapped(res, MAX_RENDER_BYTES), timeout]);
    if (raw === null) {
      log.warn("browser render failed", { event: "render_failed", status: res.status, message: "render_too_large" });
      return { ok: false, error: "render_too_large", httpStatus: null, ms: ms() };
    }
    let body: { success?: boolean; result?: unknown; meta?: { status?: number; finalUrl?: string }; errors?: { message?: string }[] } | null;
    try {
      body = JSON.parse(raw);
    } catch {
      body = null;
    }
    const httpStatus = typeof body?.meta?.status === "number" ? body.meta.status : null;
    if (!res.ok || !body?.success || typeof body.result !== "string") {
      log.warn("browser render failed", { event: "render_failed", status: res.status, message: body?.errors?.[0]?.message?.slice(0, 200) });
      return { ok: false, error: `render_http_${res.status}`, httpStatus, ms: ms() };
    }
    // The browser followed redirects itself: only use its final URL as the base if we'd have fetched it too.
    let finalUrl = url;
    if (body.meta?.finalUrl) {
      try {
        finalUrl = assertFetchable(body.meta.finalUrl, o.ownHosts).href;
      } catch {
        return { ok: false, error: "blocked_url", httpStatus, ms: ms() };
      }
    }
    return { ok: true, html: body.result, finalUrl, httpStatus, ms: ms() };
  } catch (e) {
    const timedOut = e instanceof Error && e.message === "render_timeout";
    log.warnException("browser render failed", e, { event: "render_failed" });
    return { ok: false, error: timedOut ? "render_timeout" : "render_error", httpStatus: null, ms: ms() };
  } finally {
    clearTimeout(timer);
  }
}
