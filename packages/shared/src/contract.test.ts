import { describe, expect, it } from "vitest";
import { CreateItemRequest, PushTokenRequest, toApiError } from "./api.ts";
import { pairWins } from "./lww.ts";
import { tagKey } from "./model.ts";
import { cleanFileName, ParseJobSchema, ParseResultSchema } from "./parse.ts";

const CID = "0192f3c4-1111-7222-8333-444455556666";
const meta = { title: null, excerpt: null, siteName: null, author: null, lang: null, wordCount: null, readingMinutes: null, parserVersion: 1 };

describe("toApiError", () => {
  it("maps a lone invalid_url issue to {error:'invalid_url'}", () => {
    const r = CreateItemRequest.safeParse({ url: "javascript:alert(1)" });
    expect(r.success).toBe(false);
    if (!r.success) expect(toApiError(r.error)).toEqual({ error: "invalid_url" });
  });
  it("other failures → invalid_request with issues", () => {
    const r = CreateItemRequest.safeParse({ url: "javascript:alert(1)", tags: "nope" });
    expect(r.success).toBe(false);
    if (!r.success) {
      const e = toApiError(r.error);
      expect(e.error).toBe("invalid_request");
      expect(e.issues?.length).toBe(2);
    }
  });
});

describe("ParseResult invariants", () => {
  it("contentId required for ok/partial, absent for failed", () => {
    expect(ParseResultSchema.safeParse({ ...meta, status: "ok", parseGen: 1, contentId: CID, contentPrivate: false }).success).toBe(true);
    expect(ParseResultSchema.safeParse({ ...meta, status: "partial", parseGen: 1, contentPrivate: false }).success).toBe(false);
    expect(ParseResultSchema.safeParse({ ...meta, status: "failed", parseGen: 1, contentId: CID, contentPrivate: false }).success).toBe(false);
    expect(ParseResultSchema.safeParse({ ...meta, status: "failed", parseGen: 1, contentPrivate: false, error: "http_404" }).success).toBe(true);
  });
  it("kind pdf (D18): ok/partial, private, with fileName + fileSize; file fields only with it", () => {
    const pdf = { ...meta, status: "ok", parseGen: 1, contentId: CID, contentPrivate: true, kind: "pdf", fileName: "a.pdf", fileSize: 10 };
    expect(ParseResultSchema.safeParse(pdf).success).toBe(true);
    expect(ParseResultSchema.safeParse({ ...pdf, contentPrivate: false }).success).toBe(false);
    expect(ParseResultSchema.safeParse({ ...pdf, fileSize: undefined }).success).toBe(false);
    expect(ParseResultSchema.safeParse({ ...pdf, fileName: "" }).success).toBe(false);
    expect(ParseResultSchema.safeParse({ ...pdf, status: "failed", contentId: undefined }).success).toBe(false);
    expect(ParseResultSchema.safeParse({ ...pdf, kind: undefined }).success).toBe(false);
    expect(ParseResultSchema.safeParse({ ...pdf, kind: "article" }).success).toBe(false);
  });
  it("cleanFileName (shared by the upload route and fetched PDFs)", () => {
    expect(cleanFileName("a/b\\c:d.pdf")).toBe("a_b_c_d.pdf");
    expect(cleanFileName(" ​ ")).toBe("document.pdf");
  });
  it("job carries parseGen", () => {
    const job = { userId: "u1", itemId: CID, url: "https://a.b/" };
    expect(ParseJobSchema.safeParse(job).success).toBe(false);
    expect(ParseJobSchema.safeParse({ ...job, parseGen: 3 }).success).toBe(true);
  });
});

describe("tags", () => {
  it("tagKey folds non-ASCII case", () => {
    expect(tagKey("  Żółw ")).toBe(tagKey("żółw"));
    expect(tagKey("Éte")).toBe("éte");
    expect(tagKey("Machine   Learning")).toBe("machine learning");
  });
  it("pairWins uses (at, dev) like item fields", () => {
    expect(pairWins({ at: 10, dev: "a" }, undefined)).toBe(true);
    expect(pairWins({ at: 10, dev: "a" }, { at: 10, dev: "b" })).toBe(false);
    expect(pairWins({ at: 10, dev: "c" }, { at: 10, dev: "b" })).toBe(true);
    expect(pairWins({ at: 9, dev: "z" }, { at: 10, dev: "a" })).toBe(false);
  });
});

describe("PushTokenRequest", () => {
  it("accepts fcm and apns bodies", () => {
    expect(PushTokenRequest.parse({ platform: "fcm", token: "abc:def" })).toEqual({ platform: "fcm", token: "abc:def" });
    // apns-only keys on an fcm body (e.g. explicit nulls) are stripped
    expect(PushTokenRequest.parse({ platform: "fcm", token: "t", apnsEnvironment: null, apnsTopic: null })).toEqual({ platform: "fcm", token: "t" });
    const apns = { platform: "apns", token: "a1B2", apnsEnvironment: "sandbox", apnsTopic: "app.sroka.dev" };
    expect(PushTokenRequest.parse(apns)).toEqual(apns);
  });
  it("rejects bad bodies", () => {
    const bad = [
      {},
      { platform: "gcm", token: "x" },
      { platform: "fcm", token: "" },
      { platform: "fcm", token: "x".repeat(4097) },
      { platform: "apns", token: "zz", apnsEnvironment: "sandbox", apnsTopic: "app.sroka" },
      { platform: "apns", token: "ab", apnsTopic: "app.sroka" },
      { platform: "apns", token: "ab", apnsEnvironment: "production" },
      { platform: "apns", token: "ab", apnsEnvironment: "dev", apnsTopic: "app.sroka" },
      { platform: "apns", token: "ab", apnsEnvironment: "production", apnsTopic: "com.other" },
    ];
    for (const b of bad) expect(PushTokenRequest.safeParse(b).success, JSON.stringify(b)).toBe(false);
  });
});
