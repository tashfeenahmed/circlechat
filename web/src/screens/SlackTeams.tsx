// SPDX-License-Identifier: AGPL-3.0-only
// Settings > Chat apps: the Slack and Microsoft Teams rows. A hosted workspace connects with
// one click. A self-hosted one makes its own Slack app from a filled-in form and pastes two tokens;
// after that both work the same. The mirror of one channel is the other way for self-hosted.
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { api, type ChatAppsView, type SlackChannel } from "../api.ts";
import { SLACK_AGENT_MANIFEST, SLACK_MANIFEST, slackManifestUrl } from "../slackManifest.ts";
import { useBus, useStore } from "../store.tsx";
import { Icon, Modal } from "../ui/ui.tsx";
import { chatTitle } from "./Chats.tsx";

interface SlackBridgeItem {
  id: string;
  chatId: string;
  channel: string;
  status: string;
  error: string;
}

const RETURN_ERRORS: Record<string, string> = {
  cancelled: "Slack was not connected, because you did not allow it.",
  taken: "This Slack is already connected to another CircleChat workspace. Disconnect it there first, or remove CircleChat in Slack.",
  other: "This workspace is connected to another Slack. Disconnect that one first.",
  expired: "That took too long. Choose Add to Slack again.",
  signin: "Sign in to CircleChat as an admin and try again.",
};

export function ChatAppRow({
  logo,
  name,
  line,
  status,
  actions,
  children,
}: {
  logo: ReactNode;
  name: string;
  line: ReactNode;
  status?: ReactNode;
  actions?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <div className="chatapp-card">
      <div className="chatapp-row">
        <div className="chatapp-what">
          {logo}
          <div style={{ minWidth: 0 }}>
            <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
              <b>{name}</b>
              {status}
            </div>
            <div className="small muted">{line}</div>
          </div>
        </div>
        {actions && <div className="row chatapp-row-act">{actions}</div>}
      </div>
      {children}
    </div>
  );
}
const Logo = ({ app }: { app: "slack" | "microsoft_teams" }) => (
  <span className="applogo img" style={{ width: 46, height: 46 }}>
    <img src={`/apps/${app}.svg`} alt={app === "slack" ? "Slack" : "Microsoft Teams"} width={25} height={25} />
  </span>
);
const CONNECTED = <span className="status done">Connected</span>;
const REMOVED = <span className="status blocked">Removed</span>;

export function SlackAndTeams() {
  const { isAdmin, agent, agents, chat, path, go, toast, fail } = useStore();
  const [view, setView] = useState<ChatAppsView | null>(null);
  const [bridges, setBridges] = useState<SlackBridgeItem[]>([]);
  const [open, setOpen] = useState<"" | "channels" | "connected" | "own" | "bridge" | "teams">("");
  const [busy, setBusy] = useState(false);

  const load = useCallback(() => {
    const view = api.get<ChatAppsView>("/api/chat-apps").then(setView).catch(fail);
    if (isAdmin)
      api
        .get<{ bridges: SlackBridgeItem[] }>("/api/bridges")
        .then((r) => setBridges(r.bridges))
        .catch(fail);
    return view;
  }, [fail, isAdmin]);
  useEffect(() => void load(), [load]);
  useBus((e) => {
    if (e.type === "chat_app") void load();
  });

  // back from Slack: ?slack=connected or ?chat_app_error=...
  useEffect(() => {
    const q = new URLSearchParams(path.split("?")[1] ?? "");
    const error = q.get("chat_app_error");
    if (!error && q.get("slack") !== "connected") return;
    go("/settings/chat-apps", true);
    if (error) toast(RETURN_ERRORS[error] ?? "Slack was not connected. Try again.", true);
    else setOpen("connected");
  }, [path, go, toast]);

  const addToSlack = async () => {
    setBusy(true);
    try {
      window.location.href = (await api.post<{ url: string }>("/api/chat-apps/slack/connect")).url;
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  const disconnect = async (app: "slack" | "teams", name: string) => {
    if (!confirm(`Disconnect ${name}? Agents stop answering there. The chats stay in CircleChat.`)) return;
    try {
      await api.del(`/api/chat-apps/${app}`);
      toast("Disconnected");
      load();
    } catch (e) {
      fail(e);
    }
  };
  const removeBridge = async (b: SlackBridgeItem) => {
    if (!confirm(`Remove Slack bridge for ${b.channel}?`)) return;
    try {
      await api.del(`/api/bridges/${b.id}`);
      toast("Bridge removed");
      load();
    } catch (e) {
      fail(e);
    }
  };

  if (!view) return null;
  const slack = view.slack.link;
  const teams = view.teams.link;
  const nameOf = (agentId?: string) => (agentId && agent(agentId)?.name) || agents[0]?.name || "your agent";
  const canAdd = view.slack.available || !view.hosted;

  const slackLine = () => {
    if (!slack) return `Mention @CircleChat in any channel, and ${nameOf()} answers.`;
    if (slack.state === "revoked") return "CircleChat was removed in Slack. Add it again to go on.";
    if (slack.state === "setup") return `${slack.name}. Choose where ${nameOf(slack.agentId)} can answer.`;
    const places = [...(slack.channels ?? []).map((c) => `#${c.name}`), ...(slack.dm ? ["direct messages"] : [])];
    const where = !places.length
      ? "in no channel yet"
      : places.length > 3
        ? `in ${places.length} places`
        : `in ${places.join(", ").replace(/, ([^,]+)$/, " and $1")}`;
    return `${slack.name}. ${nameOf(slack.agentId)} answers${isAdmin ? ` ${where}` : ""}.`;
  };
  const addSlack = (
    <button className="btn primary sm" disabled={busy} onClick={() => (view.slack.available ? addToSlack() : setOpen(view.hosted ? "bridge" : "own"))}>
      Add to Slack
    </button>
  );

  return (
    <>
      <ChatAppRow
        logo={<Logo app="slack" />}
        name="Slack"
        line={slackLine()}
        status={slack?.state === "on" ? CONNECTED : slack?.state === "revoked" ? REMOVED : undefined}
        actions={
          !isAdmin ? undefined : !slack ? (
            addSlack
          ) : (
            <>
              {slack.state === "revoked" ? (
                canAdd && addSlack
              ) : (
                <button className={`btn sm${slack.state === "setup" ? " primary" : ""}`} onClick={() => setOpen("channels")}>
                  Choose channels
                </button>
              )}
              <button className="btn sm ghost" onClick={() => disconnect("slack", "Slack")}>
                Disconnect
              </button>
            </>
          )
        }
      >
        {slack?.state === "on" && slack.error && <div className="err-msg">{slack.error}</div>}
        {bridges.map((b) => {
          const c = chat(b.chatId);
          return (
            <div key={b.id} className="chatapp-link-row">
              <div className="grow" style={{ minWidth: 0 }}>
                <div className="row" style={{ gap: 8, flexWrap: "wrap" }}>
                  <span>{c ? chatTitle(c, agent) : "A chat"}</span>
                  <Icon n="handoff" size="sm" className="muted" />
                  <code>{b.channel}</code>
                </div>
                {b.error && <div className="err-msg">{b.error}</div>}
              </div>
              <span className={`status ${b.status === "connected" ? "done" : b.status === "error" ? "blocked" : "sleeping"}`}>
                {b.status === "connected" ? "Connected" : b.status}
              </span>
              <button className="btn sm ghost danger" aria-label="Remove Slack bridge" onClick={() => removeBridge(b)}>
                Remove
              </button>
            </div>
          );
        })}
      </ChatAppRow>

      {(view.teams.available || teams) && (
        <ChatAppRow
          logo={<Logo app="microsoft_teams" />}
          name="Microsoft Teams"
          line={teams ? `Mention @CircleChat, and ${nameOf(teams.agentId)} answers.` : `Mention @CircleChat in any team or chat, and ${nameOf()} answers.`}
          status={teams ? CONNECTED : undefined}
          actions={
            !isAdmin ? undefined : !teams ? (
              <button className="btn primary sm" onClick={() => setOpen("teams")}>
                Add to Teams
              </button>
            ) : (
              <>
                {agents.length > 1 && (
                  <AgentPick value={teams.agentId} onChange={(agentId) => api.put("/api/chat-apps/teams", { agentId }).then(load).catch(fail)} />
                )}
                <button className="btn sm ghost" onClick={() => disconnect("teams", "Microsoft Teams")}>
                  Disconnect
                </button>
              </>
            )
          }
        >
          {teams?.error && <div className="err-msg">{teams.error}</div>}
        </ChatAppRow>
      )}

      {(open === "channels" || open === "connected") && slack && (
        <SlackChannelsModal
          first={open === "connected" && slack.state === "setup"}
          link={slack}
          onClose={() => setOpen("")}
          onSaved={() => {
            setOpen("");
            load();
          }}
        />
      )}
      {open === "own" && (
        <OwnSlackModal
          onClose={() => setOpen("")}
          onMirror={() => setOpen("bridge")}
          onAdded={async () => {
            await load();
            setOpen("connected");
          }}
        />
      )}
      {open === "bridge" && (
        <SlackBridgeModal
          onClose={() => setOpen("")}
          onAdded={() => {
            setOpen("");
            load();
          }}
        />
      )}
      {open === "teams" && (
        <TeamsModal packageUrl={view.teams.packageUrl ?? ""} appUrl={view.teams.appUrl ?? ""} connected={!!teams} onClose={() => setOpen("")} />
      )}
    </>
  );
}

function AgentPick({ value, onChange }: { value: string; onChange: (id: string) => void }) {
  const { agents } = useStore();
  return (
    <select className="input sm" style={{ width: "auto", maxWidth: "100%", paddingRight: 36 }} aria-label="Agent that answers" value={value} onChange={(e) => onChange(e.target.value)}>
      {agents.map((a) => (
        <option key={a.id} value={a.id}>
          {a.name}
        </option>
      ))}
    </select>
  );
}

function Pick({ on, onChange, name, sub }: { on: boolean; onChange: (v: boolean) => void; name: string; sub: string }) {
  return (
    <label className="pick-row">
      <input type="checkbox" checked={on} onChange={(e) => onChange(e.target.checked)} />
      <span className="pick-box" aria-hidden="true">
        {on && <Icon n="check" size="sm" />}
      </span>
      <span className="grow" style={{ minWidth: 0 }}>
        <b>{name}</b>
        <span className="small muted">{sub}</span>
      </span>
    </label>
  );
}

function SlackChannelsModal({
  first,
  link,
  onClose,
  onSaved,
}: {
  first: boolean;
  link: NonNullable<ChatAppsView["slack"]["link"]>;
  onClose: () => void;
  onSaved: () => void;
}) {
  const { agent, agents, toast, fail } = useStore();
  const [list, setList] = useState<SlackChannel[] | null>(null);
  const [error, setError] = useState("");
  const [picked, setPicked] = useState(() => new Set((link.channels ?? []).map((c) => c.id)));
  const [dm, setDm] = useState(first || !!link.dm);
  const [agentId, setAgentId] = useState(link.agentId);
  const [q, setQ] = useState("");
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    api
      .get<{ channels: SlackChannel[] }>("/api/chat-apps/slack/channels")
      .then((r) => setList(r.channels))
      .catch((e) => setError((e as Error).message));
  }, []);

  const save = async () => {
    setBusy(true);
    try {
      // a channel that is gone from Slack is dropped
      const channels = [...picked].filter((id) => list?.some((c) => c.id === id));
      await api.put("/api/chat-apps/slack", { ...(list ? { channels } : {}), dm, agentId });
      toast("Saved");
      onSaved();
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };
  const shown = (list ?? []).filter((c) => c.name.toLowerCase().includes(q.trim().replace(/^#/, "").toLowerCase()));

  return (
    <Modal
      title={first ? "Slack is connected" : "Slack channels"}
      sub={link.name}
      icon={<Logo app="slack" />}
      onClose={onClose}
      width={520}
      footer={
        <button className="btn primary" style={{ marginLeft: "auto" }} disabled={busy || (!list && !error)} onClick={save}>
          Done
        </button>
      }
    >
      <div className="form" style={{ gap: 10 }}>
        <p className="muted" style={{ margin: 0 }}>
          Choose where {agent(agentId)?.name ?? "the agent"} can read and answer. You can change this later.
        </p>
        {agents.length > 1 && (
          <div>
            <label className="label">Agent</label>
            <AgentPick value={agentId} onChange={setAgentId} />
          </div>
        )}
        <Pick on={dm} onChange={setDm} name="Direct messages" sub="Anyone in your Slack, but not guests" />
        {(list?.length ?? 0) > 8 && (
          <input className="input sm" value={q} onChange={(e) => setQ(e.target.value)} placeholder="Find a channel" aria-label="Find a channel" />
        )}
        {!list && !error && <div className="small muted">Loading channels...</div>}
        {error && <div className="err-msg">{error}</div>}
        {shown.map((c) => (
          <Pick
            key={c.id}
            on={picked.has(c.id)}
            onChange={(v) => {
              const next = new Set(picked);
              if (v) next.add(c.id);
              else next.delete(c.id);
              setPicked(next);
            }}
            name={`# ${c.name}`}
            sub={`${c.people} ${c.people === 1 ? "person" : "people"}${c.private ? ", private" : ""}`}
          />
        ))}
        <div className="hint" style={{ margin: 0 }}>
          To see a private channel here, write /invite @CircleChat in it first.
        </div>
      </div>
    </Modal>
  );
}

function SlackAppSteps({ manifest }: { manifest: object }) {
  return (
    <div className="howto">
      <a className="btn sm" href={slackManifestUrl(manifest)} target="_blank" rel="noreferrer">
        Make your Slack app
      </a>
      <ol className="howto-steps">
        <li>Slack opens with the settings filled in. Pick your Slack, then Next and Create.</li>
        <li>Choose Install App and install it. Copy the Bot User OAuth Token.</li>
        <li>In Basic Information, make an App-Level Token with the scope connections:write. Copy it.</li>
      </ol>
    </div>
  );
}

function OwnSlackModal({ onClose, onMirror, onAdded }: { onClose: () => void; onMirror: () => void; onAdded: () => Promise<void> }) {
  const [form, setForm] = useState({ botToken: "", appToken: "" });
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const field = (k: keyof typeof form, id: string, label: string, placeholder: string) => (
    <div>
      <label className="label" htmlFor={id}>
        {label}
      </label>
      <input
        id={id}
        className="input sm mono"
        type="password"
        value={form[k]}
        onChange={(e) => {
          setError("");
          setForm((f) => ({ ...f, [k]: e.target.value.trim() }));
        }}
        placeholder={placeholder}
        autoComplete="off"
      />
    </div>
  );
  const connect = async () => {
    setBusy(true);
    try {
      await api.post("/api/chat-apps/slack/own", form);
      await onAdded();
    } catch (e) {
      setError((e as Error).message);
      setBusy(false);
    }
  };
  return (
    <Modal
      title="Add to Slack"
      sub="Mention @CircleChat in Slack, and your agent answers"
      icon={<Logo app="slack" />}
      onClose={onClose}
      width={540}
      footer={
        <>
          <button className="btn ghost" onClick={onMirror}>
            Mirror one channel instead
          </button>
          <button className="btn primary" style={{ marginLeft: "auto" }} disabled={busy || !form.botToken || !form.appToken} onClick={connect}>
            {busy ? "Connecting..." : "Connect"}
          </button>
        </>
      }
    >
      <div className="form">
        <SlackAppSteps manifest={SLACK_AGENT_MANIFEST} />
        {field("botToken", "own-bot", "Bot token", "xoxb-...")}
        {field("appToken", "own-app", "App token", "xapp-...")}
        {error ? <div className="err-msg">{error}</div> : <div className="hint">Both tokens go into the vault on your server. Next, you choose the channels.</div>}
      </div>
    </Modal>
  );
}

function SlackBridgeModal({ onClose, onAdded }: { onClose: () => void; onAdded: () => void }) {
  const { chats, agent, toast, fail } = useStore();
  const [form, setForm] = useState({ chatId: "", channel: "", botToken: "", appToken: "" });
  const [channels, setChannels] = useState<SlackChannel[] | null>(null);
  const [error, setError] = useState("");
  const [busy, setBusy] = useState(false);
  const set = (k: keyof typeof form) => (e: { target: { value: string } }) => setForm((f) => ({ ...f, [k]: e.target.value.trim() }));

  // With the bot token we can show the channels by name. An older Slack app without that right still works by id.
  useEffect(() => {
    setChannels(null);
    setError("");
    if (!/^xoxb-\S{10,}$/.test(form.botToken)) return;
    let live = true;
    const t = window.setTimeout(() => {
      api
        .post<{ channels: SlackChannel[] }>("/api/bridges/slack/channels", { botToken: form.botToken })
        .then((r) => live && setChannels(r.channels))
        .catch((e) => live && setError((e as Error).message));
    }, 400);
    return () => {
      live = false;
      clearTimeout(t);
    };
  }, [form.botToken]);

  const add = async () => {
    setBusy(true);
    try {
      const r = await api.post("/api/bridges", form);
      if (r.started) toast("Slack is connected");
      else toast(`Saved, but it didn't start: ${r.error}`, true);
      onAdded();
    } catch (e) {
      fail(e);
      setBusy(false);
    }
  };

  return (
    <Modal
      title="Mirror a Slack channel"
      sub="Every message in one channel also shows in one chat here"
      icon={<Logo app="slack" />}
      onClose={onClose}
      width={540}
      footer={
        <>
          <button className="btn ghost" style={{ marginLeft: "auto" }} onClick={onClose}>
            Cancel
          </button>
          <button className="btn primary" disabled={busy || !form.chatId || !form.channel || !form.botToken || !form.appToken} onClick={add}>
            Connect
          </button>
        </>
      }
    >
      <div className="form">
        <SlackAppSteps manifest={SLACK_MANIFEST} />
        <div>
          <label className="label" htmlFor="sl-bot">
            Bot token
          </label>
          <input
            id="sl-bot"
            className="input sm mono"
            type="password"
            value={form.botToken}
            onChange={set("botToken")}
            placeholder="xoxb-..."
            autoComplete="off"
          />
        </div>
        <div>
          <label className="label" htmlFor="sl-app">
            App token
          </label>
          <input
            id="sl-app"
            className="input sm mono"
            type="password"
            value={form.appToken}
            onChange={set("appToken")}
            placeholder="xapp-..."
            autoComplete="off"
          />
          <div className="hint">Both tokens go into the vault.</div>
        </div>
        <div>
          <label className="label" htmlFor="sl-channel">
            Slack channel
          </label>
          {channels ? (
            <select id="sl-channel" className="input sm" value={form.channel} onChange={set("channel")}>
              <option value="">Pick a channel</option>
              {channels.map((c) => (
                <option key={c.id} value={c.id}>
                  # {c.name}
                </option>
              ))}
            </select>
          ) : (
            <input
              id="sl-channel"
              className="input sm mono"
              value={form.channel}
              onChange={set("channel")}
              placeholder={error ? "Channel ID, like C0123456789" : "Paste the bot token first"}
            />
          )}
          {error && <div className="err-msg">{error}. You can type the channel ID.</div>}
        </div>
        <div>
          <label className="label" htmlFor="sl-chat">
            CircleChat chat
          </label>
          <select id="sl-chat" className="input sm" value={form.chatId} onChange={set("chatId")}>
            <option value="">Pick a chat</option>
            {chats
              .filter((c) => c.kind !== "agents" && !c.source)
              .map((c) => (
                <option key={c.id} value={c.id}>
                  {chatTitle(c, agent)}
                </option>
              ))}
          </select>
        </div>
      </div>
    </Modal>
  );
}

function TeamsModal({ packageUrl, appUrl, connected, onClose }: { packageUrl: string; appUrl: string; connected: boolean; onClose: () => void }) {
  const { toast, fail } = useStore();
  const [command, setCommand] = useState("");
  const newCode = useCallback(() => {
    api
      .post<{ command: string }>("/api/chat-apps/teams/code")
      .then((r) => setCommand(r.command))
      .catch(fail);
  }, [fail]);
  useEffect(newCode, [newCode]);
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(command);
      toast("Copied");
    } catch {
      toast("Select the line and copy it", true);
    }
  };

  return (
    <Modal
      title={connected ? "Microsoft Teams is connected" : "Add to Teams"}
      icon={<Logo app="microsoft_teams" />}
      onClose={onClose}
      width={520}
      footer={
        <button className={`btn ${connected ? "primary" : "ghost"}`} style={{ marginLeft: "auto" }} onClick={onClose}>
          {connected ? "Done" : "Close"}
        </button>
      }
    >
      {connected ? (
        <p className="muted" style={{ margin: 0 }}>
          Write to CircleChat in Teams, or mention @CircleChat in a team or group chat. In a team, mention it again for each new question.
        </p>
      ) : (
        <div className="form">
          <div className="howto">
            <b>1. Add the app</b>
            {packageUrl && <p>Your Teams admin uploads this file once: Teams admin center, Teams apps, Manage apps, Upload new app.</p>}
            <div className="row" style={{ gap: 8, flexWrap: "wrap", marginTop: 8 }}>
              {packageUrl && (
                <a className="btn sm" href={packageUrl}>
                  <Icon n="download" size="sm" />
                  Download the app
                </a>
              )}
              <a className="btn sm" href={appUrl} target="_blank" rel="noreferrer">
                Open it in Teams
              </a>
            </div>
          </div>
          <div className="howto">
            <b>2. Send this message to CircleChat in Teams</b>
            <div className="copy-row" style={{ marginTop: 8 }}>
              <input
                className="input sm mono"
                style={{ background: "var(--surface)" }}
                readOnly
                value={command}
                aria-label="Teams link message"
                onFocus={(e) => e.currentTarget.select()}
              />
              <button type="button" className="btn primary sm" disabled={!command} onClick={copy}>
                Copy
              </button>
            </div>
            <p>It works once, for 15 minutes. It connects your whole Teams to this workspace.</p>
            <div className="row" style={{ gap: 8 }}>
              <span className="status working">Waiting for Teams</span>
              <button type="button" className="btn sm ghost" onClick={newCode}>
                New code
              </button>
            </div>
          </div>
        </div>
      )}
    </Modal>
  );
}
