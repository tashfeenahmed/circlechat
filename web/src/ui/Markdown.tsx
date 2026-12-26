// SPDX-License-Identifier: AGPL-3.0-only
// Agent replies and living pages are Markdown. Render safely: no raw HTML, links open in a new tab,
// @mentions stay highlighted, and fenced mermaid, chart and callout blocks render natively.
import { isValidElement, memo, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { MermaidBlock } from "./Mermaid.tsx";
import { ChartBlock, parseCallout } from "./chart.tsx";
import { Icon } from "./ui.tsx";
import type { LightboxImage } from "./Lightbox.tsx";
import { isLocalFileImageSrc } from "./markdownImages.ts";
export { isLocalFileImageSrc, extractLocalMdImages } from "./markdownImages.ts";

const MENTION = /(^|[^\w@/])@([a-z][a-z0-9_-]{1,30})/gi;

/** Turn @handle into a link with a private scheme, outside code spans and fenced blocks. */
function markMentions(src: string): string {
  return src
    .split(/(```[\s\S]*?(?:```|$)|`[^`\n]*`)/g)
    .map((part, i) => (i % 2 ? part : part.replace(MENTION, (_, pre, h) => `${pre}[@${h}](mention:${h})`)))
    .join("");
}

const CALLOUT_LABELS = { info: "Note", good: "Good", warn: "Warning" } as const;

function CalloutBlock({ source, img }: { source: string; img: Components["img"] }) {
  const { tone, body } = parseCallout(source);
  return (
    <div className={`callout callout-${tone}`} role="note" aria-label={CALLOUT_LABELS[tone]}>
      <div className="callout-body">
        <ReactMarkdown
          remarkPlugins={[remarkGfm]}
          urlTransform={urlTransform}
          skipHtml
          components={{
            a: ({ href, children }) =>
              href?.startsWith("mention:") ? (
                <span className="mention">{children}</span>
              ) : (
                <a href={href} target="_blank" rel="noopener noreferrer nofollow">
                  {children}
                </a>
              ),
            img,
          }}
        >
          {markMentions(body)}
        </ReactMarkdown>
      </div>
    </div>
  );
}

function CodeBlock({ text, children }: { text: string; children: ReactNode }) {
  const [said, setSaid] = useState("");
  useEffect(() => {
    if (!said) return;
    const t = setTimeout(() => setSaid(""), 1600);
    return () => clearTimeout(t);
  }, [said]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setSaid("Copied");
    } catch {
      setSaid("Could not copy");
    }
  };
  return (
    <div className="md-code">
      <pre>{children}</pre>
      <button type="button" className="md-code-copy" onClick={() => void copy()} aria-label={said || "Copy code"}>
        <Icon n={said === "Copied" ? "check" : "copy"} size="sm" />
        {said || "Copy"}
      </button>
    </div>
  );
}

function PublicScopedImage({ src, alt }: { src: string; alt: string }) {
  const [failed, setFailed] = useState(false);
  if (failed) return <span className="md-img-missing">Image not shared</span>;
  return (
    <span className="md-img-wrap">
      <img src={src} alt={alt} loading="lazy" className="md-pub-img" onError={() => setFailed(true)} />
    </span>
  );
}

const baseComponents: Components = {
  a: ({ href, children }) =>
    href?.startsWith("mention:") ? (
      <span className="mention">{children}</span>
    ) : (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    ),
  table: ({ children, dir }) => (
    <div className="md-table">
      <table dir={dir}>{children}</table>
    </div>
  ),
};

const BLOCKS = new Set(["p", "ul", "ol", "h1", "h2", "h3", "h4", "h5", "h6", "blockquote", "table"]);
/** Arabic, Hebrew, Persian and Urdu run from right to left: each block takes the direction of its own first letter. */
function directionOfText() {
  const walk = (node: any): void => {
    if (node.type === "element" && BLOCKS.has(node.tagName)) node.properties = { ...node.properties, dir: "auto" };
    node.children?.forEach(walk);
  };
  return walk;
}

const urlTransform = (url: string) => (url.startsWith("mention:") ? url : defaultUrlTransform(url));

export const Markdown = memo(function Markdown({
  text,
  onOpenImage,
  publicToken,
}: {
  text: string;
  onOpenImage?: (img: LightboxImage) => void;
  /** When rendering a public shared page, rewrite /api/files/<id> to the scoped public route. */
  publicToken?: string;
}) {
  // a new function on every render must not build the blocks again: "Copied" and open diagrams would be gone
  const openImage = useRef(onOpenImage);
  openImage.current = onOpenImage;
  const components = useMemo<Components>(() => {
    const img: Components["img"] = ({ src, alt }) => {
      if (isLocalFileImageSrc(src)) {
        const name = (alt ?? "").trim() || "Image";
        if (publicToken) {
          const fid = src!.slice("/api/files/".length);
          const pubSrc = `/api/public/pages/${encodeURIComponent(publicToken)}/files/${encodeURIComponent(fid)}`;
          return <PublicScopedImage src={pubSrc} alt={name} />;
        }
        return (
          <span className="md-img-wrap">
            <button
              type="button"
              className="att-img-btn md-img-btn"
              aria-label={`View ${name}`}
              onClick={() => openImage.current?.({ src: src!, name, downloadUrl: `${src!}?download=1` })}
            >
              <img src={src} alt={name} loading="lazy" />
            </button>
          </span>
        );
      }
      return <span>{alt}</span>; // no remote images in chat or pages
    };
    return {
      ...baseComponents,
      img,
      pre: ({ children }) => {
        const child = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children : null;
        const cls = child?.props?.className ?? "";
        const raw = String(child?.props?.children ?? "").replace(/\n$/, "");
        if (/\blanguage-mermaid\b/i.test(cls)) {
          return <MermaidBlock source={raw} />;
        }
        if (/\blanguage-chart\b/i.test(cls)) {
          return <ChartBlock source={raw} />;
        }
        if (/\blanguage-callout\b/i.test(cls)) {
          return <CalloutBlock source={raw} img={img} />;
        }
        return <CodeBlock text={raw}>{children}</CodeBlock>;
      },
    };
  }, [publicToken]);
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} rehypePlugins={[directionOfText]} components={components} urlTransform={urlTransform} skipHtml>
        {markMentions(text)}
      </ReactMarkdown>
    </div>
  );
});
