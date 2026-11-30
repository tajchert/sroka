import type { CapturedImage } from "@sroka/shared";

/**
 * Runs in the page (self-contained, passed to executeScript; no imports or outer references inside): fetches the
 * page's own same-origin article images in the user's session and returns their bytes, so the parser can use them
 * when its server-side download is walled (e.g. a Cloudflare challenge that answers every request 403).
 * Same origin only: no credentials ever go to another host. Any failure returns [].
 * The limits below are inlined and must equal `LIMITS` in @sroka/shared (test `capture-images.test.ts`).
 */
export async function pageImagesForCapture(): Promise<CapturedImage[]> {
  try {
    const MAX_IMAGES = 12; // LIMITS.maxCapturedImages
    const MAX_ONE = 2 * 1024 * 1024; // LIMITS.maxCapturedImageBytes (decoded)
    const MAX_TOTAL = 5 * 1024 * 1024; // LIMITS.maxCapturedImagesTotalBytes (decoded)
    const MAX_URLS = 10; // CapturedImage.urls max
    const MAX_URL_LENGTH = 4096; // LIMITS.maxUrlLength: a longer alias would make the whole request a 400
    const PARALLEL = 4;
    const DEADLINE_MS = 3000;
    const TYPES = ["image/jpeg", "image/png", "image/gif", "image/webp", "image/avif", "image/bmp"];

    const conn = (navigator as unknown as { connection?: { saveData?: boolean } }).connection;
    if (conn?.saveData) return [];

    const abs = (x: string | null | undefined): string | null => {
      if (!x || !x.trim()) return null;
      try {
        const u = new URL(x.trim(), document.baseURI);
        return (u.protocol === "http:" || u.protocol === "https:") && u.href.length <= MAX_URL_LENGTH ? u.href : null;
      } catch {
        return null;
      }
    };
    // Same splitting as bestFromSrcset (packages/extractor/src/sanitize.ts): URLs may contain commas.
    const srcset = (s: string | null | undefined): { url: string; w: number }[] => {
      const out: { url: string; w: number }[] = [];
      for (const part of (s ?? "").split(/,\s+|,(?=\S+\s+\d)/)) {
        const [url, desc] = part.trim().split(/\s+/);
        const href = abs(url);
        if (!href) continue;
        const w = desc?.endsWith("w") ? parseInt(desc, 10) : desc?.endsWith("x") ? parseFloat(desc) * 1000 : 0;
        out.push({ url: href, w: Number.isFinite(w) ? w : 0 });
      }
      return out;
    };
    const aliases = (img: HTMLImageElement): string[] => {
      const list: (string | null)[] = [abs(img.getAttribute("src")), abs(img.currentSrc)];
      const own = srcset(img.getAttribute("srcset"));
      let best: { url: string; w: number } | undefined;
      for (const c of own) if (!best || c.w >= best.w) best = c;
      if (best) list.push(best.url);
      for (const c of own) list.push(c.url);
      const parent = img.parentElement;
      if (parent && parent.tagName === "PICTURE") {
        for (const source of Array.from(parent.querySelectorAll("source"))) for (const c of srcset(source.getAttribute("srcset"))) list.push(c.url);
      }
      for (const a of ["data-src", "data-lazy-src", "data-original"]) list.push(abs(img.getAttribute(a)));
      return [...new Set(list.filter((x): x is string => !!x))].slice(0, MAX_URLS);
    };

    type Cand = { img: HTMLImageElement; src: string; area: number; inArticle: boolean; order: number };
    const seen = new Set<string>();
    const cands: Cand[] = [];
    Array.from(document.images).forEach((img, order) => {
      if (!img.complete || img.naturalWidth <= 0) return;
      const r = img.getBoundingClientRect();
      const big = (r.width >= 120 && r.height >= 80) || (img.naturalWidth >= 300 && img.naturalHeight >= 150);
      if (!big) return;
      const src = img.currentSrc;
      if (!src || /^(data|blob):/i.test(src)) return;
      let u: URL;
      try {
        u = new URL(src);
      } catch {
        return;
      }
      if (u.origin !== location.origin || /\.svg$/i.test(u.pathname)) return;
      if (seen.has(src)) return;
      seen.add(src);
      cands.push({ img, src, area: r.width * r.height, inArticle: !!img.closest("article, main, [role=main]"), order });
    });
    cands.sort((a, b) => (a.inArticle !== b.inArticle ? (a.inArticle ? -1 : 1) : a.inArticle ? a.order - b.order : b.area - a.area));

    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), DEADLINE_MS);
    const results: ({ bytes: Uint8Array; type: string } | null)[] = cands.map(() => null);
    let next = 0;
    let count = 0;
    let total = 0;
    const worker = async () => {
      while (!ctrl.signal.aborted && count < MAX_IMAGES && total < MAX_TOTAL) {
        const i = next++;
        const c = cands[i];
        if (!c) return;
        try {
          const res = await fetch(c.src, { cache: "force-cache", signal: ctrl.signal });
          const type = (res.headers.get("content-type") ?? "").split(";")[0]!.trim().toLowerCase();
          if (!res.ok || !TYPES.includes(type)) continue;
          if (Number(res.headers.get("content-length") ?? 0) > MAX_ONE) continue;
          const bytes = new Uint8Array(await res.arrayBuffer());
          if (bytes.length === 0 || bytes.length > MAX_ONE) continue;
          results[i] = { bytes, type };
          count++;
          total += bytes.length;
        } catch {
          /* skip this image */
        }
      }
    };
    try {
      await Promise.all(Array.from({ length: PARALLEL }, worker));
    } finally {
      clearTimeout(timer);
    }

    const out: CapturedImage[] = [];
    let sum = 0;
    cands.forEach((c, i) => {
      const r = results[i];
      if (!r || out.length >= MAX_IMAGES || sum + r.bytes.length > MAX_TOTAL) return;
      const urls = aliases(c.img);
      if (!urls.length) return;
      let bin = "";
      // 24576 is a multiple of 3, so each chunk encodes without padding and the pieces concatenate.
      for (let o = 0; o < r.bytes.length; o += 24576) bin += btoa(String.fromCharCode.apply(null, Array.from(r.bytes.subarray(o, o + 24576))));
      sum += r.bytes.length;
      out.push({ urls, contentType: r.type as CapturedImage["contentType"], data: bin });
    });
    return out;
  } catch {
    return [];
  }
}
