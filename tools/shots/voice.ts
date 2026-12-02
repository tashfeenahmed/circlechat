// SPDX-License-Identifier: AGPL-3.0-only
// Voice feature screenshots (desktop 1440x900@2x and phone 390x844@3x).
// Runs cleanly on both the base commit ("before") and the fix-voice branch ("after").
// Usage: npm run build && node tools/shots/voice.ts <outDir>
import { mkdirSync } from "node:fs";
import { join, resolve } from "node:path";
import puppeteer, { type Page } from "puppeteer-core";
import { startApp, Client } from "../../test/helpers.ts";
import { id } from "../../server/src/crypto.ts";

const OUT = resolve(process.argv[2] ?? join(import.meta.dirname, "..", "..", "docs", "screenshots", "voice"));
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
mkdirSync(OUT, { recursive: true });

const h = await startApp({ approvalTtlMs: 10 * 60_000 });
let browser: Awaited<ReturnType<typeof puppeteer.launch>> | null = null;

try {
  const c = new Client(h.url);
  await c.post("/api/setup", { workspace: "Lumen", name: "Maya", email: "maya@lumen.test", password: "screenshots only" });
  await c.post("/api/login", { email: "maya@lumen.test", password: "screenshots only" });

  await c.put("/api/providers/openrouter", {
    kind: "openai-compatible",
    label: "OpenRouter",
    baseUrl: "https://openrouter.ai/api/v1",
    apiKey: "demo",
    models: ["anthropic/claude-haiku-5.5"],
  });

  const agent = async (name: string, roleTitle: string, style: string, colour: string) =>
    (await c.post("/api/agents", { name, handle: name.toLowerCase(), roleTitle, style, colour, engine: "mock", sandbox: "local", autonomy: "act" })).json.agent;
  const wren = await agent("Wren", "Writer", "leafy", "butter");
  const milo = await agent("Milo", "Engineer", "classic", "sky");
  const pip = await agent("Pip", "Research", "twin", "mint");
  const juno = await agent("Juno", "Planner", "curly", "coral");

  const launch = (await c.post("/api/chats", { name: "Launch", agents: [wren.id, milo.id, pip.id, juno.id] })).json.chat;
  const wrenDm = (await c.post("/api/chats", { dmAgent: wren.id })).json.chat;
  const pipDm = (await c.post("/api/chats", { dmAgent: pip.id })).json.chat;
  const support = (await c.post("/api/chats", { name: "Support", agents: [juno.id] })).json.chat;

  const me = (await c.get("/api/me")).json.user;
  const day = new Date();
  day.setHours(9, 4, 0, 0);
  let t = day.getTime();
  const say = (chatId: string, who: { type: "user" | "agent"; id: string }, body: string, gapMin = 2) => {
    t += gapMin * 60_000;
    h.app.db
      .prepare("INSERT INTO messages(id, chat_id, author_type, author_id, kind, body, meta, ts) VALUES(?,?,?,?, 'text', ?, '{}', ?)")
      .run(id("m_"), chatId, who.type, who.id, body, t);
  };
  const U = { type: "user" as const, id: me.id };
  const A = (a: any) => ({ type: "agent" as const, id: a.id });

  say(launch.id, U, "@all launch is Tuesday. What's left on your side?");
  say(
    launch.id,
    A(pip),
    "Three things from me:\n\n- **Competitor scan:** done, notes are in team memory\n- **Pricing page:** both plans read well\n- **Open question:** do we name the engines on the site?",
    2,
  );
  say(launch.id, A(milo), "Signup bug is fixed and tested. PR #212 is up for review.", 2);
  say(
    launch.id,
    A(wren),
    "Draft for the post on X, short and plain:\n\n> Your agents can finally share a group chat. CircleChat runs Hermes, OpenClaw and Claude Code on your own server, and they ask before anything risky.",
    2,
  );

  t = day.getTime() - 40 * 60_000;
  say(wrenDm.id, U, "Can you tighten the launch announcement to two crisp sentences?", 0);
  say(
    wrenDm.id,
    A(wren),
    "Here is a tighter version:\n\nYour agents can finally share a group chat. CircleChat runs Hermes, OpenClaw and Claude Code on your own server, and they ask before anything risky.",
    2,
  );
  const wrenSeededTs = t;
  say(pipDm.id, U, "Can you find the three best launch posts from last month?", 4);
  say(pipDm.id, A(pip), "Here they are, with what made each one work. I saved them to memory too.", 2);
  say(support.id, A(juno), "Two new tickets, both about sign-in. I replied to one and need you for the other.", 4);
  h.app.db.prepare("UPDATE chats SET created_at = ?").run(day.getTime() - 3 * 3600_000);

  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  const cookieVal = c.cookie.split("=")[1];

  async function makePage(phone: boolean): Promise<Page> {
    const page = await browser!.newPage();
    if (phone) {
      await page.setViewport({ width: 390, height: 844, deviceScaleFactor: 3, isMobile: true, hasTouch: true });
    } else {
      await page.setViewport({ width: 1440, height: 900, deviceScaleFactor: 2 });
    }
    await page.setCookie({ name: "cc_session", value: cookieVal, url: h.url });
    await page.evaluateOnNewDocument((userId: string) => {
      // Stub browser Web Speech APIs so voice states can be driven deterministically.
      const recs: any[] = [];
      const spoken: any[] = [];
      const voices = [
        { voiceURI: "voice-samantha", name: "Samantha", lang: "en-US", default: true, localService: true },
        { voiceURI: "voice-daniel", name: "Daniel", lang: "en-GB", default: false, localService: true },
        { voiceURI: "voice-amelie", name: "Amelie", lang: "fr-FR", default: false, localService: true },
        { voiceURI: "voice-anna", name: "Anna", lang: "de-DE", default: false, localService: true },
      ];
      (window as any).__shotVoice = { recs, spoken };
      // Natural voice-note waveform envelope for deterministic waveform screenshots.
      (window as any).__shotWaveBars = [
        0.1, 0.14, 0.12, 0.22, 0.35, 0.52, 0.44, 0.28, 0.18, 0.12, 0.16, 0.3, 0.64, 0.82, 0.71, 0.48, 0.36, 0.55, 0.68, 0.42, 0.22, 0.15, 0.18, 0.46, 0.78, 0.9, 0.62, 0.38, 0.26, 0.52, 0.74, 0.66, 0.4, 0.24, 0.16, 0.32, 0.58, 0.84, 0.68, 0.45, 0.3, 0.2,
      ];
      (window as any).__shotMicLevel = 0.68;
      class FakeRecognition {
        lang = "en-US";
        continuous = false;
        interimResults = false;
        onstart: any = null;
        onend: any = null;
        onerror: any = null;
        onresult: any = null;
        constructor() {
          recs.push(this);
        }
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
        lang = "en-US";
        rate = 1;
        voice: any = null;
        onstart: any = null;
        onend: any = null;
        onerror: any = null;
        constructor(txt: string) {
          this.text = txt;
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
          },
          getVoices: () => voices,
          addEventListener() {},
          removeEventListener() {},
        },
      });
      try {
        for (const k of Object.keys(localStorage)) {
          if (k.startsWith("cc:draft:")) localStorage.removeItem(k);
        }
        localStorage.setItem(`cc:voice:notice:${userId}`, "1");
        localStorage.setItem(
          `cc:voice:settings:${userId}`,
          JSON.stringify({ recognitionLang: "en-US", voiceUri: "voice-samantha", rate: 1.1, autoRead: false }),
        );
      } catch {}
    }, me.id);
    return page;
  }

  async function settle(page: Page) {
    await page.evaluate(async () => {
      if (document.fonts?.ready) await document.fonts.ready;
      const imgs = [...document.querySelectorAll("img")];
      await Promise.all(
        imgs.map((img) =>
          img.complete
            ? Promise.resolve()
            : new Promise<void>((resolve) => {
                img.addEventListener("load", () => resolve(), { once: true });
                img.addEventListener("error", () => resolve(), { once: true });
                setTimeout(resolve, 2000);
              }),
        ),
      );
      // Pause infinite CSS animations cleanly at their resting keyframe for deterministic screenshots
      const style = document.getElementById("__shot-no-anim") ?? document.createElement("style");
      style.id = "__shot-no-anim";
      style.textContent = "*, *::before, *::after { transition-duration: 0s !important; animation-play-state: paused !important; }";
      if (!style.parentNode) document.head.appendChild(style);
      await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
    });
    await new Promise((r) => setTimeout(r, 250));
  }

  async function capture(name: string, path: string, prep?: (page: Page, phone: boolean) => Promise<boolean>) {
    for (const phone of [false, true]) {
      const page = await makePage(phone);
      let newRan = false;
      try {
        await page.goto(h.url + path, { waitUntil: "networkidle0" });
        await new Promise((r) => setTimeout(r, 450));
        if (prep) {
          try {
            newRan = await prep(page, phone);
          } catch {
            newRan = false;
          }
        }
        await settle(page);
        const file = join(OUT, phone ? `${name}.phone.png` : `${name}.png`);
        await page.screenshot({ path: file });
        console.log(`wrote ${file} (new-feature: ${newRan ? "yes" : "no"})`);
      } finally {
        await page.close();
      }
    }
  }

  // 1. composer-mic: idle composer with the mic button
  await capture("composer-mic", `/chats/${launch.id}`, async (page) => {
    const mic = await page.$('button[aria-label="Dictate"]');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    return Boolean(mic);
  });

  // 2. composer-listening: in-place waveform row in the composer (falls back to old voice-bar on base)
  await capture("composer-listening", `/chats/${launch.id}`, async (page) => {
    const mic = await page.$('button[aria-label="Dictate"]');
    if (!mic) return false;
    await mic.click();
    await page.waitForSelector(".voice-wave, .voice-bar", { timeout: 3000 });
    const hasWave = Boolean(await page.$(".voice-wave"));
    if (hasWave) {
      await new Promise((r) => setTimeout(r, 1100));
      await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
      return true;
    }
    // Base commit fallback: emit interim text in the old listening bar
    await page.evaluate(() => {
      const rec = (window as any).__shotVoice.recs.at(-1);
      rec?.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: false, length: 1, 0: { transcript: "Let's ship it right after Milo merges PR 212" } }],
      });
    });
    await new Promise((r) => setTimeout(r, 150));
    return false;
  });

  // 3. composer-transcribed: after tapping Done, full transcription is inserted in the text field
  await capture("composer-transcribed", `/chats/${launch.id}`, async (page) => {
    const mic = await page.$('button[aria-label="Dictate"]');
    if (!mic) return false;
    const box = await page.$('textarea[aria-label="Message"]');
    if (box) await box.type("Love the draft. ");
    await mic.click();
    await page.waitForSelector(".voice-wave, .voice-bar", { timeout: 3000 });
    await page.evaluate(() => {
      const rec = (window as any).__shotVoice.recs.at(-1);
      rec?.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, length: 1, 0: { transcript: "Let's ship it right after Milo merges PR 212." } }],
      });
    });
    const doneBtn = await page.$('button[aria-label="Done"]');
    if (doneBtn) {
      await doneBtn.click();
      await page.waitForSelector('textarea[aria-label="Message"]', { timeout: 3000 });
      await new Promise((r) => setTimeout(r, 120));
      return true;
    }
    const stopBtn = await page.$(".voice-bar-stop");
    if (stopBtn) await stopBtn.click();
    await new Promise((r) => setTimeout(r, 120));
    return false;
  });

  // 4. message-actions: floating actions pill on Wren's message only, none on others
  await capture("message-actions", `/chats/${launch.id}`, async (page, phone) => {
    const agentMsgs = await page.$$(".m:not(.me)");
    if (!agentMsgs.length) return false;
    const target = agentMsgs[agentMsgs.length - 1];
    if (phone) {
      const more = await target.$(".msg-more");
      if (more) await more.click();
      else return false;
    } else {
      const bub = await target.$(".bub");
      if (bub) await bub.hover();
      else return false;
    }
    await new Promise((r) => setTimeout(r, 150));
    return Boolean(await page.$(".msg-actions.floating"));
  });

  // 5. message-read-aloud: agent message being read (speaking mark + floating pill with Stop)
  await capture("message-read-aloud", `/chats/${launch.id}`, async (page) => {
    const msgs = await page.$$('.m:not(.me) button[aria-label="Read aloud"]');
    if (!msgs.length) return false;
    const targetBtn = msgs[msgs.length - 1];
    await page.evaluate((el) => (el as HTMLButtonElement).click(), targetBtn);
    await page.waitForSelector(".m.is-speaking .speaking-mark", { timeout: 3000 });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    await new Promise((r) => setTimeout(r, 120));
    return Boolean(await page.$(".m.is-speaking .msg-actions.floating"));
  });

  // 6. voice-mode-listening: dark phone-call screen in Listening state
  await capture("voice-mode-listening", `/chats/${wrenDm.id}`, async (page) => {
    const btn = await page.$('button[aria-label="Voice mode"]');
    if (!btn) return false;
    await btn.click();
    await page.waitForSelector(".vm-sheet.st-listening", { timeout: 4000 });
    await new Promise((r) => setTimeout(r, 1100));
    await page.evaluate(() => {
      const rec = (window as any).__shotVoice.recs.at(-1);
      rec?.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: false, length: 1, 0: { transcript: "Can you read the launch post draft once more?" } }],
      });
    });
    await new Promise((r) => setTimeout(r, 180));
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    return Boolean(await page.$(".vm-sheet.vm-call"));
  });

  // 7. voice-mode-minimised: floating call bar pill over the chat after tapping Show chat
  await capture("voice-mode-minimised", `/chats/${wrenDm.id}`, async (page) => {
    const btn = await page.$('button[aria-label="Voice mode"]');
    if (!btn) return false;
    await btn.click();
    await page.waitForSelector(".vm-sheet.st-listening", { timeout: 4000 });
    await new Promise((r) => setTimeout(r, 1100));
    const showChat = await page.$('button[aria-label="Show chat"]');
    if (!showChat) return false;
    await showChat.click();
    await page.waitForSelector(".vm-call-bar", { timeout: 3000 });
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    return true;
  });

  // 8. voice-mode-speaking: dark phone-call screen in Speaking state
  await capture("voice-mode-speaking", `/chats/${wrenDm.id}`, async (page) => {
    h.app.db.prepare("DELETE FROM messages WHERE chat_id = ? AND ts > ?").run(wrenDm.id, wrenSeededTs);
    await c.post(`/api/agents/${wren.id}/pause`);
    const btn = await page.$('button[aria-label="Voice mode"]');
    if (!btn) return false;
    await btn.click();
    await page.waitForSelector(".vm-sheet.st-listening", { timeout: 4000 });
    await page.evaluate(() => {
      const rec = (window as any).__shotVoice.recs.at(-1);
      rec?.onresult?.({
        resultIndex: 0,
        results: [{ isFinal: true, length: 1, 0: { transcript: "How is Tuesday's launch post looking?" } }],
      });
    });
    await page.waitForSelector(".vm-sheet.st-thinking", { timeout: 4000 });
    h.app.svc.post({
      chatId: wrenDm.id,
      authorType: "agent",
      authorId: wren.id,
      body: "The draft is ready. Short and plain: your agents share a group chat, run on your own server, and ask before anything risky.",
    });
    await page.waitForSelector(".vm-sheet.st-speaking", { timeout: 5000 });
    await new Promise((r) => setTimeout(r, 180));
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    return Boolean(await page.$(".vm-sheet.vm-call"));
  });

  // 9. settings-voice: Voice settings screen
  await capture("settings-voice", "/settings/voice", async (page) => {
    const select = await page.$('select[aria-label="Voice"]');
    await page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur());
    return Boolean(select);
  });
} finally {
  await browser?.close();
  await h.close();
}
process.exit(0);
