/**
 * PDF jobs (`ParseJob.pdf`, spec docs/superpowers/specs/2026-10-24-pdf-upload-design.md "Parser"):
 * read document.pdf from R2, extract metadata + text with unpdf, write text.txt. Never fetches the URL, never
 * touches document.pdf or the shared D1 cache. Extraction problems are `status: "ok"` + an error code (the item
 * stays readable); only R2 read failures throw TransientError (retry).
 *
 * Fetched PDFs (decisions D18, `processFetchedPdf`): an article job whose fetch returned a PDF stores it as
 * document.pdf in a new private dir, extracts it the same way and answers a `kind:"pdf"` result that turns the item
 * into a PDF item.
 */
import type { SafeFetchResult } from "@sroka/extractor";
import { cleanFileName, log, PARSER_VERSION, PDF_FILE, r2Keys, readingMinutes, type ParseJob, type ParseResult } from "@sroka/shared";
import { getDocumentProxy } from "unpdf";
import type { ParserEnv } from "./env.ts";
import { deletePrefix } from "./gc.ts";
import {
  capUtf8,
  TEXT_FILE,
  cleanPdfLang,
  cleanPdfString,
  cleanPdfTitle,
  normalizePdfText,
  PDF_MAX_PAGES,
  PDF_MAX_TEXT_BYTES,
  pdfExcerpt,
  wordCountOf,
} from "./pdf-text.ts";
import { failedResult, TransientError, type JobStats } from "./process.ts";


/** Larger originals are not extracted (memory). */
export const PDF_MAX_BYTES = 20 * 1024 * 1024;

type PdfCode = "pdf_no_text" | "pdf_encrypted" | "pdf_extract_failed" | "pdf_too_large";

interface Extraction {
  text: string;
  info: Record<string, unknown>;
  pages: number;
}

/** Metadata/text of one PDF: `error` = extraction problem (still `status: "ok"`), `textBytes` = text.txt to write. */
interface Analysis {
  fields: Partial<ParseResult>;
  /** Cleaned metadata title (null when missing/generic). */
  title: string | null;
  textBytes?: Uint8Array;
}

function okResult(job: ParseJob, contentId: string, over: Partial<ParseResult>): ParseResult {
  return {
    status: "ok",
    parseGen: job.parseGen,
    contentId,
    contentPrivate: true,
    title: null,
    excerpt: null,
    siteName: "PDF",
    author: null,
    lang: null,
    wordCount: null,
    readingMinutes: null,
    parserVersion: PARSER_VERSION,
    ...over,
  };
}

/**
 * A PDF job that cannot produce text for any reason other than a missing original (extraction failure, retries
 * exhausted, dead-lettered): the original is the content, so the item stays `ok` with `pdf_extract_failed`.
 */
export function pdfExtractFailedResult(job: ParseJob): ParseResult {
  return okResult(job, job.pdf!.contentId, { error: "pdf_extract_failed" });
}

async function extract(data: Uint8Array): Promise<Extraction> {
  const pdf = await getDocumentProxy(data);
  try {
    let info: Record<string, unknown> = {};
    try {
      const meta = await pdf.getMetadata();
      info = (meta?.info ?? {}) as Record<string, unknown>;
    } catch {
      // metadata is optional
    }
    const limit = Math.min(pdf.numPages, PDF_MAX_PAGES);
    const parts: string[] = [];
    let size = 0;
    for (let i = 1; i <= limit && size < PDF_MAX_TEXT_BYTES; i++) {
      const page = await pdf.getPage(i);
      const tc = await page.getTextContent();
      let line = "";
      for (const it of tc.items as Array<{ str?: string; hasEOL?: boolean }>) {
        if (typeof it.str !== "string") continue;
        line += it.str;
        if (it.hasEOL) line += "\n";
      }
      page.cleanup();
      parts.push(line);
      size += line.length; // chars >= bytes/4; the exact byte cap is applied by capUtf8
    }
    return { text: parts.join("\n\n"), info, pages: pdf.numPages };
  } finally {
    await pdf.loadingTask.destroy().catch(() => {});
  }
}

/** Extracts metadata + text of an original of at most PDF_MAX_BYTES (never throws). */
async function analyze(data: Uint8Array, job: ParseJob, stats: JobStats): Promise<Analysis> {
  const noText = (code: PdfCode, detail?: string): Analysis => {
    stats.errorDetail = detail ?? code;
    return { fields: { error: code }, title: null };
  };
  let ex: Extraction;
  try {
    ex = await extract(data);
  } catch (e) {
    const name = e instanceof Error ? e.name : "";
    const encrypted = name === "PasswordException" || /password/i.test(e instanceof Error ? e.message : "");
    log.warn("pdf extraction failed", { event: encrypted ? "pdf_encrypted" : "pdf_extract_failed", itemId: job.itemId, errorName: name });
    return noText(encrypted ? "pdf_encrypted" : "pdf_extract_failed", name || "unknown");
  }

  const capped = capUtf8(normalizePdfText(ex.text));
  const text = new TextDecoder().decode(capped.bytes);
  const words = wordCountOf(text);
  stats.textChars = text.length;
  if (words === 0) return noText("pdf_no_text");
  const title = cleanPdfTitle(ex.info.Title);
  return {
    title,
    textBytes: capped.bytes,
    fields: {
      title,
      author: cleanPdfString(ex.info.Author),
      lang: cleanPdfLang(ex.info.Language),
      excerpt: pdfExcerpt(text),
      wordCount: words,
      readingMinutes: readingMinutes(words),
    },
  };
}

async function writeText(env: ParserEnv, dir: string, bytes: Uint8Array, job: ParseJob): Promise<void> {
  try {
    await env.CONTENT.put(dir + TEXT_FILE, bytes, { httpMetadata: { contentType: "text/plain; charset=utf-8" } });
  } catch (e) {
    // best effort (spec): the original stays readable without text.txt
    log.warnException("pdf text.txt write failed", e, { event: "pdf_text_write_failed", itemId: job.itemId });
  }
}

export async function processPdfJob(
  env: ParserEnv,
  job: ParseJob,
  stillWanted?: () => Promise<boolean>,
  stats: JobStats = {},
): Promise<ParseResult | null> {
  const contentId = job.pdf!.contentId;
  stats.method = "pdf";
  stats.fallbackOutcome = "none";
  const dir = r2Keys.contentDir(contentId, job.userId);

  let data: Uint8Array;
  try {
    const obj = await env.CONTENT.get(dir + PDF_FILE);
    if (!obj) {
      stats.errorDetail = "pdf_object_missing";
      return failedResult(job, "pdf_missing");
    }
    if (obj.size > PDF_MAX_BYTES) {
      // Too big to hold in the isolate: keep the item readable (original only), no text.
      stats.bytes = obj.size;
      stats.errorDetail = "pdf_too_large";
      return okResult(job, contentId, { error: "pdf_too_large" });
    }
    data = new Uint8Array(await obj.arrayBuffer());
  } catch (e) {
    throw new TransientError(`R2 read failed: ${e instanceof Error ? e.message : String(e)}`);
  }
  stats.bytes = data.byteLength;

  const a = await analyze(data, job, stats);
  if (!a.textBytes) return okResult(job, contentId, a.fields);
  if (stillWanted && !(await stillWanted())) return null;
  await writeText(env, dir, a.textBytes, job);
  return okResult(job, contentId, a.fields);
}

/**
 * Display file name of a fetched PDF (D18): the Content-Disposition `filename*` / `filename`, else the last path
 * segment of the final URL; cleaned like an upload `name` (api.md §5.8) and always ending in `.pdf`.
 */
export function fetchedPdfFileName(disposition: string | undefined, url: string): string {
  let name = "";
  if (disposition) {
    const star = /filename\*\s*=\s*"?[^']*'[^']*'([^;"]+)/i.exec(disposition)?.[1];
    if (star) {
      try {
        name = decodeURIComponent(star.trim());
      } catch {
        name = "";
      }
    }
    if (!name) {
      const m = /(?:^|;)\s*filename\s*=\s*(?:"((?:[^"\\]|\\.)*)"|([^;]*))/i.exec(disposition);
      name = (m?.[1] !== undefined ? m[1].replace(/\\(.)/g, "$1") : (m?.[2] ?? "")).trim();
    }
  }
  if (!name) {
    let seg = "";
    try {
      seg = new URL(url).pathname.split("/").filter(Boolean).pop() ?? "";
      name = decodeURIComponent(seg);
    } catch {
      name = seg;
    }
  }
  // Some servers send a path: keep its last part.
  name = name.split(/[/\\]/).pop() ?? "";
  const cleaned = cleanFileName(name);
  return /\.pdf$/i.test(cleaned) ? cleaned : cleanFileName(`${cleaned}.pdf`);
}

/**
 * An article job whose fetch returned a PDF (decisions D18): store it at `private/{userId}/{newContentId}/document.pdf`,
 * extract it like an uploaded PDF (same caps and `status: "ok"` error codes) and answer a `kind:"pdf"` result. Never
 * uses the shared D1 cache. Returns null when the job was superseded before the writes.
 */
export async function processFetchedPdf(
  env: ParserEnv,
  job: ParseJob,
  res: SafeFetchResult,
  newId: () => string,
  stillWanted?: () => Promise<boolean>,
  stats: JobStats = {},
): Promise<ParseResult | null> {
  stats.method = "pdf";
  stats.httpStatus = res.status;
  stats.bytes = res.bytes.byteLength;
  stats.images = 0;
  const fileName = fetchedPdfFileName(res.contentDisposition, res.url);
  const fileSize = res.bytes.byteLength;
  // The fetch cap (process.ts PDF_FETCH) equals PDF_MAX_BYTES, so every fetched PDF is extracted.
  if (stillWanted && !(await stillWanted())) return null;

  // Fresh contentId per attempt: nothing references this dir until markParsed accepts it.
  const contentId = newId();
  const dir = r2Keys.contentDir(contentId, job.userId);
  // document.pdf is written BEFORE extraction: pdf.js may transfer (detach) the buffer it is given, and writing first
  // avoids holding a second copy of the file for it (memory, D18).
  try {
    await env.CONTENT.put(dir + PDF_FILE, res.bytes, { httpMetadata: { contentType: "application/pdf" } });
  } catch (e) {
    await deletePrefix(env.CONTENT, dir).catch((e2) =>
      log.warnException("private content cleanup failed", e2, { event: "private_cleanup_failed" }),
    );
    throw new TransientError(`r2 put: ${e instanceof Error ? e.message : String(e)}`);
  }
  // A job superseded during extraction is refused by markParsed, and the queue handler then deletes this dir.
  const a = await analyze(res.bytes, job, stats);
  if (a.textBytes) await writeText(env, dir, a.textBytes, job);
  return okResult(job, contentId, {
    ...a.fields,
    title: a.title ?? (fileName.replace(/\.pdf$/i, "") || fileName),
    kind: "pdf",
    fileName,
    fileSize,
  });
}
