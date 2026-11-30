import { describe, expect, it } from "vitest";
import {
  appendCapturedImages,
  base64DecodedLength,
  CAPTURED_IMAGES_ID,
  capturedImagesBlockParts,
  decodeBase64,
  parseCapturedImages,
  splitCapturedImagesBytes,
} from "./captured-images.ts";
import { CreateItemRequest, type CapturedImage } from "./api.ts";

const enc = new TextEncoder();
const dec = new TextDecoder();
const img: CapturedImage = { urls: ["https://ex.com/a.png", "https://ex.com/a-2x.png?x=<b>"], contentType: "image/png", data: "iVBORw0KGgo=" };

describe("captured images block", () => {
  it("round-trips through bytes and leaves the html untouched", () => {
    const html = "<!doctype html><html><body><p>héllo</p></body></html>";
    const raw = enc.encode(appendCapturedImages(html, [img]));
    const { html: h, imagesJson } = splitCapturedImagesBytes(raw);
    expect(dec.decode(h)).toBe(html);
    expect(parseCapturedImages(imagesJson)).toEqual([img]);
  });

  it("escapes < so the JSON cannot close the script", () => {
    const out = appendCapturedImages("<p>x</p>", [img]);
    expect(out.slice(out.indexOf(CAPTURED_IMAGES_ID))).not.toMatch(/<b>/);
  });

  it("block parts join to the appended suffix", () => {
    const imgs = [img, { ...img, data: "AAAA" }];
    const html = "<p>é</p>";
    expect(html + capturedImagesBlockParts(imgs).join("")).toBe(appendCapturedImages(html, imgs));
    expect(capturedImagesBlockParts([])).toEqual([]);
  });

  it("appends nothing for no images", () => {
    expect(appendCapturedImages("<p>x</p>", [])).toBe("<p>x</p>");
  });

  it("ignores a block that does not end the document", () => {
    const html = `<p>a</p><script type="application/json" id="${CAPTURED_IMAGES_ID}">[]</script><p>b</p>`;
    const r = splitCapturedImagesBytes(enc.encode(html));
    expect(r.imagesJson).toBeNull();
    expect(dec.decode(r.html)).toBe(html);
  });

  it("ignores a trailing script whose opening tag is an earlier block", () => {
    const html = `<script type="application/json" id="${CAPTURED_IMAGES_ID}">[]</script><script>x</script>`;
    expect(splitCapturedImagesBytes(enc.encode(html)).imagesJson).toBeNull();
  });

  it("allows trailing whitespace and parses leniently", () => {
    const raw = enc.encode(`<p>a</p><script type="application/json" id="${CAPTURED_IMAGES_ID}">[{"urls":["nope"]},${JSON.stringify(img)}]</script>\n`);
    const r = splitCapturedImagesBytes(raw);
    expect(dec.decode(r.html)).toBe("<p>a</p>");
    expect(parseCapturedImages(r.imagesJson)).toEqual([img]);
    expect(parseCapturedImages("{not json")).toEqual([]);
    expect(parseCapturedImages(null)).toEqual([]);
  });
});

describe("base64 helpers", () => {
  it("computes decoded length without decoding", () => {
    for (const s of ["", "a", "ab", "abc", "abcd", "abcde"]) {
      const b64 = btoa(s);
      expect(base64DecodedLength(b64)).toBe(s.length);
      expect(dec.decode(decodeBase64(b64))).toBe(s);
    }
  });
});

describe("CreateItemRequest.images", () => {
  it("accepts valid images and rejects SVG / bad base64", () => {
    expect(CreateItemRequest.safeParse({ url: "https://ex.com/", html: "<p/>", images: [img] }).success).toBe(true);
    expect(CreateItemRequest.safeParse({ url: "https://ex.com/", html: "<p/>", images: [{ ...img, contentType: "image/svg+xml" }] }).success).toBe(false);
    expect(CreateItemRequest.safeParse({ url: "https://ex.com/", html: "<p/>", images: [{ ...img, data: "not base64!" }] }).success).toBe(false);
  });
});
