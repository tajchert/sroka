/** Article jobs whose fetch returns a PDF (decisions D18): stored as a private document.pdf, answered as `kind:"pdf"`. */
import { env as rawEnv } from "cloudflare:workers";
import { ParseResultSchema, PDF_FILE, r2Keys, type ParseJob, type ParseResult } from "@sroka/shared";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import type { ParserEnv } from "../src/env.ts";
import { fetchedPdfFileName, PDF_MAX_BYTES } from "../src/pdf.ts";
import { PDF_FETCH } from "../src/process.ts";
import { migrateD1 } from "./d1.ts";
import { buildPdf } from "./pdf-fixture.ts";

const base = rawEnv as unknown as ParserEnv;
const ITEM = "0192f3c4-1111-7000-8000-0000000000ee";
const URL_ = "https://example.com/papers/report.pdf";
const job = (over: Partial<ParseJob> = {}): ParseJob => ({ userId: "u1", itemId: ITEM, url: URL_, parseGen: 4, ...over });

let marked: ParseResult[];
let markOk: boolean;
let markError: "storage_full" | undefined;
const env = (): ParserEnv => ({
  ...base,
  LIBRARY: {
    getByName: () => ({
      markParsed: async (_id: string, r: ParseResult) => (marked.push(r), markError ? { ok: markOk, error: markError } : { ok: markOk }),
      parseWanted: async () => true,
      reemitContentRefs: async () => ({ refs: 0, pending: 0 }),
    }),
  },
});
const msg = (body: unknown) => ({ body, attempts: 1, ack: vi.fn(), retry: vi.fn() });
const run = (m: ReturnType<typeof msg>) => worker.queue({ queue: "sroka-parse", messages: [m] } as never, env());
const attempts = () => base.DB.prepare("SELECT * FROM parse_attempts ORDER BY created_at DESC").all<Record<string, unknown>>().then((r) => r.results);
const privateKeys = async () => (await base.CONTENT.list({ prefix: "private/u1/" })).objects.map((o) => o.key);

function stub(res: () => Response) {
  vi.spyOn(globalThis, "fetch").mockImplementation((async (u: string) => (u === URL_ ? res() : new Response("nf", { status: 404 }))) as never);
}
const body = "The quick brown fox jumps over the lazy dog. ";

beforeAll(async () => {
  await migrateD1(base.DB);
});
beforeEach(async () => {
  marked = [];
  markOk = true;
  markError = undefined;
  await base.DB.exec("DELETE FROM content");
  await base.DB.exec("DELETE FROM parse_attempts");
  const l = await base.CONTENT.list({ prefix: "private/" });
  await Promise.all(l.objects.map((o) => base.CONTENT.delete(o.key)));
});
afterEach(() => vi.restoreAllMocks());

describe("fetched PDF links (D18)", () => {
  it("application/pdf: stores document.pdf + text.txt privately and answers kind pdf", async () => {
    const pdf = buildPdf({ pages: [body.repeat(3)], title: "Annual Report", author: "Jane Doe" });
    stub(() => new Response(pdf, { headers: { "content-type": "application/pdf", "content-disposition": 'attachment; filename="Annual 2026.pdf"' } }));
    const m = msg(job());
    await run(m);
    expect(m.ack).toHaveBeenCalled();
    const r = marked[0]!;
    expect(ParseResultSchema.parse(r)).toBeTruthy();
    expect(r).toMatchObject({
      status: "ok",
      kind: "pdf",
      contentPrivate: true,
      fileName: "Annual 2026.pdf",
      fileSize: pdf.byteLength,
      title: "Annual Report",
      author: "Jane Doe",
      siteName: "PDF",
      excerpt: expect.stringMatching(/^The quick brown fox/),
    });
    expect(r.error).toBeUndefined();
    expect(r.leadImageKey).toBeUndefined();
    const dir = r2Keys.contentDir(r.contentId!, "u1");
    const doc = (await base.CONTENT.get(dir + PDF_FILE))!;
    expect(doc.size).toBe(pdf.byteLength);
    expect(doc.httpMetadata?.contentType).toBe("application/pdf");
    expect(await (await base.CONTENT.get(dir + "text.txt"))!.text()).toContain("quick brown fox");
    // never in the shared cache
    expect(await base.DB.prepare("SELECT COUNT(*) AS n FROM content").first<{ n: number }>()).toEqual({ n: 0 });
    const a = (await attempts())[0]!;
    expect(a).toMatchObject({ method: "pdf", domain: "example.com", url: null, status: "ok", error_code: null });
  });

  it("octet-stream with %PDF- magic: title falls back to the file name from the URL", async () => {
    const pdf = buildPdf({ pages: ["some words here"] });
    stub(() => new Response(pdf, { headers: { "content-type": "application/octet-stream" } }));
    await run(msg(job({ force: true })));
    expect(marked[0]).toMatchObject({ status: "ok", kind: "pdf", fileName: "report.pdf", title: "report", wordCount: 3 });
  });

  it("over 20 MiB (the extraction cap): failed too_large, nothing stored", async () => {
    expect(PDF_FETCH.maxBytes).toBe(PDF_MAX_BYTES);
    stub(() => new Response("%PDF-1.4", { headers: { "content-type": "application/pdf", "content-length": String(PDF_MAX_BYTES + 1) } }));
    await run(msg(job()));
    expect(marked[0]).toMatchObject({ status: "failed", error: "too_large" });
    expect(marked[0]!.kind).toBeUndefined();
    expect(await privateKeys()).toEqual([]);
  });

  it("an HTML page mislabelled application/pdf is parsed as an article", async () => {
    const page = `<html><head><title>Real page</title></head><body><article><h1>Real page</h1><p>${body.repeat(30)}</p></article></body></html>`;
    stub(() => new Response(page, { headers: { "content-type": "application/pdf" } }));
    await run(msg(job()));
    expect(marked[0]).toMatchObject({ status: "ok" });
    expect(marked[0]!.kind).toBeUndefined();
    expect(marked[0]!.contentPrivate).toBe(false);
  });

  it("over the PDF quota: the attempt is reported as failed storage_full, and the dir is deleted", async () => {
    markOk = false;
    markError = "storage_full";
    stub(() => new Response(buildPdf({ pages: ["hello world"] }), { headers: { "content-type": "application/pdf" } }));
    await run(msg(job()));
    expect(marked[0]).toMatchObject({ status: "ok", kind: "pdf" });
    expect(await attempts()).toEqual([expect.objectContaining({ method: "pdf", status: "failed", error_code: "storage_full" })]);
    expect(await privateKeys()).toEqual([]);
  });

  it("a capture with no text whose fetched PDF is over the cap: failed too_large", async () => {
    const rawKey = r2Keys.raw("u1", ITEM);
    const gz = await new Response(new Blob(["<html><body></body></html>"]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
    await base.CONTENT.put(rawKey, gz);
    stub(() => new Response("%PDF-1.4", { headers: { "content-type": "application/pdf", "content-length": String(PDF_MAX_BYTES + 1) } }));
    await run(msg(job({ rawKey })));
    expect(marked[0]).toMatchObject({ status: "failed", error: "too_large" });
    await base.CONTENT.delete(rawKey);
  });

  it("extraction failure still converts: ok + pdf_extract_failed, original stored", async () => {
    const junk = new TextEncoder().encode("%PDF-1.4\nthis is not really a pdf at all\n");
    stub(() => new Response(junk, { headers: { "content-type": "application/pdf" } }));
    await run(msg(job()));
    const r = marked[0]!;
    expect(r).toMatchObject({ status: "ok", kind: "pdf", error: "pdf_extract_failed", fileName: "report.pdf", title: "report", wordCount: null });
    expect((await base.CONTENT.get(r2Keys.contentDir(r.contentId!, "u1") + PDF_FILE))!.size).toBe(junk.byteLength);
  });

  it("a rejected result (stale gen / deleted item) deletes the dir it wrote", async () => {
    markOk = false;
    stub(() => new Response(buildPdf({ pages: ["hello world"] }), { headers: { "content-type": "application/pdf" } }));
    await run(msg(job()));
    expect(marked[0]).toMatchObject({ kind: "pdf" });
    expect(await privateKeys()).toEqual([]);
  });

  it("a capture with no text (Chrome PDF viewer) falls back to the fetch and converts", async () => {
    const rawKey = r2Keys.raw("u1", ITEM);
    const page = `<html><body><embed type="application/pdf" src="about:blank"></body></html>`;
    const gz = await new Response(new Blob([page]).stream().pipeThrough(new CompressionStream("gzip"))).arrayBuffer();
    await base.CONTENT.put(rawKey, gz);
    stub(() => new Response(buildPdf({ pages: [body], title: "Captured" }), { headers: { "content-type": "application/pdf" } }));
    await run(msg(job({ rawKey })));
    expect(marked[0]).toMatchObject({ status: "ok", kind: "pdf", title: "Captured", contentPrivate: true });
    await base.CONTENT.delete(rawKey);
  });
});

describe("fetchedPdfFileName", () => {
  it("prefers filename*, then filename, then the URL path; always ends in .pdf", () => {
    expect(fetchedPdfFileName(`attachment; filename="a.pdf"; filename*=UTF-8''Za%C5%BC%C3%B3%C5%82%C4%87.pdf`, URL_)).toBe("Zażółć.pdf");
    expect(fetchedPdfFileName(`inline; filename="q\\"uote.pdf"`, URL_)).toBe('q"uote.pdf');
    expect(fetchedPdfFileName("inline; filename=plain.PDF", URL_)).toBe("plain.PDF");
    expect(fetchedPdfFileName('attachment; filename="/tmp/x.pdf"', URL_)).toBe("x.pdf");
    expect(fetchedPdfFileName("inline", "https://a.com/files/My%20Doc.pdf?x=1")).toBe("My Doc.pdf");
    expect(fetchedPdfFileName(undefined, "https://a.com/download")).toBe("download.pdf");
    expect(fetchedPdfFileName(undefined, "https://a.com/")).toBe("document.pdf");
    expect(fetchedPdfFileName(undefined, "https://a.com/%E0%A4%A.pdf")).toBe("%E0%A4%A.pdf");
  });
});
