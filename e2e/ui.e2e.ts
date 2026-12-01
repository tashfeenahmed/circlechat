// SPDX-License-Identifier: AGPL-3.0-only
// Browser end-to-end tests: real server + built web app + real ACP agent processes,
// driven through the installed Chrome. Run: npm run build && node --test e2e/ui.e2e.ts
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { writeFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { startApp, Client, waitFor, type Harness } from "../test/helpers.ts";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
let h: Harness, browser: Browser, page: Page, api: Client;

const text = (p: Page) => p.evaluate(() => document.body.innerText);
const waitText = (p: Page, re: RegExp, what: string, ms = 20_000) => waitFor(async () => re.test(await text(p)), what, ms, 150);

before(async () => {
  h = await startApp({ approvalTtlMs: 60_000 });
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
    setter.call(el, "2026-12-20T18:00");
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
  const [out] = await page.$$("xpath/.//button[contains(., 'Sign out')]");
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
