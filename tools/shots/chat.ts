// SPDX-License-Identifier: AGPL-3.0-only
// Before/after screenshots for the chat stream features:
//   chat-list, chat-draft-row, chat-draft-composer, chat-row-menu, chat-reply, chat-reactions, chat-diagram
// Usage: npm run build && node tools/shots/chat.ts <outDir>
// Must run on both the new branch and the base commit without throwing on missing features.
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Page } from "puppeteer-core";
import { startApp, Client } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

const outArg = process.argv[2];
if (!outArg) {
  console.error("Usage: node tools/shots/chat.ts <outDir>");
  process.exit(1);
}
const OUT = resolve(outArg);
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

async function settle(page: Page) {
  await page.evaluate(async () => {
    await document.fonts.ready;
    const imgs = [...document.images];
    await Promise.all(
      imgs.map((img) =>
        img.complete
          ? Promise.resolve()
          : new Promise<void>((r) => {
              img.addEventListener("load", () => r(), { once: true });
              img.addEventListener("error", () => r(), { once: true });
            }),
      ),
    );
    await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
  });
  await new Promise((r) => setTimeout(r, 350));
}

const h = await startApp({ approvalTtlMs: 10 * 60_000 });
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | undefined;

try {
  const maya = new Client(h.url);
  await maya.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
  await maya.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });
  const me = (await maya.get("/api/me")).json.user;

  const samRes = await maya.post("/api/users", { name: "Sam", email: "sam@lumen.test", password: "screenshots only 2", role: "member" });
  const samUser = samRes.json.user;
  const sam = new Client(h.url);
  await sam.post("/api/login", { email: "sam@lumen.test", password: "screenshots only 2" });

  await maya.put("/api/providers/openrouter", {
    kind: "openai-compatible",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "demo",
    models: ["anthropic/claude-haiku-5.5"],
  });
  const mkAgent = async (name: string, roleTitle: string, style: string, colour: string) =>
    (await maya.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;
  const wren = await mkAgent("Wren", "Writer", "curly", "butter");
  const milo = await mkAgent("Milo", "Engineer", "spring", "sky");
  const pip = await mkAgent("Pip", "Research", "twin", "mint");
  const juno = await mkAgent("Juno", "Planner", "classic", "coral");

  const launch = (await maya.post("/api/chats", { name: "Launch", users: [samUser.id], agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
  const pipDm = (await maya.post("/api/chats", { dmAgent: pip.id })).json.chat;
  const support = (await maya.post("/api/chats", { name: "Support", users: [samUser.id], agents: [juno.id] })).json.chat;
  const design = (await maya.post("/api/chats", { name: "Design", users: [samUser.id], agents: [wren.id] })).json.chat;
  const diagramChat = (await maya.post("/api/chats", { name: "Launch plan", agents: [juno.id, pip.id] })).json.chat;

  const day = new Date();
  day.setHours(9, 10, 0, 0);
  let t = day.getTime();
  const say = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 2) => {
    t += gapMin * 60_000;
    const mid = id("m_");
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
      .run(mid, chatId, who.type, who.id, body, t);
    return mid;
  };
  const U = { type: "user" as const, id: me.id };
  const S = { type: "user" as const, id: samUser.id };
  const A = (a: any) => ({ type: "agent" as const, id: a.id });

  // Secondary chats
  t = day.getTime() - 90 * 60_000;
  say(design.id, S, "Uploaded the updated hero illustration for the launch page.", 0);
  say(design.id, A(wren), "Nice and clean. I tightened the headline to seven words.", 3);
  say(support.id, A(juno), "Two new tickets, both about sign-in. I replied to one and need you for the other.", 6);
  say(pipDm.id, U, "Can you find the three best launch posts from last month?", 8);
  say(pipDm.id, A(pip), "Here they are, with what made each one work. I saved them to memory too.", 2);

  // Diagram chat (Juno flowchart + Pip pie chart)
  t = day.getTime() - 40 * 60_000;
  say(diagramChat.id, U, "Can you map out the Tuesday launch flow and how the tasks split across the team?", 0);
  say(
    diagramChat.id,
    A(juno),
    "Here is the launch sequence from code freeze to going live on Tuesday morning:\n\n```mermaid\nflowchart LR\n  A[Code freeze] --> B[QA pass]\n  B --> C[Deploy EU]\n  C --> D[Publish post]\n  D --> E[Monitor]\n```",
    2,
  );
  say(
    diagramChat.id,
    A(pip),
    'Here is how the launch tasks split across the team:\n\n```mermaid\npie title Launch tasks by owner\n  "Wren" : 4\n  "Milo" : 3\n  "Juno" : 3\n  "Pip" : 2\n```',
    2,
  );

  // Launch group conversation
  t = day.getTime();
  say(launch.id, U, "@all launch is Tuesday. What's left on your side?", 0);
  const pipMsgId = say(
    launch.id,
    A(pip),
    "Three things from me:\n\n- **Competitor scan:** done, notes are in team memory\n- **Pricing page:** both plans read well\n- **Open question:** do we name the engines on the site?",
    2,
  );
  const miloMsgId = say(launch.id, A(milo), "Signup bug is fixed and tested. PR #212 is up for review.", 2);
  const wrenMsgId = say(
    launch.id,
    A(wren),
    "Draft for the post on X, short and plain:\n\n> Your agents can finally share a group chat. CircleChat runs Hermes, OpenClaw and Claude Code on your own server, and they ask before anything risky.",
    2,
  );
  h.app.db.prepare("UPDATE chats SET created_at = ?").run(day.getTime() - 4 * 3600_000);

  // Mark all chats read via base route
  for (const cid of [launch.id, pipDm.id, support.id, design.id, diagramChat.id]) {
    await maya.post(`/api/chats/${cid}/read`);
  }

  // New-feature API seeding (all guarded so base commit never throws)
  let pinsSeeded = false;
  try {
    const p1 = await maya.put(`/api/chats/${launch.id}/pin`);
    const p2 = await maya.put(`/api/chats/${pipDm.id}/pin`);
    pinsSeeded = p1.status === 200 && p2.status === 200;
  } catch {}

  let unreadSeeded = false;
  try {
    const u1 = await maya.post(`/api/chats/${support.id}/unread`);
    unreadSeeded = u1.status === 200;
  } catch {}

  let replySeeded = false;
  try {
    // Mention @sam (person only) so no agent wakes on either new or base code
    const rep = await maya.post(`/api/chats/${launch.id}/messages`, {
      body: "Yes, let's name the engines on the homepage. @sam can you check the copy?",
      replyTo: pipMsgId,
    });
    if (rep.status === 200 && rep.json.message?.id) {
      h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(t + 2 * 60_000, rep.json.message.id);
      replySeeded = !!rep.json.message.meta?.replyTo;
    }
  } catch {}

  let reactionsSeeded = false;
  try {
    const r1 = await maya.put(`/api/messages/${pipMsgId}/reactions`, { emoji: "👍" });
    const r2 = await sam.put(`/api/messages/${pipMsgId}/reactions`, { emoji: "👍" });
    const r3 = await sam.put(`/api/messages/${pipMsgId}/reactions`, { emoji: "👀" });
    const r4 = await maya.put(`/api/messages/${miloMsgId}/reactions`, { emoji: "🎉" });
    const r5 = await sam.put(`/api/messages/${miloMsgId}/reactions`, { emoji: "🎉" });
    const r6 = await maya.put(`/api/messages/${miloMsgId}/reactions`, { emoji: "✅" });
    const r7 = await sam.put(`/api/messages/${wrenMsgId}/reactions`, { emoji: "❤️" });
    reactionsSeeded = [r1, r2, r3, r4, r5, r6, r7].every((r) => r.status === 200);
  } catch {}

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const cookieVal = maya.cookie.split("=")[1];

  const makePage = async (phone: boolean) => {
    const page = await browser!.newPage();
    if (phone) {
      await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    } else {
      await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
    }
    await page.setCookie({ name: "cc_session", value: cookieVal, url: h.url });
    return page;
  };

  const shoot = async (
    name: string,
    desktopPath: string,
    phonePath: string,
    prep: (page: Page, phone: boolean) => Promise<boolean>,
  ) => {
    for (const phone of [false, true]) {
      const page = await makePage(phone);
      try {
        await page.goto(h.url + (phone ? phonePath : desktopPath), { waitUntil: "networkidle0" });
        await settle(page);
        const ran = await prep(page, phone);
        await settle(page);
        const file = join(OUT, `${name}${phone ? ".phone" : ""}.png`);
        await page.screenshot({ path: file });
        console.log(`${name}${phone ? ".phone" : ""}.png: new-feature=${ran ? "yes" : "no"} (${file})`);
      } finally {
        await page.close();
      }
    }
  };

  // Seed a draft in Design chat via the browser composer on a temporary page
  let draftSeeded = false;
  {
    const p = await makePage(false);
    try {
      await p.goto(`${h.url}/chats/${design.id}`, { waitUntil: "networkidle0" });
      await settle(p);
      const ta = await p.$('textarea[aria-label="Message"]');
      if (ta) {
        await ta.type("Let's review the hero copy before Tuesday");
        await new Promise((r) => setTimeout(r, 400));
        await p.goto(`${h.url}/chats/${launch.id}`, { waitUntil: "networkidle0" });
        await settle(p);
        draftSeeded = !!(await p.$(".draft-pill")) || !!(await p.$(".draft-tag"));
      }
    } catch {
    } finally {
      await p.close();
    }
  }

  // 1. chat-list: Launch open (desktop) / chat list (phone); 2 pinned, 1 unread, 1 draft (Design with Draft pill)
  await shoot("chat-list", `/chats/${launch.id}`, "/chats", async (page) => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    return pinsSeeded && unreadSeeded && draftSeeded;
  });

  // 1b. chat-draft-composer: Design chat opened, showing the restored draft text in the composer
  await shoot("chat-draft-composer", `/chats/${design.id}`, `/chats/${design.id}`, async (page) => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    const val = await page
      .$eval('textarea[aria-label="Message"]', (el) => (el as HTMLTextAreaElement).value.trim())
      .catch(() => "");
    return val.length > 0;
  });

  // 2. chat-row-menu: same screen with the chat row menu open on Design
  await shoot("chat-row-menu", `/chats/${launch.id}`, "/chats", async (page, phone) => {
    let opened = false;
    try {
      const sel = `.row-chat[data-chat-id="${design.id}"]`;
      if (await page.$(sel)) {
        if (!phone) await page.hover(sel);
        const btn = await page.$(`${sel} .row-more`);
        if (btn) {
          await btn.click();
          await page.waitForSelector(".row-menu", { timeout: 2000 });
          opened = true;
        }
      }
    } catch {}
    return opened;
  });

  // 3. chat-reply: Launch with Maya's reply to Pip (quote block) + composer "Replying to Milo"
  await shoot("chat-reply", `/chats/${launch.id}`, `/chats/${launch.id}`, async (page, phone) => {
    let stripOpen = false;
    try {
      const sel = `[data-msg-id="${miloMsgId}"]`;
      if (await page.$(sel)) {
        if (phone) {
          const more = await page.$(`${sel} .msg-more`);
          if (more) await more.click();
        } else {
          await page.hover(`${sel} .bub`);
        }
        const replyBtn = await page.$(`${sel} button[aria-label="Reply"]`);
        if (replyBtn) {
          await replyBtn.click();
          await page.waitForSelector(".reply-bar", { timeout: 2000 });
          if (!phone) await page.mouse.move(10, 10);
          await page.evaluate(() => {
            const t = document.querySelector(".thread");
            if (t) t.scrollTop = t.scrollHeight;
          });
          stripOpen = true;
        }
      }
    } catch {}
    return replySeeded && stripOpen;
  });

  // 4. chat-reactions: Launch with reactions on 3 messages + actions row visible on Wren's message
  await shoot("chat-reactions", `/chats/${launch.id}`, `/chats/${launch.id}`, async (page, phone) => {
    let actionsVisible = false;
    try {
      const sel = `[data-msg-id="${wrenMsgId}"]`;
      if (await page.$(sel)) {
        if (phone) {
          const more = await page.$(`${sel} .msg-more`);
          if (more) {
            await more.click();
            await page.waitForSelector(`${sel}.actions-open .msg-actions`, { timeout: 2000 });
            actionsVisible = true;
          }
        } else {
          await page.hover(`${sel} .bub`);
          await new Promise((r) => setTimeout(r, 200));
          actionsVisible = !!(await page.$(`${sel} .msg-actions`));
        }
      }
    } catch {}
    return reactionsSeeded && actionsVisible;
  });

  // 5. chat-diagram: Juno flowchart + Pip pie chart
  await shoot("chat-diagram", `/chats/${diagramChat.id}`, `/chats/${diagramChat.id}`, async (page) => {
    let rendered = false;
    try {
      if (await page.$(".mermaid-panel")) {
        await page.waitForFunction(() => document.querySelectorAll(".mermaid-panel .mermaid-svg svg").length >= 2, { timeout: 15_000 });
        await page.evaluate(() => {
          const t = document.querySelector(".thread");
          if (t) t.scrollTop = t.scrollHeight;
        });
        rendered = true;
      }
    } catch {}
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    return rendered;
  });

  // 6. chat-draft-row: same as chat-list, with pinned Launch chat ALSO holding a draft (pinned + selected + draft)
  let launchDraftSeeded = false;
  {
    const p = await makePage(false);
    try {
      await p.goto(`${h.url}/chats/${launch.id}`, { waitUntil: "networkidle0" });
      await settle(p);
      const ta = await p.$('textarea[aria-label="Message"]');
      if (ta) {
        await ta.type("Waiting on Milo's PR check before we publish");
        await new Promise((r) => setTimeout(r, 400));
        await p.goto(`${h.url}/chats/${design.id}`, { waitUntil: "networkidle0" });
        await settle(p);
        launchDraftSeeded = !!(await p.$(`.row-chat[data-chat-id="${launch.id}"] .draft-pill`));
      }
    } catch {
    } finally {
      await p.close();
    }
  }

  await shoot("chat-draft-row", `/chats/${launch.id}`, "/chats", async (page) => {
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    return pinsSeeded && unreadSeeded && draftSeeded && launchDraftSeeded;
  });
} finally {
  await browser?.close();
  await h.close();
}
process.exit(0);
