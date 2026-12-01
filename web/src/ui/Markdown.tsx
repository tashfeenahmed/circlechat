// SPDX-License-Identifier: AGPL-3.0-only
// Agent replies are Markdown. Render it safely: no raw HTML, links open in a new tab,
// and @mentions stay highlighted.
import { isValidElement, memo, useMemo, type ReactNode } from "react";
import ReactMarkdown, { defaultUrlTransform, type Components } from "react-markdown";
import remarkGfm from "remark-gfm";
import { MermaidBlock } from "./Mermaid.tsx";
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

const baseComponents: Components = {
  a: ({ href, children }) =>
    href?.startsWith("mention:") ? (
      <span className="mention">{children}</span>
    ) : (
      <a href={href} target="_blank" rel="noopener noreferrer nofollow">
        {children}
      </a>
    ),
  table: ({ children }) => (
    <div className="md-table">
      <table>{children}</table>
    </div>
  ),
  pre: ({ children }) => {
    const child = isValidElement<{ className?: string; children?: ReactNode }>(children) ? children : null;
    const cls = child?.props?.className ?? "";
    if (/\blanguage-mermaid\b/i.test(cls)) {
      const raw = String(child?.props?.children ?? "").replace(/\n$/, "");
      return <MermaidBlock source={raw} />;
    }
    return <pre>{children}</pre>;
  },
};

const urlTransform = (url: string) => (url.startsWith("mention:") ? url : defaultUrlTransform(url));

export const Markdown = memo(function Markdown({ text, onOpenImage }: { text: string; onOpenImage?: (img: LightboxImage) => void }) {
  const components = useMemo<Components>(
    () => ({
      ...baseComponents,
      img: ({ src, alt }) => {
        if (isLocalFileImageSrc(src)) {
          const name = (alt ?? "").trim() || "Image";
          return (
            <span className="md-img-wrap">
              <button
                type="button"
                className="att-img-btn md-img-btn"
                aria-label={`View ${name}`}
                onClick={() => onOpenImage?.({ src: src!, name, downloadUrl: `${src!}?download=1` })}
              >
                <img src={src} alt={name} loading="lazy" />
              </button>
            </span>
          );
        }
        return <span>{alt}</span>; // no remote images in chat
      },
    }),
    [onOpenImage],
  );
  return (
    <div className="md">
      <ReactMarkdown remarkPlugins={[remarkGfm]} components={components} urlTransform={urlTransform} skipHtml>
        {markMentions(text)}
      </ReactMarkdown>
    </div>
  );
});
