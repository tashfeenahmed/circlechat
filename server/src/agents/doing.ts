// SPDX-License-Identifier: AGPL-3.0-only
// What an agent does on the web right now, in words for the chat: "Reading thisisgalway.ie".
export interface Doing {
  kind: "search" | "read" | "write";
  text: string;
  site?: string;
}
/** What the finished answer says about it. */
export interface WebUse {
  searches: number;
  sites: string[];
}

export function siteOf(url: unknown): string {
  try {
    const u = new URL(String(url));
    return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, "").slice(0, 80) : "";
  } catch {
    return "";
  }
}

/** Works for CircleChat's own tools and for the ones an engine brings (WebSearch, webfetch and so on). */
export function webDoing(tool: string, args: any): Doing | null {
  const name = tool.toLowerCase().replace(/[^a-z]/g, "");
  if (/^(web_?search|websearch|searchweb)$/.test(name)) {
    const q = String(args?.query ?? "").replace(/\s+/g, " ").trim();
    if (!q) return { kind: "search", text: "Searching the web" };
    return { kind: "search", text: `Searching the web for "${q.length > 70 ? q.slice(0, 69).trimEnd() + "…" : q}"` };
  }
  if (/^(webread|webfetch|fetch|webextract|browseropen)$/.test(name)) {
    const site = siteOf(args?.url);
    return site ? { kind: "read", text: `Reading ${site}`, site } : null;
  }
  return null;
}
