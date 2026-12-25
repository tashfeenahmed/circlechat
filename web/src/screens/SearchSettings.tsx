// SPDX-License-Identifier: AGPL-3.0-only
// Settings, Web search: CircleChat's own search, other search tools, and a real test search.
import { useCallback, useEffect, useState, type FormEvent } from "react";
import { api } from "../api.ts";
import { useStore } from "../store.tsx";
import { Icon, Modal, Toggle } from "../ui/ui.tsx";

type ProviderId = "searxng" | "brave" | "tavily" | "exa" | "serper" | "custom";
interface SavedProvider {
  id: ProviderId;
  name: string;
  enabled: boolean;
  url: string;
  header: string;
  hasKey: boolean;
  lastOkAt: number;
  lastError: string;
}
interface SearchStatus {
  enabled: boolean;
  builtin: { enabled: boolean; state: "running" | "ready" | "not_installed" | "starting" | "unavailable" | "error" | "blocked"; detail: string };
  providers: SavedProvider[];
}
interface TryResult {
  via: string;
  results: { title: string; url: string; snippet: string }[];
}

const PROVIDERS: { id: ProviderId; name: string; sub: string; logo?: string; keyUrl?: string }[] = [
  { id: "searxng", name: "SearXNG", sub: "Your own SearXNG server", logo: "/apps/searxng.svg" },
  { id: "brave", name: "Brave Search", sub: "Needs an API key", logo: "/apps/brave.svg", keyUrl: "https://api-dashboard.search.brave.com/app/keys" },
  { id: "tavily", name: "Tavily", sub: "Needs an API key", logo: "/apps/tavily.png", keyUrl: "https://app.tavily.com/home" },
  { id: "exa", name: "Exa", sub: "Needs an API key", logo: "/apps/exa.png", keyUrl: "https://dashboard.exa.ai/api-keys" },
  { id: "serper", name: "Serper", sub: "Google results, needs an API key", logo: "/apps/serper.png", keyUrl: "https://serper.dev/api-key" },
  { id: "custom", name: "Other search tool", sub: "Any search API that answers with JSON" },
];

function Logo({ id }: { id: ProviderId }) {
  const p = PROVIDERS.find((x) => x.id === id);
  return <span className="ws-logo">{p?.logo ? <img src={p.logo} alt="" width={22} height={22} /> : <Icon n="search" />}</span>;
}

export function SearchSettings() {
  const { fail, toast } = useStore();
  const [status, setStatus] = useState<SearchStatus | null>(null);
  const [open, setOpen] = useState<ProviderId | null>(null);
  const [query, setQuery] = useState("");
  const [trying, setTrying] = useState(false);
  const [tried, setTried] = useState<TryResult | null>(null);
  const [tryErr, setTryErr] = useState("");

  const load = useCallback(() => {
    api.get<SearchStatus>("/api/web-search").then(setStatus).catch(fail);
  }, [fail]);
  useEffect(() => {
    load();
  }, [load]);

  const patch = async (path: string, body: unknown) => {
    try {
      setStatus(await api.patch<SearchStatus>(path, body));
    } catch (e) {
      fail(e);
      load();
    }
  };
  const run = async (e: FormEvent) => {
    e.preventDefault();
    if (!query.trim() || trying) return;
    setTrying(true);
    setTried(null);
    setTryErr("");
    try {
      const r = await api.post<TryResult & { status: SearchStatus }>("/api/web-search/try", { query });
      setTried(r);
      setStatus(r.status);
    } catch (err) {
      setTryErr(err instanceof Error ? err.message : String(err));
      load();
    } finally {
      setTrying(false);
    }
  };

  if (!status) return <div className="page" />;
  const b = status.builtin;
  const builtinOff = b.state === "unavailable" || b.state === "blocked";
  const builtinText = builtinOff || b.state === "error" ? b.detail : "Private and free. It starts by itself when an agent searches.";
  const unused = PROVIDERS.filter((p) => !status.providers.some((s) => s.id === p.id));

  return (
    <div className="page">
      <h2 className="h2">Web search</h2>
      <p className="muted" style={{ marginTop: 4 }}>
        Agents search the web and read pages to answer with facts and links.
      </p>

      <div className="cat-key-card ws-list" style={{ marginTop: 18 }}>
        <div className="row">
          <div className="grow">
            <b>Agents can search the web</b>
            <div className="small muted">For every agent in this workspace.</div>
          </div>
          <Toggle on={status.enabled} label="Agents can search the web" onChange={(v) => void patch("/api/web-search", { enabled: v })} />
        </div>
      </div>

      {status.enabled && (
        <>
          <div className="sect">Search tools</div>
          <div className="cat-key-card ws-list">
            {status.providers.map((p, i) => (
              <div className="row ws-row" key={p.id}>
                <Logo id={p.id} />
                <button type="button" className="ws-main" onClick={() => setOpen(p.id)}>
                  <b>{p.name}</b>
                  <span className={"small " + (p.lastError ? "ws-bad" : "muted")}>
                    {p.lastError ? `Last search failed: ${p.lastError}` : !p.enabled ? "Off" : i === 0 ? "Used first" : "Used if the one above fails"}
                  </span>
                </button>
                {i > 0 && (
                  <button type="button" className="btn sm ghost" onClick={() => void patch(`/api/web-search/providers/${p.id}`, { first: true })}>
                    Use first
                  </button>
                )}
                <Toggle on={p.enabled} label={`Use ${p.name}`} onChange={(v) => void patch(`/api/web-search/providers/${p.id}`, { enabled: v })} />
              </div>
            ))}
            <div className="row ws-row">
              <span className="ws-logo">
                <img src="/icons/icon-192.png" alt="" width={24} height={24} style={{ borderRadius: 7 }} />
              </span>
              <div className="ws-main">
                <b>CircleChat search</b>
                <span className={"small " + (b.state === "error" ? "ws-bad" : "muted")}>{builtinText}</span>
              </div>
              <Toggle on={b.enabled && !builtinOff} disabled={builtinOff} label="Use CircleChat search" onChange={(v) => void patch("/api/web-search", { builtin: v })} />
            </div>
          </div>

          <div className="sect">Try it</div>
          <form className="cat-key-card" onSubmit={run}>
            <div className="row ws-try">
              <input className="input sm grow" value={query} maxLength={400} onChange={(e) => setQuery(e.target.value)} placeholder="Search the web" aria-label="Search words" />
              <button type="submit" className="btn sm primary" disabled={trying || !query.trim()}>
                {trying ? "Searching…" : "Search"}
              </button>
            </div>
            {tryErr && <div className="err-msg">{tryErr}</div>}
            {tried && !tried.results.length && <div className="small muted">No results. Try other words.</div>}
            {tried && tried.results.length > 0 && (
              <div className="ws-results">
                <div className="small muted">Found with {tried.via}</div>
                {tried.results.map((r) => (
                  <a key={r.url} href={r.url} target="_blank" rel="noreferrer noopener">
                    <b>{r.title}</b>
                    <span className="small muted">{r.url.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, "")}</span>
                  </a>
                ))}
              </div>
            )}
          </form>

          {unused.length > 0 && (
            <>
              <div className="sect">Add a search tool</div>
              <div className="cat-key-card ws-list">
                {unused.map((p) => (
                  <div className="row ws-row" key={p.id}>
                    <Logo id={p.id} />
                    <div className="ws-main">
                      <b>{p.name}</b>
                      <span className="small muted">{p.sub}</span>
                    </div>
                    <button type="button" className="btn sm" aria-label={`Add ${p.name}`} onClick={() => setOpen(p.id)}>
                      Add
                    </button>
                  </div>
                ))}
              </div>
            </>
          )}
        </>
      )}

      {open && (
        <ProviderForm
          id={open}
          saved={status.providers.find((p) => p.id === open)}
          onClose={() => setOpen(null)}
          onSaved={(s, msg) => {
            setStatus(s);
            setOpen(null);
            toast(msg);
          }}
        />
      )}
    </div>
  );
}

function ProviderForm({ id, saved, onClose, onSaved }: { id: ProviderId; saved?: SavedProvider; onClose: () => void; onSaved: (s: SearchStatus, msg: string) => void }) {
  const p = PROVIDERS.find((x) => x.id === id)!;
  const own = id === "searxng" || id === "custom";
  const [url, setUrl] = useState(saved?.url ?? "");
  const [key, setKey] = useState("");
  const [header, setHeader] = useState(saved?.header ?? "");
  const [busy, setBusy] = useState(false);
  const [err, setErr] = useState("");

  const save = async (e: FormEvent) => {
    e.preventDefault();
    setBusy(true);
    setErr("");
    try {
      const s = await api.put<SearchStatus>(`/api/web-search/providers/${id}`, { ...(own ? { url: url.trim(), header: header.trim() } : {}), ...(key.trim() ? { key: key.trim() } : {}) });
      onSaved(s, `${p.name} works and is ready`);
    } catch (x) {
      setErr(x instanceof Error ? x.message : String(x));
      setBusy(false);
    }
  };
  const remove = async () => {
    setBusy(true);
    try {
      onSaved(await api.del<SearchStatus>(`/api/web-search/providers/${id}`), `${p.name} removed`);
    } catch (x) {
      setErr(x instanceof Error ? x.message : String(x));
      setBusy(false);
    }
  };

  return (
    <Modal title={p.name} onClose={onClose}>
      <form className="ws-form" onSubmit={save}>
        {own && (
          <div>
            <label className="label" htmlFor="ws-url">
              Address
            </label>
            <input
              id="ws-url"
              className="input sm mono"
              value={url}
              onChange={(e) => setUrl(e.target.value)}
              placeholder={id === "searxng" ? "https://search.example.com" : "https://api.example.com/search?q={query}"}
              autoComplete="off"
              spellCheck={false}
            />
            <div className="hint">{id === "searxng" ? "In its settings.yml, add json to search.formats." : "Put {query} where the search words go."}</div>
          </div>
        )}
        <div>
          <label className="label" htmlFor="ws-key">
            {own ? "API key (optional)" : "API key"}
          </label>
          <input id="ws-key" className="input sm mono" type="password" value={key} onChange={(e) => setKey(e.target.value)} placeholder={saved?.hasKey ? "Saved. Paste a new one to replace it" : "Paste the key"} autoComplete="off" />
          {p.keyUrl && (
            <div className="hint">
              <a className="oauth-portal-link" href={p.keyUrl} target="_blank" rel="noreferrer noopener">
                Get a key from {p.name}
              </a>
            </div>
          )}
        </div>
        {id === "custom" && (
          <div>
            <label className="label" htmlFor="ws-header">
              Header for the key (optional)
            </label>
            <input id="ws-header" className="input sm mono" value={header} onChange={(e) => setHeader(e.target.value)} placeholder="Authorization" autoComplete="off" spellCheck={false} />
          </div>
        )}
        {err && <div className="err-msg">{err}</div>}
        <div className="row" style={{ gap: 8 }}>
          {saved && (
            <button type="button" className="btn sm ghost danger" disabled={busy} onClick={() => void remove()}>
              Remove
            </button>
          )}
          <button type="submit" className="btn sm primary" style={{ marginLeft: "auto" }} disabled={busy || (own ? !url.trim() : !key.trim() && !saved?.hasKey)}>
            {busy ? "Checking…" : "Check and save"}
          </button>
        </div>
      </form>
    </Modal>
  );
}
