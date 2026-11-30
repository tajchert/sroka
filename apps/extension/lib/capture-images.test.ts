// @vitest-environment jsdom
import { LIMITS } from "@sroka/shared";
import { afterEach, describe, expect, it, vi } from "vitest";
import { pageImagesForCapture } from "./capture-images.ts";

const ORIGIN = "https://blog.example";
const png = (n = 8) => new Response(new Uint8Array(n).fill(7), { headers: { "content-type": "image/png" } });

function addImg(src: string, o: { w?: number; h?: number; nw?: number; nh?: number; attrs?: Record<string, string>; parent?: Element } = {}) {
  const img = document.createElement("img");
  img.setAttribute("src", src);
  for (const [k, v] of Object.entries(o.attrs ?? {})) img.setAttribute(k, v);
  const { w = 600, h = 400, nw = 1200, nh = 800 } = o;
  Object.defineProperty(img, "complete", { value: true, configurable: true });
  Object.defineProperty(img, "naturalWidth", { value: nw });
  Object.defineProperty(img, "naturalHeight", { value: nh });
  Object.defineProperty(img, "currentSrc", { value: new URL(src, ORIGIN).href, configurable: true });
  img.getBoundingClientRect = () => ({ width: w, height: h }) as DOMRect;
  (o.parent ?? document.body).append(img);
  return img;
}

const setup = (impl: (url: string) => Response | Promise<Response> = () => png()) => {
  vi.stubGlobal("location", new URL(`${ORIGIN}/post`));
  if (!document.querySelector("base")) document.head.append(Object.assign(document.createElement("base"), { href: `${ORIGIN}/post` }));
  const f = vi.fn(async (u: string, _init?: RequestInit) => impl(u));
  vi.stubGlobal("fetch", f);
  return f;
};

afterEach(() => {
  vi.unstubAllGlobals();
  document.body.innerHTML = "";
});

describe("pageImagesForCapture", () => {
  it("keeps only same-origin, big enough, non-svg/data images; skips on saveData", async () => {
    const f = setup();
    addImg("/ok.png");
    addImg("https://cdn.other.com/x.png");
    addImg("/icon.png", { w: 20, h: 20, nw: 20, nh: 20 });
    addImg("/vector.svg");
    addImg("data:image/png;base64,AAAA");
    const notLoaded = addImg("/lazy.png");
    Object.defineProperty(notLoaded, "complete", { value: false });
    const out = await pageImagesForCapture();
    expect(out.map((i) => i.urls[0])).toEqual([`${ORIGIN}/ok.png`]);
    expect(f.mock.calls.map((c) => c[0])).toEqual([`${ORIGIN}/ok.png`]);
    expect(f.mock.calls[0]![1]).toMatchObject({ cache: "force-cache" });
    expect(out[0]).toMatchObject({ contentType: "image/png", data: btoa(String.fromCharCode(...new Array(8).fill(7))) });

    vi.stubGlobal("navigator", { connection: { saveData: true } });
    f.mockClear();
    expect(await pageImagesForCapture()).toEqual([]);
    expect(f).not.toHaveBeenCalled();
  });

  it("orders article images first (DOM order), then the rest by rendered area", async () => {
    setup();
    addImg("/small.png", { w: 200, h: 100 });
    const article = document.createElement("article");
    document.body.append(article);
    addImg("/a1.png", { w: 300, h: 200, parent: article });
    addImg("/huge.png", { w: 900, h: 900 });
    addImg("/a2.png", { w: 800, h: 600, parent: article });
    const out = await pageImagesForCapture();
    expect(out.map((i) => new URL(i.urls[0]!).pathname)).toEqual(["/a1.png", "/a2.png", "/huge.png", "/small.png"]);
  });

  it("dedupes by currentSrc and builds the url aliases in order", async () => {
    setup();
    const picture = document.createElement("picture");
    picture.innerHTML = '<source srcset="/p-1.webp 1x, /p-2.webp 2x">';
    document.body.append(picture);
    const img = addImg("/a.png", {
      parent: picture,
      attrs: { srcset: "/a-480.png 480w, /a-1600.png 1600w, /a-800.png 800w, /c/w_1,h_2/z.png", "data-src": "/lazy.png", "data-original": "ftp://x/y.png" },
    });
    Object.defineProperty(img, "currentSrc", { value: `${ORIGIN}/a-800.png` });
    addImg("/a-800.png"); // same currentSrc as the first: dropped
    const out = await pageImagesForCapture();
    expect(out).toHaveLength(1);
    expect(out[0]!.urls.map((u) => u.replace(ORIGIN, ""))).toEqual([
      "/a.png", "/a-800.png", "/a-1600.png", "/a-480.png", "/c/w_1,h_2/z.png", "/p-1.webp", "/p-2.webp", "/lazy.png",
    ]);
  });

  it("drops non-image responses, failures and oversized images", async () => {
    setup((u) => {
      if (u.endsWith("/html.png")) return new Response("<html>", { headers: { "content-type": "text/html" } });
      if (u.endsWith("/fail.png")) return new Response("no", { status: 403, headers: { "content-type": "image/png" } });
      if (u.endsWith("/big.png")) return png(LIMITS.maxCapturedImageBytes + 1);
      if (u.endsWith("/max.png")) return png(LIMITS.maxCapturedImageBytes);
      return png();
    });
    for (const n of ["html", "fail", "big", "max", "ok"]) addImg(`/${n}.png`);
    const out = await pageImagesForCapture();
    expect(out.map((i) => new URL(i.urls[0]!).pathname)).toEqual(["/max.png", "/ok.png"]);
  });

  it("inlined limits match LIMITS: image count and total bytes", async () => {
    setup(() => png(1000));
    for (let i = 0; i < LIMITS.maxCapturedImages + 3; i++) addImg(`/i${i}.png`);
    expect(await pageImagesForCapture()).toHaveLength(LIMITS.maxCapturedImages);

    document.body.innerHTML = "";
    setup(() => png(LIMITS.maxCapturedImageBytes)); // 2 MiB each: two fit in 5 MiB, a third does not
    for (let i = 0; i < 4; i++) addImg(`/t${i}.png`);
    expect(await pageImagesForCapture()).toHaveLength(2);
  });

  it("drops aliases over LIMITS.maxUrlLength (inlined 4096) and images left without any", async () => {
    setup();
    const long = `/${"x".repeat(LIMITS.maxUrlLength)}.png`;
    addImg("/a.png", { attrs: { srcset: `${long} 2000w`, "data-src": long } });
    addImg(long);
    const out = await pageImagesForCapture();
    expect(out).toHaveLength(1);
    expect(out[0]!.urls).toEqual([`${ORIGIN}/a.png`]);
    for (const u of out[0]!.urls) expect(u.length).toBeLessThanOrEqual(LIMITS.maxUrlLength);
    // boundary: exactly maxUrlLength is kept
    document.body.innerHTML = "";
    const edge = `${ORIGIN}/${"y".repeat(LIMITS.maxUrlLength - ORIGIN.length - 5)}.png`;
    expect(edge.length).toBe(LIMITS.maxUrlLength);
    addImg("/b.png", { attrs: { "data-src": edge } });
    expect((await pageImagesForCapture())[0]!.urls).toContain(edge);
  });

  it("returns [] when everything fails", async () => {
    setup(() => {
      throw new Error("boom");
    });
    addImg("/a.png");
    expect(await pageImagesForCapture()).toEqual([]);
  });
});
