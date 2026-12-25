// SPDX-License-Identifier: AGPL-3.0-only
// Browser tests for the skills library: the page, writing, history, import, the "/" picker, the label on a
// message, the "Used skill" mark and the card, on a desktop and on a phone, for a builder and for a member.
// Set SHOTS=<folder> to keep pictures of each step.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import puppeteer, { type Browser, type ElementHandle, type Page } from "puppeteer-core";
import { startApp, setupOwner, mockAgent, Client, waitFor, type Harness } from "../test/helpers.ts";
import { writeZip } from "../server/src/zip.ts";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
const SHOTS = process.env.SHOTS ?? "";
let h: Harness, browser: Browser, page: Page, api: Client, nora: any, theo: any;
const errors: string[] = [];

const text = (p: Page) => p.evaluate(() => document.body.innerText);
const waitText = (p: Page, re: RegExp, what: string, ms = 15_000) => waitFor(async () => re.test(await text(p)), what, ms, 80);
const button = (p: Page, label: string) =>
  waitFor(
    async () =>
      (await p.evaluateHandle((l) => {
        const all = [...document.querySelectorAll<HTMLElement>("button, a, [role=menuitem], .filters span")].filter((b) => b.offsetParent && !(b as HTMLButtonElement).disabled);
        const name = (b: HTMLElement) => (b.getAttribute("aria-label") ?? b.innerText).trim();
        const inModal = all.filter((b) => b.closest(".modal"));
        return (inModal.length ? inModal : all).find((b) => name(b) === l) ?? all.find((b) => name(b) === l) ?? null;
      }, label)).asElement() as ElementHandle<HTMLElement> | null,
    `button "${label}"`,
    8_000,
  );
const click = async (p: Page, label: string) => (await button(p, label)).click();
const open = (p: Page, path: string) => p.goto(h.url + path, { waitUntil: "networkidle0" });
const box = async (p: Page) => (await p.waitForSelector('textarea[aria-label="Message"]'))!;
const boxText = (p: Page) => p.$eval('textarea[aria-label="Message"]', (t) => (t as HTMLTextAreaElement).value);
const set = async (p: Page, sel: string, value: string) => {
  const el = (await p.waitForSelector(sel))!;
  await el.click({ count: 3 });
  await p.keyboard.press("Backspace");
  await el.type(value);
};

/** Look at a screen in both sizes (only the width changes: mobile emulation would load the page again): no sideways scrolling, no long dashes, small targets on the phone. */
async function look(p: Page, name: string): Promise<void> {
  for (const [end, width, height] of [["d", 1440, 900], ["p", 390, 844]] as const) {
    await p.setViewport({ width, height, deviceScaleFactor: 2 });
    await new Promise((r) => setTimeout(r, 250));
    const bad = await p.evaluate(() => {
      const wide = document.documentElement.scrollWidth > innerWidth + 1 ? "scrolls sideways" : "";
      // a ready-made skill keeps its author's own words
      const theirs = [...document.querySelectorAll<HTMLElement>(".modal .pg-doc-body")].map((e) => e.innerText);
      const dash = /[\u2013\u2014]/.test(theirs.reduce((all, t) => all.replace(t, ""), document.body.innerText)) ? "long dash" : "";
      const out = [...document.querySelectorAll<HTMLElement>(".sk-row, .sk-ready, .sk-card, .sk-pop, .sk-facts, .modal, .pg-toolbar button")].filter((e) => {
        const r = e.getBoundingClientRect();
        return r.width > 0 && (r.right > innerWidth + 1 || r.left < -1);
      });
      return [wide, dash, ...out.map((e) => `${e.className} is cut off`)].filter(Boolean);
    });
    assert.deepEqual(bad, [], `${name} at ${width}`);
    if (SHOTS) await p.screenshot({ path: join(SHOTS, `skills-${name}-${end}.png`) as `${string}.png` });
  }
  await p.setViewport({ width: 1440, height: 900 });
}

async function signedIn(email: string, password: string): Promise<Page> {
  const ctx = await browser.createBrowserContext();
  const p = await ctx.newPage();
  await p.setViewport({ width: 1440, height: 900 });
  p.on("pageerror", (e) => errors.push(String((e as Error).message)));
  p.on("console", (m) => m.type() === "error" && /Warning:|Uncaught|validateDOMNesting/.test(m.text()) && errors.push(m.text()));
  const c = new Client(h.url);
  assert.equal((await c.post("/api/login", { email, password })).status, 200);
  const [name, value] = c.cookie.split("=");
  await ctx.setCookie({ name, value, domain: "127.0.0.1", path: "/" });
  return p;
}
/** A message in the chat that looks like a real one, and a turn for the agent that does what we need. */
const agentDoes = (chatId: string, agentId: string, me: string, directive: string) =>
  h.app.svc.deliver({ agentId, chatId, fromType: "user", fromId: me, text: directive, hop: 0, goalId: "goal_e2e" });
const says = (chatId: string, authorType: "user" | "agent", authorId: string, body: string, meta = {}) => h.app.svc.insertMessage({ chatId, authorType, authorId, kind: "text", body, meta });

const GITHUB = "https://github.com/acme/skills";
before(async () => {
  const repo = writeZip([
    { path: "skills-1/pdf/SKILL.md", content: "---\nname: pdf-forms\ndescription: Use when someone needs text or tables from a PDF.\n---\n# PDF forms\n\n1. Run `scripts/read.py` on the file.\n2. Check the page numbers.\n<!-- a comment that a web page would hide -->" },
    { path: "skills-1/pdf/scripts/read.py", content: "import sys\nprint(open(sys.argv[1], 'rb').read()[:20])\n" },
    { path: "skills-1/pdf/logo.png", content: Buffer.from([0x89, 0, 1]) },
    { path: "skills-1/broken/SKILL.md", content: "# No description" },
    { path: "skills-1/brand/SKILL.md", content: "---\nname: brand-voice\ndescription: Use when you write in our voice.\n---\nShort sentences." },
  ]);
  h = await startApp({ approvalTtlMs: 60_000, skillsFetch: (async () => new Response(new Uint8Array(repo))) as unknown as typeof fetch });
  api = await setupOwner(h);
  nora = await mockAgent(api, "nora", { roleTitle: "Customer support", style: "curly", colour: "peach" });
  theo = await mockAgent(api, "theo", { roleTitle: "Marketing", style: "twin", colour: "mint" });
  await api.post("/api/users", { email: "mia@lumen.test", name: "Mia", role: "member", password: "mia-password-1" });
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox", "--window-size=1440,960", "--mute-audio"] });
  page = await signedIn("tash@lumen.test", "correct horse battery");
});
after(async () => {
  await browser?.close();
  await h?.close();
});

test("an empty library: a member sees what it is, a builder adds a ready-made skill with one click", async () => {
  const mia = await signedIn("mia@lumen.test", "mia-password-1");
  await open(mia, "/skills");
  await waitText(mia, /There are no skills yet/, "empty text for a member");
  assert.doesNotMatch(await text(mia), /New skill|Import/);
  await mia.close();

  await open(page, "/chats");
  await page.click('.rail a[aria-label="Skills"]');
  await waitText(page, /Teach your agents how you work/, "empty state");
  assert.equal((await page.$$(".sk-ready")).length, 3);
  await look(page, "empty");
  await click(page, "Add Copywriting");
  await waitText(page, /Not used yet/, "the skill is in the list");
  await click(page, "Ready-made");
  await waitText(page, /SEO check[\s\S]*Status report/, "all ready-made skills");
  assert.ok((await page.$$(".sk-ready")).length >= 10);
  assert.ok(await button(page, "Added"));
  await look(page, "ready");
  await click(page, "Read Reply to a customer");
  await waitText(page, /By Anthropic, Apache-2\.0 licence/, "the full text before adding");
  await look(page, "ready-read");
  await click(page, "Add skill");
  await waitFor(async () => (await api.get("/api/skills")).json.skills.length === 2, "two skills");
  // the rest of this file works with two skills of the team's own
  for (const s of (await api.get("/api/skills")).json.skills) await api.del(`/api/skills/${s.id}`);
  for (const [name, title, description] of [
    ["weekly-report", "Weekly report", "Use when someone asks for a weekly report, a status update or a summary of what happened this week."],
    ["refund-replies", "Refund replies", "Use when a customer asks for their money back, wants to return something or says a charge is wrong."],
  ])
    assert.equal((await api.post("/api/skills", { name, title, description, body: "1. Read what they wrote.\n2. Check the facts.\n3. Ask a person before it goes out." })).status, 200);
});

test("write a skill, change it, see and restore the history", async () => {
  await open(page, "/skills/new");
  await set(page, 'input[placeholder="Refund replies"]', "Répair quotes");
  assert.equal(await page.$eval('input[placeholder="refund-replies"]', (i) => (i as HTMLInputElement).value), "repair-quotes", "the short name follows the name");
  await set(page, 'textarea[placeholder^="Use when"]', "Use when a customer asks what a repair costs.");
  await set(page, "textarea.sk-steps", "1. Ask for the model.\n2. Look up the price.");
  const dir = mkdtempSync(join(tmpdir(), "cc-skille2e-"));
  try {
    writeFileSync(join(dir, "price.py"), "print(42)\n");
    writeFileSync(join(dir, "photo.png"), Buffer.from([0x89, 0xff, 0]));
    const input = (await page.$('input[aria-label="Choose text files"]')) as ElementHandle<HTMLInputElement>;
    await input.uploadFile(join(dir, "photo.png"));
    await waitText(page, /photo\.png is not a text file/, "a picture is refused");
    await input.uploadFile(join(dir, "price.py"));
    await waitText(page, /price\.py\s*Script/, "the script is marked");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  await look(page, "edit");
  await click(page, "Save skill");
  await waitText(page, /Who may use it\s*All agents/, "the skill page");
  const s = (await api.get("/api/skills")).json.skills.find((x: any) => x.name === "repair-quotes");
  assert.ok(page.url().endsWith(`/skills/${s.id}`));
  await waitText(page, /can run the scripts/, "scripts are shown clearly");
  await look(page, "read");

  // cancel asks before it throws text away
  await click(page, "Edit");
  await set(page, "textarea.sk-steps", "lost text");
  await click(page, "Cancel");
  await waitText(page, /Leave without saving\?/, "question");
  await click(page, "Keep writing");
  await set(page, "textarea.sk-steps", "1. Ask for the model and the year.\n2. Look up the price.\n3. Ask a person when it is more than 200 EUR.");
  // someone else saves first: nothing is overwritten
  await api.patch(`/api/skills/${s.id}`, { body: "1. Ask for the model.\n2. Someone else was here." });
  await click(page, "Save skill");
  await waitText(page, /Someone changed this skill/, "conflict");
  await click(page, "Cancel");
  await click(page, "Leave");
  await click(page, "History");
  await waitText(page, /Version 2\s*Now[\s\S]*Version 1/, "versions");
  await waitText(page, /Look up the price/, "what changes");
  await look(page, "history");
  await page.setViewport({ width: 390, height: 844 });
  await click(page, "All versions");
  await (await page.waitForSelector(".hist-item:nth-child(2)"))!.click();
  await waitText(page, /What changes if you go back/, "one version on a phone");
  await page.setViewport({ width: 1440, height: 900 });
  await open(page, `/skills/${s.id}?history=1`);
  await click(page, "Restore this version");
  await click(page, "Restore");
  await waitText(page, /Version 1 is back/, "toast");
  assert.equal((await api.get(`/api/skills/${s.id}`)).json.skill.body, "1. Ask for the model.\n2. Look up the price.");

  // who may use it, and off
  await click(page, "Change who may use it");
  await (await page.waitForSelector('.modal input[type="radio"]:not(:checked)'))!.click();
  assert.equal(await page.$eval(".modal .btn.primary", (b) => (b as HTMLButtonElement).disabled), true, "choose at least one");
  await (await page.waitForSelector('.modal input[type="checkbox"]'))!.click();
  await look(page, "who");
  await click(page, "Save");
  await waitText(page, /Who may use it\s*(Nora|Theo)/, "only one agent");
  await page.click('button[aria-label="This skill is on"]');
  await waitText(page, /Agents do not see it/, "off");
});

test("import from GitHub shows everything first, with a warning", async () => {
  await open(page, "/skills");
  await click(page, "Import");
  await look(page, "import");
  await page.type("#sk-url", "https://evil.example/acme/skills");
  await click(page, "Show preview");
  await waitText(page, /Paste a link to a public GitHub/, "only GitHub");
  await set(page, "#sk-url", GITHUB);
  await page.keyboard.press("Enter");
  await waitText(page, /We did not check it/, "warning");
  assert.equal(await page.$eval(".modal .btn.primary", (b) => (b as HTMLButtonElement).disabled), true, "nothing is chosen for you");
  for (const d of await page.$$(".sk-prev details > summary")) await d.click();
  const all = await text(page);
  assert.match(all, /a comment that a web page would hide/, "the preview hides nothing");
  assert.match(all, /logo\.png \(not a text file\)/);
  assert.match(all, /Say when to use this skill/, "a broken one says why");
  assert.match(all, /can run these scripts[^\n]*scripts\/read\.py/);
  await page.evaluate(() => document.querySelectorAll(".sk-prev").forEach((c) => !/PDF/.test(c.textContent!) && c.querySelector("details")!.removeAttribute("open")));
  await page.evaluate(() => document.querySelector(".sk-import .sk-warn")!.scrollIntoView({ block: "center" }));
  await look(page, "import-preview");
  await page.evaluate(() => [...document.querySelectorAll(".sk-prev")].find((c) => /PDF forms/.test(c.textContent!))!.querySelector("input")!.click());
  await click(page, "Add skill");
  await waitText(page, /This skill came from outside[\s\S]*GitHub/, "the page of the new skill");
  assert.match(await text(page), /does not show, but agents read them/, "hidden comments are announced");
  assert.equal((await api.get("/api/skills?q=pdf")).json.skills[0].source, "imported");
  await look(page, "imported");
});

test("use a skill: Try it, the / picker with keys, the label, the mark, Watch", async () => {
  const refund = (await api.get("/api/skills?q=money%20back")).json.skills.find((s: any) => s.name === "refund-replies");
  await open(page, `/skills/${refund.id}`);
  await click(page, "Try it");
  await click(page, "With Nora");
  await page.waitForFunction(() => location.pathname.startsWith("/chats/c"));
  const chatId = page.url().split("/chats/")[1].split("?")[0];
  await box(page);
  assert.equal(await boxText(page), "/refund-replies ");

  await set(page, 'textarea[aria-label="Message"]', "/");
  await page.waitForSelector(".sk-opt");
  assert.equal(await page.$eval('textarea[aria-label="Message"]', (t) => t.getAttribute("aria-expanded")), "true");
  const names = await page.$$eval(".sk-opt", (l) => l.map((o) => o.textContent));
  assert.ok(!names.some((n) => /repair/.test(n!)), "a skill that is off is not offered");
  await page.keyboard.press("ArrowDown");
  assert.equal(await page.$eval('.sk-opt[aria-selected="true"]', (o) => o.id === document.querySelector("textarea")!.getAttribute("aria-activedescendant")), true);
  await look(page, "picker");
  await page.keyboard.press("Escape");
  assert.equal(await page.$(".sk-pop"), null);
  assert.equal(await boxText(page), "/", "Escape keeps the text");

  await (await box(page)).type("money");
  await waitText(page, /No skill with that name/, "no match");
  await set(page, 'textarea[aria-label="Message"]', "/refu");
  await page.waitForSelector(".sk-opt");
  await page.keyboard.press("Enter");
  assert.equal(await boxText(page), "/refund-replies ", "Enter picks, it does not send");
  await (await box(page)).type("Priya wants her money back for order 1043.");
  await page.keyboard.press("Enter");
  await page.waitForSelector(".m.me .sk-label");
  const said = () => page.$eval(".m.me .bub", (b) => (b as HTMLElement).innerText);
  assert.match(await said(), /^\s*Refund replies\s*Priya wants her money back/, "the label replaces the command");
  assert.equal(await page.$eval(".sk-label", (a) => a.getAttribute("href")), `/skills/${refund.id}`);

  // the agent reads it: the answer names the skill, and so does Watch
  const me = (await api.get("/api/me")).json.user.id;
  await waitText(page, /nora got|Nora got/i, "first answer");
  agentDoes(chatId, nora.id, me, '!tool skill_read {"name":"refund-replies"}\n!silent');
  await waitFor(async () => (await api.get(`/api/skills/${refund.id}`)).json.skill.lastUsedAt, "used");
  h.app.db.prepare("DELETE FROM messages WHERE chat_id = ? AND author_type = 'agent'").run(chatId);
  says(chatId, "agent", nora.id, "Order 1043 is inside our 30 days, so this is a yes. Here is the reply:\n\n> Hi Priya,\n>\n> You get the full 48.00 EUR back for order 1043. The bank needs 5 to 10 working days to show it.\n\nShall I send it?", { skills: [{ id: refund.id, title: "Refund replies" }] });
  await open(page, `/chats/${chatId}`);
  await waitText(page, /Used skill: Refund replies/, "the mark under the answer");
  await look(page, "chat");
  await page.click(".sk-used-link");
  await waitText(page, /Used .* by Nora/, "last used on the skill page");
  await open(page, `/agents/${nora.id}/watch`);
  await waitText(page, /Used skill: Refund replies/, "Watch names it");
  await look(page, "watch");

  // the + menu starts it too, and in a group it works after a mention
  const group = (await api.post("/api/chats", { name: "Shop", agents: [nora.id, theo.id] })).json.chat;
  await open(page, `/chats/${group.id}`);
  await (await box(page)).type("@theo /week");
  await page.waitForSelector(".sk-opt");
  await page.keyboard.press("Tab");
  assert.equal(await boxText(page), "@theo /weekly-report ");
  await set(page, 'textarea[aria-label="Message"]', "for the team");
  await click(page, "Add to message");
  await click(page, "Use a skill");
  await page.waitForSelector(".sk-opt");
  assert.equal(await boxText(page), "/ for the team");
  await (await page.$(".sk-opt"))!.click();
  assert.match(await boxText(page), /^\/[a-z-]+ for the team$/);
});

test("the card: a preview, Edit first, Not now, and a change shown as a difference", async () => {
  const me = (await api.get("/api/me")).json.user.id;
  const chat = (await api.post("/api/chats", { dmAgent: theo.id })).json.chat;
  says(chat.id, "agent", theo.id, "The newsletter is ready. The subject line that won last month was a question, so I used one again.");
  says(chat.id, "user", me, "This is exactly how I like it. Save that as a skill.");
  const body = "1. Look at the last three newsletters and note which subject line was opened most.\n2. Write one story, one tip and one offer. Nothing else.\n3. Keep it under 200 words.\n4. Write three subject lines. One of them is a question.\n5. Show it to a person before it goes out.\n\nCheck:\n- Is there one clear thing to click?\n- Does every link work?\n- Are names and prices right?";
  const draft = { name: "newsletter", title: "Newsletter", description: "Use when we write the monthly newsletter.", body, reason: "Tash liked this one, and it comes back each month." };
  const save = (d: object) => agentDoes(chat.id, theo.id, me, `!tool skill_save ${JSON.stringify(d)}\n!silent`);
  await open(page, `/chats/${chat.id}`);
  save(draft);
  await waitText(page, /Theo wants to save the skill "Newsletter"/, "the card");
  assert.doesNotMatch(await page.$eval(".sk-card", (c) => (c as HTMLElement).innerText), /Always/);
  await look(page, "card");
  await click(page, "Edit first");
  await set(page, '.modal input[placeholder="Refund replies"]', "Monthly newsletter");
  await look(page, "card-edit");
  await click(page, "Save skill");
  await waitText(page, /Saved by Tash/, "decided");
  const s = (await api.get("/api/skills?q=newsletter")).json.skills[0];
  assert.deepEqual([s.title, s.name, s.source, s.createdBy.name], ["Monthly newsletter", "monthly-newsletter", "agent", "Theo"]);

  save({ ...draft, name: s.name, title: s.title, body: body.replace("under 200 words", "under 150 words").replace("- Does every link work?\n", ""), reason: "Shorter ones were read more." });
  await waitText(page, /Theo wants to change the skill/, "the change card");
  await page.waitForSelector(".sk-card.pending .diff-add");
  await look(page, "card-change");
  // the same card in "Needs you"
  const ap = (await api.get("/api/approvals?state=pending")).json.approvals[0];
  await open(page, `/needs/${ap.id}`);
  await waitText(page, /under 150 words/, "the whole change");
  await look(page, "needs");
  await click(page, "Not now");
  await waitText(page, /Not now, said Tash/, "decided");
  assert.equal((await api.get(`/api/skills/${s.id}`)).json.skill.version, 1);

  // a member sees the card, but cannot save
  const mia = await signedIn("mia@lumen.test", "mia-password-1");
  const miaId = (await api.get("/api/users")).json.users.find((u: any) => u.name === "Mia").id;
  const team = (await api.post("/api/chats", { name: "Team", users: [miaId], agents: [theo.id] })).json.chat;
  agentDoes(team.id, theo.id, miaId, `!tool skill_save ${JSON.stringify({ ...draft, name: "from-mia" })}\n!silent`);
  await open(mia, `/chats/${team.id}`);
  await waitText(mia, /A builder or an admin has to save this/, "text for a member");
  assert.equal(await mia.$eval(".sk-card", (c) => [...c.querySelectorAll("button")].some((b) => /^(Save|Edit first)$/.test(b.innerText.trim()))), false);
  await open(mia, `/skills/${s.id}`);
  await waitText(mia, /Monthly newsletter/, "a member can read");
  assert.equal(await mia.evaluate(() => [...document.querySelectorAll("button")].some((b) => /^(Edit|Change|Delete)$/.test(b.innerText.trim()))), false);
  await mia.close();
});

test("the list on a phone, search, delete, and a skill that is gone", async () => {
  await open(page, "/skills");
  await waitText(page, /Used .* by Nora/, "last used");
  await look(page, "list");
  await page.type('input[aria-label="Search skills"]', "zzzz");
  await waitText(page, /No skill matches/, "search");

  await page.setViewport({ width: 390, height: 844 });
  await open(page, "/chats");
  await click(page, "More");
  await page.waitForSelector(".phone-more-sheet");
  if (SHOTS) await page.screenshot({ path: join(SHOTS, "skills-more-p.png") as `${string}.png` });
  await click(page, "Skills");
  await waitText(page, /Monthly newsletter/, "skills on a phone");
  const small = await page.$$eval(".sk-row-main, .sk-head-btns .btn", (l) => l.filter((b) => (b as HTMLElement).offsetHeight < 40).length);
  assert.equal(small, 0, "targets are big enough to touch");
  await page.setViewport({ width: 1440, height: 900 });

  const s = (await api.get("/api/skills?q=newsletter")).json.skills[0];
  await open(page, `/skills/${s.id}`);
  await click(page, "More");
  await click(page, "Delete");
  await click(page, "Delete skill");
  await waitText(page, /Skill deleted/, "toast");
  await open(page, `/skills/${s.id}`);
  await waitText(page, /This skill was deleted/, "a clear text for an old link");
  assert.deepEqual(errors, [], "no errors in the browser");
});
