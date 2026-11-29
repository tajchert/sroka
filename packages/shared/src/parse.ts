import { z } from "zod";
import { LIMITS } from "./limits.ts";
import { ParseStatus } from "./model.ts";

/** Bump when extraction output changes meaningfully (invalidates the shared D1 content cache). */
export const PARSER_VERSION = 7;

/** Message on queue `sroka-parse` (producer: sroka-api, consumer: sroka-parser). */
export const ParseJobSchema = z.object({
  userId: z.string().min(1),
  itemId: z.uuid(),
  /** URL as saved (parser normalizes again for the cache lookup). */
  url: z.string().min(1),
  /** R2 key of captured HTML (`raw/{userId}/{itemId}.html.gz`, gzip). Present → private content. */
  rawKey: z.string().optional(),
  /**
   * Uploaded PDF (item kind "pdf"): the original is already stored at
   * `r2Keys.contentDir(pdf.contentId, userId) + PDF_FILE`. The parser only extracts metadata/text from it
   * (never fetches `url`) and answers with `contentId = pdf.contentId`, `contentPrivate: true`.
   */
  pdf: z.object({ contentId: z.uuid() }).optional(),
  /** Skip the shared cache (item.refresh). */
  force: z.boolean().optional(),
  /**
   * items.parse_gen at enqueue time (the DO increments it on every enqueue and returns it with the job).
   * Echoed in ParseResult; markParsed ignores results whose parseGen != the item's current parse_gen.
   */
  parseGen: z.number().int().nonnegative(),
});
export type ParseJob = z.infer<typeof ParseJobSchema>;

/**
 * Argument of the RPC `LibraryDO.markParsed(itemId, result)`.
 * Invariant: `contentId` required for ok/partial, absent for failed. A failed result only updates
 * parse_status/parse_error (+seq); it never touches content_id, content_private or metadata.
 */
export const ParseResultSchema = z
  .object({
    status: ParseStatus.exclude(["pending"]),
    /** ParseJob.parseGen echoed back (stale results are ignored). */
    parseGen: z.number().int().nonnegative(),
    /** Content package id: required for ok/partial, absent for failed. */
    contentId: z.uuid().optional(),
    /** true → R2 prefix private/{userId}/{contentId}/, false → content/{contentId}/. */
    contentPrivate: z.boolean(),
    title: z.string().nullable(),
    excerpt: z.string().nullable(),
    siteName: z.string().nullable(),
    author: z.string().nullable(),
    lang: z.string().nullable(),
    wordCount: z.number().int().nonnegative().nullable(),
    readingMinutes: z.number().int().nonnegative().nullable(),
    /**
     * Thumbnail file path RELATIVE to the content dir (normally "thumb.webp"), or absent.
     * The API turns it into a signed `leadImageUrl`.
     */
    leadImageKey: z.string().optional(),
    /** Short machine-ish reason for failed/partial, e.g. "http_404", "timeout", "not_html", "extract_failed". */
    error: z.string().optional(),
    parserVersion: z.number().int().positive(),
    /**
     * `"pdf"`: the fetched URL served a PDF (decisions D18). The parser stored it as `document.pdf` in the private dir
     * `contentId`; markParsed turns an `article` item into a `pdf` item (`fileName`, `fileSize`). Absent otherwise.
     */
    kind: z.literal("pdf").optional(),
    /** With `kind:"pdf"`: display file name (cleaned like the upload `name`, api.md §5.8). */
    fileName: z.string().min(1).max(LIMITS.maxFileNameLength).optional(),
    /** With `kind:"pdf"`: size of the stored `document.pdf` in bytes. */
    fileSize: z.number().int().nonnegative().optional(),
  })
  .superRefine((r, ctx) => {
    if (r.kind === "pdf" && (r.status === "failed" || !r.contentPrivate || r.fileName === undefined || r.fileSize === undefined)) {
      ctx.addIssue({ code: "custom", path: ["kind"], message: "a pdf result must be ok/partial, private, with fileName and fileSize" });
    }
    if (r.kind === undefined && (r.fileName !== undefined || r.fileSize !== undefined)) {
      ctx.addIssue({ code: "custom", path: ["fileName"], message: "fileName/fileSize only with kind pdf" });
    }
    if (r.status === "failed" ? r.contentId !== undefined : r.contentId === undefined) {
      ctx.addIssue({
        code: "custom",
        path: ["contentId"],
        message: r.status === "failed" ? "contentId must be absent when failed" : "contentId required when ok/partial",
      });
    }
  });
export type ParseResult = z.infer<typeof ParseResultSchema>;

/** Offline package manifest.json (design §7.3). */
export const PackageManifest = z.object({
  format: z.literal(1),
  contentId: z.uuid(),
  parserVersion: z.number().int(),
  title: z.string().nullable(),
  byline: z.string().nullable(),
  siteName: z.string().nullable(),
  lang: z.string().nullable(),
  wordCount: z.number().int(),
  readingMinutes: z.number().int(),
  files: z.array(z.object({ path: z.string(), sha256: z.string(), bytes: z.number().int() })),
});
export type PackageManifest = z.infer<typeof PackageManifest>;

/**
 * Display file name of a PDF (upload `name`, api.md §5.8; Content-Disposition / URL of a fetched PDF, D18): control and
 * format (bidi, zero-width) characters removed, `/ \\ :` replaced by `_`, trimmed, truncated to maxFileNameLength keeping
 * a trailing ".pdf" and never splitting a surrogate pair. Empty → "document.pdf".
 */
export function cleanFileName(raw: string): string {
  let name = raw
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]/g, "")
    .replace(/\p{Cf}/gu, "")
    .replace(/[/\\:]/g, "_")
    .trim();
  const max = LIMITS.maxFileNameLength;
  if (name.length > max) {
    const ext = /\.pdf$/i.test(name) ? name.slice(-4) : "";
    let cut = max - ext.length;
    const last = name.charCodeAt(cut - 1);
    if (last >= 0xd800 && last <= 0xdbff) cut--; // would leave a lone high surrogate
    name = name.slice(0, cut) + ext;
  }
  return name === "" ? "document.pdf" : name;
}

/** R2 key helpers (design §7.3 / decisions D6–D7). */
/** File name of an uploaded PDF's original inside its (private) content dir. */
export const PDF_FILE = "document.pdf";

export const r2Keys = {
  contentDir: (contentId: string, privateUserId?: string | null) =>
    privateUserId ? `private/${privateUserId}/${contentId}/` : `content/${contentId}/`,
  raw: (userId: string, itemId: string) => `raw/${userId}/${itemId}.html.gz`,
  upload: (userId: string, importId: string) => `uploads/${userId}/${importId}`,
  privatePrefix: (userId: string) => `private/${userId}/`,
  rawPrefix: (userId: string) => `raw/${userId}/`,
  uploadsPrefix: (userId: string) => `uploads/${userId}/`,
} as const;
