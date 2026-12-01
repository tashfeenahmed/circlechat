// SPDX-License-Identifier: AGPL-3.0-only
// Feature screenshots for stream "routines" (desktop 1440x900 @2x and phone 390x844 @3x).
// Runs on both the new branch and the base commit (new-feature steps degrade gracefully).
//   npm run build && node tools/shots/routines.ts <outDir>
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Page } from "puppeteer-core";
import { startApp, Client, waitFor } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

const outArg = process.argv[2];
if (!outArg) {
  console.error("Usage: node tools/shots/routines.ts <outDir>");
  process.exit(1);
}
const OUT = resolve(outArg);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

const h = await startApp({ approvalTtlMs: 10 * 60_000 });
const c = new Client(h.url);
await c.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
await c.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
try {
  await c.patch("/api/me", { tz: "Europe/Dublin" });
} catch {}

await c.put("/api/providers/openrouter", {
  kind: "openai-compatible",
  label: "OpenRouter",
  baseUrl: "https://openrouter.ai/api/v1",
  apiKey: "demo",
  models: ["anthropic/claude-haiku-5.5"],
});

const makeAgent = async (name: string, roleTitle: string, style: string, colour: string) =>
  (await c.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;

const wren = await makeAgent("Wren", "Writer", "leafy", "butter");
const milo = await makeAgent("Milo", "Engineer", "classic", "sky");
const pip = await makeAgent("Pip", "Research", "twin", "mint");
const juno = await makeAgent("Juno", "Planner", "curly", "coral");

const launch = (await c.post("/api/chats", { name: "Launch", agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
const junoDm = (await c.post("/api/chats", { dmAgent: juno.id })).json.chat;
const support = (await c.post("/api/chats", { name: "Support", agents: [juno.id] })).json.chat;

const me = (await c.get("/api/me")).json.user;
const baseDay = new Date();
baseDay.setHours(9, 10, 0, 0);
let clock = baseDay.getTime();
const insertText = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 2) => {
  clock += gapMin * 60_000;
  const mid = id("m_");
  h.app.db
    .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
    .run(mid, chatId, who.type, who.id, body, clock);
  return { id: mid, ts: clock };
};
const U = { type: "user" as const, id: me.id };
const A = (a: any) => ({ type: "agent" as const, id: a.id });

// Shared baseline messages across chats
insertText(launch.id, U, "@all launch is Tuesday. What's left on your side?", 0);
insertText(launch.id, A(milo), "Signup fix is merged and tested. Ready for the cut.", 2);
insertText(launch.id, A(wren), "Release notes and welcome email are drafted and ready for review.", 2);

insertText(support.id, U, "Can you keep an eye on urgent sign-in tickets during launch week?", 1);
insertText(support.id, A(juno), "On it. Two tickets came in this morning, one is resolved and the other is waiting on logs.", 2);

h.app.db.prepare("UPDATE chats SET created_at = ?").run(baseDay.getTime() - 3 * 3600_000);

// Feature detection flags
let hasChatCard = false;
let hasReminderCard = false;
let hasPanelSchedules = false;
let hasPausedNotice = false;
let hasNewTriggers = false;

// 1. DM with Juno: "Every weekday at 8, send me a summary of new support tickets."
let junoSchedId = "";
try {
  const ask = (
    await c.post(`/api/chats/${junoDm.id}/messages`, {
      body: '!tool schedule_create {"name":"Support ticket summary","prompt":"Summarise new support tickets opened since yesterday with owner and priority.","cron":"0 8 * * 1-5","tz":"Europe/Dublin"}',
    })
  ).json.message;
  await waitFor(
    async () => (await c.get(`/api/chats/${junoDm.id}/messages`)).json.messages.some((m: any) => m.authorType === "agent" && m.kind === "text" && m.ts > ask.ts),
    "juno reply",
    15_000,
  );
  const dmMsgs = (await c.get(`/api/chats/${junoDm.id}/messages`)).json.messages;
  const card = dmMsgs.find((m: any) => m.kind === "schedule");
  h.app.db.prepare("DELETE FROM messages WHERE chat_id = ? AND kind = 'text'").run(junoDm.id);
  const qMsg = insertText(junoDm.id, U, "Every weekday at 8, send me a summary of new support tickets.", 2);
  if (card) {
    hasChatCard = true;
    junoSchedId = card.meta?.triggerId ?? "";
    h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(qMsg.ts + 25_000, card.id);
    clock = qMsg.ts + 25_000;
    insertText(junoDm.id, A(juno), "Done. I set up Support ticket summary for weekdays at 08:00, Europe/Dublin.", 1);
  } else {
    insertText(junoDm.id, A(juno), "I can send a summary of new support tickets every weekday at 08:00. Ask a builder to add a schedule in Settings.", 1);
  }
} catch {
  insertText(junoDm.id, U, "Every weekday at 8, send me a summary of new support tickets.", 2);
  insertText(junoDm.id, A(juno), "I can send a summary of new support tickets every weekday at 08:00. Ask a builder to add a schedule in Settings.", 1);
}

// 2. Launch group: Maya asks Pip "remind me in 20 minutes to call Sam" + a second paused schedule for the chat info panel
let launchRemId = "";
let launchPausedId = "";
try {
  const in20 = new Date(Date.now() + 20 * 60_000).toISOString();
  const ask = (
    await c.post(`/api/chats/${launch.id}/messages`, {
      body: `@pip\n!tool schedule_create ${JSON.stringify({ name: "Call Sam", prompt: "Remind Maya to call Sam about the launch announcement.", at: in20, tz: "Europe/Dublin" })}`,
    })
  ).json.message;
  await waitFor(
    async () => (await c.get(`/api/chats/${launch.id}/messages`)).json.messages.some((m: any) => m.authorType === "agent" && m.authorId === pip.id && m.kind === "text" && m.ts > ask.ts),
    "pip reply",
    15_000,
  );
  const lMsgs = (await c.get(`/api/chats/${launch.id}/messages`)).json.messages;
  const remCard = lMsgs.find((m: any) => m.kind === "schedule" && m.authorId === pip.id);
  // Remove raw directive and mock echo
  h.app.db.prepare("DELETE FROM messages WHERE id = ?").run(ask.id);
  h.app.db.prepare("DELETE FROM messages WHERE chat_id = ? AND author_id = ? AND kind = 'text' AND ts > ?").run(launch.id, pip.id, ask.ts);
  const askClean = insertText(launch.id, U, "@pip remind me in 20 minutes to call Sam", 2);
  if (remCard) {
    hasReminderCard = true;
    launchRemId = remCard.meta?.triggerId ?? "";
    h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(askClean.ts + 20_000, remCard.id);
    clock = askClean.ts + 20_000;
    insertText(launch.id, A(pip), "Set up a one-off reminder to call Sam in 20 minutes.", 1);
  } else {
    insertText(launch.id, A(pip), "I will remind you in 20 minutes to call Sam.", 1);
  }
} catch {
  insertText(launch.id, U, "@pip remind me in 20 minutes to call Sam", 2);
  insertText(launch.id, A(pip), "I will remind you in 20 minutes to call Sam.", 1);
}

// Add a second schedule in Launch (paused) so the info panel lists 2 schedules, 1 paused
try {
  const s2 = await c.post("/api/triggers", {
    kind: "schedule",
    name: "Evening launch recap",
    schedule: "0 17 * * 1-5",
    tz: "Europe/Dublin",
    chatId: launch.id,
    agentId: wren.id,
    prompt: "Post a brief end-of-day recap of launch blockers.",
    enabled: false,
  });
  if (s2.status === 200 && s2.json?.trigger?.id) {
    launchPausedId = s2.json.trigger.id;
    const schedRes = await c.get(`/api/chats/${launch.id}/schedules`);
    if (schedRes.status === 200 && Array.isArray(schedRes.json?.schedules) && schedRes.json.schedules.length >= 2) {
      hasPanelSchedules = true;
    }
  }
} catch {}

// 3. Five triggers for Settings > Triggers (remove the chat-panel demo schedules only after we take chat shots, or create clean 5 triggers for settings)
// Let's keep the 5 exact triggers required for routine-settings-list and remove temporary ones right before taking settings shots!
const prepareSettingsTriggers = async () => {
  // Remove any earlier triggers so Settings > Triggers has exactly the five required items
  const existing = (await c.get("/api/triggers")).json.triggers ?? [];
  for (const t of existing) await c.del(`/api/triggers/${t.id}`);

  // 1) Webhook
  await c.post("/api/triggers", {
    kind: "webhook",
    name: "New GitHub issue",
    secret: "demo-secret",
    filter: { event: "issues", action: "opened" },
    chatId: launch.id,
    agentId: milo.id,
    prompt: "Triage #{{issue.number}} {{issue.title}} and suggest a fix.",
  });

  // 2) Weekday schedule with zone and next run
  const weekday = await c.post("/api/triggers", {
    kind: "schedule",
    name: "Morning brief",
    schedule: "0 8 * * 1-5",
    tz: "Europe/Dublin",
    chatId: launch.id,
    agentId: wren.id,
    prompt: "Share the morning priorities and open blockers.",
  });
  if (weekday.json?.trigger?.tz === "Europe/Dublin") hasNewTriggers = true;

  // 3) Schedule with an end date (5 days from now)
  const futureEnd = Date.now() + 5 * 86400_000;
  await c.post("/api/triggers", {
    kind: "schedule",
    name: "Launch week check-in",
    schedule: "0 9 * * *",
    tz: "Europe/Dublin",
    untilTs: futureEnd,
    chatId: launch.id,
    agentId: juno.id,
    prompt: "Check launch metrics and flag any surprises.",
  });

  // 4) Ended schedule
  const pastEnd = Date.now() - 2 * 86400_000;
  const endedRes = await c.post("/api/triggers", {
    kind: "schedule",
    name: "Beta feedback wrap",
    schedule: "0 10 * * 1-5",
    tz: "Europe/Dublin",
    untilTs: pastEnd,
    chatId: launch.id,
    agentId: pip.id,
    prompt: "Summarise beta user notes.",
  });
  if (endedRes.json?.trigger?.id) {
    try {
      h.app.triggers.tick(new Date());
      const cur = (await c.get("/api/triggers")).json.triggers.find((x: any) => x.id === endedRes.json.trigger.id);
      if (cur && cur.enabled) await c.patch(`/api/triggers/${cur.id}`, { enabled: false });
    } catch {}
  }

  // 5) Paused after 5 failed runs (also posts the real paused notice in Support chat!)
  const failRes = await c.post("/api/triggers", {
    kind: "schedule",
    name: "Support SLA monitor",
    schedule: "0 * * * *",
    tz: "America/New_York",
    chatId: support.id,
    agentId: juno.id,
    prompt: "Check tickets waiting longer than two hours.",
  });
  const failId = failRes.json?.trigger?.id;
  if (failId) {
    try {
      await c.patch(`/api/agents/${juno.id}`, { budgetCents: 1 });
      h.app.svc.addUsage(juno.id, 100, 20_000);
      for (let hr = 1; hr <= 5; hr++) {
        h.app.triggers.tick(new Date(`2026-12-06T0${hr}:00:00Z`));
      }
      await new Promise((r) => setTimeout(r, 300));
      await c.patch(`/api/agents/${juno.id}`, { budgetCents: 0 });
      h.app.db.prepare("DELETE FROM usage WHERE agent_id = ?").run(juno.id);
      await c.post(`/api/agents/${juno.id}/pause`);
      // Clean intermediate budget & trigger pill noise in Support so only realistic conversation + paused notice remain
      h.app.db.prepare("DELETE FROM messages WHERE chat_id = ? AND (kind = 'trigger' OR json_extract(meta, '$.reason') = 'budget')").run(support.id);
      const sMsgs = (await c.get(`/api/chats/${support.id}/messages`)).json.messages;
      hasPausedNotice = sMsgs.some((m: any) => m.kind === "system" && m.meta?.reason === "trigger_paused");
    } catch {}
  }
};

// Wait for fonts, images, and settled layout/animations
async function waitSettled(page: Page): Promise<void> {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const imgs = [...document.querySelectorAll("img")];
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>((res) => {
              img.addEventListener("load", () => res(), { once: true });
              img.addEventListener("error", () => res(), { once: true });
              setTimeout(res, 2000);
            }),
      ),
    );
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await new Promise((r) => setTimeout(r, 400));
}

const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
try {
  const cookieVal = c.cookie.split("=")[1];
  const takePair = async (name: string, path: string, featureRan: boolean, prep?: (page: Page, phone: boolean) => Promise<void>) => {
    for (const [suffix, vp] of [
      ["", { width: 1440, height: 900, deviceScaleFactor: 2, isMobile: false, hasTouch: false }],
      [".phone", { width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true }],
    ] as const) {
      const page = await browser.newPage();
      try {
        await page.setViewport(vp);
        await page.setCookie({ name: "cc_session", value: cookieVal, url: h.url });
        await page.goto(h.url + path, { waitUntil: "networkidle0" });
        await waitSettled(page);
        if (prep) {
          await prep(page, suffix === ".phone");
          await waitSettled(page);
        }
        await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
        await waitSettled(page);
        const file = join(OUT, `${name}${suffix}.png`);
        await page.screenshot({ path: file });
        console.log(`${name}${suffix}.png: new-feature=${featureRan ? "yes" : "no"} (${file})`);
      } finally {
        await page.close();
      }
    }
  };

  // Screen 1: routine-chat-card
  await takePair("routine-chat-card", `/chats/${junoDm.id}`, hasChatCard);

  // Screen 2: routine-reminder
  await takePair("routine-reminder", `/chats/${launch.id}`, hasReminderCard);

  // Screen 3: routine-chat-panel
  await takePair("routine-chat-panel", `/chats/${launch.id}?info=1`, hasPanelSchedules, async (page) => {
    // Scroll info drawer slightly if needed so Schedules section is clearly in frame
    await page.evaluate(() => {
      const el = document.querySelector(".drawer-p");
      const sect = [...document.querySelectorAll(".drawer-p .sect")].find((x) => x.textContent?.trim() === "Schedules");
      if (el && sect) sect.scrollIntoView({ block: "center" });
    });
  });

  // Prepare the 5 triggers + paused notice in Support
  await prepareSettingsTriggers();

  // Screen 4: routine-settings-list
  await takePair("routine-settings-list", "/settings/triggers", hasNewTriggers);

  // Screen 5: routine-settings-form
  let formFeatureRan = false;
  await takePair("routine-settings-form", "/settings/triggers", hasNewTriggers, async (page) => {
    const [newBtn] = await page.$$("xpath/.//button[contains(., 'New trigger')]");
    if (!newBtn) return;
    await newBtn.click();
    await page.waitForSelector(".modal", { timeout: 5000 });
    const [schedSeg] = await page.$$("xpath/.//div[contains(@class,'modal')]//span[@role='radio' and contains(., 'Schedule')]");
    if (schedSeg) await schedSeg.click();
    await new Promise((r) => setTimeout(r, 150));
    const nameInput = await page.$('.modal input[placeholder="Morning brief"]');
    if (nameInput) await nameInput.type("Morning brief");
    const selects = await page.$$(".modal select");
    if (selects[0]) {
      await selects[0].select(launch.id);
      await new Promise((r) => setTimeout(r, 150));
    }
    const selects2 = await page.$$(".modal select");
    if (selects2[1]) await selects2[1].select(wren.id);

    // New feature controls (guarded so base commit succeeds cleanly)
    try {
      const repeatSel = await page.$('.modal select[aria-label="Repeat"]');
      if (repeatSel) {
        await repeatSel.select("weekdays");
        formFeatureRan = true;
      }
      const timeInput = await page.$('.modal input[aria-label="Time"]');
      if (timeInput) {
        await page.evaluate(() => {
          const el = document.querySelector('.modal input[aria-label="Time"]') as HTMLInputElement;
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
          setter.call(el, "08:00");
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        });
      }
      const tzInput = await page.$('.modal input[aria-label="Time zone"]');
      if (tzInput) {
        await tzInput.click();
        await tzInput.type("Europe/Dublin");
        const opt = await page.$(".tz-opt");
        if (opt) await opt.click();
      }
      const endInput = await page.$('.modal input[aria-label="Ends"]');
      if (endInput) {
        const endDate = new Date(Date.now() + 5 * 86400_000);
        const pad = (n: number) => String(n).padStart(2, "0");
        const val = `${endDate.getFullYear()}-${pad(endDate.getMonth() + 1)}-${pad(endDate.getDate())}T18:00`;
        await page.evaluate((v) => {
          const el = document.querySelector('.modal input[aria-label="Ends"]') as HTMLInputElement;
          const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, "value")!.set!;
          setter.call(el, v);
          el.dispatchEvent(new Event("input", { bubbles: true }));
          el.dispatchEvent(new Event("change", { bubbles: true }));
        }, val);
      }
    } catch {}
    const promptTa = await page.$(".modal textarea");
    if (promptTa) await promptTa.type("Share the morning priorities and open blockers.");
  });
  void formFeatureRan, junoSchedId, launchRemId, launchPausedId;

  // Screen 6: routine-paused-message
  await takePair("routine-paused-message", `/chats/${support.id}`, hasPausedNotice);
} finally {
  await browser.close();
  await h.close();
}
process.exit(0);
