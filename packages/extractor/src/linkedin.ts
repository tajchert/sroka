/**
 * lnkd.in short links. A link to an external page ends on LinkedIn's "leaving LinkedIn" interstitial
 * (`linkedin.com/safety/go?url=<destination>`, 200) instead of the page; a link to a post (`lnkd.in/p/<code>`)
 * redirects to the post itself. `linkedinDestination` finds the external destination, or null when there is none
 * (a post, a login wall, unknown markup), in which case the caller keeps the page it already has.
 */

const SHORT_HOSTS = new Set(["lnkd.in", "www.lnkd.in"]);
/** Markers LinkedIn puts on the destination anchor of the interstitial. */
const DEST_MARKERS = ["in-page__destination-link", "external_url_click", "in_page_external_link_click"];

/** True for `https://lnkd.in/<code>` and `https://lnkd.in/p/<code>`. */
export function isLinkedInShortLink(url: string): boolean {
  try {
    const u = new URL(url);
    return (u.protocol === "https:" || u.protocol === "http:") && SHORT_HOSTS.has(u.hostname) && u.pathname.length > 1;
  } catch {
    return false;
  }
}

function isLinkedInHost(host: string): boolean {
  return host === "lnkd.in" || host.endsWith(".lnkd.in") || host === "linkedin.com" || host.endsWith(".linkedin.com");
}

/** A usable destination: http(s) and not LinkedIn itself. */
function accept(raw: string | null | undefined): string | null {
  if (!raw) return null;
  try {
    const u = new URL(raw.trim());
    if (u.protocol !== "http:" && u.protocol !== "https:") return null;
    if (isLinkedInHost(u.hostname.toLowerCase())) return null;
    return u.href;
  } catch {
    return null;
  }
}

function decodeAttr(s: string): string {
  return s
    .replace(/&#x([0-9a-f]+);|&#(\d+);/gi, (m, hex: string | undefined, dec: string | undefined) => {
      const cp = hex !== undefined ? parseInt(hex, 16) : Number(dec);
      return Number.isInteger(cp) && cp >= 0 && cp <= 0x10ffff && !(cp >= 0xd800 && cp <= 0xdfff) ? String.fromCodePoint(cp) : m;
    })
    .replace(/&quot;/g, '"')
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&");
}

/**
 * @param finalUrl the URL the short link ended on after redirects (the interstitial's `?url=` carries the destination)
 * @param html the body fetched from `finalUrl`
 */
export function linkedinDestination(finalUrl: string, html: string): string | null {
  try {
    const u = new URL(finalUrl);
    if (/(^|\.)linkedin\.com$/.test(u.hostname) && u.pathname.startsWith("/safety/go")) {
      const fromQuery = accept(u.searchParams.get("url"));
      if (fromQuery) return fromQuery;
    }
  } catch {
    // fall through to the markup
  }
  // The anchor fallback only applies to the interstitial / short link itself, not to an arbitrary page.
  let finalHost = "";
  try {
    finalHost = new URL(finalUrl).hostname.toLowerCase();
  } catch {
    return null;
  }
  if (!isLinkedInHost(finalHost)) return null;
  for (const m of html.matchAll(/<a\b[^>]*>/gi)) {
    const tag = m[0];
    if (!DEST_MARKERS.some((k) => tag.includes(k))) continue;
    const href = /\bhref\s*=\s*(?:"([^"]*)"|'([^']*)')/i.exec(tag);
    const dest = accept(decodeAttr(href?.[1] ?? href?.[2] ?? ""));
    if (dest) return dest;
  }
  return null;
}
