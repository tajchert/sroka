import type { ParseResult } from "@sroka/shared";

/** The slice of LibraryDO's RPC surface the parser uses (the class lives in workers/api). */
export interface LibraryParserRpc {
  /** `error: "storage_full"`: a fetched PDF over the quota was refused and the item ended failed with it (D18). */
  markParsed(itemId: string, result: ParseResult): Promise<{ ok: boolean; error?: "storage_full" }>;
  /** False when the job is superseded / already done / the item or library is gone. */
  parseWanted(itemId: string, parseGen: number): Promise<boolean>;
  /** GC backfill: re-emits the library's public content refs to D1 `content_refs`; pending > 0 = flush failed. */
  reemitContentRefs(): Promise<{ refs: number; pending: number }>;
}

/** `env.LIBRARY` as the parser sees it: only getByName() is used. */
export interface LibraryNamespace {
  getByName(name: string): LibraryParserRpc;
}

/** Bindings of sroka-parser (keep in sync with wrangler.jsonc). */
export interface ParserEnv {
  LIBRARY: LibraryNamespace;
  DB: D1Database;
  CONTENT: R2Bucket;
  CONFIG: KVNamespace;
  METRICS?: AnalyticsEngineDataset;
  IMAGES: ImagesBinding;
  ENVIRONMENT: "development" | "production";
  APP_ORIGIN: string;
  API_ORIGIN: string;
  CONTENT_ORIGIN: string;
  /** Browser Run binding (decisions D10); absent in tests unless mocked. */
  BROWSER?: BrowserRun;
  /** "true" turns the Browser Run fallback on. */
  BROWSER_RENDER_ENABLED: string;
  /** Daily render caps (D1 `render_budget`); defaults 30 / 500. */
  BROWSER_RENDER_DAILY_PER_USER?: string;
  BROWSER_RENDER_DAILY_GLOBAL?: string;
  /** Images transform caps (D1 `render_budget`, images-budget.ts); defaults 300 per user/day, 4000 global/month. */
  IMAGES_DAILY_PER_USER?: string;
  IMAGES_MONTHLY_GLOBAL?: string;
}
