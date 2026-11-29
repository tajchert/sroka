import { describe, expect, it } from "vitest";
import { detectBotWall } from "./bot-wall.ts";
import { extractArticle } from "./extract.ts";
import { extractLinkedInPost, isLinkedInAuthwall, isLinkedInPostUrl } from "./linkedin-post.ts";

const URL_ = "https://www.linkedin.com/posts/jane-doe_a-demo-post-share-7000000000000000000-abcd/?rcm=ACoAAAxxxx";

/** Shape of a real public post page (invented author, text and ids; no comments). */
const LD = {
  "@context": "http://schema.org",
  "@type": "DiscussionForumPosting",
  datePublished: "2026-11-12T08:45:11.467Z",
  headline: "Demo project: an agent that writes JSON which Slack can render as native UI, so our metrics are visualised inside the chat.",
  comment: [{ "@type": "Comment", text: "SECRET COMMENT", author: { name: "Someone Else" } }],
  commentCount: 3,
  image: { url: "https://media.licdn.com/dms/image/v2/demo/feedshare.jpg", "@type": "ImageObject" },
  articleBody:
    "Demo project: an agent that writes JSON.\nSecond line of first paragraph.\n\nNext paragraph with a link https://example.com/report, and <b>markup</b> & more.\n\n#demo #agents",
  author: { name: "Jane Doe", url: "https://www.linkedin.com/in/jane-doe", "@type": "Person" },
  hasPart: { "@type": "WebPageElement", isAccessibleForFree: false, cssSelector: ".details" },
};
const page = (ld: unknown = LD, title = "Demo project | Jane Doe | LinkedIn") =>
  `<!doctype html><html><head><title>${title}</title><meta property="og:title" content="x"><script type="application/ld+json">${JSON.stringify(ld)}</script></head><body><div>chrome</div></body></html>`;

describe("extractLinkedInPost", () => {
  it("builds the article from the JSON-LD post", () => {
    const e = extractLinkedInPost(page(), URL_)!;
    expect(e.byline).toBe("Jane Doe");
    expect(e.siteName).toBe("LinkedIn");
    expect(e.publishedTime).toBe("2026-11-12T08:45:11.467Z");
    expect(e.leadImage).toBe("https://media.licdn.com/dms/image/v2/demo/feedshare.jpg");
    expect(e.title!.length).toBeLessThanOrEqual(101);
    expect(e.title).toMatch(/^Demo project: an agent that writes JSON which Slack can render/);
    expect(e.title).toMatch(/…$/);
    expect(e.contentHtml.match(/<p>/g)).toHaveLength(3);
    expect(e.contentHtml).toContain("JSON.<br>Second line");
    expect(e.contentHtml).toContain('<a href="https://example.com/report">https://example.com/report</a>, and &lt;b&gt;markup&lt;/b&gt; &amp; more.');
    expect(e.text).toContain("#demo #agents");
    expect(e.text).not.toContain("SECRET COMMENT");
  });

  it("falls back to the first body line when there is no headline", () => {
    const e = extractLinkedInPost(page({ ...LD, headline: undefined }), URL_)!;
    expect(e.title).toBe("Demo project: an agent that writes JSON.");
  });

  it("works through extractArticle and is not a bot wall", () => {
    expect(detectBotWall(page())).toBeNull();
    const e = extractArticle(page(), URL_)!;
    expect(e.text).toContain("Next paragraph with a link");
    expect(e.byline).toBe("Jane Doe");
  });

  it("returns null for other hosts and for pages without a post", () => {
    expect(extractLinkedInPost(page(), "https://example.com/posts/x")).toBeNull();
    expect(extractLinkedInPost(page({ "@type": "Organization", name: "x" }), URL_)).toBeNull();
    expect(extractLinkedInPost("<html><body>gone</body></html>", URL_)).toBeNull();
  });

  it("matches /posts/ and /feed/update/ on any linkedin.com host only", () => {
    expect(isLinkedInPostUrl(URL_)).toBe(true);
    expect(isLinkedInPostUrl("https://uk.linkedin.com/feed/update/urn:li:activity:1/")).toBe(true);
    expect(isLinkedInPostUrl("https://www.linkedin.com/in/jane-doe")).toBe(false);
    expect(isLinkedInPostUrl("https://notlinkedin.com/posts/x")).toBe(false);
  });
});

describe("isLinkedInAuthwall", () => {
  it("detects the sign-in wall by URL or title, never a real post", () => {
    expect(isLinkedInAuthwall("<html></html>", "https://www.linkedin.com/authwall?trk=x")).toBe(true);
    expect(isLinkedInAuthwall("<html><head><title>Sign Up | LinkedIn</title></head></html>", URL_)).toBe(true);
    expect(isLinkedInAuthwall(page(), URL_)).toBe(false);
    expect(isLinkedInAuthwall("<html><head><title>Sign Up | LinkedIn</title></head></html>", "https://example.com/")).toBe(false);
  });
});
