// SPDX-License-Identifier: AGPL-3.0-only
// Read-only public page view (/p/:token). Renders without the app shell or any signed-in API call.
import { useEffect, useState } from "react";
import { Icon } from "../ui/ui.tsx";
import { Markdown } from "../ui/Markdown.tsx";

interface PublicPageData {
  title: string;
  icon: string;
  body: string;
  updatedAt: number;
  workspace: string;
}

function formatUpdated(ts: number): string {
  if (!ts) return "";
  return new Date(ts).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });
}

export function PublicPageScreen({ token }: { token: string }) {
  const [data, setData] = useState<PublicPageData | null>(null);
  const [status, setStatus] = useState<"loading" | "ok" | "notfound" | "error">("loading");
  const [errMsg, setErrMsg] = useState("");

  useEffect(() => {
    let meta = document.querySelector('meta[name="robots"]') as HTMLMetaElement | null;
    let created = false;
    if (!meta) {
      meta = document.createElement("meta");
      meta.name = "robots";
      meta.content = "noindex";
      document.head.appendChild(meta);
      created = true;
    } else if (!meta.content.includes("noindex")) {
      meta.content = "noindex";
    }
    return () => {
      if (created && meta?.parentNode) meta.parentNode.removeChild(meta);
    };
  }, []);

  useEffect(() => {
    let alive = true;
    setStatus("loading");
    fetch(`/api/public/pages/${encodeURIComponent(token)}`, { credentials: "omit" })
      .then(async (res) => {
        if (!alive) return;
        if (res.status === 404) {
          setStatus("notfound");
          return;
        }
        if (!res.ok) {
          const j = await res.json().catch(() => null);
          setErrMsg(j?.error || `Could not load this page (${res.status})`);
          setStatus("error");
          return;
        }
        const j = (await res.json()) as PublicPageData;
        setData(j);
        setStatus("ok");
        document.title = j.workspace ? `${j.title} | ${j.workspace}` : j.title;
      })
      .catch(() => {
        if (!alive) return;
        setErrMsg("Could not reach the server.");
        setStatus("error");
      });
    return () => {
      alive = false;
    };
  }, [token]);

  if (status === "loading") {
    return (
      <div className="pub-shell">
        <div className="pub-wrap">
          <div className="muted" style={{ padding: "80px 0", textAlign: "center" }}>
            Loading page...
          </div>
        </div>
      </div>
    );
  }

  if (status !== "ok" || !data) {
    return (
      <div className="pub-shell">
        <div className="pub-empty-wrap">
          <div className="pub-empty-card">
            <span className="pub-empty-ic">
              <Icon n="doc" size="lg" />
            </span>
            <h1>{status === "notfound" ? "Page not found" : "Could not load page"}</h1>
            <p className="muted">
              {status === "notfound" ? "This share link may have been turned off, replaced or removed." : errMsg}
            </p>
          </div>
          <footer className="pub-footer">Made with CircleChat</footer>
        </div>
      </div>
    );
  }

  return (
    <div className="pub-shell">
      <header className="pub-bar">
        <div className="pub-bar-inner">
          <div className="pub-ws">
            <span className="logo-mark" aria-hidden="true" />
            <span>{data.workspace || "CircleChat"}</span>
          </div>
          <div className="pub-bar-right">
            {data.updatedAt > 0 && <span className="small muted">Updated {formatUpdated(data.updatedAt)}</span>}
            <button type="button" className="btn sm soft" onClick={() => window.print()}>
              <Icon n="print" size="sm" />
              Print
            </button>
          </div>
        </div>
      </header>
      <main className="pub-wrap">
        <article className="pg-article">
          <div className="pg-doc-head">
            {data.icon && (
              <span className="pg-doc-icon" aria-hidden="true">
                {data.icon}
              </span>
            )}
            <h1 className="pg-doc-title">{data.title}</h1>
            <div className="pg-doc-meta">
              {data.workspace && <span>{data.workspace}</span>}
              {data.workspace && data.updatedAt > 0 && <span> · </span>}
              {data.updatedAt > 0 && <span>Updated {formatUpdated(data.updatedAt)}</span>}
            </div>
          </div>
          <div className="pg-doc-body">
            <Markdown text={data.body} publicToken={token} />
          </div>
        </article>
      </main>
      <footer className="pub-footer">Made with CircleChat</footer>
    </div>
  );
}
