import { assertFetchable, BlockedUrlError } from "./ssrf.ts";

export type FetchKind = "html" | "image" | "pdf" | "other";

export class FetchError extends Error {
  /** Machine code: blocked_url, http_<status>, timeout, too_large, too_many_redirects, not_html, network, bad_redirect */
  constructor(
    public code: string,
    /** true = worth retrying later (timeouts, network, 5xx, 429) */
    public transient = false,
  ) {
    super(code);
  }
}

export interface SafeFetchOptions {
  fetch?: typeof fetch;
  /** Hostnames we must never fetch (our own origins). */
  ownHosts?: readonly string[];
  timeoutMs?: number;
  maxBytes?: number;
  maxRedirects?: number;
  /** Accepted content kinds; others throw FetchError("not_html"). Default ["html"]. */
  allow?: readonly FetchKind[];
  userAgent?: string;
  accept?: string;
  /**
   * Also accept PDFs (decisions D18): `application/pdf`, `application/octet-stream` or no content type, when the first
   * 1024 bytes contain `%PDF-` (`kind: "pdf"`; an `application/pdf` body without it is HTML if it looks like HTML,
   * else `not_html`). A PDF body is capped at `pdf.maxBytes` instead of `maxBytes`, and the
   * overall timeout restarts at `pdf.timeoutMs` (default `timeoutMs`) once the response is known to be a PDF.
   */
  pdf?: { maxBytes: number; timeoutMs?: number };
}

export interface SafeFetchResult {
  /** Final URL after redirects (use as base for relative links). */
  url: string;
  status: number;
  contentType: string;
  kind: FetchKind;
  bytes: Uint8Array;
  redirects: number;
  /** `Content-Disposition` response header, when present (file name of a downloaded PDF). */
  contentDisposition?: string;
}

/** Bytes sniffed for the `%PDF-` marker (same window as the upload route, api.md §5.8). */
export const PDF_SNIFF_BYTES = 1024;

/** True when `%PDF-` occurs within the first 1024 bytes. */
export function hasPdfMagic(bytes: Uint8Array): boolean {
  const n = Math.min(bytes.byteLength, PDF_SNIFF_BYTES);
  for (let i = 0; i + 5 <= n; i++) {
    if (bytes[i] === 0x25 && bytes[i + 1] === 0x50 && bytes[i + 2] === 0x44 && bytes[i + 3] === 0x46 && bytes[i + 4] === 0x2d) return true;
  }
  return false;
}

export const DEFAULT_UA = "Mozilla/5.0 (compatible; SrokaBot/1.0; +https://sroka.app/bot)";
/** Realistic desktop browser UA for sites whose rule says `userAgent: "browser"` (decisions D10). */
export const BROWSER_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/141.0.0.0 Safari/537.36";

export function kindOf(contentType: string): FetchKind {
  const t = contentType.split(";")[0]!.trim().toLowerCase();
  if (t === "text/html" || t === "application/xhtml+xml") return "html";
  if (t.startsWith("image/")) return "image";
  if (t === "application/pdf") return "pdf";
  return "other";
}

/** True for a generic binary type (a PDF may hide behind it). */
function isOctetStream(contentType: string): boolean {
  const t = contentType.split(";")[0]!.trim().toLowerCase();
  return t === "application/octet-stream" || t === "binary/octet-stream";
}

/** A body head that is HTML whatever the content type says (e.g. an error page sent as `application/pdf`). */
function looksLikeHtml(head: Uint8Array): boolean {
  const s = new TextDecoder("latin1").decode(head.subarray(0, PDF_SNIFF_BYTES)).toLowerCase();
  return s.includes("<html") || s.includes("<!doctype html") || s.includes("<head") || s.includes("<body");
}

const INITIAL_BUFFER = 64 * 1024;

/**
 * Streams the body with a size cap into ONE buffer: preallocated to a declared Content-Length within the cap, else
 * grown by doubling (never past the cap), so a large body is never held as chunks plus their concatenation.
 * `decide` (content sniffing) is called once with the first PDF_SNIFF_BYTES bytes (or the whole body when shorter)
 * and returns the cap for the rest; it may throw a FetchError to refuse the body.
 */
async function readCapped(res: Response, maxBytes: number, signal: AbortSignal, decide?: (head: Uint8Array) => number): Promise<Uint8Array> {
  const declared = Number(res.headers.get("content-length"));
  const hasDeclared = res.headers.has("content-length") && Number.isFinite(declared) && declared >= 0;
  if (hasDeclared && declared > maxBytes) {
    await res.body?.cancel().catch(() => {});
    throw new FetchError("too_large");
  }
  if (!res.body) {
    if (decide) decide(new Uint8Array(0));
    return new Uint8Array(0);
  }
  const reader = res.body.getReader();
  let buf = new Uint8Array(hasDeclared ? declared : Math.min(maxBytes, INITIAL_BUFFER));
  let total = 0;
  const runDecide = (): void => {
    const d = decide!;
    decide = undefined;
    maxBytes = d(buf.subarray(0, Math.min(total, PDF_SNIFF_BYTES)));
    if ((hasDeclared && declared > maxBytes) || total > maxBytes) throw new FetchError("too_large");
  };
  const aborted = new Promise<never>((_, rej) => {
    if (signal.aborted) rej(new FetchError("timeout", true));
    signal.addEventListener("abort", () => rej(new FetchError("timeout", true)), { once: true });
  });
  aborted.catch(() => {});
  try {
    for (;;) {
      const { done, value } = await Promise.race([reader.read(), aborted]);
      if (done) break;
      const end = total + value.byteLength;
      if (end > maxBytes) throw new FetchError("too_large");
      if (end > buf.byteLength) {
        // No (or a wrong) Content-Length: grow; the copy is transient, the old buffer is dropped.
        const grown = new Uint8Array(Math.min(maxBytes, Math.max(end, buf.byteLength * 2, INITIAL_BUFFER)));
        grown.set(buf.subarray(0, total));
        buf = grown;
      }
      buf.set(value, total);
      total = end;
      if (decide && total >= PDF_SNIFF_BYTES) runDecide();
    }
    if (decide) runDecide();
  } catch (e) {
    if (e instanceof FetchError) {
      await reader.cancel().catch(() => {});
      throw e;
    }
    throw new FetchError(signal.aborted ? "timeout" : "network", true);
  }
  return total === buf.byteLength ? buf : buf.subarray(0, total);
}

function blocked(e: unknown): never {
  if (e instanceof BlockedUrlError) throw new FetchError("blocked_url");
  throw e;
}

/**
 * SSRF-safe GET: http(s) only, private/loopback/own hosts blocked on every hop, manual redirects,
 * overall timeout (incl. body), streamed size cap, content-type dispatch.
 */
export async function safeFetch(rawUrl: string, opts: SafeFetchOptions = {}): Promise<SafeFetchResult> {
  const {
    fetch: f = (...a: Parameters<typeof fetch>) => fetch(...a),
    ownHosts = [],
    timeoutMs = 15_000,
    maxBytes = 5 * 1024 * 1024,
    maxRedirects = 5,
    allow = ["html"],
    userAgent = DEFAULT_UA,
    accept = "text/html,application/xhtml+xml;q=0.9,*/*;q=0.5",
    pdf,
  } = opts;

  const ctrl = new AbortController();
  let timer = setTimeout(() => ctrl.abort(), timeoutMs);
  /** The response is a PDF: its own cap, and the timeout restarts (a large file needs longer than a page). */
  const asPdf = (): number => {
    clearTimeout(timer);
    timer = setTimeout(() => ctrl.abort(), pdf!.timeoutMs ?? timeoutMs);
    return pdf!.maxBytes;
  };
  try {
    let current: URL;
    try {
      current = assertFetchable(rawUrl, ownHosts);
    } catch (e) {
      blocked(e);
    }
    for (let hop = 0; ; hop++) {
      let res: Response;
      try {
        res = await f(current.href, {
          method: "GET",
          redirect: "manual",
          signal: ctrl.signal,
          headers: { "user-agent": userAgent, accept, "accept-language": "en,*;q=0.5" },
        });
      } catch {
        throw new FetchError(ctrl.signal.aborted ? "timeout" : "network", true);
      }
      if (res.status >= 300 && res.status < 400 && res.status !== 304) {
        const loc = res.headers.get("location");
        await res.body?.cancel().catch(() => {});
        if (!loc) throw new FetchError("bad_redirect");
        if (hop >= maxRedirects) throw new FetchError("too_many_redirects");
        try {
          current = assertFetchable(new URL(loc, current), ownHosts);
        } catch (e) {
          if (e instanceof BlockedUrlError) throw new FetchError("blocked_url");
          throw new FetchError("bad_redirect");
        }
        continue;
      }
      if (res.status < 200 || res.status >= 300) {
        await res.body?.cancel().catch(() => {});
        const transient = res.status >= 500 || res.status === 429 || res.status === 408;
        throw new FetchError(`http_${res.status}`, transient);
      }
      const contentType = res.headers.get("content-type") ?? "";
      // Missing content-type on a 2xx: treat as html and let extraction decide.
      let kind = contentType === "" ? "html" : kindOf(contentType);
      const disposition = res.headers.get("content-disposition");
      const extra = disposition ? { contentDisposition: disposition } : {};
      // A PDF is a PDF only with the `%PDF-` magic in its head, whatever the type says: `application/pdf`, a generic
      // binary or no type (decisions D18). A mislabelled `application/pdf` body that is HTML is read as HTML.
      const labelledPdf = kind === "pdf";
      const sniff = !!pdf && (labelledPdf || contentType === "" || isOctetStream(contentType));
      if (!sniff && !allow.includes(kind)) {
        await res.body?.cancel().catch(() => {});
        throw new FetchError("not_html");
      }
      const decide = (head: Uint8Array): number => {
        if (hasPdfMagic(head)) {
          kind = "pdf";
          return asPdf();
        }
        if (labelledPdf && looksLikeHtml(head)) kind = "html";
        if (!allow.includes(kind)) throw new FetchError("not_html");
        return maxBytes;
      };
      const bytes = await readCapped(res, sniff ? Math.max(maxBytes, pdf!.maxBytes) : maxBytes, ctrl.signal, sniff ? decide : undefined);
      return { url: current.href, status: res.status, contentType, kind, bytes, redirects: hop, ...extra };
    }
  } finally {
    clearTimeout(timer);
  }
}

/** Decode HTML bytes using the header charset, then a <meta charset> sniff, default UTF-8. */
export function decodeHtml(bytes: Uint8Array, contentType = ""): string {
  let label = /charset\s*=\s*["']?([\w.:-]+)/i.exec(contentType)?.[1];
  if (!label) {
    const head = new TextDecoder("latin1").decode(bytes.subarray(0, 4096));
    label = /<meta[^>]+charset\s*=\s*["']?\s*([\w.:-]+)/i.exec(head)?.[1] ?? /<meta[^>]+content=["'][^"']*charset=([\w.:-]+)/i.exec(head)?.[1];
  }
  if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) label = "utf-8";
  try {
    return new TextDecoder(label ?? "utf-8").decode(bytes);
  } catch {
    return new TextDecoder("utf-8").decode(bytes);
  }
}
