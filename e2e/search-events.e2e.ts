// SPDX-License-Identifier: AGPL-3.0-only
// Browser tests for web search settings, app events and check-ins.
import { test, before, after } from "node:test";
import assert from "node:assert/strict";
import puppeteer, { type Browser, type Page } from "puppeteer-core";
import { Client, fakeServer, mockAgent, setupOwner, startApp, waitFor, type Harness } from "../test/helpers.ts";

const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";
let h: Harness, browser: Browser, page: Page, api: Client, agent: any, chatId: string;
const errors: string[] = [];
const catalog = await fakeServer((r) => {
  const p = r.url.split("?")[0];
  if (p === "/_meta") return { body: { pricePerCallEur: 0.01, managed: true, events: true } };
  if (p === "/triggers_types")
    return {
      body: {
        items: [{ slug: "GMAIL_NEW_GMAIL_MESSAGE", name: "New Gmail Message Received Trigger", description: "A new message", config: { properties: { query: { type: "string", description: "search" } } } }],
      },
    };
  if (p.endsWith("/upsert")) return { body: { trigger_id: "ti_1" } };
  if (p === "/toolkits") return { body: { items: [], total_items: 0 } };
  return { status: 404 };
});
const brave = await fakeServer(() => ({ body: { web: { results: [{ title: "A good page", url: "https://good.test/a", description: "Words" }] } } }));
const text = () => page.evaluate(() => document.body.innerText);
const waitText = (re: RegExp, what: string) => waitFor(async () => re.test(await text()), what, 15_000, 100);
const click = async (sel: string) => (await page.waitForSelector(sel, { visible: true }))!.click();
const press = (label: string) => click(`::-p-xpath(//button[normalize-space()="${label}"])`);

before(async () => {
  h = await startApp({ composioManagedUrl: catalog.url, composioManagedToken: "t", eventBatchMs: 50, eventTickMs: 200, searchProviderBase: { brave: brave.url } });
  api = await setupOwner(h);
  await h.app.composio.ensureMeta();
  agent = await mockAgent(api, "mira");
  chatId = (await api.post("/api/chats", { dmAgent: agent.id })).json.chat.id;
  h.app.db
    .prepare("INSERT INTO connections(id, app, name, identity, owner_user_id, secret_id, config, status, created_at) VALUES('conn_g','composio','Gmail','agent','','',?,'ok',?)")
    .run(JSON.stringify({ slug: "gmail", connectedAccountId: "ca_1", composioUserId: "ccws_1", tools: [], enabledTools: [] }), Date.now());
  h.app.gateway.setGrants("connection", "conn_g", [{ type: "workspace" }]);
  browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
  page = await browser.newPage();
  await page.setViewport({ width: 1280, height: 900 });
  const at = api.cookie.indexOf("=");
  await page.setCookie({ name: api.cookie.slice(0, at), value: api.cookie.slice(at + 1), url: h.url });
  page.on("pageerror", (e) => errors.push((e as Error).message));
});
after(async () => {
  await browser?.close();
  await h?.close();
  await catalog.close();
  await brave.close();
});

test("add a search tool and try it", async () => {
  await page.goto(`${h.url}/settings/search`, { waitUntil: "networkidle0" });
  await click('[aria-label="Add Brave Search"]');
  await page.type("#ws-key", "abc");
  await click(".ws-form button[type=submit]");
  await page.waitForSelector('[aria-label="Use Brave Search"]');
  await page.type('[aria-label="Search words"]', "good pages");
  await click(".ws-try button");
  await waitText(/A good page/, "a result");
});

test("make an app event by hand; the agent starts when mail comes in", async () => {
  await page.goto(`${h.url}/settings/triggers`, { waitUntil: "networkidle0" });
  await press("New trigger");
  await page.type('[placeholder="New invoices"]', "Invoices");
  await page.waitForSelector(".modal select");
  const [chatSel, agentSel] = await page.$$(".modal select");
  await chatSel.select(chatId);
  await agentSel.select(agent.id);
  await page.waitForSelector('#ev-app option[value="conn_g"]');
  await page.select("#ev-app", "conn_g");
  await waitFor(async () => (await page.$eval("#ev-type", (e) => (e as HTMLSelectElement).value)) === "GMAIL_NEW_GMAIL_MESSAGE", "the only event is picked");
  await page.type("#ev-query", "subject:invoice");
  const areas = await page.$$(".modal textarea");
  await areas.at(-1)!.type("!say Invoice 88 is here");
  await press("Create");
  await waitText(/New Gmail Message Received · Query: subject:invoice/, "the event in the list");
  assert.deepEqual(catalog.calls.find((c) => c.url.endsWith("/upsert"))!.body.trigger_config, { query: "subject:invoice" });
  await page.goto(`${h.url}/chats/${chatId}`, { waitUntil: "networkidle0" });
  h.app.events.receiveCatalog({ id: "e1", triggerId: "ti_1", data: { sender: "Ana <a@x.test>", subject: "Invoice 88" } });
  await waitText(/Invoices: Invoice 88, from Ana[\s\S]*Invoice 88 is here/, "the agent wrote by itself");
  await press("Pause");
  await waitFor(() => !h.app.triggers.list()[0].enabled, "paused");
});

test("check-ins are one tap on the agent's page", async () => {
  await page.goto(`${h.url}/agents/${agent.id}`, { waitUntil: "networkidle0" });
  await click('::-p-xpath(//span[@role="radio"][normalize-space()="Weekday mornings"])');
  await waitFor(() => h.app.triggers.list().some((t) => t.purpose === "checkin" && t.quiet), "check-in made");
  assert.deepEqual(errors, []);
});
