import {
  BOT_WALL_STATUSES,
  BROWSER_UA,
  buildContent,
  decodeHtml,
  detectBotWall,
  detectPaywall,
  extractArticle,
  extractHackerNews,
  extractTweet,
  FetchError,
  PARTIAL_BELOW_CHARS,
  type BotWall,
  type CapturedImageLookup,
  type Extracted,
  type ExtractOptions,
  type ImageTransform,
  type SafeFetchOptions,
  type SafeFetchResult,
  safeFetch,
  hnItemId,
  extractLinkedInPost,
  isLinkedInAuthwall,
  isLinkedInPostUrl,
  isLinkedInShortLink,
  isOwnHost,
  linkedinDestination,
  tweetRef,
} from "@sroka/extractor";
import { decodeBase64, displayDomain, hashId, parseCapturedImages, splitCapturedImagesBytes, PAYWALL_MAX_TEASER_CHARS, log, normalizeUrl, PARSER_VERSION, r2Keys, urlHash, uuidv7, type ParseJob, type ParseResult } from "@sroka/shared";
import type { ParserEnv } from "./env.ts";
import { deletePrefix } from "./gc.ts";
import { processFetchedPdf, processPdfJob } from "./pdf.ts";
import { hasWallMarker, renderEnabled, renderPage, setWallMarker, takeRenderBudget } from "./render.ts";
import { loadSiteRule, stripParams } from "./site-rules.ts";

export const CACHE_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** Gunzipped raw capture: HTML (≤ ~6 MiB) plus the captured-images block (≤ 5 MiB decoded, ~6.7 MiB base64). */
const MAX_RAW_BYTES = 14 * 1024 * 1024;
/**
 * A fetched PDF (D18): capped at the extraction cap (pdf.ts PDF_MAX_BYTES, 20 MiB; too_large above) so the isolate
 * never holds more than one extractable file, and more time than a page. Literal, not imported: pdf.ts imports this
 * module (a test checks they match).
 */
export const PDF_FETCH = { maxBytes: 20 * 1024 * 1024, timeoutMs: 60_000 } as const;

/** Thrown for failures worth retrying (R2/D1/network hiccups). */
export class TransientError extends Error {}

export interface Deps {
  fetch: typeof fetch;
  now: () => number;
  newId: () => string;
  /** Override image transform (tests). Default uses env.IMAGES. */
  transform?: ImageTransform;
}

export const defaultDeps: Deps = {
  // late-bound so tests can stub globalThis.fetch
  fetch: (...a) => globalThis.fetch(...a),
  now: () => Date.now(),
  newId: () => uuidv7(),
};

/** `api`: a site JSON API (X / Twitter posts) instead of the page. */
export type ParseMethod = "fetch" | "render" | "capture" | "cache" | "api" | "pdf";
export type FallbackOutcome = "none" | "ok" | "partial" | "failed" | "budget" | "disabled";

/** Out-param of processJob for the per-job log / metric / parse_attempts row (all optional). */
export interface JobStats {
  cacheHit?: boolean;
  /** Package bytes (0 on cache hit / failure). */
  bytes?: number;
  images?: number;
  /** Where the HTML that was used came from. */
  method?: ParseMethod;
  /** Browser Run fallback: none = not needed, disabled = needed but off (env or rule), budget = over budget. */
  fallbackOutcome?: FallbackOutcome;
  /** A KV site rule matched the host. */
  ruleApplied?: boolean;
  renderMs?: number;
  textChars?: number;
  /** Origin HTTP status of the plain fetch (or of the rendered page when its HTML was used). */
  httpStatus?: number;
  /** Extra failure detail (render error, render_budget). */
  errorDetail?: string;
  /** Domain of the destination a followed short link (lnkd.in) led to; unset when none was followed. */
  destDomain?: string;
  /** Images the extension sent with a capture (valid entries of the raw object's images block). */
  capturedImages?: number;
  /** Stored images whose bytes came from that block because our own download failed. */
  capturedImagesUsed?: number;
}

interface CapturedEntry {
  /** base64 until the first lookup decodes it (then null). */
  data: string | null;
  /** Decoded bytes, shared by every alias after the first lookup (null before it, or when decoding failed). */
  bytes: Uint8Array | null;
  contentType: string;
}

export interface CapturedImages {
  lookup: CapturedImageLookup;
  /** Valid images in the block. */
  count: number;
  /** Drops every entry (called once buildContent is done, before packaging results are written to R2). */
  clear: () => void;
}

/**
 * Lookup over a capture's images block: one shared entry per image, keyed by every `urls` alias. base64 is decoded
 * on the first lookup of any alias and then dropped; later lookups (any alias) get the same decoded bytes, so an
 * og:image alias used for the thumbnail does not starve the article image.
 */
export function capturedImageLookup(json: string | null): CapturedImages | null {
  const images = parseCapturedImages(json);
  if (images.length === 0) return null;
  const byUrl = new Map<string, CapturedEntry>();
  for (const img of images) {
    const entry: CapturedEntry = { data: img.data, bytes: null, contentType: img.contentType };
    for (const u of img.urls) {
      const key = urlKey(u);
      if (key && !byUrl.has(key)) byUrl.set(key, entry);
    }
  }
  const lookup: CapturedImageLookup = (url) => {
    const key = urlKey(url);
    const entry = key ? byUrl.get(key) : undefined;
    if (!entry) return null;
    if (entry.data !== null) {
      const data = entry.data;
      entry.data = null;
      try {
        entry.bytes = decodeBase64(data);
      } catch {
        entry.bytes = null;
      }
    }
    return entry.bytes ? { bytes: entry.bytes, contentType: entry.contentType } : null;
  };
  return { lookup, count: images.length, clear: () => byUrl.clear() };
}

/**
 * Raw capture → HTML string + the images block's JSON. The gunzipped buffer lives only inside this function: the
 * block is split off at byte level before decoding, so the HTML string never holds the base64 and the block never
 * reaches extraction. Rethrows FetchError (too_large); any other failure means a corrupt object.
 */
async function readRawCapture(body: ReadableStream<Uint8Array>): Promise<{ html: string; imagesJson: string | null } | "corrupt"> {
  let raw: Uint8Array;
  try {
    raw = await gunzip(body);
  } catch (e) {
    if (e instanceof FetchError) throw e;
    return "corrupt";
  }
  const split = splitCapturedImagesBytes(raw);
  // Captured HTML is stored as UTF-8 (JSON string); ignore the page's original <meta charset>.
  return { html: decodeHtml(split.html, "text/html; charset=utf-8"), imagesJson: split.imagesJson };
}

function urlKey(u: string): string | null {
  try {
    return new URL(u).href;
  } catch {
    return null;
  }
}

function hostOf(url: string): string {
  try {
    return new URL(url).hostname;
  } catch {
    return "";
  }
}

/** extractArticle that never throws (linkedom/Readability crash = nothing extractable). */
function safeExtract(html: string, url: string, opts: ExtractOptions, itemId: string): Extracted | null {
  try {
    return extractArticle(html, url, opts);
  } catch (e) {
    log.warnException("extractArticle threw", e, { event: "build_content_failed", itemId });
    return null;
  }
}

export function failedResult(job: ParseJob, error: string): ParseResult {
  return {
    status: "failed",
    parseGen: job.parseGen,
    contentPrivate: false,
    title: null,
    excerpt: null,
    siteName: null,
    author: null,
    lang: null,
    wordCount: null,
    readingMinutes: null,
    error,
    parserVersion: PARSER_VERSION,
  };
}

/** detectPaywall, except on LinkedIn posts (their JSON-LD says `isAccessibleForFree: false` but carries the whole post). */
const paywallOn = (html: string, url: string): boolean => !isLinkedInPostUrl(url) && detectPaywall(html);

/** Triggers that mean "this host is bot-walling us": a live wall marker only skips a render for these. */
function isWallTrigger(trigger: string): boolean {
  return trigger === "challenge" || BOT_WALL_STATUSES.some((s) => trigger === `http_${s}`);
}

export function ownHosts(env: ParserEnv): string[] {
  const out: string[] = [];
  for (const o of [env.APP_ORIGIN, env.API_ORIGIN, env.CONTENT_ORIGIN]) {
    try {
      out.push(new URL(o).hostname);
    } catch {
      /* ignore */
    }
  }
  return out;
}

export function imagesTransform(env: ParserEnv): ImageTransform {
  return async (bytes, _type, { width }) => {
    // Stream the bytes as-is (no Blob copy of a possibly 10 MB download).
    const input = new ReadableStream<Uint8Array>({
      start(c) {
        c.enqueue(bytes);
        c.close();
      },
    });
    const out = await env.IMAGES.input(input)
      .transform({ width, fit: "scale-down" })
      .output({ format: "image/webp", quality: 80 });
    const buf = await new Response(out.image()).arrayBuffer();
    return { bytes: new Uint8Array(buf), contentType: out.contentType() };
  };
}

async function gunzip(body: ReadableStream<Uint8Array>): Promise<Uint8Array> {
  const stream = body.pipeThrough(new DecompressionStream("gzip"));
  const reader = stream.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > MAX_RAW_BYTES) {
      await reader.cancel();
      throw new FetchError("too_large");
    }
    chunks.push(value);
  }
  const out = new Uint8Array(total);
  let off = 0;
  for (const c of chunks) {
    out.set(c, off);
    off += c.byteLength;
  }
  return out;
}

interface CachedMeta {
  status: "ok" | "partial";
  title: string | null;
  excerpt: string | null;
  siteName: string | null;
  author: string | null;
  lang: string | null;
  wordCount: number | null;
  readingMinutes: number | null;
  leadImageKey?: string;
  /** Reason for a `partial` status (default `partial_content`), e.g. `paywalled`. */
  error?: string;
}

/**
 * Shared-cache lookup (public content only). Degrades to a miss on any D1/R2 error. The lookup and the
 * `last_used_at` touch are one statement, so the GC (which marks a row only while `last_used_at` is older than
 * its grace period, and never a touched one) can't collect content that a cache hit is about to attach.
 */
async function cacheLookup(env: ParserEnv, hash: string, now: number): Promise<{ id: string; meta: CachedMeta } | null> {
  try {
    const row = await env.DB.prepare(
      // Only full ('ok') canonical parses are shared: a 'partial' row is typically a bot wall / consent / paywall page.
      `UPDATE content SET last_used_at = MAX(last_used_at, ?4) WHERE id = (
         SELECT id FROM content WHERE url_hash = ?1 AND parser_version = ?2 AND status = 'ok' AND cacheable = 1
           AND gc_at IS NULL AND parsed_at > ?3 ORDER BY parsed_at DESC LIMIT 1) RETURNING id`,
    )
      .bind(hash, PARSER_VERSION, now - CACHE_TTL_MS, now)
      .first<{ id: string }>();
    if (!row) return null;
    const obj = await env.CONTENT.get(`${r2Keys.contentDir(row.id)}meta.json`);
    if (!obj) return null;
    return { id: row.id, meta: (await obj.json()) as CachedMeta };
  } catch (e) {
    log.warnException("cache lookup failed", e, { event: "cache_lookup_failed" });
    return null;
  }
}

function resultFrom(job: ParseJob, contentId: string, isPrivate: boolean, m: CachedMeta): ParseResult {
  return {
    status: m.status,
    parseGen: job.parseGen,
    contentId,
    contentPrivate: isPrivate,
    title: m.title,
    excerpt: m.excerpt,
    siteName: m.siteName,
    author: m.author,
    lang: m.lang,
    wordCount: m.wordCount,
    readingMinutes: m.readingMinutes,
    ...(m.leadImageKey ? { leadImageKey: m.leadImageKey } : {}),
    ...(m.status === "partial" ? { error: m.error ?? "partial_content" } : {}),
    parserVersion: PARSER_VERSION,
  };
}

/**
 * True when fetching `url` yields exactly what the shared cache key (its canonical form) stands for: same
 * query parameters in the same order (only the fragment / credentials may differ). Fetches of any other
 * variant (tracking params that may be echoed into the page, reordered order-sensitive queries) must neither
 * read nor fill the cache shared by all users.
 */
export function sharesCacheKey(url: string, canonical: string): boolean {
  try {
    const u = new URL(url.trim());
    u.hash = "";
    u.username = "";
    u.password = "";
    if (u.hostname.endsWith(".")) u.hostname = u.hostname.replace(/\.+$/, "");
    if (u.search === "?") u.search = "";
    return u.href === canonical;
  } catch {
    return false;
  }
}

/**
 * Parse one job. Returns a ParseResult (ok/partial/failed for permanent outcomes), or null when
 * `stillWanted` reports (right before the R2 writes) that the job was superseded meanwhile.
 * Throws TransientError / transient FetchError when the job should be retried.
 */
export async function processJob(
  env: ParserEnv,
  job: ParseJob,
  deps: Deps = defaultDeps,
  stillWanted?: () => Promise<boolean>,
  stats: JobStats = {},
): Promise<ParseResult | null> {
  if (job.pdf) {
    return processPdfJob(env, job, stillWanted, stats);
  }
  const isPrivate = !!job.rawKey;
  stats.method = isPrivate ? "capture" : "fetch";
  stats.fallbackOutcome = "none";
  let canonical: string;
  try {
    canonical = normalizeUrl(job.url);
  } catch {
    return failedResult(job, "invalid_url");
  }
  // Our own pages (sroka.app, API, content origin) are never parsed: safeFetch would refuse them as blocked_url anyway,
  // and a render/fallback fetch of them is wasted work. Public and captured jobs alike.
  if (isOwnHost(hostOf(job.url), ownHosts(env))) return failedResult(job, "own_site");
  const hash = await urlHash(canonical);
  const now = deps.now();
  const sharedCache = !isPrivate && sharesCacheKey(job.url, canonical);

  // Site rule (KV CONFIG, 60 s isolate cache). Applies to captures too, except the render settings.
  const site = await loadSiteRule(env.CONFIG, hostOf(job.url), now);
  let rule = site?.rule;
  stats.ruleApplied = !!rule;
  if (rule?.disabled) return failedResult(job, "site_disabled");
  const optionsFor = (r: typeof rule): ExtractOptions => ({
    ...(r?.removeSelectors ? { removeSelectors: r.removeSelectors } : {}),
    ...(r?.contentSelector ? { contentSelector: r.contentSelector } : {}),
    ...(r?.minTextChars !== undefined ? { minTextChars: r.minTextChars } : {}),
  });
  let extractOptions = optionsFor(rule);
  let minChars = rule?.minTextChars ?? PARTIAL_BELOW_CHARS;

  if (sharedCache && !job.force) {
    const hit = await cacheLookup(env, hash, now);
    if (hit) {
      stats.cacheHit = true;
      stats.method = "cache";
      return resultFrom(job, hit.id, false, hit.meta);
    }
  }

  const fetchOptions: SafeFetchOptions = { fetch: deps.fetch, ownHosts: ownHosts(env) };
  // Page fetches (not images or site APIs) also accept a PDF, which turns the item into a PDF item (decisions D18).
  const pageFetch = (url: string) =>
    safeFetch(url, { ...fetchOptions, pdf: PDF_FETCH, ...(rule?.userAgent === "browser" ? { userAgent: BROWSER_UA } : {}) });
  const fetchedPdf = (res: SafeFetchResult) => processFetchedPdf(env, job, res, deps.newId, stillWanted, stats);
  let pageUrl = isPrivate ? job.url : stripParams(job.url, rule?.stripParams);

  // 0. X / Twitter posts and Hacker News items: the JSON APIs beat both the page and a capture of it (captures too:
  // what the API returns is public). A post is complete however short it is, so it is never `partial` and never
  // rendered. Hacker News: the story with its comment tree (D13).
  const apiArticle = tweetRef(job.url)
    ? await extractTweet(job.url, fetchOptions)
    : hnItemId(job.url)
      ? await extractHackerNews(job.url, fetchOptions)
      : null;
  if (apiArticle) {
    stats.method = "api";
    extractOptions.minTextChars = 1;
  }

  // 1. obtain HTML (captured raw HTML, or a plain fetch). Bot-wall statuses are kept for the render fallback.
  let html: string | null = null;
  let baseUrl = job.url;
  let fetchErr: FetchError | null = null;
  // Extension-captured image bytes (rawKey jobs only), used by buildContent when our own image download fails.
  let capturedImages: CapturedImages | null = null;
  try {
    if (apiArticle) {
      // nothing to fetch
    } else if (job.rawKey) {
      let obj: R2ObjectBody | null;
      try {
        obj = await env.CONTENT.get(job.rawKey);
      } catch (e) {
        throw new TransientError(`r2 get: ${e}`);
      }
      if (!obj) return failedResult(job, "raw_missing");
      const capture = await readRawCapture(obj.body);
      if (capture === "corrupt") return failedResult(job, "raw_corrupt");
      html = capture.html;
      capturedImages = capturedImageLookup(capture.imagesJson);
      if (capturedImages) stats.capturedImages = capturedImages.count;
    } else {
      const res = await pageFetch(pageUrl);
      if (res.kind === "pdf") return await fetchedPdf(res);
      stats.httpStatus = res.status;
      const pageHtml = decodeHtml(res.bytes, res.contentType);
      html = pageHtml;
      baseUrl = res.url;
      // lnkd.in links to external pages end on LinkedIn's "leaving LinkedIn" interstitial: follow it to the destination
      // (the cache key and canonical stay the short link's). Anything unrecognised keeps the page fetched above.
      const dest = isLinkedInShortLink(job.url) ? linkedinDestination(res.url, pageHtml) : null;
      if (dest) {
        // From here on the destination is the page: its site rule applies, and a failed fetch of it must not fall back
        // to the interstitial (html stays null; the render fallback below also gets the destination).
        rule = (await loadSiteRule(env.CONFIG, hostOf(dest), now))?.rule;
        stats.ruleApplied = !!rule;
        if (rule?.disabled) return failedResult(job, "site_disabled");
        extractOptions = optionsFor(rule);
        minChars = rule?.minTextChars ?? PARTIAL_BELOW_CHARS;
        pageUrl = stripParams(dest, rule?.stripParams);
        stats.destDomain = displayDomain(dest) || hostOf(dest);
        html = null;
        baseUrl = dest;
        const target = await pageFetch(pageUrl);
        if (target.kind === "pdf") return await fetchedPdf(target);
        stats.httpStatus = target.status;
        html = decodeHtml(target.bytes, target.contentType);
        baseUrl = target.url;
      }
    }
  } catch (e) {
    if (!(e instanceof FetchError)) throw e;
    const status = /^http_(\d{3})$/.exec(e.code)?.[1];
    if (status) stats.httpStatus = Number(status);
    if (isPrivate || !status || !BOT_WALL_STATUSES.includes(Number(status))) {
      if (e.transient) throw e;
      return failedResult(job, e.code);
    }
    fetchErr = e;
  }

  // A LinkedIn post (JSON-LD) is complete however short it is: never `partial`, never rendered.
  const linkedinPostRule = (h: string, u: string): void => {
    if (isLinkedInPostUrl(u) && extractLinkedInPost(h, u)) {
      extractOptions.minTextChars = 1;
      minChars = 1;
    }
  };
  // 2a. extract (cheap) and decide whether the Browser Run fallback is needed (never for captured HTML)
  let wall: BotWall | null = null;
  let chosen: Extracted | null = null;
  // A logged-out page of a paywalled article only has the teaser (never checked for captures: the user had access).
  let paywalled = false;
  // detectPaywall matched on the chosen page, even if the text is long enough to be the full article: such a page is
  // kept `ok` but never shared through the cache.
  let paywallMarker = false;
  if (apiArticle) chosen = apiArticle;
  else if (html !== null) {
    wall = isPrivate ? null : detectBotWall(html);
    // LinkedIn's sign-in wall in place of a post is a block ("The site blocks Sroka."), not an article, and a render
    // would only show the same wall: fail now, no Browser Run.
    if (!isPrivate && isLinkedInAuthwall(html, baseUrl)) return failedResult(job, "bot_wall");
    if (wall !== "challenge") chosen = safeExtract(html, baseUrl, extractOptions, job.itemId);
    if (chosen) linkedinPostRule(html, baseUrl);
    paywallMarker = !isPrivate && !!chosen && paywallOn(html, baseUrl);
    paywalled = paywallMarker && chosen!.text.length < PAYWALL_MAX_TEASER_CHARS;
  }
  // 2a'. A capture with little text (cookie/consent wall, collapsed or not-yet-loaded content): try a plain server
  // fetch and keep whichever text is longer. The result stays private either way (no render, no shared cache).
  if (isPrivate && !apiArticle && (!chosen || chosen.text.length < minChars)) {
    try {
      const res = await pageFetch(stripParams(job.url, rule?.stripParams));
      // A capture of a PDF (e.g. Chrome's PDF viewer) has no text: the fetched file wins (D18).
      if (res.kind === "pdf") return await fetchedPdf(res);
      const fhtml = decodeHtml(res.bytes, res.contentType);
      const fex =
        detectBotWall(fhtml) === "challenge" || isLinkedInAuthwall(fhtml, res.url) ? null : safeExtract(fhtml, res.url, extractOptions, job.itemId);
      if (!fex) {
        stats.fallbackOutcome = "failed";
        stats.errorDetail = "fetch_extract_failed";
      } else {
        linkedinPostRule(fhtml, res.url);
        stats.fallbackOutcome = fex.text.length >= minChars ? "ok" : "partial";
        if (!chosen || fex.text.length > chosen.text.length) {
          chosen = fex;
          baseUrl = res.url;
          paywallMarker = paywallOn(fhtml, res.url);
          paywalled = paywallMarker && fex.text.length < PAYWALL_MAX_TEASER_CHARS;
          stats.method = "fetch";
          stats.httpStatus = res.status;
        }
      }
    } catch (e) {
      if (!(e instanceof FetchError)) throw e;
      stats.fallbackOutcome = "failed";
      stats.errorDetail = `fetch_${e.code}`;
      // The capture has no text and the page (e.g. a PDF) is over the cap: say so instead of extract_failed.
      if (e.code === "too_large" && !chosen) return failedResult(job, "too_large");
    }
  }
  let trigger: string | null = null;
  if (!isPrivate && !apiArticle) {
    if (fetchErr) trigger = fetchErr.code;
    else if (wall === "challenge") trigger = "challenge";
    else if (!chosen) trigger = wall ?? "extract_failed";
    // A short paywall teaser stays short when rendered: don't spend render budget on it.
    else if (chosen.text.length < minChars && !paywalled) trigger = wall ?? "short";
    else if (rule?.render === "always") trigger = "rule_always";
  }
  if (trigger) {
    if (rule?.render === "never" || !renderEnabled(env)) {
      stats.fallbackOutcome = "disabled";
    } else if (rule?.render !== "always" && isWallTrigger(trigger) && (await hasWallMarker(env, displayDomain(pageUrl), now))) {
      // This host bot-walled a render in the last 24 h: skip Browser Run and the budget.
      stats.fallbackOutcome = "failed";
      stats.errorDetail = "render_skipped_bot_wall";
    } else if (!(await takeRenderBudget(env, await hashId(job.userId, 16), now))) {
      stats.fallbackOutcome = "budget";
      stats.errorDetail = "render_budget";
    } else {
      const r = await renderPage(env, pageUrl, {
        ...(rule?.waitForSelector ? { waitForSelector: rule.waitForSelector } : {}),
        browserUa: rule?.userAgent === "browser",
        ownHosts: fetchOptions.ownHosts ?? [],
      });
      stats.renderMs = r.ms;
      log.info("browser render", { event: "render", domain: displayDomain(job.url), trigger, ok: r.ok, ms: r.ms, itemId: job.itemId });
      if (!r.ok) {
        stats.fallbackOutcome = "failed";
        stats.errorDetail = r.error;
      } else {
        const rWall = detectBotWall(r.html) ?? (isLinkedInAuthwall(r.html, r.finalUrl) ? "challenge" : null);
        const rex = rWall === "challenge" ? null : safeExtract(r.html, r.finalUrl, extractOptions, job.itemId);
        if (!rex) {
          stats.fallbackOutcome = "failed";
          stats.errorDetail = rWall === "challenge" ? "render_bot_wall" : "render_extract_failed";
          if (rWall === "challenge") await setWallMarker(env, displayDomain(pageUrl), now);
        } else {
          linkedinPostRule(r.html, r.finalUrl);
          const better = !chosen || rex.text.length >= minChars || rex.text.length > chosen.text.length;
          stats.fallbackOutcome = rex.text.length >= minChars ? "ok" : "partial";
          if (better) {
            chosen = rex;
            paywallMarker = paywallOn(r.html, r.finalUrl);
            paywalled = paywallMarker && rex.text.length < PAYWALL_MAX_TEASER_CHARS;
            baseUrl = r.finalUrl;
            stats.method = "render";
            if (r.httpStatus !== null) stats.httpStatus = r.httpStatus;
          }
        }
      }
    }
  }
  if (!chosen) {
    if (fetchErr) {
      if (fetchErr.transient) throw fetchErr;
      return failedResult(job, fetchErr.code);
    }
    return failedResult(job, wall === "challenge" ? "bot_wall" : "extract_failed");
  }

  // 2b. sanitize + images + package
  const contentId = deps.newId();
  let built;
  try {
    built = await buildContent({
      html: "",
      extracted: chosen,
      extractOptions,
      url: baseUrl,
      contentId,
      transform: deps.transform ?? imagesTransform(env),
      fetchOptions,
      captured: capturedImages?.lookup,
    });
  } catch (e) {
    // deterministic parser crash (linkedom/Readability/fflate): retrying won't help
    log.warnException("buildContent threw", e, { event: "build_content_failed", itemId: job.itemId });
    return failedResult(job, "extract_failed");
  } finally {
    // Only the images step needs them: don't hold the captured bytes through the R2 writes.
    capturedImages?.clear();
  }
  const fromCapture = !!capturedImages;
  capturedImages = null;
  if (!built) return failedResult(job, "extract_failed");

  stats.cacheHit = false;
  stats.bytes = built.packageBytes;
  stats.images = built.files.filter((f) => f.path.startsWith("img/")).length;
  stats.textChars = built.textChars;
  if (fromCapture) stats.capturedImagesUsed = built.capturedImagesUsed;
  if (stillWanted && !(await stillWanted())) return null;

  // 3. write R2 (fresh contentId => write-once keys); meta.json last = cache-validity marker
  const dir = r2Keys.contentDir(contentId, isPrivate ? job.userId : null);
  const cached: CachedMeta = {
    status: paywalled ? "partial" : built.status,
    ...(paywalled ? { error: "paywalled" } : {}),
    title: built.meta.title,
    excerpt: built.meta.excerpt,
    siteName: built.meta.siteName,
    author: built.meta.author,
    lang: built.meta.lang,
    wordCount: built.meta.wordCount,
    readingMinutes: built.meta.readingMinutes,
    ...(built.leadImageKey ? { leadImageKey: built.leadImageKey } : {}),
  };
  // Every public dir gets a D1 `content` row BEFORE its R2 writes, so the GC can always find (and eventually
  // collect) it — even when the R2 writes or markParsed fail, or the result is rejected as stale. Only canonical
  // full parses are `cacheable` (shared cache, api.md §9); the cache also requires meta.json (written last).
  if (!isPrivate) {
    try {
      await env.DB.prepare(
        `INSERT INTO content (id, url_hash, canonical_url, parser_version, status, title, word_count, lang, bytes, ref_count,
           parsed_at, cacheable, last_used_at) VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8, ?9, 0, ?10, ?11, ?10)`,
      )
        .bind(
          contentId,
          hash,
          canonical,
          PARSER_VERSION,
          cached.status,
          built.meta.title,
          built.meta.wordCount,
          built.meta.lang,
          built.packageBytes,
          now,
          sharedCache && cached.status === "ok" && !paywallMarker ? 1 : 0,
        )
        .run();
    } catch (e) {
      throw new TransientError(`content row insert: ${e}`);
    }
  }
  try {
    // One at a time: concurrent puts would keep every request body buffered at once.
    for (const f of built.files) await env.CONTENT.put(dir + f.path, f.bytes, { httpMetadata: { contentType: f.contentType } });
    await env.CONTENT.put(`${dir}meta.json`, JSON.stringify(cached), { httpMetadata: { contentType: "application/json" } });
  } catch (e) {
    // Fresh contentId per attempt: nothing references this dir yet, and the retry writes a new one. Public dirs
    // are left to the shared-content GC (their content row exists); a private dir would otherwise stay forever.
    if (isPrivate) {
      await deletePrefix(env.CONTENT, dir).catch((e2) =>
        log.warnException("private content cleanup failed", e2, { event: "private_cleanup_failed" }),
      );
    }
    throw new TransientError(`r2 put: ${e}`);
  }

  return resultFrom(job, contentId, isPrivate, cached);
}
