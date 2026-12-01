// SPDX-License-Identifier: AGPL-3.0-only
// Mermaid code block view: dynamically loads mermaidRender only when mounted,
// caches rendered SVG by source, and falls back to code on parse error or >20k chars.
import { memo, useEffect, useState } from "react";

export const MAX_MERMAID_LEN = 20_000;

type RenderResult = { ok: true; svg: string } | { ok: false };

const cache = new Map<string, RenderResult>();
let loader: Promise<typeof import("./mermaidRender.ts")> | null = null;
let queue: Promise<unknown> = Promise.resolve();

function renderDiagram(source: string): Promise<RenderResult> {
  const hit = cache.get(source);
  if (hit) return Promise.resolve(hit);
  if (!source.trim() || source.length > MAX_MERMAID_LEN) {
    const fail: RenderResult = { ok: false };
    cache.set(source, fail);
    return Promise.resolve(fail);
  }
  const job = queue.then(
    () =>
      new Promise<RenderResult>((resolve) => {
        setTimeout(async () => {
          const hitNow = cache.get(source);
          if (hitNow) return resolve(hitNow);
          try {
            if (!loader) loader = import("./mermaidRender.ts");
            const { renderMermaidSvg } = await loader;
            const svg = await renderMermaidSvg(source);
            const out: RenderResult = svg ? { ok: true, svg } : { ok: false };
            cache.set(source, out);
            resolve(out);
          } catch {
            const fail: RenderResult = { ok: false };
            cache.set(source, fail);
            resolve(fail);
          }
        }, 0);
      }),
  );
  queue = job.catch(() => undefined);
  return job;
}

export const MermaidBlock = memo(function MermaidBlock({ source }: { source: string }) {
  const [res, setRes] = useState<RenderResult | null>(() => cache.get(source) ?? null);
  const [showSource, setShowSource] = useState(false);

  useEffect(() => {
    const cached = cache.get(source);
    if (cached) {
      setRes(cached);
      return;
    }
    let alive = true;
    renderDiagram(source).then((r) => {
      if (alive) setRes(r);
    });
    return () => {
      alive = false;
    };
  }, [source]);

  if (res && !res.ok) {
    return (
      <div className="mermaid-fallback">
        <pre>
          <code>{source}</code>
        </pre>
        <div className="mermaid-note">Could not draw this diagram</div>
      </div>
    );
  }

  return (
    <div className="mermaid-panel">
      <div className="mermaid-bar">
        <button type="button" className="mermaid-toggle" onClick={() => setShowSource((v) => !v)}>
          {showSource ? "View diagram" : "View source"}
        </button>
      </div>
      {showSource ? (
        <pre className="mermaid-src">
          <code>{source}</code>
        </pre>
      ) : res?.ok ? (
        <div className="mermaid-svg" dangerouslySetInnerHTML={{ __html: res.svg }} />
      ) : (
        <div className="mermaid-loading">Drawing diagram...</div>
      )}
    </div>
  );
});
