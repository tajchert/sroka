/**
 * Captured images travel with the raw capture (`raw/{userId}/{itemId}.html.gz`): the API appends one block
 * `<script type="application/json" id="sroka-captured-images">[CapturedImage…]</script>` at the very end of the HTML,
 * so the raw key's lifecycle stays the same. The parser splits it off at byte level before decoding the HTML
 * (memory: the HTML string never holds the base64). Only a block that ends the document counts.
 */
import { CapturedImage } from "./api.ts";

export const CAPTURED_IMAGES_ID = "sroka-captured-images";
const OPEN = `<script type="application/json" id="${CAPTURED_IMAGES_ID}">`;
const CLOSE = "</script>";
const enc = new TextEncoder();
const OPEN_BYTES = enc.encode(OPEN);
const CLOSE_BYTES = enc.encode(CLOSE);

/** HTML with the images block appended (none when `images` is empty). `<` is escaped so the JSON cannot close the tag. */
export function appendCapturedImages(html: string, images: readonly CapturedImage[]): string {
  if (images.length === 0) return html;
  return `${html}${OPEN}${JSON.stringify(images).replace(/</g, "\\u003c")}${CLOSE}`;
}

/**
 * The suffix `appendCapturedImages` adds, as separate strings (open tag, one JSON per image with commas and brackets,
 * close tag) whose join equals it, so a writer can stream them without one big concatenated string. Empty when no images.
 */
export function capturedImagesBlockParts(images: readonly CapturedImage[]): string[] {
  if (images.length === 0) return [];
  const parts = [`${OPEN}[`];
  images.forEach((img, i) => parts.push((i ? "," : "") + JSON.stringify(img).replace(/</g, "\\u003c")));
  parts.push(`]${CLOSE}`);
  return parts;
}

function endsWith(bytes: Uint8Array, end: number, tail: Uint8Array): boolean {
  if (end < tail.length) return false;
  for (let i = 0; i < tail.length; i++) if (bytes[end - tail.length + i] !== tail[i]) return false;
  return true;
}

function lastIndexOf(bytes: Uint8Array, needle: Uint8Array, before: number): number {
  outer: for (let i = Math.min(before, bytes.length) - needle.length; i >= 0; i--) {
    for (let j = 0; j < needle.length; j++) if (bytes[i + j] !== needle[j]) continue outer;
    return i;
  }
  return -1;
}

/**
 * Splits a trailing images block off raw UTF-8 HTML bytes (trailing ASCII whitespace allowed). `html` is a view
 * of the input without the block; `imagesJson` is null when the document does not end with one.
 */
export function splitCapturedImagesBytes(raw: Uint8Array): { html: Uint8Array; imagesJson: string | null } {
  let end = raw.length;
  while (end > 0 && (raw[end - 1] === 0x20 || raw[end - 1] === 0x0a || raw[end - 1] === 0x0d || raw[end - 1] === 0x09)) end--;
  if (!endsWith(raw, end, CLOSE_BYTES)) return { html: raw, imagesJson: null };
  const start = lastIndexOf(raw, OPEN_BYTES, end - CLOSE_BYTES.length);
  if (start < 0) return { html: raw, imagesJson: null };
  const json = new TextDecoder().decode(raw.subarray(start + OPEN_BYTES.length, end - CLOSE_BYTES.length));
  // The block's JSON escapes "<", so a "</script>" between OPEN and the end means OPEN belonged to something else.
  if (json.includes(CLOSE)) return { html: raw, imagesJson: null };
  return { html: raw.subarray(0, start), imagesJson: json };
}

/** Lenient parse of a block's JSON: invalid entries are dropped, malformed JSON gives []. */
export function parseCapturedImages(json: string | null): CapturedImage[] {
  if (!json) return [];
  let v: unknown;
  try {
    v = JSON.parse(json);
  } catch {
    return [];
  }
  if (!Array.isArray(v)) return [];
  const out: CapturedImage[] = [];
  for (const x of v) {
    const r = CapturedImage.safeParse(x);
    if (r.success) out.push(r.data);
  }
  return out;
}

/** Decoded size of standard base64 without decoding it. */
export function base64DecodedLength(data: string): number {
  const pad = data.endsWith("==") ? 2 : data.endsWith("=") ? 1 : 0;
  return Math.floor((data.length * 3) / 4) - pad;
}

/** Standard base64 → bytes (throws on invalid input). */
export function decodeBase64(data: string): Uint8Array {
  const bin = atob(data);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}
