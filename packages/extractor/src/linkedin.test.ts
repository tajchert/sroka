import { describe, expect, it } from "vitest";
import { isLinkedInShortLink, linkedinDestination } from "./linkedin.ts";

const interstitial = (href: string) => `<html><body><p>You are leaving LinkedIn</p>
<a href="https://www.linkedin.com/legal/cookie-policy">Cookies</a>
<a class="in-page__destination-link" href="${href}" rel="noopener" data-tracking-control-name="in_page_external_link_click">${href}</a>
<a class="in-page__go-back-link" href="https://www.linkedin.com?trk=in_page_go_back_click">Go back</a></body></html>`;

describe("isLinkedInShortLink", () => {
  it("matches lnkd.in codes and /p/ codes only", () => {
    expect(isLinkedInShortLink("https://lnkd.in/dAbc123")).toBe(true);
    expect(isLinkedInShortLink("https://lnkd.in/p/d-V_-UVk")).toBe(true);
    expect(isLinkedInShortLink("https://lnkd.in/")).toBe(false);
    expect(isLinkedInShortLink("https://www.linkedin.com/posts/x")).toBe(false);
    expect(isLinkedInShortLink("nope")).toBe(false);
  });
});

describe("linkedinDestination", () => {
  it("reads the destination from the safety/go url parameter", () => {
    expect(linkedinDestination("https://www.linkedin.com/safety/go/?url=https%3A%2F%2Fexample.com%2Fa%3Fb%3D1&trk=x", "")).toBe("https://example.com/a?b=1");
  });
  it("falls back to the destination anchor, decoding entities", () => {
    expect(linkedinDestination("https://www.linkedin.com/safety/go", interstitial("https://example.com/a?b=1&amp;c=2"))).toBe("https://example.com/a?b=1&c=2");
    expect(linkedinDestination("https://lnkd.in/x", `<a href="https://example.org/z" data-tracking-control-name="external_url_click">z</a>`)).toBe("https://example.org/z");
  });
  it("decodes numeric entities and ignores the anchor fallback on foreign pages", () => {
    expect(linkedinDestination("https://lnkd.in/x", interstitial("https&#58;&#x2F;&#x2f;example.com/a&#63;b=1&amp;c=2"))).toBe("https://example.com/a?b=1&c=2");
    expect(linkedinDestination("https://lnkd.in/x", interstitial("&#99999999999;://x"))).toBeNull();
    expect(linkedinDestination("https://evil.example/page", interstitial("https://example.com/a"))).toBeNull();
  });
  it("rejects non-http, linkedin and lnkd.in destinations and unrelated pages", () => {
    expect(linkedinDestination("https://www.linkedin.com/safety/go?url=javascript%3Aalert(1)", "")).toBeNull();
    expect(linkedinDestination("https://www.linkedin.com/safety/go", interstitial("https://www.linkedin.com/in/someone"))).toBeNull();
    expect(linkedinDestination("https://www.linkedin.com/safety/go", interstitial("https://lnkd.in/again"))).toBeNull();
    expect(linkedinDestination("https://www.linkedin.com/posts/a-post", `<html><a href="https://example.com/">plain link</a></html>`)).toBeNull();
    expect(linkedinDestination("https://www.linkedin.com/posts/a-post", "")).toBeNull();
  });
});
