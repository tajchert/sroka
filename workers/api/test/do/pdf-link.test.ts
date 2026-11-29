/** markParsed of a fetched-PDF result on an article item (decisions D18): the item becomes a pdf item. */
import { runInDurableObject } from "cloudflare:test";
import { LIMITS, PDF_FILE, r2Keys, uuidv7, type ParseResult } from "@sroka/shared";
import { describe, expect, it } from "vitest";
import type { LibraryDO } from "../../src/library-do.ts";
import { add, freshLibrary, T0, testEnv } from "./helpers.ts";

const URL_ = "https://papers.example/report.pdf";

function pdfResult(contentId: string, over: Partial<ParseResult> = {}): ParseResult {
  return {
    status: "ok",
    parseGen: 1,
    contentId,
    contentPrivate: true,
    title: "Annual Report",
    excerpt: "The quick brown fox",
    siteName: "PDF",
    author: "Jane Doe",
    lang: null,
    wordCount: 120,
    readingMinutes: 1,
    parserVersion: 7,
    kind: "pdf",
    fileName: "report.pdf",
    fileSize: 1234,
    ...over,
  };
}

const keys = async (prefix: string) => (await testEnv.CONTENT.list({ prefix })).objects.map((o) => o.key);

describe("article → pdf conversion (D18)", () => {
  it("turns the article into a pdf item; later refreshes and the sweep send pdf jobs", async () => {
    const { lib, userId } = freshLibrary("pdflink");
    const id = uuidv7();
    await lib.applyOps("d", [add(id, URL_, T0, { title: "Provisional" })]);
    const cid = uuidv7();
    expect(await lib.markParsed(id, pdfResult(cid))).toEqual({ ok: true });
    expect(await lib.getItem(id)).toMatchObject({
      kind: "pdf",
      url: URL_,
      contentId: cid,
      contentPrivate: true,
      fileName: "report.pdf",
      fileSize: 1234,
      siteName: "PDF",
      title: "Annual Report",
      author: "Jane Doe",
      leadImageKey: null,
      parseStatus: "ok",
      parseError: null,
    });

    const r = await lib.applyOps("d", [{ opId: uuidv7(), type: "item.refresh", itemId: id, at: T0 + 1 }]);
    expect(r.parseJobs).toEqual([{ userId, itemId: id, url: URL_, parseGen: 2, force: true, pdf: { contentId: cid } }]);
    const swept = await runInDurableObject(lib, (inst: LibraryDO) =>
      (inst as unknown as { store: { requeueStalePending(a: number, b: number, c: number): unknown[] } }).store.requeueStalePending(Date.now() + 3_600_000, 10, Date.now()),
    );
    expect(swept).toEqual([{ userId, itemId: id, url: URL_, parseGen: 2, pdf: { contentId: cid } }]);
    // the re-extraction (an ordinary pdf-item result) keeps the file fields
    expect(await lib.markParsed(id, pdfResult(cid, { parseGen: 2, kind: undefined, fileName: undefined, fileSize: undefined, error: "pdf_no_text" }))).toEqual({ ok: true });
    expect(await lib.getItem(id)).toMatchObject({ kind: "pdf", fileName: "report.pdf", fileSize: 1234, parseError: "pdf_no_text" });
  });

  it("deletes the item's previous private content dir", async () => {
    const { lib, userId } = freshLibrary("pdflink");
    const id = uuidv7();
    await lib.applyOps("d", [add(id, URL_, T0)]);
    const old = uuidv7();
    await testEnv.CONTENT.put(r2Keys.contentDir(old, userId) + "article.html", "<p>x</p>");
    expect(await lib.markParsed(id, { ...pdfResult(old), kind: undefined, fileName: undefined, fileSize: undefined, siteName: "Example" })).toEqual({ ok: true });
    await lib.applyOps("d", [{ opId: uuidv7(), type: "item.refresh", itemId: id, at: T0 + 1 }]);
    const cid = uuidv7();
    await testEnv.CONTENT.put(r2Keys.contentDir(cid, userId) + PDF_FILE, "%PDF-1.4");
    expect(await lib.markParsed(id, pdfResult(cid, { parseGen: 2 }))).toEqual({ ok: true });
    expect(await keys(r2Keys.contentDir(old, userId))).toEqual([]);
    expect(await keys(r2Keys.contentDir(cid, userId))).toEqual([r2Keys.contentDir(cid, userId) + PDF_FILE]);
  });

  it("over the PDF quota: refused, item failed with storage_full and still an article", async () => {
    const { lib } = freshLibrary("pdflink");
    const up = await lib.addPdf("d", {
      itemId: uuidv7(), url: "https://sroka.app/pdf/" + "c".repeat(64), title: "big", fileName: "big.pdf",
      fileSize: LIMITS.maxPdfStorageBytes - 1000, contentId: uuidv7(), tags: [], source: "api", at: Date.now(),
    });
    expect(up.ok).toBe(true);
    const id = uuidv7();
    await lib.applyOps("d", [add(id, URL_, T0)]);
    expect(await lib.markParsed(id, pdfResult(uuidv7(), { fileSize: 1001 }))).toEqual({ ok: false, error: "storage_full" });
    expect(await lib.getItem(id)).toMatchObject({ kind: "article", contentId: null, fileName: null, parseStatus: "failed", parseError: "storage_full" });
    // exactly at the limit is fine (same rule as the upload)
    await lib.applyOps("d", [{ opId: uuidv7(), type: "item.refresh", itemId: id, at: T0 + 1 }]);
    expect(await lib.markParsed(id, pdfResult(uuidv7(), { parseGen: 2, fileSize: 1000 }))).toEqual({ ok: true });
    expect((await lib.getItem(id))!.kind).toBe("pdf");
  });

  it("stale gen, deleted item and malformed pdf results are refused without changes", async () => {
    const { lib } = freshLibrary("pdflink");
    const id = uuidv7();
    await lib.applyOps("d", [add(id, URL_, T0)]);
    expect(await lib.markParsed(id, pdfResult(uuidv7(), { parseGen: 0 }))).toEqual({ ok: false });
    expect(await lib.markParsed(id, pdfResult(uuidv7(), { contentPrivate: false }))).toEqual({ ok: false });
    expect(await lib.markParsed(id, pdfResult(uuidv7(), { fileName: undefined }))).toEqual({ ok: false });
    expect(await lib.getItem(id)).toMatchObject({ kind: "article", parseStatus: "pending", contentId: null });
    await lib.applyOps("d", [{ opId: uuidv7(), type: "item.delete", itemId: id, at: T0 + 1 }]);
    expect(await lib.markParsed(id, pdfResult(uuidv7()))).toEqual({ ok: false });
  });
});
