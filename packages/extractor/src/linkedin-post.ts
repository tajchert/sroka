import type { Extracted } from "./extract.ts";
import { normalizeText } from "./extract.ts";

/**
 * LinkedIn post pages (`linkedin.com/posts/<slug>-share-<id>-<x>`, `/feed/update/urn:li:activity:<id>`). The public
 * page is ~300 KB of chrome around a JSON-LD `DiscussionForumPosting` that holds the whole post (`articleBody`), so build
 * the article from that and ignore the rest (comments are left out). Without the JSON-LD (login wall, deleted post)
 * `extractLinkedInPost` returns null and the generic extractor runs; `isLinkedInAuthwall` tells the caller the page was
 * LinkedIn's sign-in wall, which is a block, not an article.
 */

const LD_JSON = /<script[^>]+type=["']?application\/ld\+json["']?[^>]*>([\s\S]*?)<\/script>/gi;
const TITLE_MAX = 100;

/** True for a LinkedIn post URL (any `*.linkedin.com` host). */
export function isLinkedInPostUrl(url: string): boolean {
  try {
    const u = new URL(url);
    return /(^|\.)linkedin\.com$/i.test(u.hostname) && /^\/(posts|feed\/update)\//i.test(u.pathname);
  } catch {
    return false;
  }
}

/** LinkedIn's sign-in / authwall page served in place of a post (`finalUrl` is where the fetch ended). */
export function isLinkedInAuthwall(html: string, finalUrl: string): boolean {
  try {
    const u = new URL(finalUrl);
    if (!/(^|\.)linkedin\.com$/i.test(u.hostname)) return false;
    if (/^\/(authwall|login|uas\/login|checkpoint)\b/i.test(u.pathname)) return true;
  } catch {
    return false;
  }
  const head = html.length > 65_536 ? html.slice(0, 65_536) : html;
  return /<title>[^<]{0,60}\b(Sign Up|Sign In|Log In)\b[^<]{0,40}\|\s*LinkedIn\s*<\/title>/i.test(head);
}

const esc = (s: string) => s.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;").replace(/"/g, "&quot;");

/** Escape plain text and turn bare http(s) URLs into links (the sanitizer still applies later). */
function linkify(s: string): string {
  let out = "";
  let last = 0;
  for (const m of s.matchAll(/https?:\/\/[^\s<>"]+/g)) {
    const raw = m[0];
    const url = raw.replace(/[.,;:!?)\]'’]+$/, "");
    out += esc(s.slice(last, m.index)) + `<a href="${esc(url)}">${esc(url)}</a>` + esc(raw.slice(url.length));
    last = m.index + raw.length;
  }
  return out + esc(s.slice(last));
}

function str(v: unknown): string | null {
  return typeof v === "string" && v.trim() ? v.trim() : null;
}

function imageUrl(v: unknown): string | null {
  const u = Array.isArray(v) ? imageUrl(v[0]) : typeof v === "string" ? v : str((v as { url?: unknown } | null)?.url);
  return u && /^https:\/\//i.test(u) ? u : null;
}

function findPosting(node: unknown): Record<string, unknown> | null {
  if (Array.isArray(node)) {
    for (const n of node) {
      const f = findPosting(n);
      if (f) return f;
    }
    return null;
  }
  if (!node || typeof node !== "object") return null;
  const o = node as Record<string, unknown>;
  const t = o["@type"];
  if ((t === "DiscussionForumPosting" || t === "SocialMediaPosting") && str(o.articleBody)) return o;
  return findPosting(o["@graph"]);
}

function makeTitle(headline: string | null, body: string): string | null {
  const t = (headline ?? body.split("\n").find((l) => l.trim()) ?? "").replace(/\s+/g, " ").trim();
  if (!t) return null;
  if (t.length <= TITLE_MAX) return t;
  const cut = t.slice(0, TITLE_MAX);
  const sp = cut.lastIndexOf(" ");
  return `${(sp > 40 ? cut.slice(0, sp) : cut).replace(/[\s.,;:!?-]+$/, "")}…`;
}

export function extractLinkedInPost(html: string, url: string): Extracted | null {
  if (!isLinkedInPostUrl(url)) return null;
  let post: Record<string, unknown> | null = null;
  for (const m of html.matchAll(LD_JSON)) {
    try {
      post = findPosting(JSON.parse(m[1] ?? ""));
    } catch {
      /* not JSON: skip */
    }
    if (post) break;
  }
  if (!post) return null;
  const body = str(post.articleBody)!.replace(/\r\n?/g, "\n");
  const paras = body.split(/\n{2,}/).map((p) => p.trim()).filter(Boolean);
  const contentHtml = paras.map((p) => `<p>${linkify(p).replace(/\n/g, "<br>")}</p>`).join("\n");
  const text = normalizeText(paras.join("\n\n"));
  const author = post.author as { name?: unknown } | undefined;
  return {
    title: makeTitle(str(post.headline), body),
    byline: str(author?.name),
    siteName: "LinkedIn",
    lang: null,
    publishedTime: str(post.datePublished),
    excerpt: text.slice(0, 300),
    contentHtml,
    text,
    leadImage: imageUrl(post.image),
  };
}
