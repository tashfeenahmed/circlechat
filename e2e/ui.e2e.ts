// SPDX-License-Identifier: AGPL-3.0-only
// Browser end-to-end tests: real server + built web app + real ACP agent processes,
// driven through the installed Chrome. Run: npm run build && node --test e2e/ui.e2e.ts
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, setupOwner, mockAgent, Client, waitFor, type Harness } from "../test/helpers.ts";
import { setMailTransportForTests, type SentMail } from "../server/src/mail.ts";
import { setPushSenderForTests } from "../server/src/push.ts";
import { FakeBrowserBackend } from "../server/src/browser/fake.ts";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const fakeBrowser = new FakeBrowserBackend();
let h: Harness, browser: Browser, page: Page, api: Client;

const text = (p: Page) => p.evaluate(() => document.body.innerText);
const waitText = (p: Page, re: RegExp, what: string, ms = 20_000) => waitFor(async () => re.test(await text(p)), what, ms, 150);

before(async () => {
  h = await startApp({ approvalTtlMs: 60_000, browserBackend: fakeBrowser });
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox", "--window-size=1440,960"] });
  page = await browser.newPage();
  await page.setViewport({ width: 1440, height: 960 });
  page.on("pageerror", (e) => console.error("PAGE ERROR", e.message));
});
after(async () => {
  await browser?.close();
  await h?.close();
});

test("first run: the owner sets up the workspace in the browser", async () => {
  await page.goto(h.url, { waitUntil: "networkidle0" });
  await page.waitForSelector("#ws");
  await page.type("#ws", "Lumen");
  await page.type("#nm", "Tash");
  await page.type("#em", "tash@lumen.test");
  await page.type("#pw", "correct horse battery");
  await page.click("button.btn.primary.lg");
  await waitText(page, /Chats/, "chats screen after setup");
  api = new Client(h.url);
  assert.equal((await api.post("/api/login", { email: "tash@lumen.test", password: "correct horse battery" })).status, 200);
});

test("talk to an agent and see its reply live", async () => {
  const pip = (await api.post("/api/agents", { name: "Pip", handle: "pip", engine: "mock", sandbox: "local", roleTitle: "Researcher", style: "twin", colour: "mint" })).json.agent;
  const chat = (await api.post("/api/chats", { dmAgent: pip.id })).json.chat;
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  const box = await page.waitForSelector('textarea[aria-label="Message"]');
  await box!.type("hello from the browser");
  await page.keyboard.press("Enter");
  await waitText(page, /pip got: hello from the browser/, "agent reply bubble");
  const img = await page.$('img[src*="avatars/set/twin-mint.png"]');
  assert.ok(img, "agent blob is shown");
});

test("plans and memory show as cards and pills", async () => {
  const chat = (await api.get("/api/chats")).json.chats.find((c: any) => c.kind === "dm");
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  const box = await page.waitForSelector('textarea[aria-label="Message"]');
  await box!.type('!tool propose_plan {"title":"Launch plan","steps":[{"title":"Find launches","assignee":"pip"}]}');
  await page.keyboard.press("Enter");
  await waitText(page, /Launch plan[\s\S]*Find launches/, "plan card");
  await box!.type('!tool remember {"text":"Launch is at 00:01 PT","scope":"team"}');
  await page.keyboard.press("Enter");
  await waitText(page, /Launch is at 00:01 PT/, "memory pill");
});

test("approve a risky action from the chat", async () => {
  const strict = (await api.post("/api/agents", { name: "Sage", handle: "sage", engine: "mock", sandbox: "local", autonomy: "ask", style: "halo", colour: "lilac" })).json.agent;
  const chat = (await api.post("/api/chats", { dmAgent: strict.id })).json.chat;
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  const box = await page.waitForSelector('textarea[aria-label="Message"]');
  await box!.type("!permission");
  await page.keyboard.press("Enter");
  await waitText(page, /Approve once/, "approval card");
  const [btn] = await page.$$("xpath/.//button[contains(., 'Approve once')]");
  await btn.click();
  await waitText(page, /permission: yes/, "agent continues after approval");
});

test("Needs you, Watch, Memory, Integrations, Settings all render", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  for (const [path, re] of [
    ["/needs", /Needs you/],
    [`/agents/${pip.id}/watch`, /pip got: hello from the browser|reading message/],
    ["/memory", /Launch is at 00:01 PT/],
    ["/settings/apps", /Apps/],
    ["/settings/log", /Tool log|Chain verified|verified/i],
    ["/settings/engines", /Engines/],
    ["/settings/models", /Models and keys/],
    ["/people", /Pip/],
  ] as const) {
    await page.goto(h.url + path, { waitUntil: "networkidle0" });
    await waitText(page, re, `screen ${path}`);
  }
  const html = await page.content();
  assert.ok(!/helper/i.test(await text(page)), "UI says agent, not helper");
  assert.ok(!html.includes("—"), "no em dashes in the UI");
  assert.ok(!html.includes("–"), "no en dashes in the UI");
});

test("triggers UI: friendly schedule picker, time zone, end date, chat schedule card, info panel and auto-pause resume", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.get("/api/chats")).json.chats.find((c: any) => c.kind === "dm" && c.members.some((m: any) => m.id === pip.id));

  // 1. Settings > Triggers form with friendly picker, searchable zone, end date and preview
  await page.goto(`${h.url}/settings/triggers`, { waitUntil: "networkidle0" });
  await waitText(page, /Triggers/, "triggers screen");
  const [newBtn] = await page.$$("xpath/.//button[contains(., 'New trigger')]");
  assert.ok(newBtn, "New trigger button");
  await newBtn.click();
  await page.waitForSelector(".modal");
  const [schedSeg] = await page.$$("xpath/.//div[contains(@class,'modal')]//span[@role='radio' and contains(., 'Schedule')]");
  await schedSeg.click();
  await page.type('.modal input[placeholder="Morning brief"]', "Morning standup");
  // Pick chat & agent
  const selects = await page.$$(".modal select");
  await selects[0].select(chat.id);
  await new Promise((r) => setTimeout(r, 150));
  const selects2 = await page.$$(".modal select");
  await selects2[1].select(pip.id);
  await selects2[2].select("weekdays");
  // Search and select Europe/Dublin in time zone combobox
  const tzInput = await page.waitForSelector('.modal input[aria-label="Time zone"]');
  await tzInput!.click();
  await tzInput!.type("Europe/Dublin");
  const dublinOpt = await page.waitForSelector('.tz-opt');
  await dublinOpt!.click();
  // Set an end date
  await page.evaluate(() => {
    const el = document.querySelector('.modal input[aria-label="Ends"]') as HTMLInputElement;
    const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
    setter.call(el, "2099-12-20T18:00");
    el.dispatchEvent(new Event("input", { bubbles: true }));
    el.dispatchEvent(new Event("change", { bubbles: true }));
  });
  await page.type('.modal textarea', "Share the daily standup summary.");
  await waitText(page, /Weekdays at 08:00, Europe\/Dublin\. Next run:/, "schedule preview");
  const [createBtn] = await page.$$("xpath/.//div[contains(@class,'modal')]//button[contains(., 'Create')]");
  await createBtn.click();
  await waitText(page, /Morning standup[\s\S]*Weekdays at 08:00, Europe\/Dublin/, "created trigger in list");
  // Schedules do not show decorative "never run" in the list
  assert.ok(!(await text(page)).includes("never run"), "schedules omit never run");

  // 1b. Create a Once reminder from Settings > Triggers and re-open it in Edit to confirm it opens in Once
  const [newBtn2] = await page.$$("xpath/.//button[contains(., 'New trigger')]");
  await newBtn2.click();
  await page.waitForSelector(".modal");
  const [schedSeg2] = await page.$$("xpath/.//div[contains(@class,'modal')]//span[@role='radio' and contains(., 'Schedule')]");
  await schedSeg2.click();
  await page.type('.modal input[placeholder="Morning brief"]', "Call Sam once");
  const sA = await page.$$(".modal select");
  await sA[0].select(chat.id);
  await new Promise((r) => setTimeout(r, 150));
  const sB = await page.$$(".modal select");
  await sB[1].select(pip.id);
  await sB[2].select("once");
  const tz2 = await page.waitForSelector('.modal input[aria-label="Time zone"]');
  await tz2!.click();
  await tz2!.type("Europe/Dublin");
  const dub2 = await page.waitForSelector(".tz-opt");
  await dub2!.click();
  await page.type(".modal textarea", "Remind me to call Sam.");
  await waitText(page, /Once, .+, Europe\/Dublin/, "Once preview line");
  const [createBtn2] = await page.$$("xpath/.//div[contains(@class,'modal')]//button[contains(., 'Create')]");
  await createBtn2.click();
  await waitText(page, /Call Sam once[\s\S]*Once, .+, Europe\/Dublin/, "Once trigger in list");
  // Edit it -> opens in Once mode with its date and time filled
  const [editBtn] = await page.$$("xpath/.//button[contains(., 'Edit')]");
  assert.ok(editBtn, "Edit button on trigger detail");
  await editBtn.click();
  await page.waitForSelector(".modal");
  const editMode = await page.$eval('.modal select[aria-label="Repeat"]', (el) => (el as HTMLSelectElement).value);
  const editDt = await page.$eval('.modal input[aria-label="Date and time"]', (el) => (el as HTMLInputElement).value);
  assert.equal(editMode, "once", "one-off opens in Once mode");
  assert.ok(editDt.length >= 16, "one-off date and time populated");
  const [cancelBtn] = await page.$$("xpath/.//div[contains(@class,'modal')]//button[contains(., 'Cancel')]");
  await cancelBtn.click();
  assert.ok(!(await page.content()).includes("—"), "no em dashes on triggers screen");

  // 2. Agent creates a schedule in a group chat -> card shows agent header badge, Pause works, Info panel shows Schedules, Resume works
  const groupChat = (await api.post("/api/chats", { name: "Team", agents: [pip.id] })).json.chat;
  await page.goto(`${h.url}/chats/${groupChat.id}`, { waitUntil: "networkidle0" });
  const box = await page.waitForSelector('textarea[aria-label="Message"]');
  await box!.type('!tool schedule_create {"name":"Ticket summary","prompt":"Summarise new support tickets","cron":"0 8 * * 1-5","tz":"Europe/Dublin"}');
  await page.keyboard.press("Enter");
  await waitText(page, /Ticket summary[\s\S]*Pip[\s\S]*Weekdays at 08:00, Europe\/Dublin/, "schedule card with agent in group chat");
  const agentBadge = await page.$(".sched-card .sched-agent");
  assert.ok(agentBadge, "agent avatar and name shown in group schedule card header");
  const [pauseBtn] = await page.$$("xpath/.//div[contains(@class,'sched-card')]//button[contains(., 'Pause')]");
  assert.ok(pauseBtn, "Pause button on schedule card");
  await pauseBtn.click();
  await waitText(page, /Ticket summary[\s\S]*Paused/, "schedule card paused live");

  // Open info panel -> Schedules section lists the paused schedule
  await page.goto(`${h.url}/chats/${groupChat.id}?info=1`, { waitUntil: "networkidle0" });
  await waitText(page, /Schedules[\s\S]*Ticket summary[\s\S]*Paused/, "chat info panel schedules section");
  const [panelResume] = await page.$$("xpath/.//div[contains(@class,'sched-panel-item')]//button[contains(., 'Resume')]");
  assert.ok(panelResume, "Resume button in chat panel");
  await panelResume.click();
  await waitFor(async () => !(await page.$$("xpath/.//div[contains(@class,'sched-panel-item')]//button[contains(., 'Resume')]")).length, "panel resumed");

  // 3. Auto-paused notice in chat with Resume action
  const badAgent = (await api.post("/api/agents", { name: "BudgetBot", handle: "budgetbot", engine: "mock", sandbox: "local", budgetCents: 1 })).json.agent;
  const opsChat = (await api.post("/api/chats", { name: "Ops", agents: [badAgent.id] })).json.chat;
  const failTrg = (await api.post("/api/triggers", { kind: "schedule", name: "Hourly ping", schedule: "0 * * * *", tz: "UTC", chatId: opsChat.id, agentId: badAgent.id, prompt: "ping" })).json.trigger;
  h.app.svc.addUsage(badAgent.id, 100, 20_000);
  for (let hr = 1; hr <= 5; hr++) h.app.triggers.tick(new Date(`2026-12-06T0${hr}:00:00Z`));
  await page.goto(`${h.url}/chats/${opsChat.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Paused Hourly ping after 5 failed runs\. Last error: budget reached\./, "paused system notice in chat");
  const [resumeNoticeBtn] = await page.$$("xpath/.//div[contains(@class,'paused-note')]//button[contains(., 'Resume')]");
  assert.ok(resumeNoticeBtn, "Resume button on paused notice");
  await resumeNoticeBtn.click();
  await waitText(page, /Paused Hourly ping after 5 failed runs[\s\S]*Resumed/, "paused notice updates to Resumed");
  assert.ok(!(await page.content()).includes("—"), "no em dashes on chat screen");
  void failTrg;
});

test("agent templates fill the form and customize first-chat Try asking prompts", async () => {
  await page.goto(`${h.url}/agents/new`, { waitUntil: "networkidle0" });
  await waitText(page, /Start from a template[\s\S]*Morning briefing[\s\S]*Research assistant/, "template grid");
  const clicked = await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => /Morning briefing/.test(b.textContent ?? ""));
    if (!btn) return false;
    btn.click();
    return true;
  });
  assert.ok(clicked, "clicked Morning briefing template");
  await waitText(page, /From template:\s*Morning briefing/, "From template banner");
  const nameVal = await page.$eval('input[placeholder="Kit"]', (el) => (el as HTMLInputElement).value);
  assert.equal(nameVal, "Sunny");

  // Create a template agent and check its custom Try asking card in a fresh DM
  const tpls = (await api.get("/api/agent-templates")).json.templates as any[];
  const mb = tpls.find((t) => t.id === "morning-briefing");
  const sunny = (
    await api.post("/api/agents", {
      name: mb.name,
      handle: "sunny_e2e",
      roleTitle: mb.roleTitle,
      style: mb.style,
      colour: mb.colour,
      autonomy: mb.autonomy,
      instructions: mb.instructions,
      templateId: mb.id,
      engine: "mock",
      sandbox: "local",
    })
  ).json.agent;
  const dm = (await api.post("/api/chats", { dmAgent: sunny.id })).json.chat;
  await page.goto(`${h.url}/chats/${dm.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Try asking Sunny[\s\S]*morning briefing on what needs attention today/i, "template try asking card");
});

test("instruction history shows diff and restores an earlier version", async () => {
  const ed = (
    await api.post("/api/agents", {
      name: "Nova",
      handle: "nova_hist",
      engine: "mock",
      sandbox: "local",
      instructions: "Original rule line one.\nKeep answers brief.",
    })
  ).json.agent;
  await api.patch(`/api/agents/${ed.id}`, { instructions: "Updated rule line one.\nKeep answers brief.\nExtra line added." });

  await page.goto(`${h.url}/agents/${ed.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /History/, "History link visible");
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => (b.textContent ?? "").trim() === "History");
    btn?.click();
  });
  await waitText(page, /Instruction history for Nova/, "history modal open");
  await waitFor(async () => !!(await page.$(".diff-add")) && !!(await page.$(".diff-del")), "diff added and removed lines");

  await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => /Restore this version/.test(b.textContent ?? ""));
    btn?.click();
  });
  await waitText(page, /Confirm restore/, "restore confirmation");
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => /Confirm restore/.test(b.textContent ?? ""));
    btn?.click();
  });
  await waitText(page, /Instructions restored/, "restored toast");
  const current = (await api.get(`/api/agents/${ed.id}`)).json.agent.instructions;
  assert.equal(current, "Original rule line one.\nKeep answers brief.");
});

test("export and import an agent from a file with preview and summary", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  await api.post("/api/memories", { scope: "agent", scopeId: pip.id, text: "Pip remembers e2e export" });
  const expRes = await fetch(`${h.url}/api/agents/${pip.id}/export`, { headers: { cookie: api.cookie } });
  assert.equal(expRes.status, 200);
  const filePath = join(h.dir, "pip.circlechat-agent.json");
  writeFileSync(filePath, await expRes.text());

  await page.goto(`${h.url}/agents/new`, { waitUntil: "networkidle0" });
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => /Import an agent/.test(b.textContent ?? ""));
    btn?.click();
  });
  await waitText(page, /From a file/, "import modal open");
  const input = await page.waitForSelector('.modal input[type="file"]');
  await input!.uploadFile(filePath);
  await waitText(page, /Pip[\s\S]*Researcher[\s\S]*Memories/, "file preview");
  await page.evaluate(() => {
    const btn = [...document.querySelectorAll("button")].find((b) => /^Import Pip$/.test((b.textContent ?? "").trim()));
    btn?.click();
  });
  await waitText(page, /Pip imported[\s\S]*Open Pip/, "import summary screen");
});

test("Watch screen shows readable chat_search call and result", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "Pricing E2E", agents: [pip.id] })).json.chat;
  await api.post(`/api/chats/${chat.id}/messages`, { body: "!say Pricing is 29 euros for Hosted." });
  const m = (await api.post(`/api/chats/${chat.id}/messages`, { body: '!tool chat_search {"query":"Pricing"}' })).json.message;
  await waitFor(
    async () => (await api.get(`/api/chats/${chat.id}/messages`)).json.messages.some((x: any) => x.authorId === pip.id && x.ts > m.ts),
    "pip search reply",
  );
  await page.goto(`${h.url}/agents/${pip.id}/watch`, { waitUntil: "networkidle0" });
  await waitText(page, /chat_search "Pricing".*hits?/, "Watch shows chat_search query and hit count");
});

test("drafts persist across chat switches and reload, show row pill, clear when emptied, on send and sign-out", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const g1 = (await api.post("/api/chats", { name: "Draft Alpha", agents: [pip.id] })).json.chat;
  const g2 = (await api.post("/api/chats", { name: "Draft Beta", agents: [pip.id] })).json.chat;
  await page.goto(`${h.url}/chats/${g1.id}`, { waitUntil: "networkidle0" });
  const box = await page.waitForSelector('textarea[aria-label="Message"]');
  await box!.type("work in progress note");
  await new Promise((r) => setTimeout(r, 350));
  // switch to g2: g1 shows Draft pill and Draft: preview in the list
  await page.goto(`${h.url}/chats/${g2.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Draft:\s*work in progress note/, "draft preview in chat list");
  const g1Pill = await page.waitForSelector(`.row-chat[data-chat-id="${g1.id}"] .draft-pill[aria-label="Has a draft"]`);
  assert.ok(g1Pill, "Draft pill shown on chat row");
  assert.match((await page.evaluate((el) => el.textContent ?? "", g1Pill)).trim(), /^Draft$/);
  // reload and switch back to g1: draft is restored and selected-row pill is visible (no composer banner)
  await page.goto(`${h.url}/chats/${g1.id}`, { waitUntil: "networkidle0" });
  await page.waitForSelector('textarea[aria-label="Message"]');
  const val = await page.$eval('textarea[aria-label="Message"]', (el) => (el as HTMLTextAreaElement).value);
  assert.equal(val, "work in progress note");
  assert.equal(await page.$(".draft-status"), null, "no composer draft banner");
  assert.ok(await page.$(`.row-chat[data-chat-id="${g1.id}"] .draft-pill[aria-label="Has a draft"]`), "Draft pill shown on selected chat row after reload");
  // sending clears the draft and row pill
  await page.click('textarea[aria-label="Message"]');
  await page.keyboard.press("Enter");
  await waitText(page, /pip got: work in progress note/, "draft sent");
  await page.goto(`${h.url}/chats/${g2.id}`, { waitUntil: "networkidle0" });
  await new Promise((r) => setTimeout(r, 200));
  assert.ok(!(await text(page)).includes("Draft: work in progress note"), "draft cleared after send");
  assert.equal(await page.$(`.row-chat[data-chat-id="${g1.id}"] .draft-pill`), null, "Draft pill removed after send");
  // clearing the field removes the draft and row pill
  const box2 = await page.waitForSelector('textarea[aria-label="Message"]');
  await box2!.type("temporary note");
  await new Promise((r) => setTimeout(r, 350));
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.waitForSelector(`.row-chat[data-chat-id="${g2.id}"] .draft-pill[aria-label="Has a draft"]`, { timeout: 3000 });
  await box2!.focus();
  await page.evaluate((el) => (el as HTMLTextAreaElement).select(), box2!);
  await page.keyboard.press("Backspace");
  assert.equal(await page.$eval('textarea[aria-label="Message"]', (el) => (el as HTMLTextAreaElement).value), "", "field is empty");
  await new Promise((r) => setTimeout(r, 350));
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  assert.equal(await page.$(`.row-chat[data-chat-id="${g2.id}"] .draft-pill`), null, "Draft pill removed when field is cleared");
  // leave a draft in g2 to verify sign-out clears it
  await box2!.click();
  await box2!.type("clear me on sign out");
  await new Promise((r) => setTimeout(r, 350));
});

test("reply to a message shows quote and jumps to the original", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "Reply Room", agents: [pip.id] })).json.chat;
  const m1 = (await api.post(`/api/chats/${chat.id}/messages`, { body: "!say Launch checklist is ready." })).json.message;
  await waitFor(async () => (await api.get(`/api/chats/${chat.id}/messages`)).json.messages.some((x: any) => x.authorId === pip.id && x.ts > m1.ts), "pip reply");
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Launch checklist is ready/, "pip message visible");
  // hover Pip's message and click Reply
  const pipMsgEl = await page.$('.m:not(.me) .bub');
  await pipMsgEl!.hover();
  const replyBtn = await page.$('.m:not(.me) button[aria-label="Reply"]');
  await replyBtn!.click();
  await waitText(page, /Replying to Pip:\s*Launch checklist is ready/, "reply strip above composer");
  // Escape cancels reply strip
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await text(page)).includes("Replying to Pip:"), "escape clears reply strip");
  // pick Reply again and send
  await pipMsgEl!.hover();
  await replyBtn!.click();
  await waitText(page, /Replying to Pip:/, "reply strip reopened");
  const box = await page.waitForSelector('textarea[aria-label="Message"]');
  await box!.type("Looks great!");
  await page.keyboard.press("Enter");
  await waitText(page, /Looks great!/, "reply posted");
  const quote = await page.waitForSelector(".m.me .reply-quote");
  assert.ok(quote, "quote block shown inside reply bubble");
  await quote!.click();
  await page.waitForSelector(".m.flash", { timeout: 3000 });
});

test("reactions toggle from the message actions row and update chips live", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "React Room", agents: [pip.id] })).json.chat;
  const m1 = (await api.post(`/api/chats/${chat.id}/messages`, { body: "!say Ship it on Tuesday." })).json.message;
  await waitFor(async () => (await api.get(`/api/chats/${chat.id}/messages`)).json.messages.some((x: any) => x.authorId === pip.id && x.ts > m1.ts), "pip msg");
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Ship it on Tuesday/, "pip message");
  const bub = await page.$(".m:not(.me) .bub");
  await bub!.hover();
  const thumbs = await page.$('.m:not(.me) button[aria-label="React with 👍"]');
  await thumbs!.click();
  await page.waitForSelector(".m:not(.me) .rx-chip.on", { timeout: 5000 });
  const chipText = await page.$eval(".m:not(.me) .rx-chip.on", (el) => el.textContent);
  assert.equal(chipText, "👍1");
  // clicking the chip toggles it off
  await page.click(".m:not(.me) .rx-chip.on");
  await waitFor(async () => (await page.$$(".m:not(.me) .rx-chip")).length === 0, "reaction removed");
});

test("floating message actions pill never shifts layout on hover and flips cleanly near edges", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "Dense Actions Room", agents: [pip.id] })).json.chat;
  const me = (await api.get("/api/me")).json.user;
  const { id } = await import("../server/src/crypto.ts");
  const baseTs = Date.now() - 12 * 60_000;
  // Seed a dense thread of 14 alternating messages so the thread scrolls and tests top, middle and bottom bubbles.
  for (let i = 0; i < 14; i++) {
    const isMe = i % 2 === 1;
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
      .run(
        id("m_"),
        chat.id,
        isMe ? "user" : "agent",
        isMe ? me.id : pip.id,
        isMe
          ? `Own message number ${i + 1} with enough width for the left-aligned floating pill.`
          : `Agent reply number ${i + 1} with detailed notes for Tuesday's launch checklist and review.`,
        baseTs + i * 30_000,
      );
  }

  const ctx = await browser.createBrowserContext();
  const p = await ctx.newPage();
  await p.setViewport({ width: 1440, height: 760 });
  await p.setCookie({ name: "cc_session", value: api.cookie.split("=")[1], url: h.url });
  try {
    await p.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
    await waitText(p, /Agent reply number 14|Own message number 14/, "dense thread rendered");

    const rectOf = (idx: number) =>
      p.evaluate((i) => {
        const el = document.querySelectorAll(".thread .m")[i];
        const r = el.getBoundingClientRect();
        return { top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
      }, idx);

    // 1. Hover a middle agent message: bounding rect of hovered message and next message do not move at all.
    const midIdx = 10;
    const beforeMid = await rectOf(midIdx);
    const beforeNext = await rectOf(midIdx + 1);
    const midBub = (await p.$$(".thread .m .bub"))[midIdx];
    await midBub.hover();
    await waitFor(
      () =>
        p.evaluate((i) => {
          const pill = document.querySelectorAll(".thread .m")[i].querySelector(".msg-actions") as HTMLElement;
          return getComputedStyle(pill).opacity === "1";
        }, midIdx),
      "pill visible on hover",
    );
    const afterMid = await rectOf(midIdx);
    const afterNext = await rectOf(midIdx + 1);
    assert.deepEqual(afterMid, beforeMid, "hovered message bounding rect unchanged");
    assert.deepEqual(afterNext, beforeNext, "next message bounding rect unchanged");

    // Verify pill sits at top-right corner overlapping bubble top edge by ~half its height, with no border line
    const midGeom = await p.evaluate((i) => {
      const m = document.querySelectorAll(".thread .m")[i];
      const bub = m.querySelector(".bub")!.getBoundingClientRect();
      const pill = m.querySelector(".msg-actions")!.getBoundingClientRect();
      const cs = getComputedStyle(m.querySelector(".msg-actions")!);
      return { bubTop: bub.top, bubRight: bub.right, pillTop: pill.top, pillBottom: pill.bottom, pillRight: pill.right, pillH: pill.height, borderW: cs.borderTopWidth };
    }, midIdx);
    assert.equal(midGeom.borderW, "0px", "floating pill has no border line");
    assert.ok(midGeom.pillTop < midGeom.bubTop && midGeom.pillBottom > midGeom.bubTop, "pill straddles bubble top edge");
    assert.ok(Math.abs(midGeom.pillRight - (midGeom.bubRight - 8)) <= 4, "pill sits at top-right of agent bubble");

    // 2. Hover the last message at the bottom of the scroll area (own right-aligned message): zero shift + flips left.
    const lastIdx = 13;
    const beforeLast = await rectOf(lastIdx);
    const lastBub = (await p.$$(".thread .m .bub"))[lastIdx];
    await lastBub.hover();
    await waitFor(
      () =>
        p.evaluate((i) => {
          const pill = document.querySelectorAll(".thread .m")[i].querySelector(".msg-actions") as HTMLElement;
          return getComputedStyle(pill).opacity === "1";
        }, lastIdx),
      "last message pill visible",
    );
    const afterLast = await rectOf(lastIdx);
    assert.deepEqual(afterLast, beforeLast, "last message bounding rect unchanged on hover");
    const lastGeom = await p.evaluate((i) => {
      const m = document.querySelectorAll(".thread .m")[i];
      const bub = m.querySelector(".bub")!.getBoundingClientRect();
      const pill = m.querySelector(".msg-actions")!.getBoundingClientRect();
      const hasReadAloud = Boolean(m.querySelector('button[aria-label="Read aloud"]'));
      return { bubLeft: bub.left, pillLeft: pill.left, hasReadAloud };
    }, lastIdx);
    assert.ok(Math.abs(lastGeom.pillLeft - (lastGeom.bubLeft + 8)) <= 4, "own message pill flips to top-left corner");
    assert.equal(lastGeom.hasReadAloud, false, "Read aloud absent on user's own message");

    // 3. Scroll a message right under the header -> pill flips below so it is never clipped.
    await p.evaluate(() => {
      const thread = document.querySelector(".thread") as HTMLElement;
      const firstBub = document.querySelectorAll(".thread .m .bub")[0] as HTMLElement;
      const delta = firstBub.getBoundingClientRect().top - thread.getBoundingClientRect().top - 4;
      thread.scrollTop = Math.max(0, thread.scrollTop + delta);
    });
    const firstBub = (await p.$$(".thread .m .bub"))[0];
    await firstBub.hover();
    await waitFor(
      () =>
        p.evaluate(() => {
          const pill = document.querySelectorAll(".thread .m")[0].querySelector(".msg-actions")!;
          return pill.classList.contains("flip-below");
        }),
      "pill flips below when bubble is right under header",
    );
    const clippedTop = await p.evaluate(() => {
      const t = document.querySelector(".thread")!.getBoundingClientRect();
      const pill = document.querySelectorAll(".thread .m")[0].querySelector(".msg-actions")!.getBoundingClientRect();
      return pill.top < t.top;
    });
    assert.equal(clippedTop, false, "flipped pill is not clipped by thread header");

    // 4. Phone layout: compact 3 emojis + smiley, 40px touch targets, backdrop tap & scroll close it.
    const pPhone = await ctx.newPage();
    await pPhone.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await pPhone.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
    await waitText(pPhone, /Agent reply number 14|Own message number 14/, "phone dense thread rendered");
    await pPhone.evaluate(() => {
      const thread = document.querySelector(".thread") as HTMLElement;
      thread.scrollTop = thread.scrollHeight;
    });
    const moreBtns = await pPhone.$$(".thread .m:not(.me) .msg-more");
    await moreBtns[moreBtns.length - 1].click();
    await pPhone.waitForSelector(".msg-actions-backdrop");
    const phoneActions = await pPhone.evaluate(() => {
      const open = document.querySelector(".m.actions-open .msg-actions")!;
      const smile = open.querySelector('button[aria-label="More reactions"]');
      const act = open.querySelector(".msg-act")!.getBoundingClientRect();
      return { hasSmile: Boolean(smile), w: Math.round(act.width), h: Math.round(act.height) };
    });
    assert.equal(phoneActions.hasSmile, true, "compact emojis collapse to 3 + smiley on phone");
    assert.ok(phoneActions.w >= 40 && phoneActions.h >= 40, "phone action buttons are >= 40px");
    // Scrolling closes the floating pill on phone
    await pPhone.evaluate(() => {
      const thread = document.querySelector(".thread") as HTMLElement;
      thread.scrollTop = Math.max(0, thread.scrollTop - 120);
      thread.dispatchEvent(new Event("scroll"));
    });
    await waitFor(async () => !(await pPhone.$(".msg-actions-backdrop")), "scrolling closes open actions pill");
  } finally {
    await ctx.close();
  }
});

test("pin chats and mark as unread from the chat row menu", async () => {
  const c1 = (await api.post("/api/chats", { name: "Pin Target", agents: [] })).json.chat;
  const c2 = (await api.post("/api/chats", { name: "Other Active", agents: [] })).json.chat;
  await api.post(`/api/chats/${c1.id}/read`);
  await api.post(`/api/chats/${c2.id}/read`);
  await page.goto(`${h.url}/chats/${c2.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Pin Target/, "chat listed");
  // open row menu via hover + more button and pin c1
  const row = await page.waitForSelector(`.row-chat[data-chat-id="${c1.id}"]`);
  await row!.hover();
  await page.click(`.row-chat[data-chat-id="${c1.id}"] .row-more`);
  await page.waitForSelector('.row-menu button[role="menuitem"]');
  const [pinBtn] = await page.$$('xpath/.//div[contains(@class,"row-menu")]//button[contains(.,"Pin")]');
  await pinBtn.click();
  await waitText(page, /Pinned/, "Pinned section shown");
  await page.waitForSelector(`.row-chat[data-chat-id="${c1.id}"] .pin-ic`);
  // open menu again and mark as unread
  await page.hover(`.row-chat[data-chat-id="${c1.id}"]`);
  await page.click(`.row-chat[data-chat-id="${c1.id}"] .row-more`);
  const [unreadBtn] = await page.$$('xpath/.//div[contains(@class,"row-menu")]//button[contains(.,"Mark as unread")]');
  await unreadBtn.click();
  await page.waitForSelector(`.row-chat[data-chat-id="${c1.id}"] .unread.dot`, { timeout: 5000 });
  // persists across reload
  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForSelector(`.row-chat[data-chat-id="${c1.id}"] .unread.dot`, { timeout: 5000 });
  await page.waitForSelector(`.row-chat[data-chat-id="${c1.id}"] .pin-ic`);
  // opening the chat clears the unread dot
  await page.click(`.row-chat[data-chat-id="${c1.id}"]`);
  await waitFor(async () => !(await page.$(`.row-chat[data-chat-id="${c1.id}"] .unread`)), "unread cleared on open");
});

test("mermaid diagrams render as SVG with View source toggle and safe fallback on error", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "Diagrams", agents: [pip.id] })).json.chat;
  // Seed an agent reply with a flowchart, a pie chart, and a broken diagram
  const { id } = await import("../server/src/crypto.ts");
  const now = Date.now();
  const insert = h.app.db.prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)");
  insert.run(
    id("m_"),
    chat.id,
    "agent",
    pip.id,
    "Here is the rollout plan:\n\n```mermaid\nflowchart LR\n  A[Freeze code] --> B[QA pass]\n  B --> C[Ship Tuesday]\n```",
    now + 10,
  );
  insert.run(
    id("m_"),
    chat.id,
    "agent",
    pip.id,
    "Broken block:\n\n```mermaid\nflowchart ??? invalid syntax <<<\n```",
    now + 20,
  );
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  await page.waitForSelector(".mermaid-panel .mermaid-svg svg", { timeout: 15_000 });
  await waitText(page, /Could not draw this diagram/, "fallback note for broken diagram");
  // Toggle View source and back to View diagram
  await page.click(".mermaid-panel .mermaid-toggle");
  await waitText(page, /Freeze code[\s\S]*Ship Tuesday/, "mermaid source shown");
  await page.click(".mermaid-panel .mermaid-toggle");
  await page.waitForSelector(".mermaid-panel .mermaid-svg svg", { timeout: 5_000 });
});

test("attach files and images in chat, open lightbox, and search by file name", async () => {
  const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "Files Room", agents: [pip.id] })).json.chat;
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  const dir = mkdtempSync(join(tmpdir(), "cc-e2e-files-"));
  try {
    // 1x1 valid PNG
    const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
    const imgPath = join(dir, "launch-chart.png");
    const pdfPath = join(dir, "q4-summary.pdf");
    writeFileSync(imgPath, Buffer.from(pngBase64, "base64"));
    writeFileSync(pdfPath, "%PDF-1.7\nhello world");

    const fileInput = (await page.waitForSelector('input[type="file"][aria-label="Choose files"]'))!;
    await fileInput.uploadFile(imgPath, pdfPath);
    await waitFor(async () => (await page.$$(".attach-bar .attach-item")).length === 2, "two pending attachments");
    await waitFor(
      async () => !(await page.$eval('button[aria-label="Send"]', (el) => (el as HTMLButtonElement).disabled)),
      "send enabled after uploads complete",
    );
    const box = (await page.waitForSelector('textarea[aria-label="Message"]'))!;
    await box.type("Here are the launch files");
    await page.keyboard.press("Enter");
    await waitText(page, /Here are the launch files/, "message with files posted");
    await page.waitForSelector(".att-imgs .att-img-btn img", { timeout: 5000 });
    await page.waitForSelector(".att-files .file-chip", { timeout: 5000 });
    // Open lightbox on thumbnail click, verify Download button, close with Escape
    await page.click(".att-imgs .att-img-btn");
    await page.waitForSelector(".lightbox .lightbox-img", { timeout: 5000 });
    await waitText(page, /launch-chart\.png/, "lightbox filename");
    await page.keyboard.press("Escape");
    await waitFor(async () => !(await page.$(".lightbox")), "lightbox closed on Escape");
    // Global search finds message by filename and shows file mark
    await page.goto(`${h.url}/search?q=q4-summary`, { waitUntil: "networkidle0" });
    await waitText(page, /q4-summary\.pdf/, "file match in search");
    assert.ok(await page.$(".file-mark"), "file mark shown in search results");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("files wait in the message box while you look into another chat, long names stay different, a stray drop is ignored", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "Quotes Room", agents: [pip.id] })).json.chat;
  await api.post("/api/chats", { name: "Another Room", agents: [pip.id] });
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  const names = ["docx", "xlsx"].map((e) => `Quote_for_the_large_garden_in_Douglas_with_gravel_path_v2.${e}`);
  await page.waitForSelector('textarea[aria-label="Message"]');
  // dropped into the chat: attached. Dropped next to it: nothing happens, and the browser does not open the file.
  const drop = (selector: string, files: string[]) =>
    page.$eval(
      selector,
      (el, files) => {
        const data = new DataTransfer();
        for (const n of files) data.items.add(new File(["x"], n));
        return el.dispatchEvent(new DragEvent("drop", { dataTransfer: data, bubbles: true, cancelable: true }));
      },
      files,
    );
  assert.equal(await drop(".row-chat", ["stray.txt"]), false, "the browser is told not to open it");
  await drop('textarea[aria-label="Message"]', names);
  const waiting = () => page.$$eval(".attach-bar .attach-item", (els) => els.map((e) => (e as HTMLElement).innerText));
  await waitFor(async () => (await waiting()).filter((t) => / B/.test(t)).length === 2, "two uploaded files, without the stray one");
  const open = (name: string) => page.$$eval(".row-chat", (els, name) => (els.find((e) => (e as HTMLElement).innerText.includes(name)) as HTMLElement).click(), name);
  await open("Another Room");
  await waitFor(async () => (await waiting()).length === 0, "the other chat has an empty box");
  await open("Quotes Room");
  await waitFor(async () => (await waiting()).length === 2, "the files are still there");
  await page.type('textarea[aria-label="Message"]', "Both quotes");
  await page.keyboard.press("Enter");
  await waitFor(async () => (await page.$$(".att-files .file-chip")).length === 2, "both files sent");
  assert.equal((await waiting()).length, 0, "the box is empty after sending");
  const shown = await page.$$eval(".file-chip-name", (els) => els.map((e) => ({ text: (e as HTMLElement).innerText, cut: e.scrollWidth > e.clientWidth })));
  assert.match(shown[0].text, /v2\.docx$/);
  assert.match(shown[1].text, /v2\.xlsx$/);
  assert.ok(shown.every((x) => !x.cut), "nothing is cut off");
});

test("agent Markdown renders local /api/files images as thumbnails with lightbox, never remote URLs", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "Agent Images", agents: [pip.id] })).json.chat;
  // Upload a valid 1x1 PNG into this chat so /api/files/<id> exists
  const pngBase64 = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==";
  const upRes = await fetch(`${h.url}/api/chats/${chat.id}/files`, {
    method: "POST",
    headers: { cookie: api.cookie, "x-file-name": "chart.png", "content-type": "application/octet-stream" },
    body: Buffer.from(pngBase64, "base64"),
  });
  const file = (await upRes.json()).file;
  const { id } = await import("../server/src/crypto.ts");
  h.app.db
    .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
    .run(id("m_"), chat.id, "agent", pip.id, `Local chart:\n\n![Weekly chart](/api/files/${file.id})\n\nRemote blocked: ![Remote pixel](https://remote.invalid/tracker.png)`, Date.now() + 10);
  await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
  await page.waitForSelector(`.md-img-btn img[src="/api/files/${file.id}"]`, { timeout: 5000 });
  assert.equal(await page.$('img[src*="remote.invalid"]'), null, "remote image never rendered");
  await waitText(page, /Remote pixel/, "remote image stays alt text");
  await page.click(".md-img-btn");
  await page.waitForSelector(".lightbox .lightbox-img", { timeout: 5000 });
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await page.$(".lightbox")), "lightbox closed");
});

test("upload and remove custom agent picture crops to 256px square and shows everywhere", async () => {
  const { writeFileSync, mkdtempSync, rmSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const dir = mkdtempSync(join(tmpdir(), "cc-e2e-avatar-"));
  try {
    // Generate a 400x200 non-square PNG in the page via canvas so we verify 256x256 square cropping
    await page.goto(`${h.url}/agents/${pip.id}`, { waitUntil: "networkidle0" });
    await waitText(page, /Upload picture/, "upload picture button on agent profile");
    const pngDataUrl = await page.evaluate(() => {
      const c = document.createElement("canvas");
      c.width = 400;
      c.height = 200;
      const ctx = c.getContext("2d")!;
      ctx.fillStyle = "#2F57F5";
      ctx.fillRect(0, 0, 400, 200);
      ctx.fillStyle = "#FFC814";
      ctx.beginPath();
      ctx.arc(200, 100, 70, 0, Math.PI * 2);
      ctx.fill();
      return c.toDataURL("image/png");
    });
    const imgPath = join(dir, "wren-photo.png");
    writeFileSync(imgPath, Buffer.from(pngDataUrl.replace(/^data:image\/png;base64,/, ""), "base64"));

    const input = (await page.waitForSelector('input[type="file"][aria-label="Choose agent picture"]'))!;
    await input.uploadFile(imgPath);
    await waitText(page, /Remove picture/, "remove picture button appears after upload");
    await page.waitForSelector(`img[src^="/api/agents/${pip.id}/avatar?v="]`, { timeout: 5000 });

    // Check server stored a 256x256 PNG
    const updated = (await api.get(`/api/agents/${pip.id}`)).json.agent;
    assert.ok(updated.avatarUrl, "avatarUrl set");
    const avRes = await fetch(`${h.url}${updated.avatarUrl}`, { headers: { cookie: api.cookie } });
    const avBuf = Buffer.from(await avRes.arrayBuffer());
    assert.equal(avBuf.readUInt32BE(16), 256, "cropped width is 256px");
    assert.equal(avBuf.readUInt32BE(20), 256, "cropped height is 256px");

    // Visible in chats screen too
    const dm = (await api.get("/api/chats")).json.chats.find((c: any) => c.kind === "dm");
    await page.goto(`${h.url}/chats/${dm.id}`, { waitUntil: "networkidle0" });
    await page.waitForSelector(`img[src^="/api/agents/${pip.id}/avatar?v="]`, { timeout: 5000 });

    // Remove picture reverts to built-in avatar
    await page.goto(`${h.url}/agents/${pip.id}`, { waitUntil: "networkidle0" });
    const [rmBtn] = await page.$$('xpath/.//button[contains(.,"Remove picture")]');
    await rmBtn.click();
    await waitFor(async () => !(await page.$(`img[src^="/api/agents/${pip.id}/avatar"]`)), "custom avatar removed");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("signing out and back in", async () => {
  await page.goto(`${h.url}/settings`, { waitUntil: "networkidle0" });
  const [out] = await page.$$("xpath/.//button[normalize-space(.)='Sign out']");
  assert.ok(out, "sign out button");
  await out.click();
  await page.waitForSelector("#em", { timeout: 10_000 });
  const remaining = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith("cc:draft:")));
  assert.equal(remaining.length, 0, "sign-out clears user drafts");
  await page.type("#em", "tash@lumen.test");
  await page.type("#pw", "correct horse battery");
  await page.click("button.btn.primary.lg");
  await waitText(page, /Chats/, "back in");
});

test("invite link flow from People to signed-out join", async () => {
  await page.goto(`${h.url}/people`, { waitUntil: "networkidle0" });
  const [invBtn] = await page.$$("xpath/.//button[normalize-space(.)='Invite']");
  assert.ok(invBtn, "Invite button");
  await invBtn.click();
  await page.waitForSelector("#inv-name");
  await page.type("#inv-name", "Sam");
  await page.type("#inv-email", "sam@lumen.test");
  const [createBtn] = await page.$$("xpath/.//button[contains(., 'Create link')]");
  await createBtn.click();
  const linkInput = await page.waitForSelector('input[aria-label="Invite link"]');
  const inviteUrl = await page.evaluate((el) => (el as HTMLInputElement).value, linkInput);
  assert.ok(inviteUrl.includes("/invite/"), inviteUrl);
  const [doneBtn] = await page.$$("xpath/.//button[normalize-space(.)='Done']");
  await doneBtn.click();
  await waitText(page, /Pending invites[\s\S]*Sam/, "pending invite listed");

  // accept in a fresh signed-out browser context
  const ctx = await browser.createBrowserContext();
  const guest = await ctx.newPage();
  try {
    await guest.goto(inviteUrl, { waitUntil: "networkidle0" });
    await waitText(guest, /Tash invited you to Lumen/, "invite accept page");
    await guest.type("#inv-pw", "sam-browser-pass");
    await guest.click("button.btn.primary.lg");
    await waitText(guest, /Chats/, "joined workspace");
  } finally {
    await ctx.close();
  }
});

test("personal API keys in Settings", async () => {
  await page.goto(`${h.url}/settings/keys`, { waitUntil: "networkidle0" });
  await waitText(page, /API keys/, "API keys settings screen");
  const [newBtn] = await page.$$("xpath/.//button[contains(., 'New key')]");
  assert.ok(newBtn, "New key button");
  await newBtn.click();
  await page.waitForSelector("#key-name");
  await page.type("#key-name", "Deploy script");
  const [createBtn] = await page.$$("xpath/.//button[contains(., 'Create key')]");
  await createBtn.click();
  const keyInput = await page.waitForSelector('input[aria-label="New API key value"]');
  const keyVal = await page.evaluate((el) => (el as HTMLInputElement).value, keyInput);
  assert.match(keyVal, /^cc_[A-Za-z0-9_-]{40}$/);
  await waitText(page, /You will not see this key again/, "one-time notice");
  await waitText(page, /Deploy script/, "key listed");
});

test("PWA manifest parses and service worker registers on localhost", async () => {
  await page.goto(`${h.url}/settings/server`, { waitUntil: "networkidle0" });
  await waitText(page, /Install the app/, "Install the app row in Settings");
  const manRes = await fetch(`${h.url}/manifest.webmanifest`);
  assert.equal(manRes.status, 200);
  assert.equal(manRes.headers.get("content-type"), "application/manifest+json");
  const manifest: any = await manRes.json();
  assert.equal(manifest.name, "CircleChat");
  assert.equal(manifest.short_name, "CircleChat");
  assert.equal(manifest.display, "standalone");
  assert.equal(manifest.start_url, "/");
  assert.ok(Array.isArray(manifest.icons) && manifest.icons.length >= 3);

  const swRes = await fetch(`${h.url}/sw.js`);
  assert.equal(swRes.status, 200);
  assert.equal(swRes.headers.get("cache-control"), "no-cache");

  const swReady = await page.evaluate(async () => {
    const reg = await navigator.serviceWorker.ready;
    return { active: !!reg.active, scriptURL: reg.active?.scriptURL ?? "" };
  });
  assert.equal(swReady.active, true, "service worker active on localhost");
  assert.ok(swReady.scriptURL.endsWith("/sw.js"), swReady.scriptURL);
});

test("Tasks board and task detail panel: priority, description and comments", async () => {
  await page.goto(`${h.url}/tasks`, { waitUntil: "networkidle0" });
  await waitText(page, /Find launches/, "task card on board");
  const [card] = await page.$$("xpath/.//*[contains(@class,'task-card') and contains(., 'Find launches')]");
  assert.ok(card, "Find launches task card");
  await card.click();
  await page.waitForSelector("#td-prio");
  await page.select("#td-prio", "high");
  const [addDesc] = await page.$$("xpath/.//button[contains(., 'Add a description')]");
  await addDesc.click();
  const descBox = await page.waitForSelector('textarea[aria-label="Task description"]');
  await descBox!.type("Compare **top 3** launches from last month.");
  const [saveBtn] = await page.$$("xpath/.//button[normalize-space(.)='Save']");
  await saveBtn.click();
  await waitText(page, /Compare top 3 launches/, "rendered Markdown description");
  const cmBox = await page.waitForSelector('textarea[aria-label="Add a comment"]');
  await cmBox!.type("Starting on this now.");
  await page.keyboard.press("Enter");
  await waitText(page, /Starting on this now\./, "new task comment");
  await waitText(page, /Open chat/, "Open chat link");
});

test("outgoing email settings, email invites, password reset and forgot password flow", async () => {
  const sent: SentMail[] = [];
  setMailTransportForTests((m) => {
    sent.push(m);
  });
  try {
    // 1. Configure SMTP in Settings > Email and send a test email
    await page.goto(`${h.url}/settings/email`, { waitUntil: "networkidle0" });
    await waitText(page, /Used to send password reset links and team invites/, "email settings screen");
    await page.type("#mail-host", "smtp.lumen.test");
    await page.type("#mail-user", "mailer");
    await page.type("#mail-pass", "smtp-e2e-secret");
    await page.type("#mail-from-name", "Lumen");
    await page.type("#mail-from-email", "noreply@lumen.test");
    const [saveBtn] = await page.$$("xpath/.//button[normalize-space(.)='Save']");
    await saveBtn.click();
    await waitText(page, /Connected[\s\S]*Saved/, "saved email settings");
    const [testBtn] = await page.$$("xpath/.//button[contains(., 'Send a test email')]");
    await testBtn.click();
    await waitText(page, /Test email sent to tash@lumen\.test\./, "test email sent message");
    assert.equal(sent.length, 1);

    // 2. Email invite from People
    await page.goto(`${h.url}/people`, { waitUntil: "networkidle0" });
    const [invBtn] = await page.$$("xpath/.//button[normalize-space(.)='Invite']");
    await invBtn.click();
    await page.waitForSelector("#inv-email");
    assert.equal(await page.$("#inv-send"), null, "checkbox hidden until email is typed");
    await page.type("#inv-name", "Nora");
    await page.type("#inv-email", "nora@lumen.test");
    const sendCheck = await page.waitForSelector("#inv-send");
    await sendCheck!.click();
    const [sendCreate] = await page.$$("xpath/.//button[contains(., 'Create and send')]");
    await sendCreate.click();
    await waitText(page, /Sent to nora@lumen\.test\./, "sent notice in invite modal");
    const [doneBtn] = await page.$$("xpath/.//button[normalize-space(.)='Done']");
    await doneBtn.click();
    await waitText(page, /Nora \(nora@lumen\.test\)[\s\S]*Emailed/, "emailed mark in pending invites");

    // 3. Create reset link for Sam from People menu and use it in a signed-out context
    const samMenu = await page.waitForSelector('button[aria-label="Actions for Sam"]');
    await samMenu!.click();
    const [resetItem] = await page.$$("xpath/.//div[@role='menu']//button[contains(., 'Create reset link')]");
    assert.ok(resetItem, "Create reset link menu item");
    await resetItem.click();
    const resetLinkInput = await page.waitForSelector('input[aria-label="Password reset link"]');
    const resetUrl = await page.evaluate((el) => (el as HTMLInputElement).value, resetLinkInput);
    assert.ok(resetUrl.includes("/reset/"), resetUrl);
    await waitText(page, /Works once, ends in 24 hours\./, "reset link expiry note");

    // 4. Use reset link + forgot password + dead link in fresh signed-out browser context
    const ctx = await browser.createBrowserContext();
    const guest = await ctx.newPage();
    try {
      // Forgot password on sign-in page
      await guest.goto(h.url, { waitUntil: "networkidle0" });
      const [forgotBtn] = await guest.$$("xpath/.//button[contains(., 'Forgot password?')]");
      assert.ok(forgotBtn, "Forgot password button");
      await forgotBtn.click();
      await guest.waitForSelector("#forgot-em");
      await guest.type("#forgot-em", "nobody@lumen.test");
      const [sendResetBtn] = await guest.$$("xpath/.//button[contains(., 'Send reset link')]");
      await sendResetBtn.click();
      await waitText(guest, /If that email has an account, a reset link is on its way\./, "forgot password confirmation");

      // Dead reset link
      await guest.goto(`${h.url}/reset/not-a-valid-token`, { waitUntil: "networkidle0" });
      await waitText(guest, /This reset link can't be used\./, "dead reset link screen");

      // Valid reset link sets new password and signs Sam in
      await guest.goto(resetUrl, { waitUntil: "networkidle0" });
      await waitText(guest, /Set a new password for Sam/, "reset page heading");
      await guest.type("#rst-pw", "sam-brand-new-pass");
      const [rstSave] = await guest.$$("xpath/.//button[normalize-space(.)='Save']");
      await rstSave.click();
      await waitText(guest, /Chats/, "signed in after reset");
    } finally {
      await ctx.close();
    }

    const html = await page.content();
    assert.ok(!html.includes("—") && !html.includes("–"), "no em or en dashes in access UI");
  } finally {
    setMailTransportForTests(null);
  }
});

test("push notifications settings row renders and turning it on subscribes the device", async () => {
  setPushSenderForTests(async () => {});
  try {
    await browser.defaultBrowserContext().overridePermissions(h.url, ["notifications"]);
    await page.goto(`${h.url}/settings/server`, { waitUntil: "networkidle0" });
    await waitText(page, /Phone and desktop alerts/, "push alerts row in Settings");

    // Headless Chrome cannot talk to FCM/push service, so stub PushManager.subscribe in the page.
    await page.evaluate(() => {
      const fakeSub = {
        endpoint: "https://push.lumen.test/e2e-sub-1",
        toJSON: () => ({
          endpoint: "https://push.lumen.test/e2e-sub-1",
          keys: {
            p256dh: "BEl62iUYgUivxIkv69yViEuiBIa-Ib9-SkvMeAtA3LFgDzkrxZJjSgSnfckjBJuBkr3qBUYIHBQFLXYp5Nksh8U",
            auth: "tBHItJI5svbpez7KI4CCXg",
          },
        }),
        getKey: () => null,
        unsubscribe: async () => true,
      };
      if (typeof PushManager !== "undefined") {
        (PushManager.prototype as any).subscribe = async () => fakeSub;
        (PushManager.prototype as any).getSubscription = async () => null;
      }
    });

    const toggle = await page.waitForSelector('button[aria-label="On this device"]');
    await toggle!.click();
    await waitText(page, /Your devices[\s\S]*Send a test[\s\S]*Remove/, "subscribed device listed in Settings");

    const devs = (await api.get("/api/push")).json.devices;
    assert.equal(devs.length, 1, "server stored push subscription");
  } finally {
    setPushSenderForTests(null);
  }
});

test("Files library: Drive layout, filters, sorting, list/grid views, preview pane, keyboard, lightbox and chat info shortcut", async () => {
  // Also attach a CSV file to Files Room so we can verify text preview and Spreadsheets bucket
  const filesChat = (await api.get("/api/chats")).json.chats.find((c: any) => c.name === "Files Room");
  const csvRes = await fetch(`${h.url}/api/chats/${filesChat.id}/files`, {
    method: "POST",
    headers: { cookie: api.cookie, origin: h.url, "content-type": "text/csv", "x-file-name": encodeURIComponent("weekly-signups.csv") },
    body: "day,signups\nMon,42\nTue,58\n",
  });
  const csvFile = (await csvRes.json()).file;
  await api.post(`/api/chats/${filesChat.id}/messages`, { body: "Weekly CSV export", files: [csvFile.id] });

  // Navigate to Files from the side rail
  const navFiles = await page.waitForSelector('aside.rail a[aria-label="Files"]');
  await navFiles!.click();
  await page.waitForSelector(".files-shell", { timeout: 5000 });
  await waitFor(async () => {
    const t = await text(page);
    return t.includes("Suggested") && t.includes("launch-chart.png") && t.includes("q4-summary.pdf") && t.includes("weekly-signups.csv");
  }, "files listed on Files screen");

  // Default desktop view is List (table) with sortable headers and left quick views
  assert.ok(await page.$("table.files-table"), "default desktop view is list table");
  assert.ok(await page.$(".files-nav"), "left sidebar visible on desktop");

  // Single click on CSV row selects it and opens the right details pane with plain text preview
  const [csvRow] = await page.$$("xpath/.//tr[contains(@class,'files-tr') and contains(., 'weekly-signups.csv')]");
  assert.ok(csvRow, "CSV row in table");
  await csvRow.click();
  await page.waitForSelector(".files-detail .files-preview-pre", { timeout: 5000 });
  await waitText(page, /day,signups[\s\S]*Mon,42/, "CSV text preview rendered in details pane");
  assert.ok(await page.$("tr.files-tr.on"), "selected row shaded");

  // Escape closes details pane; keyboard ArrowDown moves selection and Enter re-opens pane
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await page.$(".files-detail")), "details pane closed on Escape");
  await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".files-detail", { timeout: 5000 });
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await page.$(".files-detail")), "details pane closed again on Escape");

  // Sort by Name column header (ascending then descending)
  const [nameHeaderBtn] = await page.$$("xpath/.//table[contains(@class,'files-table')]//th//button[contains(., 'Name')]");
  await nameHeaderBtn.click();
  await waitFor(async () => {
    const names = await page.$$eval("tbody tr.files-tr .files-name-cell span.ellip", (els) => els.map((e) => e.textContent?.trim() ?? ""));
    return names.length >= 3 && names[0] === "launch-chart.png";
  }, "sorted ascending by name");
  await nameHeaderBtn.click();
  await waitFor(async () => {
    const names = await page.$$eval("tbody tr.files-tr .files-name-cell span.ellip", (els) => els.map((e) => e.textContent?.trim() ?? ""));
    return names.length >= 3 && names[0] === "weekly-signups.csv";
  }, "sorted descending by name");

  // Switch to Grid view and verify it is remembered on reload, then switch back to List
  await page.click('button[aria-label="Grid view"]');
  await page.waitForSelector(".files-grid .files-card", { timeout: 5000 });
  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForSelector(".files-grid .files-card", { timeout: 5000 });
  await page.click('button[aria-label="List view"]');
  await page.waitForSelector("table.files-table", { timeout: 5000 });

  // Type dropdown filter -> Images hides PDF; double click opens lightbox
  const [typeBtn] = await page.$$("xpath/.//button[contains(@class,'files-fchip-btn') and contains(., 'Type')]");
  await typeBtn.click();
  await page.waitForSelector(".files-popover", { timeout: 3000 });
  const [imgOpt] = await page.$$("xpath/.//div[contains(@class,'files-popover')]//button[contains(., 'Images')]");
  await imgOpt.click();
  await waitFor(async () => !(await text(page)).includes("q4-summary.pdf"), "PDF hidden under Images filter");
  await waitFor(async () => !(await page.$(".files-suggested")), "Suggested hidden when filter active");
  const [imgRow] = await page.$$("xpath/.//tr[contains(@class,'files-tr') and contains(., 'launch-chart.png')]");
  await imgRow.click({ count: 2 });
  await page.waitForSelector(".lightbox .lightbox-img", { timeout: 5000 });
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await page.$(".lightbox")), "lightbox closed on Escape");

  // Type dropdown -> PDFs shows PDF and hides CSV
  const [activeTypeBtn] = await page.$$("xpath/.//button[contains(@class,'files-fchip-btn') and contains(., 'Images')]");
  await activeTypeBtn.click();
  await page.waitForSelector(".files-popover", { timeout: 3000 });
  const [pdfOpt] = await page.$$("xpath/.//div[contains(@class,'files-popover')]//button[contains(., 'PDFs')]");
  await pdfOpt.click();
  await waitText(page, /q4-summary\.pdf/, "PDF visible under PDFs filter");
  await waitFor(async () => !(await text(page)).includes("weekly-signups.csv"), "CSV hidden under PDFs filter");

  // Search with no results shows empty state, Clear filters restores files
  const searchBox = (await page.waitForSelector('input[aria-label="Search files"]'))!;
  await searchBox.type("zzzz-no-such-file");
  await waitText(page, /No files found for "zzzz-no-such-file"/, "empty search state");
  const [clearBtn] = await page.$$("xpath/.//div[contains(@class,'files-empty-wrap')]//button[contains(., 'Clear filters')]");
  await clearBtn.click();
  await waitFor(
    async () => (await page.$$("xpath/.//tr[contains(@class,'files-tr') and contains(., 'q4-summary.pdf')]")).length > 0,
    "files restored in table after clearing filters",
  );

  // Row more menu -> Open in chat jumps to the message and highlights it
  const [moreBtn] = await page.$$("xpath/.//tr[contains(@class,'files-tr') and contains(., 'q4-summary.pdf')]//button[contains(@class,'files-row-more')]");
  assert.ok(moreBtn, "more button on PDF row");
  await moreBtn.click();
  await page.waitForSelector(".row-menu", { timeout: 3000 });
  const [openMenuItem] = await page.$$("xpath/.//div[contains(@class,'row-menu')]//button[contains(., 'Open in chat')]");
  await openMenuItem.click();
  await page.waitForSelector(".m.flash", { timeout: 5000 });

  // Chat info panel has a Files row that opens Files filtered to that chat
  await page.goto(`${h.url}/chats/${filesChat.id}?info=1`, { waitUntil: "networkidle0" });
  const [infoFiles] = await page.$$("xpath/.//div[contains(@class,'drawer-p')]//div[contains(@class,'it') and contains(., 'Files')]");
  assert.ok(infoFiles, "Files row in chat info panel");
  await infoFiles.click();
  await waitFor(async () => page.url().includes(`/files?chat=${filesChat.id}`), "navigated to chat-filtered Files");
  await waitText(page, /q4-summary\.pdf/, "chat file shown in filtered view");
  assert.ok(!(await page.content()).includes("—"), "no em dashes on Files screen");
  assert.ok(!(await page.content()).includes("–"), "no en dashes on Files screen");
});

test("Watch for changes trigger: create in Settings, Check now, and chat watch card", async () => {
  const { createServer } = await import("node:http");
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "Watch Room", agents: [pip.id] })).json.chat;

  let html = "<html><body><h1>Pricing</h1><p>Starter: 29 EUR</p></body></html>";
  const srv = createServer((_req, res) => {
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(html);
  });
  await new Promise<void>((r) => srv.listen(0, "127.0.0.1", r));
  const addr = srv.address() as { port: number };
  const origin = `http://127.0.0.1:${addr.port}`;
  const watchUrl = `${origin}/pricing`;
  const prevDeps = h.app.triggers.watchDeps;
  h.app.triggers.watchDeps = { ...prevDeps, allowLoopbackOriginForTest: origin };
  try {
    // 1. Create a watch from Settings > Triggers using "Page change"
    await page.goto(`${h.url}/settings/triggers`, { waitUntil: "networkidle0" });
    const [newBtn] = await page.$$("xpath/.//button[contains(., 'New trigger')]");
    await newBtn.click();
    await page.waitForSelector(".modal");
    const [watchSeg] = await page.$$("xpath/.//div[contains(@class,'modal')]//span[@role='radio' and contains(., 'Page change')]");
    assert.ok(watchSeg, "Page change radio option");
    await watchSeg.click();
    await page.type('.modal input[placeholder="Pricing page"]', "Competitor pricing");
    for (const sel of await page.$$(".modal select")) {
      const opts = await sel.evaluate((el) => [...(el as HTMLSelectElement).options].map((o) => o.value));
      if (opts.includes(chat.id)) {
        await sel.select(chat.id);
        await new Promise((r) => setTimeout(r, 150));
      }
    }
    for (const sel of await page.$$(".modal select")) {
      const opts = await sel.evaluate((el) => [...(el as HTMLSelectElement).options].map((o) => o.value));
      if (opts.includes(pip.id)) await sel.select(pip.id);
    }
    await page.type('.modal input[aria-label="Web address"]', watchUrl);
    await page.type(".modal textarea", "Tell me what changed in one short message");
    const [createBtn] = await page.$$("xpath/.//div[contains(@class,'modal')]//button[contains(., 'Create')]");
    await createBtn.click();
    await waitText(page, /Competitor pricing[\s\S]*127\.0\.0\.1[\s\S]*Every hour/, "watch row in list");

    // 2. Click Check now -> saves baseline ("No change"), then update page and Check now -> "Changed"
    const [checkBtn] = await page.$$("xpath/.//button[contains(., 'Check now')]");
    assert.ok(checkBtn, "Check now button");
    await checkBtn.click();
    await waitText(page, /No change/, "baseline check result");
    html = "<html><body><h1>Pricing</h1><p>Starter: 39 EUR</p></body></html>";
    await checkBtn.click();
    await waitText(page, /Changed/, "changed check result");

    // 3. Agent creates a watch in chat -> watch card shows host, Checks every hour, Pause/Resume
    await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
    const box = (await page.waitForSelector('textarea[aria-label="Message"]'))!;
    await box.type(`!tool schedule_create ${JSON.stringify({ name: "Status watch", prompt: "Alert on status change", watch: { url: watchUrl, every: "1h" } })}`);
    await page.keyboard.press("Enter");
    await waitText(page, /Status watch[\s\S]*127\.0\.0\.1[\s\S]*Checks every hour/, "watch card in chat");
    const [pauseBtn] = await page.$$("xpath/.//div[contains(@class,'sched-card')]//button[contains(., 'Pause')]");
    await pauseBtn.click();
    await waitText(page, /Status watch[\s\S]*Paused/, "watch card paused live");
    assert.ok(!(await page.content()).includes("—"), "no em dashes on watch card");
    assert.ok(!(await page.content()).includes("–"), "no en dashes on watch card");
  } finally {
    h.app.triggers.watchDeps = prevDeps;
    await new Promise<void>((r) => {
      srv.closeAllConnections?.();
      srv.close(() => r());
    });
  }
});

test("Pages: Notion-style in-place editor (heading shortcut, slash table & chart, grid edit, autosave, no-change, live agent append, history, comments, share)", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const pagesChat = (await api.post("/api/chats", { name: "Pages Live Room", agents: [pip.id] })).json.chat;

  await page.goto(`${h.url}/pages`, { waitUntil: "networkidle0" });
  await waitText(page, /Pages[\s\S]*Ask an agent to make a page, or start one yourself/, "empty pages state");

  // Create a new page via modal
  const [newBtn] = await page.$$("xpath/.//button[contains(., 'New page')]");
  assert.ok(newBtn, "New page button");
  await newBtn.click();
  await page.waitForSelector("#pg-new-title");
  await page.type("#pg-new-title", "Weekly Sales E2E");
  const [createBtn] = await page.$$("xpath/.//div[contains(@class,'modal')]//button[contains(., 'Create page')]");
  await createBtn.click();

  // In-place Notion-style editor opens lazily
  const pm = await page.waitForSelector(".pg-prosemirror", { timeout: 10_000 });
  assert.ok(pm, "ProseMirror editor mounted");
  await pm.click();

  // Type a heading using the `# ` Markdown shortcut
  await page.keyboard.type("# Weekly overview");
  await page.waitForSelector(".pg-prosemirror h1", { timeout: 5000 });
  const h1Text = await page.$eval(".pg-prosemirror h1", (el) => el.textContent?.trim());
  assert.equal(h1Text, "Weekly overview");

  // Insert a table from the `/` slash menu
  await page.keyboard.press("Enter");
  await page.keyboard.type("/table");
  await page.waitForSelector(".pg-slash-menu", { timeout: 5000 });
  await page.keyboard.press("Enter");
  await page.waitForSelector(".pg-prosemirror table", { timeout: 5000 });

  // Move cursor below the table and insert a chart from the `/` menu
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.press("ArrowDown");
  await page.keyboard.type("/chart");
  await page.waitForSelector(".pg-slash-menu", { timeout: 5000 });
  await page.keyboard.press("Enter");
  await page.waitForSelector(".pg-node-chart .chart-card svg.chart-svg", { timeout: 5000 });

  // Open the chart data form and edit a value in the grid
  const [editDataBtn] = await page.$$("xpath/.//div[contains(@class,'pg-node-chart')]//button[contains(., 'Edit data')]");
  assert.ok(editDataBtn, "Edit data button on chart");
  await editDataBtn.click();
  const monInput = await page.waitForSelector('.pg-chart-form input[aria-label="Revenue for Mon"]', { timeout: 5000 });
  assert.ok(monInput, "Revenue for Mon grid input");
  await monInput.click({ clickCount: 3 });
  await monInput.type("4321");
  const [chartDoneBtn] = await page.$$("xpath/.//div[contains(@class,'pg-chart-form')]//button[normalize-space(.)='Done']");
  assert.ok(chartDoneBtn, "Chart form Done button");
  await chartDoneBtn.click();

  // Click Done to flush save and return to view mode
  const [doneBtn] = await page.$$("xpath/.//div[contains(@class,'pg-toolbar')]//button[contains(., 'Done')]");
  assert.ok(doneBtn, "Toolbar Done button");
  await doneBtn.click();

  // Page view renders heading, table and updated chart, and survives reload
  await page.waitForSelector(".pg-doc-clickable .chart-card svg.chart-svg", { timeout: 5000 });
  const pageUrl = page.url();
  const pageIdMatch = /\/pages\/(pg_[^/?#]+)/.exec(pageUrl);
  assert.ok(pageIdMatch, `expected /pages/pg_... url, got ${pageUrl}`);
  const pageId = pageIdMatch[1];

  await page.reload({ waitUntil: "networkidle0" });
  await page.waitForSelector(".pg-doc-clickable .chart-card svg.chart-svg", { timeout: 5000 });
  await waitText(page, /Weekly Sales E2E[\s\S]*Weekly overview[\s\S]*Weekly revenue/, "page survived reload");
  const persistedPage = (await api.get(`/api/pages/${pageId}`)).json.page;
  assert.ok(persistedPage.body.includes("4321"), "edited chart value persisted in Markdown");
  assert.ok(persistedPage.body.includes("| "), "table persisted in Markdown");

  // Opening and closing edit mode without changes produces NO new version
  const versBefore = (await api.get(`/api/pages/${pageId}/versions`)).json.versions.length;
  const [editBtn] = await page.$$("xpath/.//div[contains(@class,'pg-toolbar')]//button[contains(., 'Edit')]");
  assert.ok(editBtn, "Edit button");
  await editBtn.click();
  await page.waitForSelector(".pg-prosemirror", { timeout: 5000 });
  await new Promise((r) => setTimeout(r, 300));
  const [doneBtn2] = await page.$$("xpath/.//div[contains(@class,'pg-toolbar')]//button[contains(., 'Done')]");
  await doneBtn2.click();
  await page.waitForSelector(".pg-doc-clickable", { timeout: 5000 });
  const versAfter = (await api.get(`/api/pages/${pageId}/versions`)).json.versions.length;
  assert.equal(versAfter, versBefore, "no-change open/close must not create a new version");

  // Markdown toggle in page menu switches to plain Markdown editor and back
  const [moreBtn] = await page.$$('button[aria-label="Page options"]');
  assert.ok(moreBtn, "Page options menu button");
  await moreBtn.click();
  const [mdToggle] = await page.$$("xpath/.//div[contains(@class,'pg-dropdown')]//button[contains(., 'Markdown')]");
  assert.ok(mdToggle, "Markdown toggle menu item");
  await mdToggle.click();
  await page.waitForSelector(".pg-textarea", { timeout: 5000 });
  const mdText = await page.$eval(".pg-textarea", (el) => (el as HTMLTextAreaElement).value);
  assert.ok(mdText.includes("4321"), "Markdown textarea contains edited chart value");
  const [richBtn] = await page.$$("xpath/.//button[contains(., 'Rich editor')]");
  assert.ok(richBtn, "Rich editor button");
  await richBtn.click();
  await page.waitForSelector(".pg-prosemirror", { timeout: 5000 });
  const [doneBtn3] = await page.$$("xpath/.//div[contains(@class,'pg-toolbar')]//button[contains(., 'Done')]");
  await doneBtn3.click();
  await page.waitForSelector(".pg-doc-clickable", { timeout: 5000 });

  // Agent page_append while a person has the page open updates the page live
  await api.post(`/api/chats/${pagesChat.id}/messages`, {
    body: `@pip\n!tool page_append ${JSON.stringify({ pageId, text: "## Agent Live Note\n\nAppended live by Pip." })}`,
  });
  await waitText(page, /Agent Live Note[\s\S]*Appended live by Pip\./, "agent page_append showed up live", 15_000);

  // Open History and verify diff renders
  const [histBtn] = await page.$$("xpath/.//button[contains(., 'History')]");
  await histBtn.click();
  await waitText(page, /History: Weekly Sales E2E[\s\S]*Version 2/, "history view");
  await page.waitForSelector(".diff-box", { timeout: 5000 });
  const [backBtn] = await page.$$("xpath/.//button[contains(., 'Back to page')]");
  await backBtn.click();

  // Open Comments panel, add a comment and resolve it
  const [cmBtn] = await page.$$("xpath/.//button[contains(., 'Comments')]");
  await cmBtn.click();
  const cmBox = await page.waitForSelector('.pg-comments-panel textarea[aria-label="Add a comment"]');
  await cmBox!.type("Numbers look solid.");
  await page.keyboard.press("Enter");
  await waitText(page, /Numbers look solid\./, "page comment added");
  const [resolveBtn] = await page.$$("xpath/.//div[contains(@class,'pg-comment')]//button[contains(., 'Resolve')]");
  await resolveBtn.click();
  await waitText(page, /Resolved/, "comment resolved");

  // Share dialog: create share link and open in a fresh signed-out browser context
  const [shareBtn] = await page.$$("xpath/.//button[contains(., 'Share')]");
  await shareBtn.click();
  const [makeLinkBtn] = await page.$$("xpath/.//div[contains(@class,'modal')]//button[contains(., 'Create share link')]");
  await makeLinkBtn.click();
  const linkInput = await page.waitForSelector('input[aria-label="Public share link"]');
  const shareUrl = await page.evaluate((el) => (el as HTMLInputElement).value, linkInput);
  assert.ok(shareUrl.includes("/p/"), shareUrl);

  const htmlNow = await page.content();
  assert.ok(!htmlNow.includes("—"), "no em dashes on pages UI");
  assert.ok(!htmlNow.includes("–"), "no en dashes on pages UI");

  // Signed-out context: opens public page without calling /api/state
  const ctx = await browser.createBrowserContext();
  const guest = await ctx.newPage();
  const guestApiCalls: string[] = [];
  guest.on("request", (req) => {
    const u = new URL(req.url());
    if (u.pathname.startsWith("/api/")) guestApiCalls.push(u.pathname);
  });
  try {
    await guest.goto(shareUrl, { waitUntil: "networkidle0" });
    await guest.waitForSelector(".pub-shell .chart-card svg.chart-svg", { timeout: 10_000 });
    await waitText(guest, /Weekly Sales E2E[\s\S]*Made with CircleChat/, "public page rendered");
    const hasNoIndex = await guest.evaluate(() => !!document.querySelector('meta[name="robots"][content*="noindex"]'));
    assert.equal(hasNoIndex, true, "public page has meta robots noindex");
    assert.ok(!guestApiCalls.includes("/api/state"), `public page must not call /api/state (called: ${guestApiCalls.join(", ")})`);
    assert.ok(!(await text(guest)).includes("Numbers look solid"), "comments never appear on public view");
  } finally {
    await ctx.close();
  }
});

test("Pages: conflict bar offers Merge both on disjoint agent edit, and archived pages stay read-only", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const room = (await api.post("/api/chats", { name: "Merge Room", agents: [pip.id] })).json.chat;
  const pg = (
    await api.post("/api/pages", {
      title: "Merge Plan",
      chatId: room.id,
      scope: "chat",
      body: "## Summary\n\nOriginal summary.\n\n## Metrics\n\nOriginal metrics.",
    })
  ).json.page;

  await page.goto(`${h.url}/pages/${pg.id}?edit=1`, { waitUntil: "networkidle0" });
  const pm = await page.waitForSelector(".pg-prosemirror", { timeout: 10_000 });
  assert.ok(pm, "editor loaded");

  // Edit the first section (Summary) locally without saving yet
  const summaryP = await page.waitForSelector(".pg-prosemirror p");
  await summaryP!.click();
  await page.keyboard.type("Person edit. ");

  // Meanwhile, agent appends a new section at the bottom
  await api.post(`/api/chats/${room.id}/messages`, {
    body: `@pip\n!tool page_append ${JSON.stringify({ pageId: pg.id, text: "## Agent Footer\n\nAdded by Pip." })}`,
  });

  // Conflict bar appears without overwriting local edit, and offers "Merge both"
  await page.waitForSelector(".pg-conflict", { timeout: 15_000 });
  await waitText(page, /changed this page while you were editing/, "conflict bar message");
  const [mergeBtn] = await page.$$("xpath/.//div[contains(@class,'pg-conflict')]//button[contains(., 'Merge both')]");
  assert.ok(mergeBtn, "Merge both button appears for disjoint edits");
  await mergeBtn.click();

  await page.waitForSelector(".pg-save-state.saved", { timeout: 10_000 });
  await waitFor(async () => {
    const latest = (await api.get(`/api/pages/${pg.id}`)).json.page;
    return latest.body.includes("Person edit.") && latest.body.includes("Added by Pip.");
  }, "merged content persisted", 10_000);

  // Archive the page and verify it stays read-only even with ?edit=1
  await api.patch(`/api/pages/${pg.id}`, { archived: true });
  await page.goto(`${h.url}/pages/${pg.id}?edit=1`, { waitUntil: "networkidle0" });
  await waitText(page, /Archived[\s\S]*Unarchive[\s\S]*Merge Plan/, "archived read-only page");
  const hasEditor = await page.$(".pg-prosemirror");
  assert.equal(hasEditor, null, "archived page must not mount editor");
  const editBtns = await page.$$("xpath/.//div[contains(@class,'pg-toolbar')]//button[normalize-space(.)='Edit']");
  assert.equal(editBtns.length, 0, "archived page must not show Edit button");
});

test("voice dictation shows in-place waveform row, inserts on Done, discards on Cancel, and hides mic when unsupported", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "Dictation Room", agents: [pip.id] })).json.chat;

  // 1. With stubbed SpeechRecognition
  const p = await browser.newPage();
  await p.setViewport({ width: 1440, height: 960 });
  await p.setCookie({ name: "cc_session", value: api.cookie.split("=")[1], url: h.url });
  await p.evaluateOnNewDocument(() => {
    (window as any).__voiceRecs = [];
    class FakeRecognition {
      lang = "";
      continuous = false;
      interimResults = false;
      onstart: any = null;
      onend: any = null;
      onerror: any = null;
      onresult: any = null;
      stopped = false;
      aborted = false;
      constructor() {
        (window as any).__voiceRecs.push(this);
      }
      start() {
        this.stopped = false;
        this.aborted = false;
        this.onstart?.();
      }
      stop() {
        this.stopped = true;
        this.onend?.();
      }
      abort() {
        this.aborted = true;
      }
    }
    (window as any).SpeechRecognition = FakeRecognition;
    (window as any).webkitSpeechRecognition = FakeRecognition;
  });

  try {
    await p.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
    const mic = await p.waitForSelector('button[aria-label="Dictate"]');
    assert.ok(mic, "mic button is visible when SpeechRecognition exists");
    const title = await p.evaluate((el) => el.getAttribute("title") ?? "", mic!);
    assert.match(title, /Alt\+Shift\+M/);

    const box = (await p.waitForSelector('textarea[aria-label="Message"]'))!;
    await box.type("Hello world.");
    const idleHeight = await p.$eval(".composer .field", (el) => el.getBoundingClientRect().height);

    // Tap mic -> in-place waveform row (same height, no .voice-bar, Cancel & Done buttons, canvas)
    await mic!.click();
    await p.waitForSelector(".composer .field.is-recording .voice-wave-canvas");
    await waitText(p, /CircleChat never receives or stores audio/, "first-time browser speech notice");
    assert.equal(await p.$(".voice-bar"), null, "no extra voice-bar row");
    assert.equal(await p.$('button[aria-label="Add to message"]'), null, "plus button hidden while recording");
    assert.equal(await p.$('button[aria-label="Mention an agent"]'), null, "separate mention button removed");
    assert.equal(await p.$('button[aria-label="Dictate"]'), null, "mic hidden while recording");
    const recHeight = await p.$eval(".composer .field", (el) => el.getBoundingClientRect().height);
    assert.ok(Math.abs(recHeight - idleHeight) <= 1, `composer height unchanged (${idleHeight} vs ${recHeight})`);

    // Interim transcript is NOT shown during recording; Escape cancels and keeps previous text
    await p.evaluate(() => {
      const rec = (window as any).__voiceRecs.at(-1);
      rec.onresult?.({ resultIndex: 0, results: [{ isFinal: false, length: 1, 0: { transcript: "secret interim" } }] });
    });
    const bodyWhileRec = await p.evaluate(() => document.body.innerText);
    assert.ok(!bodyWhileRec.includes("secret interim"), "no interim transcript shown while recording");

    await p.keyboard.press("Escape");
    await p.waitForSelector('textarea[aria-label="Message"]');
    const afterCancel = await p.$eval('textarea[aria-label="Message"]', (el) => (el as HTMLTextAreaElement).value);
    assert.equal(afterCancel, "Hello world.", "Escape discards transcript and preserves previous text");

    // Record again, emit final speech, tap Done -> appends transcription, focuses field, cursor at end, does not send
    const mic2 = await p.waitForSelector('button[aria-label="Dictate"]');
    await mic2!.click();
    await p.waitForSelector('button[aria-label="Done"]');
    await p.evaluate(() => {
      const rec = (window as any).__voiceRecs.at(-1);
      rec.onresult?.({ resultIndex: 0, results: [{ isFinal: true, length: 1, 0: { transcript: "Launch is Tuesday." } }] });
    });
    await p.click('button[aria-label="Done"]');
    await p.waitForSelector('textarea[aria-label="Message"]');
    const afterDone = await p.$eval('textarea[aria-label="Message"]', (el) => {
      const ta = el as HTMLTextAreaElement;
      return { value: ta.value, caret: ta.selectionStart, focused: document.activeElement === ta };
    });
    assert.equal(afterDone.value, "Hello world. Launch is Tuesday.");
    assert.equal(afterDone.caret, afterDone.value.length, "cursor at end after Done");
    assert.equal(afterDone.focused, true, "field focused after Done");
    assert.equal((await api.get(`/api/chats/${chat.id}/messages`)).json.messages.length, 0, "dictation does not auto-send");

    // Done with nothing heard restores composer and shows short hint
    const mic3 = await p.waitForSelector('button[aria-label="Dictate"]');
    await mic3!.click();
    await p.waitForSelector('button[aria-label="Done"]');
    await p.click('button[aria-label="Done"]');
    await waitText(p, /No speech heard\./, "short hint when nothing heard");

    // 360px phone layout: 44px round Cancel and Done buttons fit with zero overflow
    await p.setViewport({ width: 360, height: 780 });
    const micPhone = await p.waitForSelector('button[aria-label="Dictate"]');
    await micPhone!.click();
    await p.waitForSelector(".composer .field.is-recording");
    const phoneMetrics = await p.evaluate(() => {
      const cancel = document.querySelector('button[aria-label="Cancel"]')!.getBoundingClientRect();
      const done = document.querySelector('button[aria-label="Done"]')!.getBoundingClientRect();
      const field = document.querySelector(".composer .field")!.getBoundingClientRect();
      return {
        cancelW: Math.round(cancel.width),
        cancelH: Math.round(cancel.height),
        doneW: Math.round(done.width),
        doneH: Math.round(done.height),
        overflow: field.right > window.innerWidth,
      };
    });
    assert.ok(phoneMetrics.cancelW >= 44 && phoneMetrics.cancelH >= 44, `Cancel button >= 44px on phone (${JSON.stringify(phoneMetrics)})`);
    assert.ok(phoneMetrics.doneW >= 44 && phoneMetrics.doneH >= 44, `Done button >= 44px on phone (${JSON.stringify(phoneMetrics)})`);
    assert.equal(phoneMetrics.overflow, false, "waveform composer fits 360px wide");
    await p.click('button[aria-label="Cancel"]');
  } finally {
    await p.close();
  }

  // 2. Without SpeechRecognition (e.g. Firefox), mic button is absent
  const pNoMic = await browser.newPage();
  await pNoMic.setViewport({ width: 1440, height: 960 });
  await pNoMic.setCookie({ name: "cc_session", value: api.cookie.split("=")[1], url: h.url });
  await pNoMic.evaluateOnNewDocument(() => {
    delete (window as any).SpeechRecognition;
    delete (window as any).webkitSpeechRecognition;
  });
  try {
    await pNoMic.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
    await pNoMic.waitForSelector('textarea[aria-label="Message"]');
    assert.equal(await pNoMic.$('button[aria-label="Dictate"]'), null, "mic button absent when SpeechRecognition is missing");
  } finally {
    await pNoMic.close();
  }
});

test("read replies aloud speaks clean Markdown, Stop cancels, and Settings > Voice configures voices", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const chat = (await api.post("/api/chats", { name: "Read Aloud Room", agents: [pip.id] })).json.chat;
  const { id } = await import("../server/src/crypto.ts");
  h.app.db
    .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
    .run(
      id("m_"),
      chat.id,
      "agent",
      pip.id,
      "Check [the launch plan](https://example.com/plan) now.\n\n```ts\nconst ok = true;\n```\n\n```mermaid\nflowchart LR\nA-->B\n```",
      Date.now() + 10,
    );

  const p = await browser.newPage();
  await p.setViewport({ width: 1440, height: 960 });
  await p.setCookie({ name: "cc_session", value: api.cookie.split("=")[1], url: h.url });
  await p.evaluateOnNewDocument(() => {
    const spoken: any[] = [];
    let cancels = 0;
    let voices = [{ voiceURI: "v-en-1", name: "Samantha", lang: "en-US", default: true }];
    const listeners = new Set<() => void>();
    (window as any).__tts = {
      spoken,
      get cancels() {
        return cancels;
      },
      pushFrenchVoice() {
        voices = [...voices, { voiceURI: "v-fr-1", name: "Amelie", lang: "fr-FR", default: false }];
        for (const fn of [...listeners]) fn();
      },
      finishCurrent() {
        spoken.at(-1)?.onend?.();
      },
    };
    class FakeUtterance {
      text: string;
      lang = "";
      rate = 1;
      voice: any = null;
      onstart: any = null;
      onend: any = null;
      onerror: any = null;
      constructor(t: string) {
        this.text = t;
      }
    }
    (window as any).SpeechSynthesisUtterance = FakeUtterance;
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speaking: false,
        pending: false,
        speak(u: any) {
          this.speaking = true;
          spoken.push(u);
        },
        cancel() {
          this.speaking = false;
          cancels++;
        },
        getVoices: () => voices,
        addEventListener(type: string, fn: () => void) {
          if (type === "voiceschanged") listeners.add(fn);
        },
        removeEventListener(type: string, fn: () => void) {
          if (type === "voiceschanged") listeners.delete(fn);
        },
      },
    });
  });

  try {
    await p.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
    await waitText(p, /Check the launch plan now/, "agent markdown message");
    const bub = await p.waitForSelector(".m:not(.me) .bub");
    await bub!.hover();
    const readBtn = await p.waitForSelector('.m:not(.me) button[aria-label="Read aloud"]');
    await readBtn!.click();

    await p.waitForSelector(".m:not(.me) .speaking-mark", { timeout: 3000 });
    const stopBtn = await p.waitForSelector('.m:not(.me) button[aria-label="Stop"]');
    assert.ok(stopBtn, "Read aloud action turns into Stop");

    // Finish chunk 1 and chunk 2 to verify all clean chunks
    await p.evaluate(() => (window as any).__tts.finishCurrent());
    await p.evaluate(() => (window as any).__tts.finishCurrent());
    const spokenTexts = await p.evaluate(() => (window as any).__tts.spoken.map((u: any) => u.text));
    assert.deepEqual(spokenTexts, ["Check the launch plan now.", "Code block skipped.", "Diagram skipped."]);

    // Click Stop cancels synthesis and removes speaking mark
    const cancelsBefore = await p.evaluate(() => (window as any).__tts.cancels);
    await stopBtn!.click();
    await waitFor(async () => !(await p.$(".m:not(.me) .speaking-mark")), "speaking mark cleared on Stop");
    const cancelsAfter = await p.evaluate(() => (window as any).__tts.cancels);
    assert.ok(cancelsAfter > cancelsBefore, "Stop cancels speechSynthesis");

    // Settings > Voice: late voices via voiceschanged, speed slider, Test voice
    await p.goto(`${h.url}/settings/voice`, { waitUntil: "networkidle0" });
    await waitText(p, /Reading aloud[\s\S]*Read new replies aloud/, "Voice settings screen");
    await p.evaluate(() => (window as any).__tts.pushFrenchVoice());
    await waitFor(async () => {
      const opts = await p.$$eval('select[aria-label="Voice"] option', (els) => els.map((e) => e.textContent ?? ""));
      return opts.some((t) => /Amelie/.test(t));
    }, "late voice added via voiceschanged");
    const [testBtn] = await p.$$('xpath/.//button[contains(.,"Test voice")]');
    assert.ok(testBtn, "Test voice button");
    await testBtn.click();
    const lastSpoken = await p.evaluate(() => (window as any).__tts.spoken.at(-1)?.text ?? "");
    assert.match(lastSpoken, /Hello from CircleChat/);
    const html = await p.content();
    assert.ok(!html.includes("—") && !html.includes("–"), "no em or en dashes on Settings > Voice");
  } finally {
    await p.close();
  }
});

test("voice mode sends a real chat message, speaks the mock agent reply, and supports interrupt and Escape", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const sage = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "sage");
  const singleGroup = (await api.post("/api/chats", { name: "Voice Solo", agents: [pip.id] })).json.chat;
  const multiGroup = (await api.post("/api/chats", { name: "Voice Multi", agents: [pip.id, sage.id] })).json.chat;

  const p = await browser.newPage();
  await p.setViewport({ width: 1440, height: 960 });
  await p.setCookie({ name: "cc_session", value: api.cookie.split("=")[1], url: h.url });
  await p.evaluateOnNewDocument(() => {
    const recs: any[] = [];
    const spoken: any[] = [];
    let cancels = 0;
    (window as any).__vm = {
      recs,
      spoken,
      get cancels() {
        return cancels;
      },
    };
    class FakeRecognition {
      lang = "";
      continuous = false;
      interimResults = false;
      onstart: any = null;
      onend: any = null;
      onerror: any = null;
      onresult: any = null;
      aborted = false;
      constructor() {
        recs.push(this);
      }
      start() {
        this.onstart?.();
      }
      stop() {
        this.onend?.();
      }
      abort() {
        this.aborted = true;
      }
    }
    class FakeUtterance {
      text: string;
      lang = "";
      rate = 1;
      voice: any = null;
      onstart: any = null;
      onend: any = null;
      onerror: any = null;
      constructor(t: string) {
        this.text = t;
      }
    }
    (window as any).SpeechRecognition = FakeRecognition;
    (window as any).webkitSpeechRecognition = FakeRecognition;
    (window as any).SpeechSynthesisUtterance = FakeUtterance;
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speaking: false,
        pending: false,
        speak(u: any) {
          this.speaking = true;
          spoken.push(u);
        },
        cancel() {
          this.speaking = false;
          cancels++;
        },
        getVoices: () => [{ voiceURI: "v-en", name: "Samantha", lang: "en-US", default: true }],
        addEventListener() {},
        removeEventListener() {},
      },
    });
  });

  try {
    // Group with 2 agents has no Voice mode button
    await p.goto(`${h.url}/chats/${multiGroup.id}`, { waitUntil: "networkidle0" });
    await p.waitForSelector('textarea[aria-label="Message"]');
    assert.equal(await p.$('button[aria-label="Voice mode"]'), null, "no Voice mode in multi-agent group");

    // Group with 1 agent has Voice mode button
    await p.goto(`${h.url}/chats/${singleGroup.id}`, { waitUntil: "networkidle0" });
    const vmBtn = await p.waitForSelector('button[aria-label="Voice mode"]');
    assert.ok(vmBtn, "Voice mode button shown for single-agent chat");
    await vmBtn!.click();

    await p.waitForSelector(".vm-sheet.vm-call");
    await waitText(p, /Listening/, "voice mode transitions from Calling to Listening");
    // Verify call timer and 4 round call buttons (56px desktop)
    const callMetrics = await p.evaluate(() => {
      const btns = [...document.querySelectorAll(".vm-controls .vm-round")];
      const labels = btns.map((b) => b.getAttribute("aria-label"));
      const widths = btns.map((b) => Math.round(b.getBoundingClientRect().width));
      const timer = document.querySelector(".vm-call-timer")?.textContent ?? "";
      return { labels, widths, timer };
    });
    assert.deepEqual(callMetrics.labels, ["Mute", "Interrupt", "Show chat", "End"]);
    assert.ok(callMetrics.widths.every((w) => w >= 56), `desktop call buttons >= 56px (${JSON.stringify(callMetrics.widths)})`);
    assert.match(callMetrics.timer, /^\d{2}:\d{2}$/, "call timer formatted MM:SS");

    // Speak a final phrase -> waits ~1.2s -> sends real chat message -> Pip replies -> speaks reply
    await p.evaluate(() => {
      const rec = (window as any).__vm.recs.at(-1);
      rec.onresult?.({ resultIndex: 0, results: [{ isFinal: true, length: 1, 0: { transcript: "status check please" } }] });
    });
    await waitText(p, /Speaking[\s\S]*pip got: status check please/, "voice mode speaks agent reply", 15_000);
    const spokenText = await p.evaluate(() => (window as any).__vm.spoken.map((u: any) => u.text).join(" "));
    assert.match(spokenText, /pip got: status check please/);

    // Tap Interrupt stops speech and returns to Listening
    const stopBtn = await p.waitForSelector('button[aria-label="Interrupt"]:not([disabled])');
    await stopBtn!.click();
    await waitText(p, /Listening/, "interrupt returns to Listening");

    // Show chat minimises call to floating call bar over the chat, tap returns to call screen
    await p.click('button[aria-label="Show chat"]');
    await p.waitForSelector(".vm-call-bar");
    assert.equal(await p.$(".vm-sheet"), null, "full-screen sheet hidden while minimised");
    await waitText(p, /pip got: status check please/, "real chat visible behind call bar");
    await p.click(".vm-call-bar-main");
    await p.waitForSelector(".vm-sheet.vm-call");

    // Phone viewport: call buttons are 64px+ (resize width without flipping hasTouch so page does not reload)
    await p.setViewport({ width: 390, height: 844 });
    const phoneBtnWidths = await p.$$eval(".vm-controls .vm-round", (els) => els.map((e) => Math.round(e.getBoundingClientRect().width)));
    assert.ok(phoneBtnWidths.every((w) => w >= 64), `phone call buttons >= 64px (${JSON.stringify(phoneBtnWidths)})`);

    // Escape shows "Call ended" briefly, then closes cleanly and reveals real chat messages
    await p.keyboard.press("Escape");
    await waitText(p, /Call ended/, "Call ended state shown briefly");
    await waitFor(async () => !(await p.$(".vm-sheet")), "voice mode closes after Call ended");
    await waitText(p, /pip got: status check please/, "voice conversation saved in real chat");
  } finally {
    await p.close();
  }
});

test("OAuth settings, sign-in buttons, and Google/Microsoft app connections UI", async () => {
  // 1. S1: Settings > Sign-in and app connections
  await page.goto(`${h.url}/settings/oauth`, { waitUntil: "networkidle0" });
  await waitText(page, /Sign-in and app connections/, "OAuth settings heading");
  const googleRedir = await page.$eval("#oauth-redir-google", (el) => (el as HTMLInputElement).value);
  assert.equal(googleRedir, `${h.url}/api/oauth/google/callback`);
  await page.type("#oauth-cid-google", "e2e-google-client.apps.googleusercontent.com");
  await page.type("#oauth-sec-google", "GOCSPX-e2e-secret-val");
  // Toggle Allow sign in with Google
  const loginToggle = await page.waitForSelector('button[aria-label="Allow sign in with Google"]');
  await loginToggle!.click();
  const [saveGoogle] = await page.$$('xpath/.//form[@aria-label="Google OAuth settings"]//button[@type="submit"]');
  await saveGoogle.click();
  await waitText(page, /Sign-in on/, "Google OAuth saved with sign-in on");
  const oauthHtml = await page.content();
  assert.ok(!oauthHtml.includes("GOCSPX-e2e-secret-val"), "client secret never rendered in DOM");
  assert.ok(!oauthHtml.includes("—") && !oauthHtml.includes("–"), "no em or en dashes in OAuth settings");

  // 2. S2: Signed-out browser sees Continue with Google on sign-in page and invite page
  const invRes = await api.post("/api/invites", { role: "member", name: "Dana" });
  const invPath = new URL(invRes.json.link).pathname;
  const ctx = await browser.createBrowserContext();
  try {
    const p2 = await ctx.newPage();
    await p2.setViewport({ width: 1440, height: 960 });
    await p2.goto(h.url, { waitUntil: "networkidle0" });
    await waitText(p2, /Continue with Google/, "Continue with Google button on sign-in page");
    const [forgotBtn] = await p2.$$("xpath/.//button[contains(., 'Forgot password?')]");
    assert.ok(forgotBtn, "Forgot password button");
    await forgotBtn.click();
    await waitText(p2, /If you sign in with Google/i, "Forgot password helper text");
    const authHtml = await p2.content();
    assert.ok(!authHtml.includes("—") && !authHtml.includes("–"), "no em or en dashes on sign-in page");

    await p2.goto(h.url + invPath, { waitUntil: "networkidle0" });
    await waitText(p2, /Continue with Google/, "Continue with Google button on invite page");
  } finally {
    await ctx.close();
  }

  // 3. S3: Apps screen shows Google & Microsoft apps, needs-setup modal for Microsoft, connected Gmail + needs_reconnect Drive
  const gmailSid = h.app.gateway.putSecret(
    "connection:conn_e2e_gmail",
    JSON.stringify({ accessToken: "ya29.e2e_secret_tok", refreshToken: "1//e2e_refresh_tok", expiresAt: Date.now() + 3600_000 }),
  );
  h.app.db
    .prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(
      "conn_e2e_gmail",
      "oauth",
      "Gmail",
      "agent",
      "",
      gmailSid,
      JSON.stringify({
        preset: "gmail",
        provider: "google",
        baseUrl: "https://gmail.googleapis.com/gmail/v1",
        accountEmail: "team@lumen.io",
        grantedScopes: ["https://www.googleapis.com/auth/gmail.readonly", "https://www.googleapis.com/auth/gmail.send"],
        scopeSummary: ["Can read mail", "Can send mail"],
      }),
      "ok",
      Date.now(),
    );
  const driveSid = h.app.gateway.putSecret(
    "connection:conn_e2e_drive",
    JSON.stringify({ accessToken: "ya29.e2e_old", refreshToken: "1//e2e_revoked", expiresAt: Date.now() - 1000 }),
  );
  h.app.db
    .prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES(?,?,?,?,?,?,?,?,?)")
    .run(
      "conn_e2e_drive",
      "oauth",
      "Google Drive",
      "agent",
      "",
      driveSid,
      JSON.stringify({
        preset: "google_drive",
        provider: "google",
        baseUrl: "https://www.googleapis.com/drive/v3",
        accountEmail: "team@lumen.io",
        grantedScopes: ["https://www.googleapis.com/auth/drive.readonly"],
        scopeSummary: ["Can read Drive files"],
      }),
      "needs_reconnect",
      Date.now() + 1,
    );

  await page.goto(`${h.url}/settings/apps`, { waitUntil: "networkidle0" });
  await waitText(page, /team@lumen\.io[\s\S]*Can read mail, can send mail[\s\S]*Disconnect/, "connected Gmail card with email, scopes and Disconnect");
  await waitText(page, /Google Drive[\s\S]*Needs reconnecting[\s\S]*Reconnect/, "Drive card showing Needs reconnecting and Reconnect");

  // Open Access modal on Gmail -> shows named Gmail actions
  const [accessBtn] = await page.$$("xpath/.//div[contains(@class,'appcard') and contains(., 'Gmail')]//button[normalize-space(.)='Access']");
  assert.ok(accessBtn, "Access button on Gmail card");
  await accessBtn.click();
  await waitText(page, /gmail_list_messages[\s\S]*gmail_send_message/, "Gmail named actions in Access modal");
  await page.keyboard.press("Escape");
  await waitFor(async () => !(await page.$(".modal")), "Access modal closed with Escape");

  // Click Connect on Outlook mail (Microsoft not configured) -> opens Set up Microsoft first modal
  const [outlookConnect] = await page.$$("xpath/.//div[contains(@class,'app-tile') and contains(., 'Outlook mail')]//button[contains(., 'Connect')]");
  assert.ok(outlookConnect, "Connect button on Outlook mail");
  await outlookConnect.click();
  await waitText(page, /Set up Microsoft first[\s\S]*Open Sign-in and app connections/, "needs setup explanation modal");
  const appsHtml = await page.content();
  assert.ok(!appsHtml.includes("ya29.e2e_secret_tok") && !appsHtml.includes("1//e2e_refresh_tok"), "no OAuth tokens in Apps DOM");
  assert.ok(!appsHtml.includes("—") && !appsHtml.includes("–"), "no em or en dashes on Apps screen");
  await page.keyboard.press("Escape");
});

test("Chat apps UI: Telegram bot, Link a chat modal with live confirmation, and Telegram guest badge in chat", async () => {
  const { createServer } = await import("node:http");
  const tgServer = createServer((req, res) => {
    let raw = "";
    req.on("data", (c) => (raw += c));
    req.on("end", () => {
      if (req.url?.endsWith("/getMe")) {
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { id: 4242, is_bot: true, username: "lumen_e2e_bot", first_name: "Lumen Bot" } }));
        return;
      }
      if (req.url?.endsWith("/getUpdates")) {
        const t = setTimeout(() => {
          if (!res.writableEnded) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: [] }));
        }, 40);
        res.on("close", () => clearTimeout(t));
        return;
      }
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { message_id: 1 } }));
    });
  });
  await new Promise<void>((r) => tgServer.listen(0, "127.0.0.1", r));
  const tgUrl = `http://127.0.0.1:${(tgServer.address() as any).port}`;

  try {
    const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
    const chat = (await api.post("/api/chats", { name: "Field Ops", agents: [pip.id] })).json.chat;
    const bot = (await api.post("/api/telegram/bots", { token: "555111222:AAE2EFakeBotToken_9999", apiBase: tgUrl })).json.bot;

    await page.goto(`${h.url}/settings/chat-apps`, { waitUntil: "networkidle0" });
    await waitText(page, /Chat apps[\s\S]*Lumen Bot[\s\S]*@lumen_e2e_bot/, "Chat apps screen with Telegram bot");
    await waitText(page, /Connected/, "Telegram bot connected status");

    // Verify Slack bridge modal uses the real Slack SVG logo instead of a letter tile.
    const [addSlackBtn] = await page.$$("xpath/.//button[contains(., 'Add to Slack')]");
    assert.ok(addSlackBtn, "Add to Slack button");
    await addSlackBtn.click();
    await page.waitForSelector('.modal .applogo.img img[src="/apps/slack.svg"][alt="Slack"]', { timeout: 3000 });
    await page.keyboard.press("Escape");

    const [linkBtn] = await page.$$("xpath/.//button[contains(., 'Link a chat')]");
    assert.ok(linkBtn, "Link a chat button");
    await linkBtn.click();
    await page.waitForSelector("#tg-link-chat");
    await page.select("#tg-link-chat", chat.id);
    const [createCodeBtn] = await page.$$("xpath/.//button[contains(., 'Create link code')]");
    await createCodeBtn.click();
    const cmdInput = await page.waitForSelector('input[aria-label="Telegram link command"]');
    const cmdVal = await page.evaluate((el) => (el as HTMLInputElement).value, cmdInput);
    assert.match(cmdVal, /^\/link [A-Z0-9]{8}$/);
    const code = cmdVal.split(" ")[1];

    // Simulate Telegram /link <code> arriving and check live Linked confirmation.
    const claimed = h.app.telegram.claimLinkCode(bot.id, code, "-8801", "Field Team TG", "group");
    assert.equal(claimed.linked, true);
    await waitText(page, /Linked to Field Team TG/, "live Linked confirmation in modal");
    await page.keyboard.press("Escape");

    // Verify Telegram guest mark renders in chat.
    h.app.svc.insertMessage({
      chatId: chat.id,
      authorType: "user",
      authorId: "telegram:77",
      kind: "text",
      body: "Checking in from Telegram",
      meta: { source: "telegram", displayName: "Nadia" },
    });
    await page.goto(`${h.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
    await waitText(page, /Nadia[\s\S]*Telegram[\s\S]*Checking in from Telegram/, "Telegram guest message and badge");
    assert.ok(!(await page.content()).includes("—"), "no em dashes on Telegram chat");
    assert.ok(!(await page.content()).includes("–"), "no en dashes on Telegram chat");
  } finally {
    h.app.telegram.stopAll();
    tgServer.closeAllConnections?.();
    await new Promise<void>((r) => tgServer.close(() => r()));
  }
});

test("Agent mailbox UI: guided setup wizard, connected card, incoming email card, reply approval preview and Email sent card", async () => {
  const sentEmails: any[] = [];
  h.app.mailboxes.clientFactory = {
    async resolveHost() {
      return ["93.184.216.34"];
    },
    createImap() {
      return {
        async connect() {},
        async mailboxOpen() {
          return { uidValidity: 7, uidNext: 1, exists: 0 };
        },
        async fetchSince() {
          return [];
        },
        async markSeen() {},
        supportsIdle() {
          return false;
        },
        async idle() {},
        async logout() {},
        close() {},
      };
    },
    createSmtp() {
      return {
        async verify() {},
        async sendMail(msg) {
          sentEmails.push(msg);
          return { messageId: msg.messageId };
        },
        close() {},
      };
    },
  };

  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const supportChat = (await api.post("/api/chats", { name: "Support Desk", agents: [pip.id] })).json.chat;

  // Open agent profile -> redesigned friendly not-connected panel -> launch guided setup wizard.
  await page.goto(`${h.url}/agents/${pip.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Give Pip an email address[\s\S]*Nothing is sent without your OK\.[\s\S]*Connect a mailbox/, "Mailbox empty state on agent profile");
  const [connectBtn] = await page.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
  await connectBtn.click();

  // Step 1: provider cards show real SVG logos for Gmail, Outlook, iCloud and Yahoo, neutral icons for Fastmail and Other
  await waitText(page, /Where is the mailbox\?[\s\S]*Gmail \/ Google Workspace[\s\S]*iCloud Mail[\s\S]*Yahoo Mail/, "Wizard step 1 providers");
  const step1Logos = await page.$$eval(".mb-prov-grid .mb-prov-tile.logo img", (els) =>
    els.map((el) => ({ src: el.getAttribute("src"), alt: el.getAttribute("alt") })),
  );
  assert.deepEqual(step1Logos, [
    { src: "/apps/gmail.svg", alt: "Gmail / Google Workspace" },
    { src: "/apps/outlook_mail.svg", alt: "Outlook / Microsoft 365" },
    { src: "/apps/icloud.svg", alt: "iCloud Mail" },
    { src: "/apps/yahoo_mail.svg", alt: "Yahoo Mail" },
  ]);
  const fastmailTile = await page.$('.mb-prov-grid .mb-prov-tile.tinted[aria-label="Fastmail"]');
  assert.ok(fastmailTile, "Fastmail uses a neutral tinted tile with accessible label");
  const [gmailCard] = await page.$$("xpath/.//button[contains(., 'Gmail / Google Workspace')]");
  await gmailCard.click();
  const [next1] = await page.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
  await next1.click();

  // Step 2: numbered visual guide with provider logo in title bar, real Gmail screenshots and provider links
  await waitText(page, /Get an app password from Google[\s\S]*Screenshot from November 2026\. The page may have changed\./, "Wizard step 2 Gmail guide");
  const titleBarLogo = await page.$('.mb-wiz-head .mb-prov-tile.logo img[src="/apps/gmail.svg"]');
  assert.ok(titleBarLogo, "Wizard title bar shows selected provider logo");
  const guideShots = await page.$$(".mb-guide-shot");
  assert.equal(guideShots.length, 3, "Gmail guide shows 3 real screenshots");
  assert.equal(await page.$(".mb-guide-caption"), null, "top Illustration line hidden when all steps are screenshots");
  const appPwHref = await page.$eval("a.mb-ext-link[href*='apppasswords']", (el) => el.getAttribute("href"));
  assert.equal(appPwHref, "https://myaccount.google.com/apppasswords");
  const [next2] = await page.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
  await next2.click();

  // Step 3: email + space-stripping app password, plus close/reopen keeps typed values except password
  await page.waitForSelector("#mb-addr");
  await page.type("#mb-addr", "support@lumen.test");
  await page.type("#mb-pass", "abcd efgh ijkl mnop");
  const strippedPw = await page.$eval("#mb-pass", (el) => (el as HTMLInputElement).value);
  assert.equal(strippedPw, "abcdefghijklmnop", "spaces stripped from app password");

  // Close with Escape and reopen: email and step stay, password is cleared
  await page.keyboard.press("Escape");
  await waitText(page, /Give Pip an email address/, "Wizard closed on Escape");
  const [reopenBtn] = await page.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
  await reopenBtn.click();
  await page.waitForSelector("#mb-addr");
  assert.equal(await page.$eval("#mb-addr", (el) => (el as HTMLInputElement).value), "support@lumen.test", "email preserved after reopen");
  assert.equal(await page.$eval("#mb-pass", (el) => (el as HTMLInputElement).value), "", "password cleared after reopen");
  await page.type("#mb-pass", "abcd efgh ijkl mnop");
  const [next3] = await page.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
  await next3.click();

  // Step 4: delivery chat + instruction presets
  await waitText(page, /Where should emails go\?/, "Wizard step 4 chat and instruction");
  await page.waitForSelector("#mb-chat");
  await page.select("#mb-chat", supportChat.id);
  const [presetBtn] = await page.$$("xpath/.//button[contains(., 'Draft a reply and ask me')]");
  await presetBtn.click();
  const [next4] = await page.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
  await next4.click();

  // Step 5: automatic connection test shows Receiving and Sending ticks -> Finish
  await waitText(page, /Test connection[\s\S]*Receiving[\s\S]*Ready to receive mail[\s\S]*Sending[\s\S]*Ready to send replies/, "Wizard step 5 test passed");
  const okTicks = await page.$$(".mb-test-ic.ok");
  assert.equal(okTicks.length, 2, "both Receiving and Sending show green ticks");
  const [finishBtn] = await page.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Finish']");
  await finishBtn.click();

  // Connected status card with provider logo, plain-English rules + Advanced disclosure
  await waitText(
    page,
    /support@lumen\.test[\s\S]*Emails arrive in Support Desk[\s\S]*Received today[\s\S]*Sent today[\s\S]*Rules[\s\S]*Ask me before replying[\s\S]*Allow new emails to anyone[\s\S]*Mark as read when delivered/,
    "connected mailbox status card on profile",
  );
  const connLogo = await page.$('.mb-connected-card .mb-prov-tile.logo img[src="/apps/gmail.svg"]');
  assert.ok(connLogo, "Connected mailbox card shows provider logo next to address");
  assert.ok(!(await page.content()).includes("—"), "no em dashes on mailbox profile");
  assert.ok(!(await page.content()).includes("–"), "no en dashes on mailbox profile");

  // Seed an incoming email card (truncated so Show full email appears), an email_reply approval, and approve it -> Email sent card.
  const mb = h.app.mailboxes.getRecordByAgent(pip.id)!;
  h.app.db
    .prepare(
      "INSERT INTO mail_messages(id, mailbox_id, direction, message_id_header, in_reply_to, references_header, thread_key, from_addr, from_name, to_addrs, subject, body_text, chat_message_id, uid, ts) VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)",
    )
    .run("em_e2e1", mb.id, "in", "<e2e-1@acme.test>", "", "", "<e2e-1@acme.test>", "alex@acme.test", "Alex Rivera", "support@lumen.test", "Need invoice copy", "Hi team, please resend invoice #42.\n\n-- \nAlex Rivera", "", 1, Date.now());
  h.app.svc.insertMessage({
    chatId: supportChat.id,
    authorType: "user",
    authorId: "email:alex@acme.test",
    kind: "email",
    body: "Need invoice copy",
    meta: {
      source: "email",
      displayName: "Alex Rivera",
      emailId: "em_e2e1",
      mailboxId: mb.id,
      from: "alex@acme.test",
      fromName: "Alex Rivera",
      subject: "Need invoice copy",
      preview: "Hi team, please resend invoice #42.",
      fullText: "Hi team, please resend invoice #42.\n\n-- \nAlex Rivera\nFull signature details here.",
      truncated: true,
      receivedAt: Date.now(),
    },
  });

  await api.post(`/api/chats/${supportChat.id}/messages`, {
    body: '!tool email_reply {"emailId":"em_e2e1","body":"Hi Alex, invoice #42 is attached below."}',
  });

  await page.goto(`${h.url}/chats/${supportChat.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Need invoice copy[\s\S]*Alex Rivera[\s\S]*Show full email/, "incoming email card");
  const [expandBtn] = await page.$$("xpath/.//button[contains(., 'Show full email')]");
  await expandBtn.click();
  await waitText(page, /Full signature details here/, "expanded full email text");

  // Approval card shows To, Subject and full body -> approve once -> Email sent card appears!
  await waitText(page, /To:\s*alex@acme\.test[\s\S]*Re: Need invoice copy[\s\S]*Hi Alex, invoice #42 is attached below\./, "email_reply approval preview");
  const [approveBtn] = await page.$$("xpath/.//button[contains(., 'Approve once')]");
  await approveBtn.click();
  await waitText(page, /Email sent[\s\S]*Re: Need invoice copy/, "Email sent card in chat");
  assert.equal(sentEmails.length, 1);
  assert.ok(!(await page.content()).includes("—"), "no em dashes on email chat");
  assert.ok(!(await page.content()).includes("–"), "no en dashes on email chat");
});

test("Agent mailbox guide screenshots: real Gmail/Yahoo/iCloud screenshots, lightbox, Outlook OAuth illustrations, Fastmail rule and guarded seam", async () => {
  const { createServer } = await import("node:http");
  // Tiny valid 1x1 blue PNG served locally for testing the guarded test seam on Other, Outlook and Fastmail.
  const tinyPng = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mNkWPjfDwAEfQHzbpFsPDAAAAAElFTkSuQmCC",
    "base64",
  );
  const imgServer = createServer((req, res) => {
    if (req.url === "/other-1.png") {
      res.writeHead(200, { "content-type": "image/png", "cache-control": "no-store" }).end(tinyPng);
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => imgServer.listen(0, "127.0.0.1", r));
  const imgPort = (imgServer.address() as any).port;
  const shotUrl1 = `http://127.0.0.1:${imgPort}/other-1.png`;

  const sage = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "sage");
  const p = await browser.newPage();
  try {
    await p.setViewport({ width: 1280, height: 860 });
    await p.setCookie({ name: "cc_session", value: api.cookie.split("=")[1], url: h.url });

    // 1. Without the test query flag, window.__ccMailGuideShots is ignored; real built-in Gmail/Yahoo/iCloud shots work.
    await p.evaluateOnNewDocument(
      (u1: string) => {
        (window as any).__ccMailGuideShots = {
          "other-1": {
            src: u1,
            width: 1600,
            height: 1000,
            alt: "Mail provider IMAP settings",
            marker: { x: 64, y: 48 },
            capturedOn: "2026-12-01",
          },
          "outlook-1": {
            src: u1,
            width: 1600,
            height: 1000,
            alt: "Outlook should never show a screenshot",
            marker: { x: 50, y: 50 },
            capturedOn: "2026-12-01",
          },
          "fastmail-1": {
            src: u1,
            width: 1600,
            height: 1000,
            alt: "Fastmail should never show a screenshot",
            marker: { x: 50, y: 50 },
            capturedOn: "2026-12-01",
          },
        };
      },
      shotUrl1,
    );
    await p.goto(`${h.url}/agents/${sage.id}`, { waitUntil: "networkidle0" });
    await waitText(p, /Give Sage an email address/, "Sage empty mailbox panel");
    const [openBtn1] = await p.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
    await openBtn1.click();
    await p.waitForSelector(".mb-wizard");

    // Check Other without ?mailGuideTest=1 ignores window.__ccMailGuideShots and shows 3 illustrations.
    const [otherBtn1] = await p.$$("xpath/.//button[contains(., 'Other')]");
    await otherBtn1.click();
    const [nextA] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
    await nextA.click();
    await p.waitForSelector(".mb-guide-svg");
    assert.equal((await p.$$(".mb-guide-shot")).length, 0, "test seam ignored without ?mailGuideTest=1");
    assert.equal((await p.$$(".mb-guide-svg")).length, 3, "Other keeps 3 illustrations");

    // Check built-in Yahoo real screenshots + caption.
    const [backA] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Back']");
    await backA.click();
    await p.waitForSelector(".mb-prov-grid");
    const [yahooBtn] = await p.$$("xpath/.//button[contains(., 'Yahoo Mail')]");
    await yahooBtn.click();
    const [nextY] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
    await nextY.click();
    await waitText(p, /Screenshot from October 2025\. The page may have changed\./, "Yahoo screenshot caption");
    assert.equal((await p.$$(".mb-guide-shot")).length, 3, "Yahoo renders 3 real screenshots");
    assert.equal(await p.$(".mb-guide-caption"), null, "top Illustration line hidden for Yahoo");

    // Check built-in iCloud real screenshots + marker on step 2 + caption.
    const [backY] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Back']");
    await backY.click();
    await p.waitForSelector(".mb-prov-grid");
    const [icloudBtn] = await p.$$("xpath/.//button[contains(., 'iCloud Mail')]");
    await icloudBtn.click();
    const [nextI] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
    await nextI.click();
    await waitText(p, /Screenshot from June 2024\. The page may have changed\./, "iCloud screenshot caption");
    assert.equal((await p.$$(".mb-guide-shot")).length, 3, "iCloud renders 3 real screenshots");
    const icloudMarker = await p.$eval(".mb-guide-marker", (el) => el.textContent?.trim());
    assert.equal(icloudMarker, "2", "iCloud step 2 shows numbered marker");

    // 2. With ?mailGuideTest=1 on loopback, injected other-1 renders real screenshot + marker + fallback illustrations and opens Lightbox.
    await p.goto(`${h.url}/agents/${sage.id}?mailGuideTest=1`, { waitUntil: "networkidle0" });
    await waitText(p, /Give Sage an email address/, "Sage empty mailbox panel (test seam)");
    const [openBtn2] = await p.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
    await openBtn2.click();
    await p.waitForSelector(".mb-wizard");
    const [otherBtn2] = await p.$$("xpath/.//button[contains(., 'Other')]");
    await otherBtn2.click();
    const [nextB] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
    await nextB.click();

    await p.waitForSelector(".mb-guide-shot-img");
    await waitText(p, /Screenshot taken on 1 Dec 2026\. The page may have changed\./, "injected screenshot caption");
    await waitText(p, /Illustration\. The real page may look a little different\./, "top illustration note shown when steps 2-3 are illustrations");
    assert.equal((await p.$$(".mb-guide-shot")).length, 1, "one real screenshot rendered");
    assert.equal((await p.$$(".mb-guide-svg")).length, 2, "two fallback illustrations rendered");

    await waitFor(
      () =>
        p.$eval(".mb-guide-shot-img", (el) => {
          const img = el as HTMLImageElement;
          return img.complete && img.naturalWidth > 0;
        }),
      "PNG loaded cleanly",
      5000,
    );
    const imgInfo = await p.$eval(".mb-guide-shot-img", (el) => {
      const img = el as HTMLImageElement;
      return { src: img.getAttribute("src"), loading: img.getAttribute("loading"), alt: img.getAttribute("alt"), ok: img.complete && img.naturalWidth > 0 };
    });
    assert.equal(imgInfo.src, shotUrl1);
    assert.equal(imgInfo.loading, "lazy");
    assert.equal(imgInfo.alt, "Mail provider IMAP settings");
    assert.equal(imgInfo.ok, true, "PNG loaded cleanly");

    const markerInfo = await p.$eval(".mb-guide-marker", (el) => {
      const s = (el as HTMLElement).style;
      return { text: el.textContent?.trim(), left: s.left, top: s.top };
    });
    assert.deepEqual(markerInfo, { text: "1", left: "64%", top: "48%" });

    // Click screenshot -> Lightbox opens; Escape closes ONLY Lightbox (wizard remains open).
    await p.click(".mb-guide-shot");
    await p.waitForSelector(".lightbox .lightbox-img");
    const lbSrc = await p.$eval(".lightbox .lightbox-img", (el) => el.getAttribute("src"));
    assert.equal(lbSrc, shotUrl1);
    await p.keyboard.press("Escape");
    await waitFor(async () => (await p.$(".lightbox")) === null, "lightbox closed on Escape");
    assert.ok(await p.$(".mb-wizard"), "wizard stays open after closing lightbox with Escape");

    // 3. Outlook ignores outlook-1 even when injected and shows its 2 OAuth illustrations when unconfigured.
    const [backO] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Back']");
    await backO.click();
    await p.waitForSelector(".mb-prov-grid");
    const [outlookBtn] = await p.$$("xpath/.//button[contains(., 'Outlook / Microsoft 365')]");
    await outlookBtn.click();
    const [nextO] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
    await nextO.click();
    await waitText(p, /An admin adds a Microsoft app once[\s\S]*Sign in with Microsoft and approve access to mail/, "Outlook 2-step OAuth guide");
    assert.equal((await p.$$(".mb-guide-shot")).length, 0, "Outlook never renders screenshots");
    assert.equal((await p.$$(".mb-guide-svg")).length, 2, "Outlook renders 2 neutral OAuth illustrations");

    // 4. Fastmail ignores fastmail-1 even when injected and keeps illustrations.
    const [backBtn] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Back']");
    await backBtn.click();
    await p.waitForSelector(".mb-prov-grid");
    const [fastmailBtn] = await p.$$("xpath/.//button[contains(., 'Fastmail')]");
    await fastmailBtn.click();
    const [nextC] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
    await nextC.click();
    await waitText(p, /Get an app password from Fastmail[\s\S]*Illustration\. The real page may look a little different\./, "Fastmail guide");
    assert.equal((await p.$$(".mb-guide-shot")).length, 0, "Fastmail never renders screenshots");
    assert.equal((await p.$$(".mb-guide-svg")).length, 3, "Fastmail always renders all 3 illustrations");
  } finally {
    await p.close();
    imgServer.closeAllConnections?.();
    await new Promise<void>((r) => imgServer.close(() => r()));
  }
});

test("Outlook mailbox OAuth UI: Settings permissions, wizard Sign in with Microsoft flow, connected Microsoft card and reauth state", async () => {
  const { createSign, generateKeyPairSync } = await import("node:crypto");
  const { publicKey, privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
  const kid = "e2e-ms-mb-kid";
  const pubJwk = { ...(publicKey.export({ format: "jwk" }) as Record<string, unknown>), kid, use: "sig", alg: "RS256" };
  const signJwt = (payload: Record<string, unknown>) => {
    const hPart = Buffer.from(JSON.stringify({ alg: "RS256", typ: "JWT", kid })).toString("base64url");
    const pPart = Buffer.from(JSON.stringify(payload)).toString("base64url");
    const signer = createSign("RSA-SHA256");
    signer.update(`${hPart}.${pPart}`);
    return `${hPart}.${pPart}.${signer.sign(privateKey).toString("base64url")}`;
  };

  const MS_ACCESS = "EwAoA8l6_e2e_outlook_access_tok_9876";
  const MS_REFRESH = "M.R3_BL2_e2e_outlook_refresh_tok_9876";
  const MS_CONSUMERS_TID = "9188040d-6c67-4c5b-b112-36a304b66dad";
  let lastNonce = "";
  const prevFetch = h.app.oauthFetch;
  const prevFactory = h.app.mailboxes.clientFactory;

  h.app.mailboxes.clientFactory = {
    async resolveHost() {
      return ["52.96.10.10"];
    },
    createImap() {
      return {
        async connect() {},
        async mailboxOpen() {
          return { uidValidity: 10, uidNext: 2, exists: 0 };
        },
        async fetchSince() {
          return [];
        },
        async markSeen() {},
        supportsIdle() {
          return false;
        },
        async idle() {},
        async logout() {},
        close() {},
      };
    },
    createSmtp() {
      return {
        async verify() {},
        async sendMail(msg) {
          return { messageId: msg.messageId };
        },
        close() {},
      };
    },
  };
  h.app.oauthFetch = (async (url: any) => {
    const u = String(url);
    if (u.includes("/discovery/v2.0/keys")) {
      return new Response(JSON.stringify({ keys: [pubJwk] }), { status: 200 });
    }
    if (u.includes("/oauth2/v2.0/token")) {
      return new Response(
        JSON.stringify({
          access_token: MS_ACCESS,
          refresh_token: MS_REFRESH,
          expires_in: 3600,
          scope: "offline_access https://outlook.office.com/IMAP.AccessAsUser.All https://outlook.office.com/SMTP.Send",
          id_token: signJwt({
            iss: `https://login.microsoftonline.com/${MS_CONSUMERS_TID}/v2.0`,
            aud: "e2e-ms-client-id",
            tid: MS_CONSUMERS_TID,
            sub: "ms-e2e-sage",
            email: "sage.mail@outlook.com",
            nonce: lastNonce,
            exp: Math.floor(Date.now() / 1000) + 600,
          }),
        }),
        { status: 200 },
      );
    }
    return new Response("not found", { status: 404 });
  }) as typeof fetch;

  const existingAgents = (await api.get("/api/agents")).json.agents as any[];
  const sage =
    existingAgents.find((a) => a.handle === "sage") ??
    (await api.post("/api/agents", { name: "Sage", handle: "sage", engine: "mock", sandbox: "local", roleTitle: "Helper" })).json.agent;
  const outlookChat = (await api.post("/api/chats", { name: "Outlook Triage", agents: [sage.id] })).json.chat;
  const p = await browser.newPage();
  try {
    await p.setViewport({ width: 1280, height: 860 });
    await p.setCookie({ name: "cc_session", value: api.cookie.split("=")[1], url: h.url });

    // 1. Settings -> Sign-in and app connections lists the two Outlook mailbox permissions.
    await p.goto(`${h.url}/settings/oauth`, { waitUntil: "networkidle0" });
    await waitText(p, /Outlook mailbox permissions/, "Outlook mailbox permissions section in Settings");
    const permVals = await p.$$eval('input[aria-label^="Microsoft mailbox permission"]', (els) => els.map((e) => (e as HTMLInputElement).value));
    assert.deepEqual(permVals, [
      "https://outlook.office.com/IMAP.AccessAsUser.All",
      "https://outlook.office.com/SMTP.Send",
    ]);

    // 2. Configure Microsoft OAuth provider so Outlook wizard shows the single "Sign in with Microsoft" button.
    const savedProv = await api.put("/api/oauth/providers/microsoft", {
      clientId: "e2e-ms-client-id",
      clientSecret: "e2e-ms-client-secret-1234",
      tenant: "common",
      enabledLogin: false,
    });
    assert.equal(savedProv.status, 200);

    await p.setRequestInterception(true);
    p.on("request", (req) => {
      const u = req.url();
      if (u.startsWith("https://login.microsoftonline.com/")) {
        const parsed = new URL(u);
        const state = parsed.searchParams.get("state") ?? "";
        lastNonce = parsed.searchParams.get("nonce") ?? "";
        const redir = parsed.searchParams.get("redirect_uri") ?? `${h.url}/api/oauth/microsoft/callback`;
        void req.respond({
          status: 302,
          headers: { location: `${redir}?code=e2e_ms_auth_code&state=${encodeURIComponent(state)}` },
        });
        return;
      }
      void req.continue();
    });

    await p.goto(`${h.url}/agents/${sage.id}`, { waitUntil: "networkidle0" });
    await waitText(p, /Give Sage an email address/, "Sage empty mailbox panel");
    const [openBtn] = await p.$$("xpath/.//button[contains(., 'Connect a mailbox')]");
    await openBtn.click();
    await p.waitForSelector(".mb-wizard");

    const [outlookBtn] = await p.$$("xpath/.//button[contains(., 'Outlook / Microsoft 365')]");
    await outlookBtn.click();
    const [nextBtn] = await p.$$("xpath/.//div[contains(@class,'mb-wiz-foot')]//button[normalize-space(.)='Next']");
    await nextBtn.click();

    // Wizard shows "Sign in with Microsoft" and hides the admin setup step when configured.
    await waitText(p, /Sign in with Microsoft/, "Outlook step shows Sign in with Microsoft");
    const wizText = await p.$eval(".mb-wizard", (el) => el.textContent ?? "");
    assert.ok(!wizText.includes("An admin adds a Microsoft app once"), "admin setup step hidden when provider is configured");
    assert.ok(wizText.includes("Some companies block mail access for other apps"), "honest work account note shown");

    await p.select("#mb-chat", outlookChat.id);
    const [signInBtn] = await p.$$("xpath/.//div[contains(@class,'mb-wizard')]//button[contains(., 'Sign in with Microsoft')]");
    assert.ok(signInBtn, "Sign in with Microsoft button in wizard");
    await Promise.all([p.waitForNavigation({ waitUntil: "networkidle0" }), signInBtn.click()]);

    // 3. Connected card shows Microsoft logo, signed-in address, "Signed in with Microsoft", and zero leaked tokens or em/en dashes.
    await waitText(
      p,
      /sage\.mail@outlook\.com[\s\S]*Connected[\s\S]*Signed in with Microsoft/,
      "connected Outlook card shows address, Connected and Signed in with Microsoft",
    );
    const msLogo = await p.$('.mb-connected-card [role="img"][aria-label="Microsoft"] svg');
    assert.ok(msLogo, "connected card shows Microsoft logo");
    const html = await p.content();
    assert.ok(!html.includes(MS_ACCESS) && !html.includes(MS_REFRESH), "no OAuth tokens in DOM");
    assert.ok(!html.includes("—") && !html.includes("–"), "no em or en dashes on Outlook mailbox card");

    // 4. Reauth state shows "Needs attention: sign in again" and "Sign in again" button.
    const mbRec = h.app.mailboxes.getRecordByAgent(sage.id)!;
    h.app.mailboxes.markOAuthReauthRequired(mbRec.id);
    await waitText(p, /Needs attention: sign in again[\s\S]*Sign in again/, "reauth state shown on connected card");
  } finally {
    await p.close();
    h.app.oauthFetch = prevFetch;
    h.app.mailboxes.clientFactory = prevFactory;
    await api.del(`/api/agents/${sage.id}/mailbox`).catch(() => {});
    await api.del("/api/oauth/providers/microsoft").catch(() => {});
  }
});

test("Agent browser: settings, website logins with 2FA, live Browser tab, take control and chat chip", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const dm = (await api.get("/api/chats")).json.chats.find((c: any) => c.kind === "dm" && c.members.some((m: any) => m.id === pip.id));

  // 1. Settings -> Server shows Agent browser row and saves limits
  await page.goto(`${h.url}/settings/server`, { waitUntil: "networkidle0" });
  await waitText(page, /Agent browser/, "Agent browser settings row");
  const maxInput = await page.waitForSelector('input[aria-label="Maximum browsers at once"]');
  await maxInput!.click();
  await page.keyboard.press("Backspace");
  await page.keyboard.press("Backspace");
  await maxInput!.type("3");
  const [saveBtn] = await page.$$("xpath/.//button[normalize-space(.)='Save' and not(@disabled)]");
  assert.ok(saveBtn, "Save button enabled");
  await saveBtn.click();
  await waitFor(async () => (await api.get("/api/settings")).json.browserMax === 3, "browserMax saved");

  // 2. Settings -> Website logins: add a login with 2FA assigned to Pip
  await page.goto(`${h.url}/settings/logins`, { waitUntil: "networkidle0" });
  await waitText(page, /Website logins/, "Website logins screen");
  const [addBtn] = await page.$$("xpath/.//button[contains(., 'Add login')]");
  assert.ok(addBtn, "Add login button");
  await addBtn.click();
  await page.waitForSelector("#lgn-name");
  await page.type("#lgn-name", "Stripe dashboard");
  await page.type("#lgn-host", "dashboard.stripe.com");
  await page.type("#lgn-user", "ops@lumen.test");
  await page.type("#lgn-pass", "secret-stripe-pw");
  await page.type("#lgn-totp", "JBSWY3DPEHPK3PXP");
  const [pipChip] = await page.$$("xpath/.//div[contains(@class,'modal')]//button[contains(@class,'chip') and contains(., 'Pip')]");
  assert.ok(pipChip, "Pip chip in login modal");
  await pipChip.click();
  const [submitLogin] = await page.$$("xpath/.//div[contains(@class,'modal')]//button[contains(., 'Add login')]");
  await submitLogin.click();
  await waitText(page, /Stripe dashboard[\s\S]*dashboard\.stripe\.com[\s\S]*2FA/, "saved login with 2FA listed");

  // 3. Agent profile -> Browser tab: empty state, Start, live view, Take control, Give back, shared login listed
  await page.goto(`${h.url}/agents/${pip.id}/browser`, { waitUntil: "networkidle0" });
  await waitText(page, /Start the browser/, "empty browser state");
  await waitText(page, /Stripe dashboard/, "shared login listed on agent browser tab");
  const [startBtn] = await page.$$("xpath/.//button[contains(., 'Start')]");
  await startBtn.click();
  await waitText(page, /Take control/, "browser running");
  await h.app.browser.open(pip.id, dm.id, "https://dashboard.stripe.com/");
  await waitText(page, /https:\/\/dashboard\.stripe\.com\//, "URL shown in address bar");

  const [takeBtn] = await page.$$("xpath/.//button[contains(., 'Take control')]");
  await takeBtn.click();
  await waitText(page, /You are in control/, "in control state");
  const [giveBackBtn] = await page.$$("xpath/.//button[contains(., 'Give back')]");
  await giveBackBtn.click();
  await waitText(page, /Take control/, "back to viewer state");

  // 4. Chat shows Browser chip and browser_help card
  h.app.svc.insertMessage({
    chatId: dm.id,
    authorType: "agent",
    authorId: pip.id,
    kind: "browser_help",
    body: "Sign in to Stripe",
    meta: { agentId: pip.id, agentName: pip.name, reason: "Sign in to Stripe", resolved: false },
  });
  await page.goto(`${h.url}/chats/${dm.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Pip needs you in the browser[\s\S]*Sign in to Stripe[\s\S]*Open browser/, "browser_help card in chat");
  const chip = await page.$("button.browser-chip");
  assert.ok(chip, "Browser chip visible in chat while browser is active");

  // No em dashes or en dashes anywhere on the new screens
  const html = await page.content();
  assert.ok(!html.includes("—"), "no em dashes in browser UI");
  assert.ok(!html.includes("–"), "no en dashes in browser UI");

  await h.app.browser.stop(pip.id);
});

test("In-chat browser panel: live thumbnail, Open, split panel, URL reload, take control, browser_help focus, PiP, auto-open, phone sheet", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const dm = (await api.get("/api/chats")).json.chats.find((c: any) => c.kind === "dm" && c.members.some((m: any) => m.id === pip.id));

  fakeBrowser.setPage("https://dashboard.stripe.com/payouts", {
    url: "https://dashboard.stripe.com/payouts",
    title: "Payouts · Stripe",
    text: "Payouts dashboard",
    elements: [
      { ref: "e1", kind: "button", label: "Payouts", rect: { x: 40, y: 120, width: 140, height: 34 } },
      { ref: "e2", kind: "input", label: "Search", value: "", rect: { x: 300, y: 80, width: 240, height: 36 } },
    ],
  });

  // 1. Settings -> Server shows per-device auto-open toggle (ON by default on desktop); turn OFF to test thumbnail first
  await page.goto(`${h.url}/settings/server`, { waitUntil: "networkidle0" });
  const autoToggle = await page.waitForSelector('button[aria-label="Open the browser panel automatically when an agent starts browsing"]');
  assert.equal(await page.evaluate((el) => el.getAttribute("aria-pressed"), autoToggle), "true", "auto-open defaults ON on desktop");
  await autoToggle!.click();
  await waitFor(
    async () => (await page.evaluate((el) => el.getAttribute("aria-pressed"), autoToggle)) === "false",
    "auto-open toggled off",
  );

  // 2. Open chat -> agent browses -> pinned thumbnail card appears at top of thread + chat list mark + header "browsing"
  await page.goto(`${h.url}/chats/${dm.id}`, { waitUntil: "networkidle0" });
  await h.app.browser.open(pip.id, dm.id, "https://dashboard.stripe.com/payouts");
  await h.app.browser.read(pip.id, dm.id, "outline");
  await h.app.browser.click(pip.id, dm.id, "e1");
  // Keep browser in active browsing state to verify live marks and thumbnail
  const slot = (h.app.browser as any).slots.get(pip.id);
  slot.status.state = "browsing";
  (h.app.browser as any).emitStatus(slot);

  await page.waitForSelector(".browser-thumb-card", { timeout: 5000 });
  const thumbInThread = await page.evaluate(() => !!document.querySelector(".thread .browser-thumb-card"));
  assert.equal(thumbInThread, false, "thumbnail card is pinned above thread, not inside scrolling messages");
  await waitText(page, /Clicking Payouts/, "plain-English current action in thumbnail");
  assert.ok(await page.$(".chat-browser-mark"), "chat list shows browser mark while browsing");
  assert.ok(await page.$(".now-pill.is-browsing"), "chat header status chip shows browsing");

  // Dismiss thumbnail -> collapses to slim bar with pulsing dot
  const dismissBtn = await page.waitForSelector('button[aria-label="Minimize browser preview"]');
  await dismissBtn!.click();
  await page.waitForSelector(".browser-thumb-bar", { timeout: 3000 });

  // 3. Click Open -> opens panel beside the chat in the same screen with ?browser=<agentId>
  const openBtn = await page.waitForSelector(".browser-thumb-bar button.btn.primary");
  await openBtn!.click();
  await page.waitForSelector(".browser-panel-col .browser-shell.in-chat", { timeout: 5000 });
  assert.ok(page.url().includes(`/chats/${dm.id}?browser=${pip.id}`), "URL carries open browser panel");
  await waitText(page, /Clicking Payouts/, "activity strip shows recent actions");

  // Reload keeps panel open (use domcontentloaded because 15fps live stream keeps connections active)
  await page.reload({ waitUntil: "domcontentloaded" });
  await page.waitForSelector(".browser-panel-col .browser-shell.in-chat", { timeout: 5000 });
  assert.ok(page.url().includes(`?browser=${pip.id}`), "reload preserves open browser panel");

  // Take control -> Give back inside the chat panel
  const [takeBtn] = await page.$$("xpath/.//div[contains(@class,'browser-panel-col')]//button[contains(., 'Take control')]");
  assert.ok(takeBtn, "Take control button in chat panel");
  await takeBtn.click();
  await waitText(page, /You are in control/, "in control inside chat panel");
  const [giveBackBtn] = await page.$$("xpath/.//div[contains(@class,'browser-panel-col')]//button[contains(., 'Give back')]");
  await giveBackBtn.click();
  await waitText(page, /Take control/, "control given back");

  // Pop out to picture-in-picture mini view -> Expand back to panel
  const pipBtn = await page.waitForSelector('button[aria-label="Pop out mini view"]');
  await pipBtn!.click();
  await page.waitForSelector(".browser-pip", { timeout: 4000 });
  assert.equal(await page.$(".browser-panel-col"), null, "docked panel closed after pop-out");
  const expandPip = await page.waitForSelector('button[aria-label="Open full browser panel"]');
  await expandPip!.click();
  await page.waitForSelector(".browser-panel-col .browser-shell.in-chat", { timeout: 4000 });

  // Close panel
  const closeBtn = await page.waitForSelector('button[aria-label="Close browser"]');
  await closeBtn!.click();
  await waitFor(async () => !(await page.$(".browser-panel-col")), "panel closed");
  assert.ok(!page.url().includes("browser="), "URL cleared on close");

  // 4. browser_help card button opens panel in place and focuses Take control
  const helpBtn = await page.waitForSelector(".browser-help-card button");
  await helpBtn!.click();
  await page.waitForSelector(".browser-panel-col .browser-shell.in-chat", { timeout: 5000 });
  await waitFor(
    async () =>
      page.evaluate(() => {
        const ae = document.activeElement;
        return !!ae && ae.tagName === "BUTTON" && /Take control/i.test(ae.textContent || "");
      }),
    "Take control button receives focus from browser_help card",
    3000,
  );

  // 5. Turn auto-open back ON -> starting a browser action opens the panel automatically
  await page.goto(`${h.url}/settings/server`, { waitUntil: "networkidle0" });
  const autoToggle2 = await page.waitForSelector('button[aria-label="Open the browser panel automatically when an agent starts browsing"]');
  await autoToggle2!.click();
  await page.goto(`${h.url}/chats/${dm.id}`, { waitUntil: "networkidle0" });
  assert.equal(await page.$(".browser-panel-col"), null, "panel closed before browsing starts");
  await h.app.browser.open(pip.id, dm.id, "https://dashboard.stripe.com/payouts");
  await page.waitForSelector(".browser-panel-col .browser-shell.in-chat", { timeout: 5000 });
  assert.ok(page.url().includes(`?browser=${pip.id}`), "auto-open updated URL");

  // 6. Phone layout: opens top ~60% sheet with composer visible underneath, grabber expands to full screen
  const phonePage = await browser.newPage();
  try {
    await phonePage.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await phonePage.goto(`${h.url}/chats/${dm.id}?browser=${pip.id}`, { waitUntil: "domcontentloaded" });
    await phonePage.waitForSelector(".browser-panel-col.sheet", { timeout: 5000 });
    const composerVisible = await phonePage.evaluate(() => {
      const c = document.querySelector(".composer");
      if (!c) return false;
      const r = c.getBoundingClientRect();
      return r.height > 0 && r.bottom <= window.innerHeight + 2;
    });
    assert.equal(composerVisible, true, "composer visible underneath phone browser sheet");
    const grabber = await phonePage.waitForSelector(".browser-sheet-grabber");
    await grabber!.click();
    await phonePage.waitForSelector(".browser-panel-col.sheet.expanded", { timeout: 3000 });
  } finally {
    await phonePage.close();
  }

  // No em dashes or en dashes anywhere
  const html = await page.content();
  assert.ok(!html.includes("—"), "no em dashes in in-chat browser UI");
  assert.ok(!html.includes("–"), "no en dashes in in-chat browser UI");

  await h.app.browser.stop(pip.id);
});

test("cross-branch: voice mode, call bar, floating pill, waveform and 390px header coexist cleanly with in-chat browser", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const dm = (await api.get("/api/chats")).json.chats.find((c: any) => c.kind === "dm" && c.members.some((m: any) => m.id === pip.id));
  assert.ok(dm, "Pip DM exists");

  // Seed a short user message + short agent reply to stress floating pill clamping in a narrow 380px split
  const { id } = await import("../server/src/crypto.ts");
  const ownerId = (h.app.db.prepare("SELECT id FROM users LIMIT 1").get() as { id: string }).id;
  h.app.db
    .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
    .run(id("m_"), dm.id, "user", ownerId, "text", "Hi", "{}", Date.now() + 20);
  h.app.db
    .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
    .run(id("m_"), dm.id, "agent", pip.id, "text", "On it.", "{}", Date.now() + 30);

  // Put Pip's browser in active browsing state
  await h.app.browser.open(pip.id, dm.id, "https://dashboard.stripe.com/payouts");
  await h.app.browser.read(pip.id, dm.id, "outline");
  await h.app.browser.click(pip.id, dm.id, "e1");
  const slot = (h.app.browser as any).slots.get(pip.id);
  slot.status.state = "browsing";
  (h.app.browser as any).emitStatus(slot);

  const installVoiceStubs = () => {
    class FakeRecognition {
      lang = "";
      continuous = false;
      interimResults = false;
      onstart: any = null;
      onend: any = null;
      onerror: any = null;
      onresult: any = null;
      start() {
        this.onstart?.();
      }
      stop() {
        this.onend?.();
      }
      abort() {}
    }
    class FakeUtterance {
      text: string;
      lang = "";
      rate = 1;
      voice: any = null;
      onstart: any = null;
      onend: any = null;
      onerror: any = null;
      constructor(t: string) {
        this.text = t;
      }
    }
    (window as any).SpeechRecognition = FakeRecognition;
    (window as any).webkitSpeechRecognition = FakeRecognition;
    (window as any).SpeechSynthesisUtterance = FakeUtterance;
    Object.defineProperty(window, "speechSynthesis", {
      configurable: true,
      value: {
        speaking: false,
        pending: false,
        speak() {},
        cancel() {},
        getVoices: () => [{ voiceURI: "v-en", name: "Samantha", lang: "en-US", default: true }],
        addEventListener() {},
        removeEventListener() {},
      },
    });
  };

  const p = await browser.newPage();
  let phonePage: Page | null = null;
  try {
    await p.setViewport({ width: 1280, height: 900 });
    await p.setCookie({ name: "cc_session", value: api.cookie.split("=")[1], url: h.url });
    await p.evaluateOnNewDocument(installVoiceStubs);

    // Force narrow desktop split (~380px convo column) and auto-open OFF so thumbnail test works cleanly too
    await p.goto(h.url, { waitUntil: "domcontentloaded" });
    await p.evaluate((uid: string) => {
      localStorage.setItem(`cc:browser:prefs:${uid}`, JSON.stringify({ autoOpen: false, panelFraction: 0.62 }));
    }, ownerId);

    // 1. Open narrow split view (?browser=<pip.id>)
    await p.goto(`${h.url}/chats/${dm.id}?browser=${pip.id}`, { waitUntil: "domcontentloaded" });
    await p.waitForSelector(".chat-split.with-browser .browser-panel-col", { timeout: 5000 });
    await p.waitForSelector(".m.me .bub", { timeout: 5000 });

    // Check narrow split header: single row, no clip into browser panel
    const splitHeader = await p.evaluate(() => {
      const convo = document.querySelector(".convo")!.getBoundingClientRect();
      const head = document.querySelector(".convo-head")!.getBoundingClientRect();
      const btns = [...document.querySelectorAll(".convo-head .right button")].map((b) => b.getBoundingClientRect());
      const title = document.querySelector(".convo-head h3")!.getBoundingClientRect();
      return {
        convoWidth: Math.round(convo.width),
        headRight: Math.round(head.right),
        titleWidth: Math.round(title.width),
        btns: btns.map((r) => ({ top: Math.round(r.top), right: Math.round(r.right), bottom: Math.round(r.bottom) })),
      };
    });
    assert.ok(splitHeader.convoWidth >= 378 && splitHeader.convoWidth <= 430, `narrow split convo width ~380px (${splitHeader.convoWidth})`);
    assert.ok(splitHeader.titleWidth >= 60, `narrow split title stays readable (${splitHeader.titleWidth}px)`);
    assert.ok(splitHeader.btns.every((b) => b.right <= splitHeader.headRight + 1), `narrow split header buttons stay inside header (${JSON.stringify(splitHeader)})`);

    // Hover the short user bubble and short agent bubble -> floating pill must stay strictly inside .thread and never overlap .browser-panel-col
    for (const sel of [".m.me .bub", ".m:not(.me) .bub"]) {
      const els = await p.$$(sel);
      const target = els.at(-1)!;
      await target.hover();
      await waitFor(
        async () =>
          p.evaluate((s) => {
            const list = [...document.querySelectorAll(s)];
            const m = list.at(-1)?.closest(".m");
            const pill = m?.querySelector(".msg-actions") as HTMLElement | null;
            return !!pill && parseFloat(getComputedStyle(pill).opacity) > 0.5;
          }, sel),
        `floating pill visible for ${sel}`,
      );
      const pillBox = await p.evaluate((s) => {
        const list = [...document.querySelectorAll(s)];
        const m = list.at(-1)!.closest(".m")!;
        const pill = m.querySelector(".msg-actions")!.getBoundingClientRect();
        const thread = document.querySelector(".thread")!.getBoundingClientRect();
        const panel = document.querySelector(".browser-panel-col")!.getBoundingClientRect();
        return {
          pillLeft: Math.round(pill.left),
          pillRight: Math.round(pill.right),
          threadLeft: Math.round(thread.left),
          threadRight: Math.round(thread.right),
          panelLeft: Math.round(panel.left),
        };
      }, sel);
      assert.ok(pillBox.pillLeft >= pillBox.threadLeft - 1, `${sel} pill stays inside left of thread (${JSON.stringify(pillBox)})`);
      assert.ok(pillBox.pillRight <= pillBox.threadRight + 1, `${sel} pill stays inside right of thread (${JSON.stringify(pillBox)})`);
      assert.ok(pillBox.pillRight <= pillBox.panelLeft + 1, `${sel} pill never goes under browser panel (${JSON.stringify(pillBox)})`);
    }

    // Composer waveform row fits inside the narrow split column
    const micBtn = await p.waitForSelector('button[aria-label="Dictate"]', { timeout: 5000 });
    await micBtn!.click();
    await p.waitForSelector(".composer .field.is-recording .voice-wave-canvas", { timeout: 4000 });
    const waveBox = await p.evaluate(() => {
      const convo = document.querySelector(".convo")!.getBoundingClientRect();
      const field = document.querySelector(".composer .field.is-recording")!.getBoundingClientRect();
      const wave = document.querySelector(".voice-wave-canvas")!.getBoundingClientRect();
      const cancel = document.querySelector('button[aria-label="Cancel"]')!.getBoundingClientRect();
      const done = document.querySelector('button[aria-label="Done"]')!.getBoundingClientRect();
      return {
        convoRight: Math.round(convo.right),
        fieldRight: Math.round(field.right),
        waveWidth: Math.round(wave.width),
        cancelRight: Math.round(cancel.right),
        doneLeft: Math.round(done.left),
      };
    });
    assert.ok(waveBox.fieldRight <= waveBox.convoRight + 1, `waveform field fits narrow split (${JSON.stringify(waveBox)})`);
    assert.ok(waveBox.waveWidth >= 80 && waveBox.cancelRight < waveBox.doneLeft, `waveform canvas visible between Cancel and Done (${JSON.stringify(waveBox)})`);
    await p.click('button[aria-label="Cancel"]');
    await p.waitForSelector('textarea[aria-label="Message"]', { timeout: 4000 });

    // 2. Full-screen voice mode covers the browser panel and ending returns to the split view
    const vmBtn = await p.waitForSelector('button[aria-label="Voice mode"]', { timeout: 4000 });
    await vmBtn!.click();
    await p.waitForSelector(".vm-sheet.vm-call", { timeout: 4000 });
    const overlayCheck = await p.evaluate(() => {
      const sheet = document.querySelector(".vm-sheet.vm-call")!;
      const sr = sheet.getBoundingClientRect();
      const sz = parseInt(getComputedStyle(sheet).zIndex || "0", 10);
      const panel = document.querySelector(".browser-panel-col")!;
      const pz = parseInt(getComputedStyle(panel).zIndex || "0", 10);
      return {
        width: Math.round(sr.width),
        height: Math.round(sr.height),
        vw: window.innerWidth,
        vh: window.innerHeight,
        sz,
        pz,
      };
    });
    assert.equal(overlayCheck.width, overlayCheck.vw, "voice call covers full width including browser panel");
    assert.equal(overlayCheck.height, overlayCheck.vh, "voice call covers full height");
    assert.ok(overlayCheck.sz > overlayCheck.pz, `voice call z-index (${overlayCheck.sz}) > browser panel (${overlayCheck.pz})`);

    // End call -> returns straight to split view with ?browser=<pip.id>
    await p.keyboard.press("Escape");
    await waitFor(async () => !(await p.$(".vm-sheet")), "voice call closes", 5000);
    assert.ok(p.url().includes(`?browser=${pip.id}`), "ending voice call preserves split view URL");
    assert.ok(await p.$(".browser-panel-col .browser-shell.in-chat"), "browser panel remains open after voice call ends");

    // 3. Minimised call bar stacks cleanly ABOVE pinned browser thumbnail with zero overlap
    await p.click('button[aria-label="Close browser"]');
    await p.waitForSelector(".browser-thumb-pin .browser-thumb-card", { timeout: 4000 });
    await (await p.waitForSelector('button[aria-label="Voice mode"]', { timeout: 4000 }))!.click();
    await p.waitForSelector(".vm-sheet.vm-call", { timeout: 4000 });
    await (await p.waitForSelector('button[aria-label="Show chat"]', { timeout: 4000 }))!.click();
    await p.waitForSelector(".vm-call-bar", { timeout: 4000 });
    const stackCheck = await p.evaluate(() => {
      const bar = document.querySelector(".vm-call-bar")!.getBoundingClientRect();
      const thumb = document.querySelector(".browser-thumb-pin")!.getBoundingClientRect();
      return {
        barTop: Math.round(bar.top),
        barBottom: Math.round(bar.bottom),
        thumbTop: Math.round(thumb.top),
        thumbBottom: Math.round(thumb.bottom),
      };
    });
    assert.ok(stackCheck.barBottom <= stackCheck.thumbTop + 1, `minimised call bar must stack above browser thumbnail without overlap (${JSON.stringify(stackCheck)})`);
    await p.click(".vm-call-bar-end");
    await waitFor(async () => !(await p.$(".vm-call-bar")), "call bar closed", 5000);

    // 4. Phone 390px: header fits on one row with Browser + Voice mode + Info; moved items live in Info; sheet + waveform never fight
    phonePage = await browser.newPage();
    await phonePage.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await phonePage.setCookie({ name: "cc_session", value: api.cookie.split("=")[1], url: h.url });
    await phonePage.evaluateOnNewDocument(installVoiceStubs);
    await phonePage.goto(`${h.url}/chats/${dm.id}`, { waitUntil: "domcontentloaded" });
    await phonePage.waitForSelector(".convo-head .browser-chip", { timeout: 5000 });
    await phonePage.waitForSelector('.convo-head button[aria-label="Voice mode"]', { timeout: 5000 });

    const phoneHead = await phonePage.evaluate(() => {
      const head = document.querySelector(".convo-head")!.getBoundingClientRect();
      const title = document.querySelector(".convo-head h3")!.getBoundingClientRect();
      const btns = [...document.querySelectorAll(".convo-head .right button")].map((b) => {
        const r = b.getBoundingClientRect();
        return { label: b.getAttribute("aria-label") || b.textContent?.trim(), top: Math.round(r.top), right: Math.round(r.right), width: Math.round(r.width) };
      });
      return { headRight: Math.round(head.right), titleWidth: Math.round(title.width), btns };
    });
    const tops = phoneHead.btns.map((b) => b.top);
    assert.ok(Math.max(...tops) - Math.min(...tops) <= 6, `390px header buttons stay on one row (${JSON.stringify(phoneHead)})`);
    assert.ok(phoneHead.btns.every((b) => b.right <= 390), `390px header buttons do not clip past viewport (${JSON.stringify(phoneHead)})`);
    assert.ok(phoneHead.titleWidth >= 80, `390px chat title keeps readable width (${phoneHead.titleWidth}px)`);

    // Info drawer holds Watch, Tasks, Files and Memory on phone
    await phonePage.click('button[aria-label="Info"]');
    await waitText(phonePage, /Watch Pip[\s\S]*Tasks[\s\S]*Files[\s\S]*What this chat remembers/, "Info drawer contains Watch, Tasks, Files, Memory", 5000);

    // Phone browser sheet + composer waveform do not overlap
    await phonePage.goto(`${h.url}/chats/${dm.id}?browser=${pip.id}`, { waitUntil: "domcontentloaded" });
    await phonePage.waitForSelector(".browser-panel-col.sheet", { timeout: 5000 });
    await (await phonePage.waitForSelector('button[aria-label="Dictate"]', { timeout: 5000 }))!.click();
    await phonePage.waitForSelector(".composer .field.is-recording .voice-wave-canvas", { timeout: 4000 });
    const phoneSheetWave = await phonePage.evaluate(() => {
      const sheet = document.querySelector(".browser-panel-col.sheet")!.getBoundingClientRect();
      const composer = document.querySelector(".composer")!.getBoundingClientRect();
      return { sheetBottom: Math.round(sheet.bottom), composerTop: Math.round(composer.top), composerBottom: Math.round(composer.bottom) };
    });
    assert.ok(phoneSheetWave.composerTop >= phoneSheetWave.sheetBottom - 1, `phone composer waveform stays below browser sheet (${JSON.stringify(phoneSheetWave)})`);
    assert.ok(phoneSheetWave.composerBottom <= 846, `phone composer waveform fits inside viewport (${JSON.stringify(phoneSheetWave)})`);
  } finally {
    await p.close();
    await phonePage?.close();
    await h.app.browser.stop(pip.id);
  }
});

test("app catalog UI: no-key panel, save key, search catalog, connect no-auth app, switch tool on, see in Connected", async () => {
  const { createServer } = await import("node:http");
  const validKey = "ak_e2e_composio_key_12345";
  const fakeTools = Array.from({ length: 24 }, (_, i) => ({
    slug: i === 22 ? "HACKERNEWS_GET_UPDATES" : `HACKERNEWS_GET_STORY_${i + 1}`,
    name: i === 22 ? "Get live updates" : `Get story ${i + 1}`,
    description: i === 22 ? "Read latest Hacker News item and profile updates" : `Fetch story details #${i + 1}`,
    tags: i < 20 ? ["important", "readOnlyHint"] : ["readOnlyHint"],
    no_auth: true,
    is_deprecated: false,
    input_parameters: { type: "object", properties: { limit: { type: "number" } } },
  }));
  let baseUrl = "";
  const fakeServer = createServer((req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    if (u.pathname.startsWith("/logos/")) {
      const svg = `<svg xmlns="http://www.w3.org/2000/svg" width="40" height="40"><rect width="40" height="40" rx="10" fill="#FF6600"/><text x="20" y="26" text-anchor="middle" fill="#fff" font-size="18" font-family="sans-serif">Y</text></svg>`;
      res.writeHead(200, { "content-type": "image/svg+xml" }).end(svg);
      return;
    }
    if (req.headers["x-api-key"] !== validKey) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Invalid API key" } }));
      return;
    }
    if (u.pathname === "/api/v3.1/toolkits") {
      const extraApps = Array.from({ length: 58 }, (_, i) => ({
        slug: `extra_app_${i + 1}`,
        name: `Extra App ${i + 1}`,
        auth_schemes: ["OAUTH2"],
        composio_managed_auth_schemes: ["OAUTH2"],
        no_auth: false,
        meta: {
          description: `Workflow helper app ${i + 1}`,
          logo: `${baseUrl}/logos/pipedrive`,
          tools_count: 8,
          triggers_count: 0,
          categories: [{ id: i % 2 === 0 ? "analytics" : "productivity", name: i % 2 === 0 ? "analytics" : "productivity" }],
        },
      }));
      const items = [
        {
          slug: "outlook",
          name: "Outlook",
          auth_schemes: ["OAUTH2"],
          composio_managed_auth_schemes: ["OAUTH2"],
          no_auth: false,
          meta: { description: "Microsoft email and calendar", logo: `${baseUrl}/logos/pipedrive`, tools_count: 15, triggers_count: 0, categories: [{ id: "email", name: "email" }] },
        },
        {
          slug: "slackbot",
          name: "Slackbot",
          auth_schemes: ["OAUTH2"],
          composio_managed_auth_schemes: ["OAUTH2"],
          no_auth: false,
          meta: { description: "Slack workspace bot", logo: `${baseUrl}/logos/pipedrive`, tools_count: 12, triggers_count: 0, categories: [{ id: "communication", name: "communication" }] },
        },
        {
          slug: "hackernews",
          name: "Hacker News",
          auth_schemes: ["NO_AUTH"],
          composio_managed_auth_schemes: [],
          no_auth: true,
          meta: { description: "Read top stories and discussions from Hacker News", logo: `${baseUrl}/logos/hackernews`, tools_count: fakeTools.length, triggers_count: 0, categories: [{ id: "news", name: "news" }] },
        },
        {
          slug: "pipedrive",
          name: "Pipedrive",
          auth_schemes: ["OAUTH2"],
          composio_managed_auth_schemes: ["OAUTH2"],
          no_auth: false,
          meta: { description: "Sales CRM pipeline and deal tracking", logo: `${baseUrl}/logos/pipedrive`, tools_count: 10, triggers_count: 0, categories: [{ id: "crm", name: "crm" }] },
        },
        ...extraApps,
      ];
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          project_name: "Lumen E2E",
          total_items: items.length,
          next_cursor: null,
          items,
        }),
      );
      return;
    }
    if (u.pathname === "/api/v3.1/toolkits/hackernews") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          slug: "hackernews",
          name: "Hacker News",
          auth_schemes: ["NO_AUTH"],
          composio_managed_auth_schemes: [],
          no_auth: true,
          meta: { description: "Read top stories and discussions from Hacker News", logo: `${baseUrl}/logos/hackernews`, categories: [{ id: "news", name: "news" }] },
        }),
      );
      return;
    }
    if (u.pathname === "/api/v3.1/tools") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items: fakeTools, total_items: fakeTools.length, next_cursor: null }));
      return;
    }
    res.writeHead(404).end();
  });
  await new Promise<void>((r) => fakeServer.listen(0, "127.0.0.1", r));
  const port = (fakeServer.address() as any).port;
  baseUrl = `http://127.0.0.1:${port}`;

  const ch = await startApp({ composioBaseUrl: `${baseUrl}/api/v3.1`, composioLogoHost: `127.0.0.1:${port}`, composioRetryBaseMs: 10 });
  const ctx = await browser.createBrowserContext();
  const p = await ctx.newPage();
  await p.setViewport({ width: 1440, height: 960 });
  try {
    const c = new Client(ch.url);
    assert.equal((await c.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "correct horse battery" })).status, 200);
    await p.setCookie({ name: "cc_session", value: c.cookie.split("=")[1], url: ch.url });

    // 1. No key set: calm "Add a Composio key" panel in Settings > Apps
    await p.goto(`${ch.url}/settings/apps`, { waitUntil: "networkidle0" });
    await waitText(p, /Add a Composio key to open about 2,000 more apps/, "no-key panel");
    const [addKeyBtn] = await p.$$("xpath/.//button[normalize-space(.)='Add key']");
    assert.ok(addKeyBtn, "Add key button for admin");
    await addKeyBtn.click();

    // 2. Settings > App catalog: paste key, save, see project name & counters
    await waitText(p, /Composio project API key/, "catalog key screen");
    await p.type("#composio-api-key", validKey);
    const [saveBtn] = await p.$$("xpath/.//button[normalize-space(.)='Save key']");
    await saveBtn.click();
    await waitText(p, /Lumen E2E[\s\S]*Key is set/, "saved key status");
    assert.ok(!(await p.content()).includes(validKey), "API key must never appear in DOM");

    // 3. Back to Apps: verify desktop pagination (24/page, URL ?apps=2, reload keeps page, focus moves to heading)
    await p.goto(`${ch.url}/settings/apps`, { waitUntil: "networkidle0" });
    await p.waitForSelector('nav[aria-label="More apps pages"]', { timeout: 10_000 });
    const page1Cards = await p.$$("section[aria-label='More apps'] .cat-card");
    assert.equal(page1Cards.length, 24, "24 apps per page on desktop");
    const page1Text = await p.$eval("section[aria-label='More apps'] .cat-grid", (el) => el.textContent ?? "");
    assert.ok(!page1Text.includes("Outlook"), "Outlook duplicate hidden from page 1");
    assert.ok(!page1Text.includes("Slackbot"), "Slackbot duplicate hidden from page 1");

    // Exact search reveals hidden built-in duplicates with "You already have this built in" link
    const dupSearch = (await p.waitForSelector('input[aria-label="Search more apps"]', { timeout: 10_000 }))!;
    await dupSearch.type("Outlook");
    await waitText(p, /Outlook[\s\S]*You already have this built in:[\s\S]*Outlook mail[\s\S]*Outlook calendar/, "exact search hint for Outlook");
    const [outLink] = await p.$$("xpath/.//section[@aria-label='More apps']//button[contains(@class,'cat-builtin-link') and normalize-space(.)='Outlook mail']");
    assert.ok(outLink, "built-in link for Outlook mail");
    await outLink.click();
    await waitFor(
      async () =>
        p.$eval("#builtin-app-outlook_mail", (el) => el.classList.contains("highlight") && el.contains(document.activeElement)),
      "clicking hint links to, highlights and focuses built-in Outlook mail",
    );
    await dupSearch.evaluate((el) => {
      const inp = el as HTMLInputElement;
      inp.focus();
      inp.select();
    });
    await p.keyboard.press("Backspace");
    await waitFor(async () => (await p.$$("section[aria-label='More apps'] .cat-card")).length === 24, "clearing search restores page 1");

    const page2Btn = await p.waitForSelector('nav[aria-label="More apps pages"] button[aria-label="Page 2"]');
    await page2Btn!.click();
    await waitFor(async () => p.url().includes("apps=2"), "URL updates to ?apps=2");
    await waitFor(
      async () =>
        p.evaluate(() => {
          const cur = document.querySelector('nav[aria-label="More apps pages"] button[aria-current="page"]');
          return cur?.textContent?.trim() === "2" && document.activeElement?.textContent?.trim() === "More apps";
        }),
      "page 2 active and More apps heading focused",
    );
    await p.reload({ waitUntil: "networkidle0" });
    await p.waitForSelector('nav[aria-label="More apps pages"] button[aria-current="page"]', { timeout: 10_000 });
    assert.equal(
      await p.evaluate(() => document.querySelector('nav[aria-label="More apps pages"] button[aria-current="page"]')?.textContent?.trim()),
      "2",
      "reload preserves ?apps=2",
    );

    // Search the catalog (resets to page 1), open Hacker News, connect it (no-auth), switch an off tool ON
    const searchInput = await p.waitForSelector('input[aria-label="Search more apps"]', { timeout: 10_000 });
    await searchInput!.type("hacker");
    await waitText(p, /Hacker News[\s\S]*via Composio/, "search result card");
    await waitFor(async () => !p.url().includes("apps=2") && p.url().includes("q=hacker"), "search resets page and syncs q to URL");
    assert.ok(!(await text(p)).includes("24 tools"), "tool count must not appear on catalog card");

    const [hnBtn] = await p.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Hacker News')]");
    assert.ok(hnBtn, "Hacker News card");
    await hnBtn.click();
    await waitText(p, /Ready right away with no sign-in required/, "app detail panel before connecting");

    const [connectBtn] = await p.$$("xpath/.//div[@role='dialog']//button[normalize-space(.)='Connect']");
    await connectBtn.click();
    await waitText(p, /Who can use it[\s\S]*Tools/, "connected app detail panel");

    // Search for the off tool ("Get live updates") and switch it ON
    const toolSearch = await p.waitForSelector('input[aria-label="Search tools"]', { timeout: 5000 });
    await toolSearch!.type("live updates");
    const toggleBtn = await p.waitForSelector('button[aria-label="Enable Get live updates"]', { timeout: 5000 });
    const beforePressed = await p.evaluate((el) => el.getAttribute("aria-pressed"), toggleBtn);
    assert.equal(beforePressed, "false", "tool starts switched off");
    await toggleBtn!.click();
    await waitFor(
      async () => (await p.evaluate((el) => el.getAttribute("aria-pressed"), toggleBtn)) === "true",
      "tool toggle switched on",
    );

    // Close panel with Escape and see Hacker News in Connected list at the top
    await p.keyboard.press("Escape");
    await waitFor(async () => !(await p.$(".cat-panel")), "panel closes on Escape", 5000);
    await waitText(p, /Connected[\s\S]*Hacker News[\s\S]*via Composio/, "connected catalog app at top");

    // 4. Phone compact pagination: 12 apps per page and "1 of 5" compact control with 44px targets
    await p.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await p.goto(`${ch.url}/settings/apps`, { waitUntil: "networkidle0" });
    await p.waitForSelector('nav[aria-label="More apps pages"].compact', { timeout: 10_000 });
    const phoneCards = await p.$$("section[aria-label='More apps'] .cat-card");
    assert.equal(phoneCards.length, 12, "12 apps per page on phone");
    const phoneTargetH = await p.evaluate(() => {
      const btn = document.querySelector('nav[aria-label="More apps pages"] button[aria-label="Next page"]');
      return btn ? Math.round(btn.getBoundingClientRect().height) : 0;
    });
    assert.ok(phoneTargetH >= 44, `phone pagination button height >= 44px (got ${phoneTargetH})`);
    const phoneSearch = (await p.waitForSelector('input[aria-label="Search more apps"]', { timeout: 5000 }))!;
    await phoneSearch.type("Slackbot");
    await waitText(p, /Slackbot[\s\S]*You already have this built in:[\s\S]*Slack/, "390px search hint for Slackbot");
    const phoneHintOk = await p.evaluate(() => {
      const card = document.querySelector("section[aria-label='More apps'] .cat-card.has-builtin") as HTMLElement | null;
      return !!card && card.scrollWidth <= card.clientWidth + 1;
    });
    assert.equal(phoneHintOk, true, "390px built-in hint fits without horizontal overflow");

    // No em dashes or en dashes in UI
    const html = await p.content();
    assert.ok(!html.includes("—"), "no em dashes in catalog UI");
    assert.ok(!html.includes("–"), "no en dashes in catalog UI");
  } finally {
    await ctx.close();
    await ch.close();
    await new Promise<void>((r) => {
      fakeServer.closeAllConnections?.();
      fakeServer.close(() => r());
    });
  }
});

test("agent Approvals UI: Work on its own confirmation, guard rails, always-ask settings, Stop asking on card, and auto-action chat note", async () => {
  const pip = (await api.get("/api/agents")).json.agents.find((a: any) => a.handle === "pip");
  const dm = (await api.get("/api/chats")).json.chats.find((c: any) => c.kind === "dm" && c.members.some((m: any) => m.id === pip.id));
  assert.ok(pip && dm, "Pip and DM exist");

  // 1. Settings -> Approvals shows workspace switch + 6 preset always-ask rules, add & remove a custom rule
  await page.goto(`${h.url}/settings/approvals`, { waitUntil: "networkidle0" });
  await waitText(page, /Agents may work without approvals[\s\S]*email_send[\s\S]*browser_fill_login[\s\S]*destructive[\s\S]*payment/, "approvals settings presets");
  const toolInput = await page.waitForSelector('input[aria-label="Tool name"]');
  await toolInput!.type("demo_custom_write");
  const [addBtn] = await page.$$("xpath/.//button[normalize-space(.)='Add']");
  await addBtn.click();
  await waitText(page, /demo_custom_write/, "custom always-ask rule added");
  const rmBtn = await page.waitForSelector('button[aria-label="Remove demo_custom_write"]');
  await rmBtn!.click();
  await waitFor(async () => !(await text(page)).includes("demo_custom_write"), "custom rule removed");

  // 2. Agent profile -> Approvals -> switch to Work on its own with confirmation -> badge appears
  await page.goto(`${h.url}/agents/${pip.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Approvals[\s\S]*Ask first[\s\S]*Work on its own[\s\S]*Still protected in Work on its own/, "agent approvals control");
  const [autoRadio] = await page.$$("xpath/.//button[@role='radio' and contains(., 'Work on its own')]");
  await autoRadio.click();
  await waitText(page, /Let Pip work on its own\?/, "confirmation dialog opens");
  const [confirmBtn] = await page.$$("xpath/.//div[contains(@class,'modal')]//button[normalize-space(.)='Work on its own']");
  await confirmBtn.click();
  await waitFor(async () => !(await page.$(".modal")), "confirmation modal closes");
  await waitText(page, /Works on its own/, "profile header badge visible");

  // 3. Seed an auto_action note in chat -> renders one-line note with Details and Ask first again
  const { id } = await import("../server/src/crypto.ts");
  h.app.db
    .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
    .run(
      id("m_"),
      dm.id,
      "system",
      "",
      "auto_action",
      "Pip ran pipedrive_create_deal without asking",
      JSON.stringify({ agentId: pip.id, agentName: pip.name, tool: "pipedrive_create_deal", args: { title: "Acme" }, status: "ok", result: "Created deal #42" }),
      Date.now() + 50,
    );
  await page.goto(`${h.url}/chats/${dm.id}`, { waitUntil: "networkidle0" });
  await waitText(page, /Pip ran pipedrive_create_deal without asking/, "auto-action one-line note");
  const [askAgainBtn] = await page.$$("xpath/.//div[contains(@class,'auto-note')]//button[normalize-space(.)='Ask first again']");
  assert.ok(askAgainBtn, "Ask first again button for builder");
  await askAgainBtn.click();
  await waitFor(async () => (await api.get(`/api/agents/${pip.id}`)).json.agent.autonomy === "act", "reverted to ask first");
});

test("composer + menu: popover on desktop, keyboard nav, Mention someone at cursor, phone bottom sheet, 360px fit", async () => {
  const chats = (await api.get("/api/chats")).json.chats;
  const grp = chats.find((c: any) => c.kind === "group") ?? chats[0];
  await page.setViewport({ width: 1280, height: 860 });
  await page.goto(`${h.url}/chats/${grp.id}`, { waitUntil: "networkidle0" });

  // Single "+" button on left, no separate "@" button on right
  const plusBtn = await page.waitForSelector('button[aria-label="Add to message"]');
  assert.ok(plusBtn, "+ button present");
  assert.equal(await page.$('button[aria-label="Attach files"]'), null, "old paperclip button removed");
  assert.equal(await page.$('button[aria-label="Mention an agent"]'), null, "old @ button removed");
  const deskBox = await page.evaluate((el) => {
    const r = el.getBoundingClientRect();
    return { width: r.width, height: r.height };
  }, plusBtn!);
  assert.ok(deskBox.width >= 40 && deskBox.height >= 40, `40px target on desktop (${deskBox.width}x${deskBox.height})`);

  // Type a draft, open "+", verify rotated state + popover above composer + keyboard ArrowDown/Escape
  const ta = (await page.waitForSelector('textarea[aria-label="Message"]'))!;
  await ta.type("Check this");
  await plusBtn!.click();
  await page.waitForSelector('.plus-popover[role="menu"]');
  assert.equal(await page.evaluate((el) => el.classList.contains("open"), plusBtn!), true, "+ rotates to x when open");

  // Verify popover sits above the textarea (never covers text being typed)
  const overlaps = await page.evaluate(() => {
    const pop = document.querySelector(".plus-popover")?.getBoundingClientRect();
    const box = document.querySelector('textarea[aria-label="Message"]')?.getBoundingClientRect();
    if (!pop || !box) return true;
    return pop.bottom > box.top;
  });
  assert.equal(overlaps, false, "menu does not cover the text being typed");

  // ArrowDown moves from Attach a file -> Mention someone; Enter triggers Mention someone and inserts "@"
  await page.keyboard.press("ArrowDown");
  const focusedLabel = await page.evaluate(() => document.activeElement?.textContent?.trim() ?? "");
  assert.equal(focusedLabel, "Mention someone", "ArrowDown focuses Mention someone");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".mention-pop", { timeout: 3000 });
  const afterMention = await page.$eval('textarea[aria-label="Message"]', (el) => (el as HTMLTextAreaElement).value);
  assert.equal(afterMention, "Check this @", "Mention someone inserts @ at cursor");
  await page.keyboard.press("Escape");

  // Clear draft and test phone bottom sheet at 360px wide
  await page.$eval('textarea[aria-label="Message"]', (el) => {
    (el as HTMLTextAreaElement).value = "";
  });
  const phoneP = await browser.newPage();
  try {
    await phoneP.setViewport({ width: 360, height: 800, isMobile: true, hasTouch: true });
    await phoneP.goto(`${h.url}/chats/${grp.id}`, { waitUntil: "networkidle0" });
    const pPlus = await phoneP.waitForSelector('button[aria-label="Add to message"]');
    const pBox = await phoneP.evaluate((el) => {
      const r = el.getBoundingClientRect();
      return { width: r.width, height: r.height };
    }, pPlus!);
    assert.ok(pBox.width >= 44 && pBox.height >= 44, `phone + target >= 44px (${pBox.width}x${pBox.height})`);
    const noOverflow = await phoneP.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.equal(noOverflow, true, "no horizontal overflow at 360px");
    await pPlus!.click();
    await phoneP.waitForSelector('.plus-sheet[role="menu"]');
    await phoneP.keyboard.press("Escape");
    await waitFor(async () => !(await phoneP.$(".plus-sheet")), "phone bottom sheet closes on Escape");
  } finally {
    await phoneP.close();
  }
});

test("managed app catalog UI: price line, no key panel, detail price, settings managed view, out-of-credits banner and chat notices without prices", async () => {
  const { createServer } = await import("node:http");
  const { setHosting } = await import("../server/src/hosting.ts");
  const { id } = await import("../server/src/crypto.ts");
  const TOKEN = "cctok_e2e_managed_555";
  const PNG_1PX = Buffer.from(
    "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8/5+hHgAHggJ/PchI7wAAAABJRU5ErkJggg==",
    "base64",
  );
  let baseUrl = "";
  let creditsEmpty = false;
  const fakeGw = createServer((req, res) => {
    const u = new URL(req.url!, "http://127.0.0.1");
    if (u.pathname.startsWith("/logos/")) {
      res.writeHead(200, { "content-type": "image/png" }).end(PNG_1PX);
      return;
    }
    if (u.pathname.startsWith("/api/hosted/")) {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          usedPct: creditsEmpty ? 100 : 35,
          creditsPerEur: 100,
          monthlyCredits: 1000,
          balanceEur: creditsEmpty ? 0 : 6.5,
          included: { grantEur: 10, leftEur: creditsEmpty ? 0 : 6.5, usedEur: creditsEmpty ? 10 : 3.5, periodStart: "2026-12-01" },
          topupEur: 0,
          usage: [{ day: new Date().toISOString().slice(0, 10), eur: 0.42, pct: 4.2 }],
          packs: [10, 25, 50],
          plan: "pro",
          low: creditsEmpty,
          empty: creditsEmpty,
          catalog: { calls: 42, eur: 0.42 },
        }),
      );
      return;
    }
    if (req.headers["x-api-key"] !== undefined || req.headers["authorization"] !== `Bearer ${TOKEN}`) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Unauthorized" } }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/apps/v1/_meta") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ pricePerCallEur: 0.01, managed: true }));
      return;
    }
    if (req.method === "GET" && u.pathname === "/apps/v1/toolkits") {
      const items = [
        {
          slug: "outlook",
          name: "Outlook",
          auth_schemes: ["OAUTH2"],
          composio_managed_auth_schemes: ["OAUTH2"],
          no_auth: false,
          meta: { description: "Microsoft email and calendar", logo: `${baseUrl}/logos/pipedrive`, tools_count: 15, triggers_count: 0, categories: [{ id: "email", name: "email" }] },
        },
        {
          slug: "slackbot",
          name: "Slackbot",
          auth_schemes: ["OAUTH2"],
          composio_managed_auth_schemes: ["OAUTH2"],
          no_auth: false,
          meta: { description: "Slack workspace bot", logo: `${baseUrl}/logos/pipedrive`, tools_count: 12, triggers_count: 0, categories: [{ id: "communication", name: "communication" }] },
        },
        {
          slug: "hackernews",
          name: "Hacker News",
          auth_schemes: ["NO_AUTH"],
          composio_managed_auth_schemes: [],
          no_auth: true,
          meta: { description: "Read top stories from Hacker News", logo: `${baseUrl}/logos/hackernews`, tools_count: 2, categories: [{ id: "news", name: "news" }] },
        },
        {
          slug: "pipedrive",
          name: "Pipedrive",
          auth_schemes: ["OAUTH2"],
          composio_managed_auth_schemes: ["OAUTH2"],
          no_auth: false,
          meta: { description: "Sales CRM pipeline and deals", logo: `${baseUrl}/logos/pipedrive`, tools_count: 5, categories: [{ id: "crm", name: "crm" }] },
        },
      ];
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ items, total_items: items.length, next_cursor: null }));
      return;
    }
    if (req.method === "GET" && u.pathname.startsWith("/apps/v1/toolkits/")) {
      const slug = decodeURIComponent(u.pathname.slice("/apps/v1/toolkits/".length));
      const noAuth = slug === "hackernews";
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          slug,
          name: noAuth ? "Hacker News" : "Pipedrive",
          auth_schemes: noAuth ? ["NO_AUTH"] : ["OAUTH2"],
          composio_managed_auth_schemes: noAuth ? [] : ["OAUTH2"],
          no_auth: noAuth,
          meta: { description: noAuth ? "Read top stories from Hacker News" : "Sales CRM pipeline and deals", logo: `${baseUrl}/logos/${slug}`, categories: [{ id: noAuth ? "news" : "crm", name: noAuth ? "news" : "crm" }] },
        }),
      );
      return;
    }
    if (req.method === "GET" && u.pathname === "/apps/v1/tools") {
      res.writeHead(200, { "content-type": "application/json" }).end(
        JSON.stringify({
          items: [
            { slug: "HACKERNEWS_GET_STORIES", name: "Get stories", description: "Fetch top stories", tags: ["important", "readOnlyHint"], input_parameters: { type: "object", properties: {} } },
          ],
          total_items: 1,
          next_cursor: null,
        }),
      );
      return;
    }
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: { message: "Not found" } }));
  });
  await new Promise<void>((r) => fakeGw.listen(0, "127.0.0.1", r));
  const gwPort = (fakeGw.address() as any).port;
  baseUrl = `http://127.0.0.1:${gwPort}`;

  const mh = await startApp({
    composioManagedUrl: `${baseUrl}/apps/v1`,
    composioManagedToken: TOKEN,
    composioLogoHost: `127.0.0.1:${gwPort}`,
    composioRetryBaseMs: 10,
  });
  const ctx = await browser.createBrowserContext();
  try {
    const mc = await setupOwner(mh);
    setHosting(mh.app, { consoleUrl: baseUrl, instanceId: "inst_e2e_1", secret: "host_secret_e2e" });
    await waitFor(async () => (await mc.get("/api/catalog/status")).json.appCount >= 2, "managed catalog sync");

    // Seed realistic call counters for Settings > App catalog
    const todayStr = new Date().toISOString().slice(0, 10);
    mh.app.db.prepare("INSERT OR REPLACE INTO catalog_calls(day, count) VALUES(?, ?)").run(todayStr, 42);

    const p = await ctx.newPage();
    await p.setViewport({ width: 1280, height: 860 });
    await p.goto(`${mh.url}/`, { waitUntil: "networkidle0" });
    await p.setCookie({ name: "cc_session", value: mc.cookie.split("=")[1], url: mh.url });

    // 1. Managed Apps screen: price line + See usage, NO key panel, NO Key settings button
    await p.goto(`${mh.url}/settings/apps`, { waitUntil: "networkidle0" });
    await waitText(p, /Each tool call uses 1 cent of AI credits\.[\s\S]*See usage/, "managed price line");
    const appsBody = await text(p);
    assert.ok(!appsBody.includes("Add a Composio key"), "no key panel in managed mode");
    assert.ok(!appsBody.includes("Key settings"), "no Key settings button in managed mode");

    // 2. Detail panel repeats price next to Connect; connected tool list header has no per-call price wording
    const [hnBtn] = await p.$$("xpath/.//section[@aria-label='More apps']//button[contains(., 'Hacker News')]");
    assert.ok(hnBtn, "Hacker News card present");
    await hnBtn.click();
    await p.waitForSelector(".cat-panel", { timeout: 5000 });
    await waitText(p, /1 cent of AI credits per tool call/, "price next to Connect");
    const [connBtn] = await p.$$("xpath/.//div[contains(@class,'cat-panel-f')]//button[normalize-space(.)='Connect']");
    await connBtn.click();
    await waitText(p, /Switched-on tools load directly for granted agents/, "connected tool list header");
    assert.ok(!(await text(p)).includes("cost 1 cent"), "tool list header omits per-call cost wording");
    await p.keyboard.press("Escape");

    // 3. Settings > App catalog: Managed by CircleChat hosting, EUR cost, no key field
    await p.goto(`${mh.url}/settings/catalog`, { waitUntil: "networkidle0" });
    await waitText(p, /Managed by CircleChat hosting[\s\S]*€0\.42/, "managed catalog settings with cost");
    assert.equal(await p.$("#composio-api-key"), null, "no API key field in managed mode");

    // 4. Settings > Credits shows catalog calls line from control plane
    await p.goto(`${mh.url}/settings/credits`, { waitUntil: "networkidle0" });
    await waitText(p, /App catalog calls this month:[\s\S]*42 calls[\s\S]*€0\.42/, "credits screen shows catalog calls");

    // 5. Out-of-credits banner on Apps screen (catalog stays browsable)
    creditsEmpty = true;
    mh.app.composio.setOutOfCredits(true);
    await p.goto(`${mh.url}/settings/apps`, { waitUntil: "networkidle0" });
    await waitText(p, /Out of AI credits\. Agents cannot run catalog tools until credits are topped up\.[\s\S]*Top up/, "out-of-credits banner");
    const cards = await p.$$("section[aria-label='More apps'] .cat-card");
    assert.ok(cards.length >= 2, "catalog stays browsable when out of credits");

    // 6. Chat shows approval card and auto_action note with NO prices, plus owner out-of-credits notice
    const pip = await mockAgent(mc, "pip");
    const chat = (await mc.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const ap = mh.app.svc.createApproval({
      agentId: pip.id,
      chatId: chat.id,
      source: "gateway",
      title: "Pip wants to use pipedrive_create_deal",
      detail: { tool: "pipedrive_create_deal", args: { title: "Acme" }, identity: "Pipedrive", category: "write" },
      options: [{ id: "allow_once", label: "Approve once" }, { id: "deny", label: "Deny" }],
    });
    const tsBase = Date.now();
    mh.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
      .run(id("m_"), chat.id, "system", "", "approval", ap.title, JSON.stringify({ approvalId: ap.id }), tsBase + 10);
    mh.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
      .run(
        id("m_"),
        chat.id,
        "system",
        "",
        "auto_action",
        "Pip ran pipedrive_list_deals without asking",
        JSON.stringify({ agentId: pip.id, agentName: pip.name, tool: "pipedrive_list_deals", args: {}, status: "ok" }),
        tsBase + 20,
      );
    mh.app.gateway.postOutOfCreditsNotice(chat.id, "pipedrive_list_deals");

    await p.goto(`${mh.url}/chats/${chat.id}`, { waitUntil: "networkidle0" });
    await waitText(p, /Pip wants to use pipedrive_create_deal/, "approval card visible");
    await waitText(p, /Pip ran pipedrive_list_deals without asking/, "auto_action visible");
    await waitText(p, /This workspace is out of AI credits\.[\s\S]*Top up/, "chat owner credit notice");
    const chatText = await text(p);
    assert.ok(!chatText.includes("1 cent"), "chat must not show price marks");
    assert.equal(await p.$(".cost-mark"), null, "no cost-mark element in chat");

    // No em dashes or en dashes in managed catalog UI
    const html = await p.content();
    assert.ok(!html.includes("—"), "no em dashes");
    assert.ok(!html.includes("–"), "no en dashes");
  } finally {
    await ctx.close();
    await mh.close();
    await new Promise<void>((r) => {
      fakeGw.closeAllConnections?.();
      fakeGw.close(() => r());
    });
  }
});

test("approval card actions: tidy two-row layout at 360/390/430 px and beside browser panel, one row on desktop, truncated long agent name", async () => {
  const { id } = await import("../server/src/crypto.ts");
  const longName = "Alexandria Bartholomew-Montgomery";
  const longAg = await mockAgent(api, "alexandria", { name: longName });
  const dm = (await api.post("/api/chats", { dmAgent: longAg.id })).json.chat;

  const apWithStop = h.app.svc.createApproval({
    agentId: longAg.id,
    chatId: dm.id,
    source: "gateway",
    title: `${longName} wants to use pipedrive_create_deal`,
    detail: { tool: "pipedrive_create_deal", args: { title: "Acme" }, identity: "Pipedrive", category: "write" },
    options: [
      { id: "allow_once", label: "Approve once" },
      { id: "allow_always", label: "Always in this chat" },
      { id: "deny", label: "Deny" },
    ],
  });
  const apNoStop = h.app.svc.createApproval({
    agentId: longAg.id,
    chatId: dm.id,
    source: "gateway",
    title: `${longName} wants to use email_send`,
    detail: {
      tool: "email_send",
      args: { to: "alex@acme.test" },
      identity: "Gmail",
      category: "write",
      alwaysAskReason: "Sending email always asks",
    },
    options: [
      { id: "allow_once", label: "Approve once" },
      { id: "allow_always", label: "Always in this chat" },
      { id: "deny", label: "Deny" },
    ],
  });
  const tsBase = Date.now() + 1000;
  h.app.db
    .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
    .run(id("m_"), dm.id, "system", "", "approval", apWithStop.title, JSON.stringify({ approvalId: apWithStop.id }), tsBase);
  h.app.db
    .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
    .run(id("m_"), dm.id, "system", "", "approval", apNoStop.title, JSON.stringify({ approvalId: apNoStop.id }), tsBase + 10);

  const inspectCards = async (p: Page) =>
    p.evaluate(() => {
      const cards = [...document.querySelectorAll(".ap-card.pending")];
      return cards.map((card) => {
        const cr = card.getBoundingClientRect();
        const metaText = card.querySelector(".ap-meta-text")?.getBoundingClientRect() ?? null;
        const details = card.querySelector(".ap-details")?.getBoundingClientRect() ?? null;
        const primary = [...card.querySelectorAll(".ap-primary button")].map((b) => {
          const r = b.getBoundingClientRect();
          return { text: b.textContent?.trim() ?? "", top: r.top, bottom: r.bottom, left: r.left, right: r.right, width: r.width, height: r.height };
        });
        const secondary = [...card.querySelectorAll(".ap-secondary button")].map((b) => {
          const r = b.getBoundingClientRect();
          const span = b.querySelector(".ellip") as HTMLElement | null;
          return {
            text: b.textContent?.trim() ?? "",
            title: b.getAttribute("title"),
            ariaLabel: b.getAttribute("aria-label"),
            truncated: span ? span.scrollWidth > span.clientWidth : false,
            top: r.top,
            bottom: r.bottom,
            left: r.left,
            right: r.right,
            width: r.width,
            height: r.height,
          };
        });
        return {
          card: { left: cr.left, right: cr.right, width: cr.width, scrollWidth: card.scrollWidth, clientWidth: card.clientWidth },
          metaText: metaText ? { top: metaText.top, bottom: metaText.bottom, left: metaText.left, right: metaText.right } : null,
          details: details ? { top: details.top, bottom: details.bottom, left: details.left, right: details.right } : null,
          primary,
          secondary,
        };
      });
    });

  const assertTwoRow = (c: Awaited<ReturnType<typeof inspectCards>>[number], expectStop: boolean, label: string) => {
    assert.ok(c.card.scrollWidth <= c.card.clientWidth + 1, `${label}: no horizontal overflow inside card`);
    assert.equal(c.primary.length, 2, `${label}: two primary buttons`);
    const [p1, p2] = c.primary;
    assert.ok(Math.abs(p1.top - p2.top) <= 2, `${label}: primary buttons share row 1 (${p1.top} vs ${p2.top})`);
    assert.ok(Math.abs(p1.width - p2.width) <= 2, `${label}: primary buttons share width evenly (${p1.width} vs ${p2.width})`);
    assert.ok(p2.right <= c.card.right + 1, `${label}: primary buttons stay inside card`);

    assert.ok(c.details && c.metaText, `${label}: meta line and Details link present`);
    assert.ok(Math.abs(c.details.top - c.metaText.top) <= 10, `${label}: Details stays on the meta line`);
    assert.ok(c.details.bottom <= p1.top + 4, `${label}: Details sits above primary actions (never alone below)`);
    assert.ok(c.details.right >= c.card.right - 24, `${label}: Details aligned right on meta line`);

    if (expectStop) {
      assert.equal(c.secondary.length, 2, `${label}: two secondary buttons`);
      const [s1, s2] = c.secondary;
      assert.ok(s1.top >= p1.bottom - 1, `${label}: secondary row sits below primary row`);
      assert.ok(Math.abs(s1.top - s2.top) <= 2, `${label}: secondary buttons share row 2 (${s1.top} vs ${s2.top})`);
      assert.ok(Math.abs(s1.width - s2.width) <= 2, `${label}: secondary buttons have equal width (${s1.width} vs ${s2.width})`);
      assert.equal(s1.title, `Stop asking for ${longName}`, `${label}: tooltip carries full name`);
      assert.equal(s1.ariaLabel, `Stop asking for ${longName}`, `${label}: aria-label carries full name`);
      assert.equal(s1.truncated, true, `${label}: long agent name truncates with ellipsis`);
    } else {
      assert.equal(c.secondary.length, 1, `${label}: single Deny button when Stop asking hidden`);
      const [s1] = c.secondary;
      assert.ok(s1.top >= p1.bottom - 1, `${label}: Deny sits on row 2 below primary row`);
      const rowWidth = p2.right - p1.left;
      assert.ok(Math.abs(s1.width - rowWidth) <= 2, `${label}: Deny fills row 2 cleanly (${s1.width} vs ${rowWidth})`);
    }
  };

  const assertOneRow = (c: Awaited<ReturnType<typeof inspectCards>>[number], expectStop: boolean, label: string) => {
    assert.ok(c.card.scrollWidth <= c.card.clientWidth + 1, `${label}: no horizontal overflow inside card`);
    const all = [...c.primary, ...c.secondary];
    assert.equal(all.length, expectStop ? 4 : 3, `${label}: expected button count`);
    for (const b of all.slice(1)) {
      assert.ok(Math.abs(b.top - all[0].top) <= 2, `${label}: all actions stay on one tidy row (${b.text} top=${b.top} vs ${all[0].top})`);
      assert.ok(b.right <= c.card.right + 1, `${label}: button stays inside card`);
    }
    assert.ok(c.details && c.metaText, `${label}: Details on meta line`);
    assert.ok(c.details.bottom <= all[0].top + 4, `${label}: Details sits on meta line above row`);
    if (expectStop) {
      assert.equal(c.secondary[0].title, `Stop asking for ${longName}`, `${label}: tooltip carries full name`);
      assert.equal(c.secondary[0].truncated, true, `${label}: long name truncates on desktop row`);
    }
  };

  try {
    await page.goto(`${h.url}/chats/${dm.id}`, { waitUntil: "networkidle0" });
    await waitText(page, /pipedrive_create_deal/, "approval cards rendered");

    // 1. Narrow phone widths: 360, 390, 430 px
    for (const width of [360, 390, 430]) {
      await page.setViewport({ width, height: 844 });
      await new Promise((r) => setTimeout(r, 80));
      const cards = await inspectCards(page);
      assert.equal(cards.length, 2, `${width}px: two pending approval cards`);
      assertTwoRow(cards[0], true, `${width}px with Stop asking`);
      assertTwoRow(cards[1], false, `${width}px without Stop asking`);
    }

    // 2. 760 px and desktop 1280 px: one tidy row
    for (const width of [760, 1280]) {
      await page.setViewport({ width, height: 860 });
      await new Promise((r) => setTimeout(r, 80));
      const cards = await inspectCards(page);
      assert.equal(cards.length, 2, `${width}px: two pending approval cards`);
      assertOneRow(cards[0], true, `${width}px with Stop asking`);
      assertOneRow(cards[1], false, `${width}px without Stop asking`);
    }

    // 3. Narrow chat column beside browser panel on desktop (1280px)
    fakeBrowser.setPage("https://example.test/check", { url: "https://example.test/check", title: "Check", text: "Check", elements: [] });
    await h.app.browser.open(longAg.id, dm.id, "https://example.test/check");
    await page.setViewport({ width: 1280, height: 860 });
    await page.goto(`${h.url}/chats/${dm.id}?browser=${longAg.id}`, { waitUntil: "domcontentloaded" });
    await page.waitForSelector(".browser-panel-col .browser-shell.in-chat", { timeout: 5000 });
    await waitText(page, /pipedrive_create_deal/, "approval cards beside browser panel");
    const besideCards = await inspectCards(page);
    assert.equal(besideCards.length, 2, "beside browser panel: two pending approval cards");
    assertTwoRow(besideCards[0], true, "beside browser panel with Stop asking");
    assertTwoRow(besideCards[1], false, "beside browser panel without Stop asking");
    await h.app.browser.stop(longAg.id);

    // 4. Member view at 390 px: member does not see Stop asking on either card
    const grp = (await api.post("/api/chats", { name: "Member approval check", agents: [longAg.id] })).json.chat;
    const invRes = await api.post("/api/invites", { role: "member", name: "Riley Member", email: "riley-ap@example.test" });
    const invPath = new URL(invRes.json.link).pathname;
    const memCtx = await browser.createBrowserContext();
    const memPage = await memCtx.newPage();
    try {
      await memPage.setViewport({ width: 390, height: 844 });
      await memPage.goto(`${h.url}${invPath}`, { waitUntil: "networkidle0" });
      await memPage.waitForSelector("#inv-pw");
      await memPage.type("#inv-pw", "member-pass-123");
      await memPage.click("button.btn.primary.lg");
      await waitText(memPage, /Chats/, "member joined workspace");
      const users = (await api.get("/api/users")).json.users;
      const riley = users.find((u: any) => u.email === "riley-ap@example.test" || u.name === "Riley Member");
      assert.ok(riley, "member user created");
      await api.post(`/api/chats/${grp.id}/members`, { type: "user", id: riley.id });
      const memAp = h.app.svc.createApproval({
        agentId: longAg.id,
        chatId: grp.id,
        source: "gateway",
        title: `${longName} wants to use pipedrive_create_deal`,
        detail: { tool: "pipedrive_create_deal", args: { title: "Member" }, identity: "Pipedrive", category: "write" },
        options: [
          { id: "allow_once", label: "Approve once" },
          { id: "allow_always", label: "Always in this chat" },
          { id: "deny", label: "Deny" },
        ],
      });
      h.app.db
        .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?,?,?,?,?)")
        .run(id("m_"), grp.id, "system", "", "approval", memAp.title, JSON.stringify({ approvalId: memAp.id }), Date.now() + 2000);
      await memPage.goto(`${h.url}/chats/${grp.id}`, { waitUntil: "networkidle0" });
      await waitText(memPage, /pipedrive_create_deal/, "member approval card rendered");
      const memCards = await inspectCards(memPage);
      assert.equal(memCards.length, 1, "member sees pending approval card");
      assertTwoRow(memCards[0], false, "390px member without Stop asking");
    } finally {
      await memCtx.close();
    }
  } finally {
    await page.setViewport({ width: 1280, height: 860 });
  }
});

test("Agent browser image UI: Not built, Build now, Building progress on Browser tab, Failed reason, and Ready (desktop and 390 px)", async () => {
  const bFake = new FakeBrowserBackend();
  bFake.imagesReady = false;
  const gate: { settle: ((err?: Error) => void) | null } = { settle: null };
  bFake.buildHandler = async ({ signal, onStep }) => {
    onStep?.("Building browser image");
    await new Promise<void>((resolve, reject) => {
      gate.settle = (err) => {
        gate.settle = null;
        if (err) reject(err);
        else resolve();
      };
      signal?.addEventListener("abort", () => reject(new Error("Build cancelled.")), { once: true });
    });
  };
  const bh = await startApp({ browserBackend: bFake, browserBuildDelayMs: 60_000, browserBuildRetryBaseMs: 60_000 });
  const ctx = await browser.createBrowserContext();
  const p = await ctx.newPage();
  await p.setViewport({ width: 1280, height: 860 });
  try {
    const bc = new Client(bh.url);
    assert.equal((await bc.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "correct horse battery" })).status, 200);
    const pip = await mockAgent(bc, "pip");
    await p.setCookie({ name: "cc_session", value: bc.cookie.split("=")[1], url: bh.url });

    // 1. Settings > Server shows Browser image: Not built + Build now button
    await p.goto(`${bh.url}/settings/server`, { waitUntil: "networkidle0" });
    await waitText(p, /Browser image[\s\S]*Not built[\s\S]*Build now/, "Settings shows Not built and Build now");

    // 2. Click Build now -> live transition to Building
    const [buildBtn] = await p.$$("xpath/.//button[normalize-space(.)='Build now']");
    assert.ok(buildBtn, "Build now button present for admin");
    await buildBtn.click();
    await waitFor(() => !!gate.settle, "build started");
    await waitText(p, /Browser image[\s\S]*Building/, "Settings shows Building state");

    // 3. Open agent Browser tab while building -> quiet progress message, no Start button (check desktop + 390px)
    await p.goto(`${bh.url}/agents/${pip.id}`, { waitUntil: "networkidle0" });
    const [browserTab] = await p.$$("xpath/.//button[normalize-space(.)='Browser']");
    assert.ok(browserTab, "Browser tab present");
    await browserTab.click();
    await waitText(p, /Getting the browser ready\. This takes about two minutes the first time\./, "Browser tab shows building progress");
    assert.ok(await p.$(".browser-build-spin"), "quiet spinner shown while building");
    const startBtns = await p.$$("xpath/.//div[contains(@class,'browser-stage')]//button[contains(., 'Start')]");
    assert.equal(startBtns.length, 0, "no stalled Start button while building");

    await p.setViewport({ width: 390, height: 844 });
    const phoneOk = await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.equal(phoneOk, true, "Browser tab building state fits at 390 px");

    // 4. Fail the build -> Settings shows Failed with failure reason and re-enables Build now
    await p.setViewport({ width: 1280, height: 860 });
    await p.goto(`${bh.url}/settings/server`, { waitUntil: "networkidle0" });
    await waitText(p, /Browser image[\s\S]*Building/, "Settings shows Building before failure");
    gate.settle!(new Error("registry unreachable"));
    await waitText(p, /Browser image[\s\S]*registry unreachable[\s\S]*Failed[\s\S]*Build now/, "Settings shows Failed with reason");

    // 5. Click Build now again and succeed -> Ready in Settings and Start button returns on Browser tab
    const [retryBtn] = await p.$$("xpath/.//button[normalize-space(.)='Build now']");
    await retryBtn.click();
    await waitFor(() => !!gate.settle, "second build started");
    gate.settle!();
    await waitText(p, /Browser image[\s\S]*Ready/, "Settings updates live to Ready");

    await p.setViewport({ width: 390, height: 844 });
    const settingsPhoneOk = await p.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1);
    assert.equal(settingsPhoneOk, true, "Settings Agent browser fits at 390 px");

    await p.setViewport({ width: 1280, height: 860 });
    await p.goto(`${bh.url}/agents/${pip.id}`, { waitUntil: "networkidle0" });
    const [browserTab2] = await p.$$("xpath/.//button[normalize-space(.)='Browser']");
    await browserTab2.click();
    await waitText(p, /Start the browser to watch live/, "Browser tab returns to normal Start state once ready");

    // No em dashes or en dashes
    const html = await p.content();
    assert.ok(!html.includes("—") && !html.includes("–"), "no em or en dashes in browser build UI");
  } finally {
    gate.settle?.(new Error("cleanup"));
    await ctx.close();
    await bh.close();
  }
});

test("first-message starter tasks: shown under hello, Hide persists, tap sends, Settings toggle, 360px phone layout and empty-state routing", async () => {
  const { applySeed } = await import("../server/src/hosting.ts");
  const { hashPassword } = await import("../server/src/crypto.ts");
  const sh = await startApp();
  const ctx = await browser.createBrowserContext();
  try {
    // Seed a brand-new workspace with one mock agent and a DM containing only the agent's hello
    const seeded = applySeed(sh.app, {
      workspace: "Lumen",
      owner: { email: "maya@lumen.test", name: "Maya", passwordHash: hashPassword("correct horse battery") },
      agents: [{ name: "Pip", handle: "pip", engine: "mock", sandbox: "local", roleTitle: "Research" }],
      chat: "dm",
    });
    const mc = new Client(sh.url);
    assert.equal((await mc.post("/api/login", { email: "maya@lumen.test", password: "correct horse battery" })).status, 200);
    // Also create a newer people-only group chat so empty-state desktop routing must still lead to the agent DM
    const peopleGroup = (await mc.post("/api/chats", { name: "Notes", agents: [] })).json.chat;
    const wren = await mockAgent(mc, "wren");
    const wrenDm = (await mc.post("/api/chats", { dmAgent: wren.id })).json.chat;

    const p = await ctx.newPage();
    await p.setViewport({ width: 1280, height: 860 });
    await p.setCookie({ name: "cc_session", value: mc.cookie.split("=")[1], url: sh.url });

    // 1. Opening / on desktop with no sent messages lands on the newest agent DM (not the people-only group)
    await p.goto(`${sh.url}/`, { waitUntil: "networkidle0" });
    await waitFor(() => p.url().includes(`/chats/${seeded.chatId}`) || p.url().includes(`/chats/${wrenDm.id}`), "auto-opened agent DM");
    // Open Pip's DM (which has the agent hello)
    await p.goto(`${sh.url}/chats/${seeded.chatId}`, { waitUntil: "networkidle0" });
    await waitText(p, /I'm Pip, your first agent[\s\S]*Try one of these[\s\S]*Plan my week[\s\S]*Summarise a link[\s\S]*Draft a reply/, "hello + 3 starters");
    const rowCount = await p.$$eval(".starter-row", (els) => els.length);
    assert.equal(rowCount, 3, "three starter rows");

    // 2. Phone layout at 360px wide: stacked rows, >= 44px touch targets, zero horizontal overflow
    await p.setViewport({ width: 360, height: 800, isMobile: true, hasTouch: true });
    await new Promise((r) => setTimeout(r, 150));
    const phoneMetrics = await p.evaluate(() => {
      const rows = [...document.querySelectorAll<HTMLElement>(".starter-row")];
      const hide = document.querySelector<HTMLElement>(".starters-hide");
      const rects = rows.map((r) => r.getBoundingClientRect());
      const stacked = rects.length === 3 && rects[1].top >= rects[0].bottom - 1 && rects[2].top >= rects[1].bottom - 1;
      const minRowH = Math.min(...rects.map((r) => r.height));
      const hideH = hide ? hide.getBoundingClientRect().height : 0;
      const overflow = document.documentElement.scrollWidth > window.innerWidth + 1;
      return { stacked, minRowH, hideH, overflow };
    });
    assert.equal(phoneMetrics.stacked, true, "starter rows stack on phone");
    assert.ok(phoneMetrics.minRowH >= 44, `starter row touch target >= 44px (got ${phoneMetrics.minRowH})`);
    assert.ok(phoneMetrics.hideH >= 44, `Hide touch target >= 44px (got ${phoneMetrics.hideH})`);
    assert.equal(phoneMetrics.overflow, false, "no horizontal overflow at 360px");

    // 3. Hide persists per chat on the server across reloads, leaving other DMs untouched
    await p.setViewport({ width: 1280, height: 860 });
    const hideBtn = await p.$(".starters-hide");
    assert.ok(hideBtn, "Hide button present");
    await hideBtn.click();
    await waitFor(async () => !(await p.$(".starters")), "starters disappear on Hide");
    await p.reload({ waitUntil: "networkidle0" });
    await waitText(p, /I'm Pip, your first agent/, "hello still present after reload");
    assert.equal(await p.$(".starters"), null, "starters stay hidden after reload");

    // 4. Settings, Server admin toggle turns starters off and back on
    await p.goto(`${sh.url}/chats/${wrenDm.id}`, { waitUntil: "networkidle0" });
    await p.waitForSelector(".starters", { timeout: 5000 });
    await p.goto(`${sh.url}/settings/server`, { waitUntil: "networkidle0" });
    const toggleSel = 'button[aria-label="Show starter tasks in new chats"]';
    await p.waitForSelector(toggleSel, { timeout: 5000 });
    await p.click(toggleSel);
    await waitText(p, /Starter tasks turned off/, "toast confirms off");
    await p.goto(`${sh.url}/chats/${wrenDm.id}`, { waitUntil: "networkidle0" });
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(await p.$(".starters"), null, "starters hidden when workspace toggle is off");
    await p.goto(`${sh.url}/settings/server`, { waitUntil: "networkidle0" });
    await p.waitForSelector(toggleSel, { timeout: 5000 });
    await p.click(toggleSel);
    await waitText(p, /Starter tasks turned on/, "toast confirms on");

    // 5. Keyboard Enter on a starter row sends the task, hides starters for good, and gets an agent reply
    await p.goto(`${sh.url}/chats/${wrenDm.id}`, { waitUntil: "networkidle0" });
    await p.waitForSelector(".starter-row", { timeout: 5000 });
    await p.focus(".starter-row");
    await p.keyboard.press("Enter");
    await waitFor(async () => !(await p.$(".starters")), "starters disappear immediately after sending");
    await waitText(p, /Help me plan my week[\s\S]*wren got:/, "sent starter message and agent replied");
    await p.reload({ waitUntil: "networkidle0" });
    await waitText(p, /wren got:/, "reply persists after reload");
    assert.equal(await p.$(".starters"), null, "starters never come back after sending");

    // 6. After sending a message in a chat, /chats uses normal newest-chat order
    await mc.post(`/api/chats/${peopleGroup.id}/messages`, { body: "quick personal note" });
    await p.goto(`${sh.url}/chats`, { waitUntil: "networkidle0" });
    await waitFor(() => p.url().includes(`/chats/${peopleGroup.id}`), "active user opens newest chat");

    const html = await p.content();
    assert.ok(!html.includes("—") && !html.includes("–"), "no em or en dashes in starter UI");
  } finally {
    await ctx.close();
    await sh.close();
  }
});

test("hosted notices: slim admin top bar, Hosting settings notices, resize disable, 409 conflict and first-click disable", async () => {
  const { createServer } = await import("node:http");
  const { setHosting } = await import("../server/src/hosting.ts");
  const SECRET = "e2e-hosting-notice-secret-012345";
  let hostedState: Record<string, unknown> = {
    workspace: "Lumen",
    url: "https://lumen.circlechat.co",
    status: "active",
    plan: "hosted",
    planLabel: "Hosted",
    monthly: 29,
    plans: [
      { id: "hosted", label: "Hosted", monthly: 29, maxAgents: 4, vcpu: 2, memoryGb: 4 },
      { id: "plus", label: "Hosted Plus", monthly: 79, maxAgents: 10, vcpu: 4, memoryGb: 8 },
    ],
    trialEndsAt: null,
    region: "Frankfurt",
    customDomain: null,
    lastBackupAt: "2026-12-03T03:00:00Z",
    backups: [],
    gateway: false,
    local: false,
    busy: null,
  };
  let planCalls = 0;
  let releasePlan: (() => void) | null = null;
  let planStatus = 409;
  const cp = createServer((req, res) => {
    if (req.headers.authorization !== `Bearer ${SECRET}`) {
      res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ error: "unauthorized" }));
      return;
    }
    if (req.url === "/api/hosted/inst_notice/" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(hostedState));
      return;
    }
    if (req.url === "/api/hosted/inst_notice/credits" && req.method === "GET") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ balanceEur: 10, low: false, empty: false, packs: [10] }));
      return;
    }
    if (req.url === "/api/hosted/inst_notice/portal" && req.method === "POST") {
      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ url: "https://billing.circlechat.test/portal" }));
      return;
    }
    if (req.url === "/api/hosted/inst_notice/plan" && req.method === "POST") {
      planCalls++;
      new Promise<void>((resolve) => {
        releasePlan = resolve;
      }).then(() => {
        res
          .writeHead(planStatus, { "content-type": "application/json" })
          .end(JSON.stringify(planStatus === 409 ? { error: "A move to a bigger server is already running." } : { ok: true }));
      });
      return;
    }
    res.writeHead(404, { "content-type": "application/json" }).end(JSON.stringify({ error: "not found" }));
  });
  await new Promise<void>((r) => cp.listen(0, "127.0.0.1", r));
  const cpUrl = `http://127.0.0.1:${(cp.address() as any).port}`;

  const hh = await startApp();
  const ctx = await browser.createBrowserContext();
  try {
    const owner = await setupOwner(hh);
    setHosting(hh.app, { consoleUrl: cpUrl, instanceId: "inst_notice", secret: SECRET });
    await owner.post("/api/users", { email: "mem@lumen.test", name: "Mo", role: "member", password: "member password" });
    const member = new Client(hh.url);
    await member.post("/api/login", { email: "mem@lumen.test", password: "member password" });

    const p = await ctx.newPage();
    await p.setViewport({ width: 1280, height: 860 });
    await p.setCookie({ name: "cc_session", value: owner.cookie.split("=")[1], url: hh.url });

    // 1. Old control plane without new fields: no top bar, no notice card, Upgrade enabled
    await p.goto(`${hh.url}/settings/hosting`, { waitUntil: "networkidle0" });
    await waitText(p, /Hosted, €29 a month[\s\S]*Move to Hosted Plus/, "Hosting settings loaded");
    assert.equal(await p.$(".hosting-bar"), null, "no top notice bar when fields absent");
    assert.equal(await p.$(".hosting-notice"), null, "no Hosting notice when fields absent");
    const upDisabledInitial = await p.$eval("button", () => {
      const b = [...document.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Upgrade") as HTMLButtonElement | undefined;
      return b?.disabled ?? true;
    });
    assert.equal(upDisabledInitial, false, "Upgrade button enabled initially");

    // 2. payment_failed_until: top notice bar + Hosting settings show message and billing button
    hostedState = { ...hostedState, payment_failed_until: "2026-12-10T23:59:59Z" };
    await p.goto(`${hh.url}/settings/hosting`, { waitUntil: "networkidle0" });
    await waitText(p, /Payment failed\. Update your card by 10 Dec 2026\./, "payment failed notice visible");
    const barText = await p.$eval(".hosting-bar.warn", (el) => el.textContent ?? "");
    assert.match(barText, /Payment failed\. Update your card by 10 Dec 2026\./);
    assert.match(barText, /Payment and invoices/);
    const cardText = await p.$eval(".hosting-notice.warn", (el) => el.textContent ?? "");
    assert.match(cardText, /Payment failed\. Update your card by 10 Dec 2026\./);
    assert.match(cardText, /Payment and invoices/);

    // The plan row says where to cancel, what a yearly customer pays, and when a cancelled plan ends
    assert.match(await p.evaluate(() => document.body.innerText), /Billed monthly\. You can cancel in Payment and invoices\./);
    hostedState = { ...hostedState, billingInterval: "year", priceDisplay: "€23.20 a month, billed yearly (€278.40)" };
    await p.goto(`${hh.url}/settings/hosting`, { waitUntil: "networkidle0" });
    await waitText(p, /Hosted, €23\.20 a month, billed yearly \(€278\.40\)[\s\S]*Billed yearly\./, "yearly price");
    hostedState = { ...hostedState, billingInterval: "month", cancelScheduledNotice: "Your plan ends on 2 Jan 2027. Your workspace stays on until then." };
    await p.goto(`${hh.url}/settings/hosting`, { waitUntil: "networkidle0" });
    await waitText(p, /Your plan ends on 2 Jan 2027\./, "cancelled plan");
    hostedState = { ...hostedState, cancelScheduledNotice: null };
    await p.goto(`${hh.url}/settings/hosting`, { waitUntil: "networkidle0" });

    // 3. Non-admin member never sees the slim top notice bar
    const memCtx = await browser.createBrowserContext();
    try {
      const mp = await memCtx.newPage();
      await mp.setViewport({ width: 1280, height: 860 });
      await mp.setCookie({ name: "cc_session", value: member.cookie.split("=")[1], url: hh.url });
      await mp.goto(`${hh.url}/chats`, { waitUntil: "networkidle0" });
      await new Promise((r) => setTimeout(r, 300));
      assert.equal(await mp.$(".hosting-bar"), null, "member never sees hosting notice bar");
    } finally {
      await memCtx.close();
    }

    // 4. resize_running: true shows notice in top bar + Hosting settings and disables Upgrade
    hostedState = { ...hostedState, payment_failed_until: null, resize_running: true };
    await p.goto(`${hh.url}/settings/hosting`, { waitUntil: "networkidle0" });
    await waitText(p, /Moving to a bigger server\. About 2 minutes\./, "resize notice visible");
    const resizeBar = await p.$eval(".hosting-bar.info", (el) => el.textContent ?? "");
    assert.match(resizeBar, /Moving to a bigger server\. About 2 minutes\./);
    const upDisabledResize = await p.evaluate(() => {
      const b = [...document.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Upgrade") as HTMLButtonElement | undefined;
      return b?.disabled ?? false;
    });
    assert.equal(upDisabledResize, true, "Upgrade disabled while resize_running is true");

    // 5. Upgrade asks first. Only the confirm starts it, once, also on a double click. A 409 shows its message
    hostedState = { ...hostedState, resize_running: false };
    planCalls = 0;
    planStatus = 409;
    await p.goto(`${hh.url}/settings/hosting`, { waitUntil: "networkidle0" });
    await waitText(p, /Move to Hosted Plus/, "ready to upgrade");
    const clickTwice = (label: string) =>
      p.evaluate((label) => {
        const b = [...document.querySelectorAll("button")].find((x) => x.textContent?.trim() === label) as HTMLButtonElement;
        b.click();
        b.click();
      }, label);
    await clickTwice("Upgrade");
    await waitText(p, /Upgrade to Hosted Plus\?[\s\S]*€79 a month[\s\S]*offline for about 1 to 2 minutes/, "the question with the price");
    await new Promise((r) => setTimeout(r, 300));
    assert.equal(planCalls, 0, "nothing starts before the confirm");
    await clickTwice("Upgrade to Hosted Plus");
    await waitFor(() => !!releasePlan, "plan request in flight");
    const disabledWhileInFlight = await p.evaluate(() => {
      const b = [...document.querySelectorAll("button")].find((x) => x.textContent?.trim() === "Upgrade to Hosted Plus") as HTMLButtonElement;
      return b.disabled;
    });
    assert.equal(disabledWhileInFlight, true, "confirm button disabled until the answer");
    assert.equal(planCalls, 1, "second click ignored while in flight");
    releasePlan!();
    await waitText(p, /A move to a bigger server is already running\./, "409 message shown");

    // Check phone layout has no horizontal overflow
    hostedState = { ...hostedState, payment_failed_until: "2026-12-10T23:59:59Z" };
    await p.setViewport({ width: 390, height: 844, isMobile: true, hasTouch: true });
    await p.goto(`${hh.url}/settings/hosting`, { waitUntil: "networkidle0" });
    await waitText(p, /Payment failed\. Update your card by 10 Dec 2026\./, "payment failed notice on phone");
    const phoneOverflow = await p.evaluate(() => document.documentElement.scrollWidth > window.innerWidth + 1);
    assert.equal(phoneOverflow, false, "Hosting notice fits at 390px");

    const html = await p.content();
    assert.ok(!html.includes("—") && !html.includes("–"), "no em or en dashes in Hosting notices");
  } finally {
    releasePlan?.();
    await ctx.close();
    await hh.close();
    await new Promise<void>((r) => {
      cp.closeAllConnections?.();
      cp.close(() => r());
    });
  }
});
