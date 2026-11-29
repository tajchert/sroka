import { env as rawEnv } from "cloudflare:workers";
import type { ParseJob, ParseResult } from "@sroka/shared";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import type { ParserEnv } from "../src/env.ts";
import { migrateD1 } from "./d1.ts";

const base = rawEnv as unknown as ParserEnv;
const SHORT = "https://lnkd.in/p/dDemo123";
const POST = "https://www.linkedin.com/posts/jane-doe_a-demo-post-share-7000000000000000000-abcd/?utm_source=social_share_send&rcm=ACoAAAxxxx";
const BODY = "A short demo post about agents and Slack.\n\nSecond paragraph, see https://example.com/report for details.";
const LD = {
  "@context": "http://schema.org",
  "@type": "DiscussionForumPosting",
  datePublished: "2026-11-12T08:45:11.467Z",
  headline: "A short demo post about agents and Slack.",
  articleBody: BODY,
  author: { name: "Jane Doe", "@type": "Person" },
  hasPart: { "@type": "WebPageElement", isAccessibleForFree: false, cssSelector: ".details" },
};
const postPage = `<!doctype html><html><head><title>A short demo post | Jane Doe | LinkedIn</title><script type="application/ld+json">${JSON.stringify(LD)}</script></head><body><p>chrome</p></body></html>`;

let marked: ParseResult[];
let fetched: string[];
let fetchMock: ReturnType<typeof vi.spyOn>;
const quickAction = vi.fn();
const env = (): ParserEnv => ({
  ...base,
  BROWSER_RENDER_ENABLED: "true",
  BROWSER: { quickAction } as never,
  LIBRARY: {
    getByName: () => ({
      markParsed: async (_id: string, result: ParseResult) => {
        marked.push(result);
        return { ok: true };
      },
      parseWanted: async () => true,
      reemitContentRefs: async () => ({ refs: 0, pending: 0 }),
    }),
  },
});
const job = (url: string): ParseJob => ({ userId: "u1", itemId: "0192f3c4-1111-7000-8000-0000000000aa", url, parseGen: 1 });
const html = (b: string) => new Response(b, { headers: { "content-type": "text/html; charset=utf-8" } });
function stubWeb(routes: Record<string, () => Response>) {
  fetchMock.mockImplementation((async (u: string) => {
    fetched.push(u);
    const r = routes[u];
    return r ? r() : new Response("nf", { status: 404 });
  }) as never);
}
const run = (url: string) => worker.queue({ queue: "sroka-parse", messages: [{ body: job(url), attempts: 1, ack: vi.fn(), retry: vi.fn() }] } as never, env());

beforeAll(async () => {
  await migrateD1(base.DB);
});
beforeEach(async () => {
  marked = [];
  fetched = [];
  quickAction.mockReset();
  await base.DB.exec("DELETE FROM content");
  await base.DB.exec("DELETE FROM content_refs");
  fetchMock = vi.spyOn(globalThis, "fetch");
});
afterEach(() => vi.restoreAllMocks());

describe("LinkedIn posts", () => {
  it("saves an lnkd.in/p link as ok with the post text, never paywalled", async () => {
    stubWeb({ [SHORT]: () => new Response(null, { status: 301, headers: { location: POST } }), [POST]: () => html(postPage) });
    await run(SHORT);
    expect(fetched.slice(0, 2)).toEqual([SHORT, POST]);
    expect(marked[0]).toMatchObject({ status: "ok", title: "A short demo post about agents and Slack.", siteName: "LinkedIn", author: "Jane Doe" });
    expect(marked[0]!.error).toBeUndefined();
  });

  it("fails LinkedIn's sign-in wall as bot_wall (the site blocks Sroka), not as an article", async () => {
    const wall = `<!doctype html><html><head><title>Sign Up | LinkedIn</title></head><body><p>${"Join LinkedIn to see more. ".repeat(40)}</p></body></html>`;
    stubWeb({ [POST]: () => html(wall) });
    await run(POST);
    expect(marked[0]).toMatchObject({ status: "failed", error: "bot_wall" });
    expect(quickAction).not.toHaveBeenCalled();
  });
});
