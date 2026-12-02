/**
 * Fixed-window spend counters in D1 `render_budget(key, count, expires_at)`, shared by the Browser Run render caps
 * (render.ts) and the Images transform caps (images-budget.ts). Expired rows are purged by the weekly GC.
 */

export const DAY = 24 * 60 * 60 * 1000;

/** A non-negative integer env var, else `dflt` (an empty value too: `Number("")` would read as a cap of 0). */
export function intVar(v: string | undefined, dflt: number): number {
  if (v === undefined || v.trim() === "") return dflt;
  const n = Number(v);
  return Number.isFinite(n) && n >= 0 ? Math.floor(n) : dflt;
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

export interface Window {
  key: string;
  max: number;
  expiresAt: number;
}

/**
 * Takes one unit from the user window, then from the global one. False when either is exhausted; a user unit taken
 * before the global check failed is given back. D1 errors propagate (callers fail closed).
 */
export async function takeBoth(db: D1Database, user: Window, global: Window): Promise<boolean> {
  if (!(await take(db, user.key, user.max, user.expiresAt))) return false;
  if (await take(db, global.key, global.max, global.expiresAt)) return true;
  await db.prepare("UPDATE render_budget SET count = count - 1 WHERE key = ?1 AND count > 0").bind(user.key).run();
  return false;
}
