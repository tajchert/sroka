import { beforeEach, describe, expect, it, vi } from "vitest";
import { saveTab } from "./save.ts";
import { setSettings } from "./settings.ts";
import { installChrome, jsonRes, requestJson } from "./test-chrome.ts";

let c: ReturnType<typeof installChrome>;
let bodies: Record<string, unknown>[];
const page = (html: string) => c.scripting.executeScript.mockResolvedValue([{ result: html }] as never);
const tab = { id: 7, url: "https://blog.example/p/x", title: "X" };

beforeEach(async () => {
  c = installChrome();
  vi.restoreAllMocks();
  bodies = [];
  vi.spyOn(globalThis, "fetch").mockImplementation((async (_u: string, init?: RequestInit) => {
    bodies.push(await requestJson(init));
    return jsonRes(202, { item: { id: "i1" }, created: true });
  }) as never);
  await setSettings({ token: "t", signedOut: false, captureHtml: false });
});

describe("saveTab html capture", () => {
  it("free page with capture off: URL only", async () => {
    page("<html><body><p>Free</p></body></html>");
    expect((await saveTab(tab)).ok).toBe(true);
    expect(bodies[0]).not.toHaveProperty("html");
  });
  it("paywalled page: sends the rendered html even with capture off", async () => {
    const html = "<html><body><span>Member-only story</span><p>Full text</p></body></html>";
    page(html);
    await saveTab(tab);
    expect(bodies[0]).toMatchObject({ url: tab.url, html, source: "extension" });
  });
  it("reddit: sends the rendered html even with capture off (Reddit blocks server fetches)", async () => {
    const html = "<html><body><shreddit-post post-title=\"Q\"></shreddit-post></body></html>";
    page(html);
    await saveTab({ id: 7, url: "https://www.reddit.com/r/AskReddit/comments/1/q/", title: "Q" });
    expect(bodies[0]).toMatchObject({ html });
  });
  it("nytimes and medium: send the rendered html even with capture off (both bot-wall server fetches)", async () => {
    const html = "<html><body><p>Free</p></body></html>";
    page(html);
    await saveTab({ id: 7, url: "https://www.nytimes.com/2025/04/29/world/x.html", title: "N" });
    await saveTab({ id: 7, url: "https://medium.com/p/x", title: "M" });
    expect(bodies[0]).toMatchObject({ html });
    expect(bodies[1]).toMatchObject({ html });
  });
  it("capture on: always sends html", async () => {
    await setSettings({ captureHtml: true });
    page("<html><body><p>Free</p></body></html>");
    await saveTab(tab);
    expect(bodies[0]).toHaveProperty("html");
  });
  it("capture is on by default", async () => {
    delete c.storage.local.data.captureHtml;
    page("<html><body><p>Free</p></body></html>");
    await saveTab(tab);
    expect(bodies[0]).toHaveProperty("html");
  });
  it("sends captured html gzipped", async () => {
    await setSettings({ captureHtml: true });
    page("<html><body><p>Free</p></body></html>");
    await saveTab(tab);
    const init = vi.mocked(globalThis.fetch).mock.calls[0]![1]!;
    expect((init.headers as Record<string, string>)["content-encoding"]).toBe("gzip");
    expect(init.body).toBeInstanceOf(ArrayBuffer);
  });
});

describe("saveTab forceCapture (re-save)", () => {
  it("sends the rendered html even with capture off and a free page", async () => {
    page("<html><body><p>Full text after sign-in</p></body></html>");
    expect((await saveTab(tab, { forceCapture: true })).ok).toBe(true);
    expect(String(bodies[0]?.html)).toContain("Full text after sign-in");
  });
  it("does not save at all when the page cannot be captured", async () => {
    c.scripting.executeScript.mockRejectedValue(new Error("restricted") as never);
    const r = await saveTab(tab, { forceCapture: true });
    expect(r.ok).toBe(false);
    expect(bodies).toHaveLength(0);
  });
});

describe("saveTab images", () => {
  const imgs = [{ urls: ["https://blog.example/a.png"], contentType: "image/png", data: "AAAA" }];
  const html = "<html><body><p>x</p></body></html>";
  const pageAndImages = () =>
    c.scripting.executeScript.mockImplementation((async (inj: { func: { name: string } }) => [
      { result: inj.func.name === "pageImagesForCapture" ? imgs : html },
    ]) as never);

  it("sends images with the html", async () => {
    await setSettings({ captureHtml: true });
    pageAndImages();
    await saveTab(tab);
    expect(bodies[0]).toMatchObject({ images: imgs });
  });
  it("never sends images without html", async () => {
    pageAndImages();
    await saveTab(tab); // capture off, free page: URL only
    expect(bodies[0]).not.toHaveProperty("html");
    expect(bodies[0]).not.toHaveProperty("images");
  });
  it("an image capture failure keeps the html", async () => {
    await setSettings({ captureHtml: true });
    c.scripting.executeScript.mockImplementation((async (inj: { func: { name: string } }) => {
      if (inj.func.name === "pageImagesForCapture") throw new Error("blocked");
      return [{ result: html }];
    }) as never);
    await saveTab(tab);
    expect(bodies[0]).toHaveProperty("html");
    expect(bodies[0]).not.toHaveProperty("images");
  });
  it("400 with images retries once without images, before the title retry", async () => {
    await setSettings({ captureHtml: true });
    pageAndImages();
    vi.mocked(globalThis.fetch).mockRestore();
    const seen: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (_u: string, init?: RequestInit) => {
      const b = await requestJson(init);
      seen.push(b);
      return b.images ? jsonRes(400, { error: "invalid_request" }) : jsonRes(202, { item: { id: "i1" }, created: true });
    }) as never);
    expect((await saveTab(tab)).ok).toBe(true);
    expect(seen.map((b) => [!!b.images, !!b.title])).toEqual([[true, true], [false, true]]);
  });
  it("413 retries without images first, then without html", async () => {
    await setSettings({ captureHtml: true });
    pageAndImages();
    vi.mocked(globalThis.fetch).mockRestore();
    const seen: Record<string, unknown>[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((async (_u: string, init?: RequestInit) => {
      const b = await requestJson(init);
      seen.push(b);
      return b.images || b.html ? jsonRes(413, { error: "payload_too_large" }) : jsonRes(202, { item: { id: "i1" }, created: true });
    }) as never);
    expect((await saveTab(tab)).ok).toBe(true);
    expect(seen.map((b) => [!!b.html, !!b.images])).toEqual([[true, true], [true, false], [false, false]]);
  });
});
