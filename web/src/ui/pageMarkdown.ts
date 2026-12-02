// SPDX-License-Identifier: AGPL-3.0-only
// Tiptap Markdown bridge for living pages: custom chart/mermaid/callout blocks,
// inert raw HTML handling, safe workspace-local images, and semantic equality checks.
import { Node, mergeAttributes, type AnyExtension, type JSONContent, type MarkdownToken } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { MarkdownManager } from "@tiptap/markdown";
import { TableKit } from "@tiptap/extension-table";
import { TaskItem, TaskList } from "@tiptap/extension-list";
import Image from "@tiptap/extension-image";
import { isLocalFileImageSrc } from "./markdownImages.ts";
export { normalizeMarkdownForCompare, isMarkdownSemanticallyEqual } from "./pageMerge.ts";

export const DEFAULT_CHART_SOURCE = JSON.stringify(
  {
    type: "bar",
    title: "Weekly revenue",
    x: ["Mon", "Tue", "Wed", "Thu", "Fri"],
    series: [{ name: "Revenue", data: [1240, 1580, 1490, 1920, 2340] }],
    unit: "$",
  },
  null,
  2,
);

export const DEFAULT_MERMAID_SOURCE = ["flowchart LR", "  A[Draft] --> B[Review]", "  B --> C[Publish]"].join("\n");

export function extractFenceInfo(raw: unknown, fallbackInfo: string): { fence: string; info: string } {
  const s = typeof raw === "string" ? raw : "";
  const m = /^ {0,3}(`{3,}|~{3,})([^\n]*)/.exec(s);
  if (m) {
    return { fence: m[1], info: m[2].trim() || fallbackInfo };
  }
  return { fence: "```", info: fallbackInfo };
}

export function formatFencedBlock(source: string, rawFence: string | undefined, rawInfo: string | undefined, fallbackInfo: string): string {
  const body = String(source ?? "").replace(/\r\n/g, "\n");
  const info = (rawInfo || fallbackInfo).trim() || fallbackInfo;
  const baseFence = rawFence && /^(`{3,}|~{3,})$/.test(rawFence) ? rawFence : "```";
  const ch = baseFence[0];
  let len = baseFence.length;
  // Ensure the closing fence is longer than any matching fence run inside the body.
  const runRe = ch === "`" ? /`{3,}/g : /~{3,}/g;
  for (const m of body.matchAll(runRe)) {
    if (m[0].length >= len) len = m[0].length + 1;
  }
  const fence = ch.repeat(len);
  return body.length > 0 ? `${fence}${info}\n${body}\n${fence}` : `${fence}${info}\n${fence}`;
}

function makeCustomFenceNode(name: string, lang: "chart" | "mermaid" | "callout") {
  const langRe = new RegExp(`^${lang}(?:\\s|$)`, "i");
  return Node.create({
    name,
    group: "block",
    atom: true,
    selectable: true,
    draggable: true,
    priority: 200,

    addAttributes() {
      return {
        source: { default: "" },
        fence: { default: "```" },
        info: { default: lang },
      };
    },

    parseHTML() {
      return [{ tag: `div[data-cc-block="${lang}"]` }];
    },

    renderHTML({ HTMLAttributes }) {
      return ["div", mergeAttributes(HTMLAttributes, { "data-cc-block": lang }), 0];
    },

    markdownTokenName: "code",

    parseMarkdown(token: MarkdownToken) {
      const tokenLang = String(token.lang ?? "").trim();
      if (!langRe.test(tokenLang)) return [];
      const { fence, info } = extractFenceInfo(token.raw, lang);
      return {
        type: name,
        attrs: {
          source: String(token.text ?? ""),
          fence,
          info,
        },
      };
    },

    renderMarkdown(node: JSONContent) {
      const attrs = (node.attrs ?? {}) as { source?: string; fence?: string; info?: string };
      return formatFencedBlock(attrs.source ?? "", attrs.fence, attrs.info, lang);
    },
  });
}

export const PageChartNode = makeCustomFenceNode("chartBlock", "chart");
export const PageMermaidNode = makeCustomFenceNode("mermaidBlock", "mermaid");
export const PageCalloutNode = makeCustomFenceNode("calloutBlock", "callout");

/**
 * Safe image node: renders <img> ONLY for workspace-local /api/files/<id> URLs.
 * Remote URLs render as inert text spans (no external requests) while round-tripping in Markdown.
 */
export const SafeImageNode = Image.extend({
  renderHTML({ HTMLAttributes }) {
    const src = typeof HTMLAttributes.src === "string" ? HTMLAttributes.src : "";
    const alt = typeof HTMLAttributes.alt === "string" ? HTMLAttributes.alt : "";
    if (isLocalFileImageSrc(src)) {
      return ["img", mergeAttributes(this.options.HTMLAttributes, HTMLAttributes, { class: "pg-ed-img" })];
    }
    return ["span", { class: "pg-remote-img-stub", "data-img-src": src, "data-img-alt": alt }, alt || "Image"];
  },
});

export function isSafeLinkHref(url: string): boolean {
  const s = String(url ?? "").trim();
  if (!s || s.startsWith("//")) return false;
  if (s.startsWith("/")) return true;
  try {
    const parsed = new URL(s);
    return parsed.protocol === "http:" || parsed.protocol === "https:" || parsed.protocol === "mailto:";
  } catch {
    return false;
  }
}

export interface PageExtensionsInput {
  chartNode?: AnyExtension;
  mermaidNode?: AnyExtension;
  calloutNode?: AnyExtension;
  extra?: AnyExtension[];
}

export function createPageMarkdownExtensions(opts: PageExtensionsInput = {}): AnyExtension[] {
  return [
    StarterKit.configure({
      heading: { levels: [1, 2, 3, 4, 5, 6] },
      link: {
        openOnClick: false,
        autolink: true,
        HTMLAttributes: { rel: "noopener noreferrer nofollow", target: "_blank" },
        isAllowedUri: (url) => isSafeLinkHref(url),
      },
    }),
    opts.chartNode ?? PageChartNode,
    opts.mermaidNode ?? PageMermaidNode,
    opts.calloutNode ?? PageCalloutNode,
    TableKit.configure({
      table: { resizable: false },
    }),
    TaskList,
    TaskItem.configure({ nested: true }),
    SafeImageNode.configure({ inline: true, allowBase64: false }),
    ...(opts.extra ?? []),
  ];
}

/**
 * Create a MarkdownManager that NEVER invokes DOMParser on raw HTML tokens,
 * guaranteeing raw HTML stays inert literal text in both browser and Node.
 */
export function createPageMarkdownManager(extensions?: AnyExtension[]): MarkdownManager {
  const mm = new MarkdownManager({
    extensions: extensions ?? createPageMarkdownExtensions(),
    markedOptions: { gfm: true, breaks: false },
  });
  (mm as any).parseHTMLToken = function (token: { text?: string; raw?: string; block?: boolean }) {
    const html = String(token.raw ?? token.text ?? "");
    if (!html.trim()) return null;
    if (token.block) {
      return { type: "paragraph", content: [{ type: "text", text: html.replace(/\n$/, "") }] };
    }
    return { type: "text", text: html };
  };
  return mm;
}

let sharedManager: MarkdownManager | null = null;
function getSharedManager(): MarkdownManager {
  if (!sharedManager) sharedManager = createPageMarkdownManager();
  return sharedManager;
}

export function parsePageMarkdown(md: string): JSONContent {
  const clean = String(md ?? "").replace(/\r\n/g, "\n");
  if (!clean.trim()) {
    return { type: "doc", content: [{ type: "paragraph" }] };
  }
  const doc = getSharedManager().parse(clean);
  if (!doc.content || doc.content.length === 0) {
    return { type: "doc", content: [{ type: "paragraph" }] };
  }
  return doc;
}

export function serializePageMarkdown(doc: JSONContent): string {
  const raw = getSharedManager().serialize(doc);
  // Strip &nbsp; placeholders emitted for completely empty docs and normalize outer blank lines.
  const cleaned = raw.replace(/\r\n/g, "\n").replace(/^(?:&nbsp;|\u00a0|\s)*$/, "");
  if (!cleaned) return "";
  return cleaned.replace(/\n{3,}/g, "\n\n").trim();
}
