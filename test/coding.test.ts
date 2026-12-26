// SPDX-License-Identifier: AGPL-3.0-only
// Work with code and web pages in a chat: open a page, stop the work, tools in the engine images.
import test from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, readdirSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { engineById, REPO_ROOT } from "../server/src/agents/engines.ts";
import { isStopWord } from "../server/src/agents/answer.ts";
import { Client, mockAgent, setupOwner, startApp, waitFor } from "./helpers.ts";

const PAGE = "<!doctype html><title>Book</title><button onclick=\"this.textContent='booked'\">Book</button>";

test("a web page from the chat can be opened, on its own: no session, no network, only for people in the chat", async () => {
  const webDistDir = mkdtempSync(join(tmpdir(), "cc-web-"));
  writeFileSync(join(webDistDir, "index.html"), "<!doctype html><title>CircleChat</title>");
  const h = await startApp({ webDistDir });
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const upload = async (name: string) =>
      (
        await (
          await fetch(`${h.url}/api/chats/${chat.id}/files?name=${name}`, {
            method: "POST",
            headers: { cookie: c.cookie, "content-type": "application/octet-stream", "x-file-name": name },
            body: PAGE,
          })
        ).json()
      ).file;
    const page = await upload("booking.html");
    const view = (id: string, cookie = c.cookie) => fetch(`${h.url}/api/files/${id}/view`, { headers: { cookie } });

    const r = await view(page.id);
    assert.equal(r.status, 200);
    assert.equal(r.headers.get("content-type"), "text/html; charset=utf-8");
    assert.equal(r.headers.get("x-content-type-options"), "nosniff");
    const csp = r.headers.get("content-security-policy") ?? "";
    assert.match(csp, /^sandbox allow-scripts/);
    assert.doesNotMatch(csp, /allow-same-origin|allow-top-navigation|allow-popups|https?:/);
    for (const rule of ["default-src 'none'", "connect-src 'none'", "form-action 'none'", "frame-ancestors 'self'"]) assert.ok(csp.includes(rule), rule);
    assert.equal(await r.text(), PAGE);

    assert.equal((await view((await upload("notes.txt")).id)).status, 400, "only web pages");
    assert.equal((await view(page.id, "")).status, 401);
    assert.equal((await c.post("/api/users", { name: "Sam", email: "sam@lumen.test", password: "sam-password-1", role: "member" })).status, 200);
    const sam = new Client(h.url);
    await sam.post("/api/login", { email: "sam@lumen.test", password: "sam-password-1" });
    assert.equal((await view(page.id, sam.cookie)).status, 403, "not in this chat");

    assert.equal((await fetch(`${h.url}/`)).headers.get("content-security-policy"), "frame-src 'self'", "such a page can't take its frame elsewhere");

    // the plain address still never shows it as a page
    const plain = await fetch(`${h.url}/api/files/${page.id}`, { headers: { cookie: c.cookie } });
    assert.equal(plain.headers.get("content-type"), "application/octet-stream");
    assert.match(plain.headers.get("content-disposition") ?? "", /^attachment/);
  } finally {
    await h.close();
  }
});

test("Stop ends the work and the chat says so, and a typed stop doesn't wait for the work it should end", async () => {
  const h = await startApp();
  try {
    const c = await setupOwner(h);
    const pip = await mockAgent(c, "pip");
    const chat = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const say = (body: string) => c.post(`/api/chats/${chat.id}/messages`, { body });
    const all = async () => (await c.get(`/api/chats/${chat.id}/messages`)).json.messages as any[];
    const working = () =>
      waitFor(() => h.app.runtime.statusOf(pip.id).state === "working" && (h.app.runtime.worker(pip.id) as any).activeSession, "the agent to work");
    const stopped = async () => (await all()).filter((m) => m.kind === "system" && m.meta?.reason === "stopped");

    await say("!slow 20000\n!say finished");
    await working();
    assert.equal((await c.post(`/api/agents/${pip.id}/cancel`)).status, 200);
    await waitFor(async () => (await stopped()).length === 1, "the note about the stop");
    assert.match((await stopped())[0].body, /Pip was stopped and did not finish\./i);

    await say("!slow 20000\n!say finished");
    await working();
    await say("stop");
    await waitFor(async () => (await stopped()).length === 2, "the typed stop");
    await waitFor(async () => (await all()).some((m) => m.authorId === pip.id && /stop/.test(m.body)), "the answer to it", 8000);
    assert.ok(!(await all()).some((m) => m.body === "finished"));

    // other words wait their turn
    await say("!slow 600\n!say finished");
    await working();
    await say("stop by the shop on the way");
    await waitFor(async () => (await all()).some((m) => m.body === "finished"), "the work to finish");
    assert.equal((await stopped()).length, 2);
  } finally {
    await h.close();
  }
});

test("what counts as stop", () => {
  for (const s of ["stop", "Stop!", "STOP", "please stop", "stop it", "stop that now", "cancel", "cancel it please", " stop. "]) assert.ok(isStopWord(s), s);
  for (const s of ["stop by the shop", "don't stop", "cancel the booking for Ann", "when does the bus stop?", "stop the music at 10", ""])
    assert.ok(!isStopWord(s), s);
});

test("every engine image has the usual tools for code, and what an agent installs stays", () => {
  for (const id of readdirSync(join(REPO_ROOT, "engines"))) {
    const df = readFileSync(join(REPO_ROOT, "engines", id, "Dockerfile"), "utf8");
    // Hermes has a newer pytest, next to the libraries for charts and Office files
    for (const tool of ["python3-pip", "python3-venv", ...(id === "hermes" ? [] : ["python3-pytest"]), "zip", "unzip"])
      assert.match(df, new RegExp(`apt-get install[^&]*\\s${tool}\\s`), `${id}: ${tool}`);
    if (id === "hermes") assert.match(df, /pytest==/);
    assert.match(df, /PIP_BREAK_SYSTEM_PACKAGES=1/, id);
    assert.match(df, /PATH=\S*\/home\/agent\/\.local\/bin/, id);
  }
});

test("OpenClaw answers in the chat: its own ways to send a message are off", () => {
  const home = mkdtempSync(join(tmpdir(), "cc-claw-"));
  const provider = { id: "local", kind: "openai-compatible" as const, baseUrl: "http://127.0.0.1:1/v1", apiKey: "tok", models: ["m"] };
  engineById("openclaw")!.launch({ agentId: "a_c", handle: "claw", home, work: join(home, "work"), model: "m", provider, sandbox: "docker" });
  const cfg = JSON.parse(readFileSync(join(home, ".openclaw/openclaw.json"), "utf8"));
  for (const t of ["group:messaging", "group:automation", "ask_user", "sessions_send", "conversations_send"]) assert.ok(cfg.tools.deny.includes(t), t);
  assert.equal(cfg.agents.defaults.skipBootstrap, true);
});
