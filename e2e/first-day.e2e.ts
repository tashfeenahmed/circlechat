// SPDX-License-Identifier: AGPL-3.0-only
// The first day in a workspace: the chat keeps its place, a phone opens the first chat,
// rows work with the keyboard, and a stuck agent says why.
// Run: npm run build && node --test e2e/first-day.e2e.ts
// CC_SHOTS=<folder> also saves pictures (1360 and 390 px).
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdirSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, setupOwner, mockAgent, waitFor, Client, type Harness } from "../test/helpers.ts";
import { applySeed, setHosting } from "../server/src/hosting.ts";
import { hashPassword } from "../server/src/crypto.ts";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = process.env.CC_SHOTS ?? "";
const DESK = { width: 1360, height: 850 };
const PHONE = { width: 390, height: 844 };
let h: Harness, browser: Browser, page: Page, api: Client, pip: any, me: string;
const errors: string[] = [];

const text = (p = page) => p.evaluate(() => document.body.innerText);
const waitText = (re: RegExp, what: string, p = page) => waitFor(async () => re.test(await text(p)), what, 15_000, 60);
const open = (path: string, p = page) => p.goto(h.url + path, { waitUntil: "networkidle0" });
const pause = (ms: number) => new Promise((r) => setTimeout(r, ms));
const shot = async (name: string, p = page) => {
  if (!SHOTS) return;
  mkdirSync(SHOTS, { recursive: true });
  await p.screenshot({ path: join(SHOTS, `${name}.png`) as `${string}.png` });
};
const newPage = async (url: string, c: Client, size: { width: number; height: number } = DESK) => {
  const p = await (await browser.createBrowserContext()).newPage();
  await p.setViewport(size);
  p.on("pageerror", (e) => errors.push((e as Error).message));
  await p.setCookie({ name: "cc_session", value: c.cookie.split("=")[1], url });
  await p.evaluateOnNewDocument(() => {
    const Real = window.WebSocket;
    window.WebSocket = class extends Real {
      constructor(to: string | URL) {
        super(to);
        (window as any).socket = this;
      }
    };
  });
  return p;
};
/** The connection drops, and the page connects again by itself. */
const reconnect = async () => {
  await page.evaluate(() => {
    (window as any).dropped = (window as any).socket;
    (window as any).socket.close();
  });
  await page.waitForFunction(() => (window as any).socket !== (window as any).dropped && (window as any).socket.readyState === 1);
  await pause(400);
};
/** How far the thread is from its newest message, in px. */
const fromEnd = (p = page) => p.$eval(".thread", (e) => Math.round(e.scrollHeight - e.scrollTop - e.clientHeight));
const top = () => page.$eval(".thread", (e) => Math.round(e.scrollTop));
const atEnd = (what: string) => waitFor(async () => (await fromEnd()) <= 2, what, 4000, 50);
const says = (chatId: string, body: string, from: "agent" | "user" = "agent") =>
  h.app.svc.insertMessage({ chatId, authorType: from, authorId: from === "agent" ? pip.id : me, kind: "text", body, meta: {} });
/** What an agent does shows in the "Now" strip, which makes the thread smaller while it is there. */
const status = (state: string, detail = "", chatId?: string, agentId = pip.id) =>
  h.app.svc.bus.emitEvent({ type: "agent_status", agentId, status: { state, detail, since: Date.now(), heartbeat: Date.now(), chatId } } as any);
const longChat = async (n = 30) => {
  const agent = (await api.post("/api/agents", { name: "Pip", handle: `pip${Math.random().toString(36).slice(2, 8)}`, engine: "mock", sandbox: "local" })).json.agent;
  pip = agent;
  const chat = (await api.post("/api/chats", { dmAgent: agent.id })).json.chat;
  const add = h.app.db.prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)");
  const start = Date.now() - 3_600_000;
  for (let i = 0; i < n; i++) add.run(`m_${agent.id}_${String(i).padStart(3, "0")}`, chat.id, i % 2 ? "agent" : "user", i % 2 ? agent.id : me, "text", `Message ${i}. ${"Some words to fill a line. ".repeat(6)}`, "{}", start + i * 1000);
  return chat.id as string;
};
const wheelUp = async (px: number) => {
  const box = (await (await page.$(".thread"))!.boundingBox())!;
  await page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
  await page.mouse.wheel({ deltaY: -px });
  await pause(400);
};
const DIAGRAM = "```mermaid\ngraph TD\n" + Array.from({ length: 14 }, (_, i) => `N${i}[Step ${i}] --> N${i + 1}[Step ${i + 1}]`).join("\n") + "\n```";

before(async () => {
  h = await startApp();
  api = await setupOwner(h);
  me = (h.app.db.prepare("SELECT id FROM users WHERE role = 'owner'").get() as { id: string }).id;
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  page = await newPage(h.url, api);
});
after(async () => {
  await browser?.close();
  await h?.close();
  assert.deepEqual(errors, [], "no page errors");
});

test("the chat stays at the newest message when content or the window changes size", async () => {
  const id = await longChat();
  await open(`/chats/${id}`);
  await atEnd("opens at the end");

  // the agent works (the "Now" strip appears), its long answer grows after it arrived, the strip goes
  status("working", "Reading a page", id);
  await page.waitForSelector(".now");
  await atEnd("the strip does not hide the newest message");
  says(id, `Here is the plan.\n\n${DIAGRAM}\n\n${"More words about the plan.\n\n".repeat(12)}`);
  await page.waitForSelector(".mermaid-svg svg");
  status("idle");
  await waitFor(async () => !(await page.$(".now")), "the strip goes");
  await atEnd("follows an answer that grows after it arrived");

  await page.setViewport({ width: 700, height: 500 });
  await atEnd("a smaller window keeps the end in view");
  await page.setViewport(DESK);
  await atEnd("and so does a bigger one");
  says(id, "One more thing.");
  await waitText(/One more thing\./, "new message");
  await atEnd("still follows");

  // the scroll event of the last move comes only after more content is there: that is not the reader scrolling up
  await page.$eval(".thread", (t) => {
    const more = document.createElement("div");
    more.style.cssText = "height: 20px; flex: none";
    (t.querySelector(".thread-in") ?? t).append(more);
    t.scrollTop = t.scrollHeight;
    more.style.height = "600px";
  });
  await pause(100);
  await atEnd("a late scroll event does not lose the place");
  says(id, "And one more.");
  await waitText(/And one more\./, "new message");
  await atEnd("nor stop the chat from following");
  assert.equal(await page.$(".to-newest button"), null, "no button while at the end");
});

test("an answer that arrives while another tab is in front is in view when the reader comes back", async () => {
  const id = await longChat();
  await open(`/chats/${id}`);
  await atEnd("opens at the end");
  const other = await page.browserContext().newPage();
  await other.bringToFront();
  status("working", "Reading a page", id);
  await pause(300);
  for (let i = 0; i < 4; i++) says(id, `Part ${i}\n\n${DIAGRAM}`);
  status("idle");
  await pause(800);
  await page.bringToFront();
  await other.close();
  await page.waitForSelector(".mermaid-svg svg");
  await pause(500);
  await atEnd("at the end after coming back");
  says(id, "Anything else?");
  await waitText(/Anything else\?/, "new message");
  await atEnd("still follows");
});

test("a reader who scrolled up stays there, gets a button for new messages, and own words go to the end", async () => {
  const id = await longChat();
  await open(`/chats/${id}`);
  await atEnd("opens at the end");
  await wheelUp(900);
  const at = await top();
  assert.ok((await fromEnd()) > 500, "scrolled up");
  assert.equal(await page.$(".to-newest button"), null, "nothing new yet");

  says(id, "Fresh news from Pip");
  await page.waitForSelector(".to-newest button");
  status("working", "Reading a page", id); // the strip must not move the reader either
  await page.waitForSelector(".now");
  status("idle");
  await waitFor(async () => !(await page.$(".now")), "the strip goes");
  assert.equal(await top(), at, "the reader is not moved");
  await shot("1-new-messages-1360");
  await page.setViewport(PHONE);
  await shot("1-new-messages-390");
  await page.setViewport(DESK);
  await page.click(".to-newest button");
  await atEnd("the button goes to the newest message");
  await waitFor(async () => !(await page.$(".to-newest button")), "and then it is gone");
  says(id, "And more");
  await waitText(/And more/, "new message");
  await atEnd("follows again");

  // a small scroll up is enough to stay, scrolling back down is enough to follow again
  await wheelUp(60);
  const near = await top();
  says(id, "Not in the way");
  await page.waitForSelector(".to-newest button");
  assert.equal(await top(), near, "not moved after a small scroll");
  await page.mouse.wheel({ deltaY: 2000 });
  await waitFor(async () => !(await page.$(".to-newest button")), "scrolling down does the same as the button");

  // sending always shows what you sent
  await wheelUp(900);
  await page.type('textarea[aria-label="Message"]', "!say Thanks for asking");
  await page.keyboard.press("Enter");
  await waitText(/pip.*|Thanks for asking/, "sent");
  await waitFor(async () => (await page.$$eval(".m.me .bub", (l) => l.at(-1)?.textContent)) === "!say Thanks for asking", "own message shown");
  await atEnd("own message in view");
  await waitFor(async () => (await page.$$eval(".m:not(.me) .bub", (l) => l.at(-1)?.textContent)) === "Thanks for asking", "answer");
  await atEnd("and the answer to it");
});

test("load earlier, links to a message and a lost connection keep the place", async () => {
  const id = await longChat(150);
  await open(`/chats/${id}`);
  await atEnd("opens at the end");
  await page.$eval(".thread", (e) => (e.scrollTop = 0));
  await pause(100);
  const first = await page.$eval(".thread [data-msg-id]", (e) => [e.getAttribute("data-msg-id")!, e.getBoundingClientRect().top] as const);
  await page.click(".thread .btn.sm.ghost");
  await page.waitForSelector(`[data-msg-id="m_${pip.id}_000"]`);
  await pause(200);
  const moved = await page.$eval(`[data-msg-id="${first[0]}"]`, (e, was) => Math.abs(e.getBoundingClientRect().top - was), first[1]);
  assert.ok(moved < 90, `the message you were at stays in place (${moved}px)`);

  // the connection was lost and is back: nothing is thrown away and the reader is not moved
  const at = await top();
  await reconnect();
  assert.equal(await top(), at, "a new connection does not move the reader");
  assert.ok(await page.$(`[data-msg-id="m_${pip.id}_000"]`), "earlier messages are still there");

  await open(`/chats/${id}?msg=m_${pip.id}_020`);
  await page.waitForSelector(`.m.flash[data-msg-id="m_${pip.id}_020"], .flash [data-msg-id="m_${pip.id}_020"], [data-msg-id="m_${pip.id}_020"].flash`, { timeout: 8000 });
  await pause(1500);
  const seen = await page.$eval(`[data-msg-id="m_${pip.id}_020"]`, (e) => {
    const r = e.getBoundingClientRect(), t = e.closest(".thread")!.getBoundingClientRect();
    return r.top >= t.top - 1 && r.bottom <= t.bottom + 1 ? "in view" : JSON.stringify([r.top, r.bottom, t.top, t.bottom]);
  });
  assert.equal(seen, "in view", "the linked message is in view");
  assert.ok((await fromEnd()) > 1000);
});

test("opening a chat in the middle of a turn shows that the agent is typing", async () => {
  const id = await longChat(4);
  await api.post(`/api/chats/${id}/messages`, { body: "!slow 5000\n!say All done" });
  await waitFor(() => h.app.runtime.statusOf(pip.id).state === "working", "the agent works");
  await open(`/chats/${id}`);
  await page.waitForSelector(".thread .typing-b", { timeout: 3000 });
  await waitText(/All done/, "answer");
  await waitFor(async () => !(await page.$(".thread .typing-b")), "the bubble goes");
  // the end of a turn that this page did not hear about
  h.app.svc.bus.emitEvent({ type: "typing", chatId: id, agentId: pip.id, on: true });
  await page.waitForSelector(".thread .typing-b");
  await reconnect();
  await waitFor(async () => !(await page.$(".thread .typing-b")), "a bubble left behind goes when the page is connected again");
});

test("a new hosted workspace: the phone opens the first chat once, and setup messages hide the starters", async () => {
  const SECRET = "first-day-secret-for-tests";
  const w = await startApp();
  try {
    applySeed(w.app, {
      workspace: "Lumen",
      owner: { email: "maya@lumen.test", name: "Maya", passwordHash: hashPassword("correct horse battery") },
      agents: [{ name: "Sunny", handle: "sunny", engine: "mock", sandbox: "local", roleTitle: "Assistant" }],
      chat: "dm",
    });
    setHosting(w.app, { consoleUrl: "http://127.0.0.1:9", instanceId: "abc", secret: SECRET });
    const send = (messages: unknown) =>
      fetch(`${w.url}/api/hosted/setup-messages`, { method: "POST", headers: { authorization: `Bearer ${SECRET}`, "content-type": "application/json" }, body: JSON.stringify({ messages }) });
    const c = new Client(w.url);
    await c.post("/api/login", { email: "maya@lumen.test", password: "correct horse battery" });
    const dm = (await c.get("/api/chats")).json.chats[0].id;

    const p = await newPage(w.url, c, PHONE);
    await p.goto(w.url, { waitUntil: "networkidle0" });
    await waitFor(() => new URL(p.url()).pathname === `/chats/${dm}`, "the phone opens the first chat");
    await p.waitForSelector(".starter-row");
    await shot("2-first-visit-390", p);

    // messages from the setup page arrive while the chat is open
    await send([{ id: "s1", text: "hi, I make candles at home" }]);
    await waitText(/I make candles at home/, "setup message", p);
    await waitFor(async () => !(await p.$(".starter-row")), "the starters go");
    await waitText(/sunny got: hi, I make candles/, "answer", p);
    assert.equal((await c.get(`/api/chats/${dm}`)).json.hasSentMessage, true);
    await p.reload({ waitUntil: "networkidle0" });
    await waitText(/I make candles at home/, "after a reload", p);
    assert.equal(await p.$(".starter-row"), null, "and they stay away");

    const [back] = await p.$$("xpath/.//div[contains(@class,'phone-bar')]//button");
    await back.click();
    await p.waitForSelector(".row-chat");
    await pause(500);
    assert.equal(new URL(p.url()).pathname, "/chats", "Back goes to the list and stays there");
    await p.reload({ waitUntil: "networkidle0" });
    await pause(300);
    assert.equal(new URL(p.url()).pathname, "/chats", "also after a reload");
    await p.browserContext().close();

    // the phone's own Back button
    const q = await newPage(w.url, c, PHONE);
    await q.goto(w.url, { waitUntil: "networkidle0" });
    await waitFor(() => new URL(q.url()).pathname === `/chats/${dm}`, "another phone opens it too");
    await q.goBack();
    await pause(500);
    assert.equal(new URL(q.url()).pathname, "/chats");

    // Models and keys says where the credits are
    await q.setViewport(DESK);
    await q.goto(`${w.url}/settings/models`, { waitUntil: "networkidle0" });
    await waitText(/Agents on CircleChat models use credits\. See credits used/, "credits, not nothing", q);
    assert.doesNotMatch(await text(q), /Nothing used yet/);
    await shot("7-models-1360", q);
    await q.browserContext().close();
  } finally {
    await w.close();
  }
});

test("rows and chips work with the keyboard and have a role and a name", async () => {
  const wren = await mockAgent(api, "wren");
  const id = await longChat(2);
  await open(`/chats/${id}`);
  const rows = await page.$$eval(".row-chat", (l) => l.map((e) => [e.getAttribute("role"), (e as HTMLElement).tabIndex, e.getAttribute("aria-label")]));
  assert.ok(rows.length > 2);
  assert.ok(rows.every(([role, tab, name]) => role === "link" && tab === 0 && name), JSON.stringify(rows));
  assert.equal(await page.$eval(".row-chat.on", (e) => e.getAttribute("aria-current")), "page");

  // Tab from the filters reaches a row; Enter opens it
  const other = await page.$$eval(".row-chat", (l) => l.findIndex((e) => !e.classList.contains("on")));
  await page.evaluate((i) => (document.querySelectorAll(".row-chat")[i] as HTMLElement).focus(), other);
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.className), "row-more", "the menu button of the row is next");
  const before = page.url();
  await page.keyboard.press("Enter");
  await page.waitForSelector(".row-menu");
  assert.equal(page.url(), before, "Enter on the menu button does not open the chat");
  await page.keyboard.press("Escape");
  await page.keyboard.down("Shift");
  await page.keyboard.press("Tab");
  await page.keyboard.up("Shift");
  const ring = await page.evaluate(() => {
    const s = getComputedStyle(document.activeElement!);
    return [document.activeElement!.classList.contains("row-chat"), s.outlineStyle, s.outlineWidth];
  });
  assert.deepEqual(ring, [true, "solid", "2px"], "a visible focus style");
  await shot("3-focus-1360");
  await page.keyboard.press("Enter");
  await waitFor(() => page.url() !== before, "Enter opens the chat");

  await open("/settings/server");
  await page.$$eval(".list .row-chat", (l) => (l.find((e) => /Voice/.test(e.textContent!)) as HTMLElement).focus());
  await page.keyboard.press("Space");
  await waitFor(() => page.url().endsWith("/settings/voice"), "Space opens a settings page");

  // New chat: pick an agent without a mouse
  await open(`/chats/${id}`);
  await page.click('button[aria-label="New chat"]');
  await page.type("#cn", "Keys only");
  const chip = `xpath/.//button[contains(@class,'chip') and contains(., '${wren.name}')]`;
  await page.waitForSelector(chip);
  for (let i = 0; i < 40 && !(await page.evaluate((n) => document.activeElement?.textContent === n, wren.name)); i++) await page.keyboard.press("Tab");
  await page.keyboard.press("Space");
  assert.equal(await (await page.$(chip))!.evaluate((e) => e.getAttribute("role") + e.getAttribute("aria-checked")), "checkboxtrue");
  await shot("3-new-chat-1360");
  await page.keyboard.press("Escape");

  // Message an agent: Tab starts in the window
  await page.click('button[aria-label="Message an agent"]');
  await page.waitForSelector(".modal .row-chat");
  await page.keyboard.press("Tab");
  await page.keyboard.press("Tab");
  assert.equal(await page.evaluate(() => document.activeElement?.closest(".modal") !== null && document.activeElement?.getAttribute("role")), "button");
  await page.keyboard.press("Escape");

  // mentions: the box keeps the focus and says which agent is picked
  await open(`/chats/${(await api.post("/api/chats", { name: "Team", agents: [wren.id, pip.id] })).json.chat.id}`);
  await page.type('textarea[aria-label="Message"]', "@");
  await page.waitForSelector('[role="option"]');
  await page.keyboard.press("ArrowDown");
  const active = await page.$eval('textarea[aria-label="Message"]', (e) => document.getElementById(e.getAttribute("aria-activedescendant")!)?.getAttribute("aria-selected"));
  assert.equal(active, "true");
});

test("a stuck agent says why, and can be started again from the chat", async () => {
  await longChat(2);
  const chat = (await api.post("/api/chats", { name: "Garden", agents: [pip.id] })).json.chat.id;
  await open(`/chats/${chat}`);
  status("crashed", "The model did not answer in 45 seconds");
  await waitFor(async () => /See why/.test(await page.$eval(".now-pill", (e) => e.textContent ?? "")), "the strip offers the reason");
  assert.equal(await page.$eval(".now-pill", (e) => e.getAttribute("title")), "Pip: The model did not answer in 45 seconds");
  await shot("4-stuck-strip-1360");
  await page.click(".now-pill");
  await waitText(/Pip is stuck[\s\S]*The model did not answer in 45 seconds[\s\S]*Try again/, "the window");
  await shot("4-stuck-1360");
  await page.setViewport(PHONE);
  await shot("4-stuck-390");
  await page.setViewport(DESK);
  const [again] = await page.$$("xpath/.//button[normalize-space(.)='Try again']");
  await again.click();
  await waitText(/Pip is running again/, "started");
  await waitFor(async () => !(await page.$(".modal")), "the window closes");
  assert.equal(h.app.runtime.statusOf(pip.id).state, "idle");

  // a member may look, not restart
  await api.post("/api/users", { email: "mo@lumen.test", name: "Mo", role: "member", password: "member password" });
  const mo = new Client(h.url);
  await mo.post("/api/login", { email: "mo@lumen.test", password: "member password" });
  const moId = (h.app.db.prepare("SELECT id FROM users WHERE email = 'mo@lumen.test'").get() as any).id;
  await api.post(`/api/chats/${chat}/members`, { type: "user", id: moId });
  const p = await newPage(h.url, mo);
  await p.goto(`${h.url}/chats/${chat}`, { waitUntil: "networkidle0" });
  status("crashed", "The model did not answer in 45 seconds");
  await waitFor(async () => /See why/.test(await p.$eval(".now-pill", (e) => e.textContent ?? "")), "strip", 5000);
  await p.click(".now-pill");
  await waitText(/Ask an admin to start it again/, "who can help", p);
  assert.doesNotMatch(await text(p), /Try again/);
  await p.browserContext().close();
});

test("small texts: a new agent's first words, files, the version, and a plan's order on the board", async () => {
  await open("/agents/new?template=research-assistant");
  await waitText(/My job: Research assistant\. I'll/, "the preview is a correct sentence");
  await shot("5-preview-1360");
  await open("/files");
  await waitText(/Attach a file in any chat with the \+ button, by pasting/, "files");
  await shot("6-files-1360");

  const id = await longChat(2);
  const steps = Array.from({ length: 12 }, (_, i) => ({ title: `Step ${i + 1}` }));
  const before = (await api.post("/api/tasks", { chatId: id, title: "Older task" })).json.task;
  await h.app.gateway.call("propose_plan", { title: "Party", steps }, { agent: h.app.svc.agent(pip.id)!, chatId: id, requester: { type: "user", id: me } });
  await pause(5);
  await api.post("/api/tasks", { chatId: id, title: "Newer task" });
  await api.post("/api/tasks", { chatId: id, title: "Urgent task", priority: "urgent" });
  assert.ok(before.id);
  const want = ["Urgent task", "Newer task", ...steps.map((s) => s.title), "Older task"];
  const cards = () => page.$$eval(".task-card", (l) => l.map((e) => /(Step \d+|\w+ task)/.exec(e.textContent!)?.[1]));
  await open(`/tasks/${id}`);
  await waitFor(async () => (await cards()).length === want.length, "cards");
  assert.deepEqual(await cards(), want);
  h.app.db.prepare("UPDATE tasks SET created_at = 1 WHERE plan_id <> ''").run();
  await open(`/tasks/${id}`);
  assert.deepEqual((await cards()).filter((t) => t?.startsWith("Step")), steps.map((s) => s.title), "also when all have the same time");
  await page.setViewport(PHONE);
  await shot("12-tasks-390");
  await page.setViewport(DESK);

  const p = await (await browser.createBrowserContext()).newPage();
  const version = ((await (await fetch(`${h.url}/api/state`)).json()) as any).version.split(".").slice(0, 2).join(".");
  for (const path of ["/", "/invite/none", "/reset/none"]) {
    await p.goto(h.url + path, { waitUntil: "networkidle0" });
    await waitText(new RegExp(`CircleChat ${version.replace(".", "\\.")} · `), `the real version on ${path}`, p);
  }
  await p.browserContext().close();
});
