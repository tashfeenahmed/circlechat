// SPDX-License-Identifier: AGPL-3.0-only
// App events: the form in Triggers, small shared pieces, and an agent's own check-ins.
import { useEffect, useMemo, useState } from "react";
import { api, type AppEvent } from "../api.ts";
import { useStore } from "../store.tsx";
import { Icon, Seg, Toggle } from "../ui/ui.tsx";

export function EventLogo({ slug, source, size = 40, label = "" }: { slug: string; source?: string; size?: number; label?: string }) {
  const src = source === "gmail" || source === "outlook" ? `/apps/${slug}.svg` : `/api/catalog/logo/${encodeURIComponent(slug)}`;
  return (
    <span className="cat-logo" style={{ width: size, height: size, padding: Math.round(size * 0.18), borderRadius: Math.round(size * 0.28) }}>
      <img src={src} alt={label} />
    </span>
  );
}

/** "query: from:bank.com" lines for an event with settings */
export function eventSettingsText(e: Pick<AppEvent, "settings">): string {
  return Object.entries(e.settings ?? {})
    .map(([k, v]) => `${settingLabel(k)}: ${typeof v === "object" ? JSON.stringify(v) : String(v)}`)
    .join(" · ");
}
export function settingLabel(key: string): string {
  const s = key.replace(/([a-z])([A-Z])/g, "$1 $2").replace(/[_-]+/g, " ").toLowerCase().replace(/\bids?\b/g, (m) => m.toUpperCase().replace("S", "s"));
  return s.charAt(0).toUpperCase() + s.slice(1);
}

interface Setting {
  key: string;
  type: string;
  description: string;
  required: boolean;
  default?: unknown;
  options?: string[];
}
interface EventType {
  type: string;
  name: string;
  description: string;
  settings: Setting[];
}
export interface EventDraft {
  connectionId: string;
  type: string;
  settings: Record<string, string>;
  ok: boolean;
}
export const EMPTY_EVENT: EventDraft = { connectionId: "", type: "", settings: {}, ok: false };

/** Pick an app, then what happens in it, then its settings. */
export function EventPicker({ chatId, agentId, value, onChange }: { chatId: string; agentId: string; value: EventDraft; onChange: (d: EventDraft) => void }) {
  const { agent, go } = useStore();
  const [apps, setApps] = useState<{ id: string; name: string; slug: string; source: string }[] | null>(null);
  const [types, setTypes] = useState<EventType[] | null>(null);
  const [err, setErr] = useState("");
  const [more, setMore] = useState(false);
  const q = `chatId=${encodeURIComponent(chatId)}&agentId=${encodeURIComponent(agentId)}`;
  useEffect(() => {
    setApps(null);
    setTypes(null);
    setErr("");
    onChange(EMPTY_EVENT);
    if (!chatId || !agentId) return;
    let on = true;
    api
      .get(`/api/events/apps?${q}`)
      .then((r) => on && setApps(r.apps))
      .catch((e) => on && setErr((e as Error).message));
    return () => {
      on = false;
    };
  }, [chatId, agentId]);
  useEffect(() => {
    setTypes(null);
    setErr("");
    setMore(false);
    if (!value.connectionId) return;
    let on = true;
    api
      .get(`/api/events/types?${q}&connectionId=${encodeURIComponent(value.connectionId)}`)
      .then((r) => {
        if (!on) return;
        setTypes(r.types);
        if (r.types.length === 1) pick(r.types[0]);
      })
      .catch((e) => on && setErr((e as Error).message));
    return () => {
      on = false;
    };
  }, [value.connectionId]);

  const sel = useMemo(() => types?.find((t) => t.type === value.type), [types, value.type]);
  const complete = (t: EventType | undefined, s: Record<string, string>) => !!t && t.settings.every((x) => !x.required || x.default !== undefined || !!s[x.key]?.trim());
  const pick = (t: EventType | undefined) => onChange({ connectionId: value.connectionId, type: t?.type ?? "", settings: {}, ok: complete(t, {}) });
  const setOne = (k: string, v: string) => {
    const settings = { ...value.settings, [k]: v };
    onChange({ ...value, settings, ok: complete(sel, settings) });
  };

  if (!chatId || !agentId) return <div className="hint">Pick a chat and an agent to see the apps.</div>;
  if (apps && !apps.length)
    return (
      <div className="sched-preview">
        <Icon n="info" size="sm" />
        <span>
          {agent(agentId)?.name ?? "This agent"} has no connected app here that can start it.{" "}
          <button type="button" className="linkbtn" onClick={() => go("/settings/apps")}>
            Connect an app
          </button>
        </span>
      </div>
    );
  const settings = sel?.settings ?? [];
  const optional = settings.filter((s) => !s.required);
  const shown = settings.filter((s) => s.required || more || optional.length <= 2);
  return (
    <>
      <div className="field-row">
        <div>
          <label className="label" htmlFor="ev-app">App</label>
          <select id="ev-app" className="input sm" value={value.connectionId} disabled={!apps} onChange={(e) => onChange({ ...EMPTY_EVENT, connectionId: e.target.value })}>
            <option value="">{apps ? "Pick an app" : "Loading..."}</option>
            {(apps ?? []).map((a) => (
              <option key={a.id} value={a.id}>
                {a.name}
              </option>
            ))}
          </select>
        </div>
        <div>
          <label className="label" htmlFor="ev-type">What happens</label>
          <select id="ev-type" className="input sm" value={value.type} disabled={!types?.length} onChange={(e) => pick(types?.find((t) => t.type === e.target.value))}>
            <option value="">{!value.connectionId ? "Pick an app first" : types ? (types.length ? "Pick one" : "This app has no events") : err ? "Not available" : "Loading..."}</option>
            {(types ?? []).map((t) => (
              <option key={t.type} value={t.type}>
                {t.name}
              </option>
            ))}
          </select>
        </div>
      </div>
      {err && <div className="err-msg" role="alert">{err}</div>}
      {sel?.description && <div className="hint">{sel.description}</div>}
      {shown.map((s) => (
        <div key={s.key}>
          <label className="label" htmlFor={`ev-${s.key}`}>
            {settingLabel(s.key)}
            {!s.required && " (optional)"}
          </label>
          {s.options || s.type === "boolean" ? (
            <select id={`ev-${s.key}`} className="input sm" value={value.settings[s.key] ?? ""} onChange={(e) => setOne(s.key, e.target.value)}>
              <option value="">{s.default !== undefined ? `Default: ${String(s.default)}` : "Not set"}</option>
              {(s.options ?? ["true", "false"]).map((o) => (
                <option key={o} value={o}>
                  {s.options ? o : o === "true" ? "Yes" : "No"}
                </option>
              ))}
            </select>
          ) : (
            <input
              id={`ev-${s.key}`}
              className="input sm"
              value={value.settings[s.key] ?? ""}
              onChange={(e) => setOne(s.key, e.target.value)}
              placeholder={s.default !== undefined && s.default !== "" ? String(typeof s.default === "object" ? JSON.stringify(s.default) : s.default) : ""}
            />
          )}
          {s.description && <div className="hint">{s.description}</div>}
        </div>
      ))}
      {!more && shown.length < settings.length && (
        <button type="button" className="linkbtn small" style={{ alignSelf: "flex-start" }} onClick={() => setMore(true)}>
          More settings
        </button>
      )}
    </>
  );
}

export function QuietToggle({ on, onChange, name }: { on: boolean; onChange: (v: boolean) => void; name: string }) {
  return (
    <div className="row" style={{ gap: 12 }}>
      <div className="grow">
        <div style={{ fontSize: 14, fontWeight: 500 }}>Stay silent when there is nothing to say</div>
        <div className="small muted">{name} looks each time, and posts only when it matters.</div>
      </div>
      <Toggle on={on} onChange={onChange} label="Stay silent when there is nothing to say" />
    </div>
  );
}

type Mode = "off" | "mornings" | "often";
export function CheckinCard({ agentId, name, isBuilder }: { agentId: string; name: string; isBuilder: boolean }) {
  const { fail, toast } = useStore();
  const [mode, setMode] = useState<Mode | "custom" | null>(null);
  useEffect(() => {
    let on = true;
    setMode(null);
    api
      .get(`/api/agents/${agentId}/checkin`)
      .then((r) => on && setMode(r.mode))
      .catch(() => {});
    return () => {
      on = false;
    };
  }, [agentId]);
  const save = async (m: Mode) => {
    if (!isBuilder || m === mode) return;
    const before = mode;
    setMode(m);
    try {
      await api.put(`/api/agents/${agentId}/checkin`, { mode: m });
      toast(m === "off" ? "Check-ins are off" : `${name} now checks in by itself`);
    } catch (e) {
      setMode(before);
      fail(e);
    }
  };
  if (!mode) return null;
  return (
    <>
      <div className="sect">Checks in by itself</div>
      <div className="approvals-card" role="region" aria-label="Checks in by itself">
        <div className="small muted">
          {name} looks at open tasks, promises and your connected apps without being asked. It writes to you only when something needs you. Each check costs a little AI usage.
        </div>
        {isBuilder ? (
          <Seg<Mode | "custom">
            value={mode}
            options={[
              ["off", "Off"],
              ["mornings", "Weekday mornings"],
              ["often", "Every 3 hours"],
            ]}
            onChange={(m) => void save(m as Mode)}
          />
        ) : (
          <b style={{ fontSize: 14 }}>{mode === "off" ? "Off" : mode === "mornings" ? "Weekday mornings" : mode === "often" ? "Every 3 hours" : "Own times"}</b>
        )}
      </div>
    </>
  );
}
