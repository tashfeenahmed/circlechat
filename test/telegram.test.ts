// SPDX-License-Identifier: AGPL-3.0-only
// Telegram bridge tests: fake Telegram Bot API server via apiBase seam (no network).
import { test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { startApp, setupOwner, mockAgent, agentReply, waitFor, Client } from "./helpers.ts";
import { App, newMasterKey } from "../server/src/app.ts";
import { createHttpServer } from "../server/src/server.ts";
import { markdownToTelegramHtml, splitTelegramHtml, maskTelegramToken, TELEGRAM_MAX_MESSAGE_LEN } from "../server/src/bridges/telegram.ts";

// Minimal 1x1 valid PNG bytes for photo tests.
const TINY_PNG = Buffer.from(
  "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=",
  "base64",
);

interface FakeTelegram {
  url: string;
  calls: { method: string; body: any; rawBody?: Buffer; contentType?: string }[];
  sentMessages: any[];
  sentPhotos: any[];
  sentDocuments: any[];
  pushUpdate(u: any): void;
  setFile(fileId: string, filePath: string, data: Buffer): void;
  setRejectToken(token: string, reject: boolean): void;
  setBotInfo(token: string, info: { id: number; username: string; first_name: string }): void;
  lastOffset: number;
  close(): Promise<void>;
}

async function startFakeTelegram(): Promise<FakeTelegram> {
  const calls: FakeTelegram["calls"] = [];
  const sentMessages: any[] = [];
  const sentPhotos: any[] = [];
  const sentDocuments: any[] = [];
  const queue: any[] = [];
  const files = new Map<string, { filePath: string; data: Buffer }>();
  const rejected = new Set<string>();
  const bots = new Map<string, { id: number; username: string; first_name: string }>();
  let nextUpdateId = 100;
  let nextMsgId = 500;
  let lastOffset = 0;

  const server: Server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      const raw = Buffer.concat(chunks);
      const urlPath = req.url ?? "/";

      // File download: /file/bot<token>/<filePath>
      const fileMatch = /^\/file\/bot([^/]+)\/(.+)$/.exec(urlPath);
      if (fileMatch) {
        const fp = fileMatch[2];
        const entry = [...files.values()].find((f) => f.filePath === fp);
        if (!entry) return void res.writeHead(404).end("not found");
        res.writeHead(200, { "content-type": "application/octet-stream" }).end(entry.data);
        return;
      }

      // Bot API call: /bot<token>/<method>
      const apiMatch = /^\/bot([^/]+)\/([A-Za-z0-9_]+)$/.exec(urlPath);
      if (!apiMatch) return void res.writeHead(404).end(JSON.stringify({ ok: false, description: "not found" }));
      const [, tok, method] = apiMatch;
      const ct = String(req.headers["content-type"] ?? "");
      let body: any = {};
      if (ct.includes("application/json")) {
        try {
          body = JSON.parse(raw.toString("utf8"));
        } catch {}
      } else {
        body = raw.toString("utf8");
      }
      calls.push({ method, body, rawBody: raw, contentType: ct });

      if (rejected.has(tok)) {
        res.writeHead(401, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, error_code: 401, description: "Unauthorized" }));
        return;
      }

      if (method === "getMe") {
        const info = bots.get(tok) ?? { id: 9001, username: "lumen_bot", first_name: "Lumen Bot" };
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { ...info, is_bot: true } }));
        return;
      }

      if (method === "getUpdates") {
        const off = Number(body?.offset ?? 0);
        if (off > lastOffset) lastOffset = off;
        const ready = queue.filter((u) => u.update_id >= off);
        if (ready.length) {
          res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: ready }));
          return;
        }
        // Short wait before returning empty array so polling loops stay responsive in tests.
        const t = setTimeout(() => {
          const again = queue.filter((u) => u.update_id >= off);
          if (!res.writableEnded) res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: again }));
        }, 40);
        res.on("close", () => clearTimeout(t));
        return;
      }

      if (method === "sendMessage") {
        const msgId = nextMsgId++;
        sentMessages.push({ ...body, message_id: msgId });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { message_id: msgId, chat: { id: body.chat_id } } }));
        return;
      }

      if (method === "sendPhoto") {
        const msgId = nextMsgId++;
        sentPhotos.push({ raw: raw.toString("utf8"), contentType: ct, message_id: msgId });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { message_id: msgId } }));
        return;
      }

      if (method === "sendDocument") {
        const msgId = nextMsgId++;
        sentDocuments.push({ raw: raw.toString("utf8"), contentType: ct, message_id: msgId });
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { message_id: msgId } }));
        return;
      }

      if (method === "getFile") {
        const f = files.get(String(body?.file_id ?? ""));
        if (!f) {
          res.writeHead(400, { "content-type": "application/json" }).end(JSON.stringify({ ok: false, description: "file not found" }));
          return;
        }
        res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: { file_id: body.file_id, file_path: f.filePath, file_size: f.data.length } }));
        return;
      }

      res.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ ok: true, result: {} }));
    });
  });

  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const port = (server.address() as AddressInfo).port;
  return {
    url: `http://127.0.0.1:${port}`,
    calls,
    sentMessages,
    sentPhotos,
    sentDocuments,
    get lastOffset() {
      return lastOffset;
    },
    pushUpdate(u: any) {
      queue.push({ update_id: nextUpdateId++, ...u });
    },
    setFile(fileId: string, filePath: string, data: Buffer) {
      files.set(fileId, { filePath, data });
    },
    setRejectToken(tok: string, reject: boolean) {
      if (reject) rejected.add(tok);
      else rejected.delete(tok);
    },
    setBotInfo(tok: string, info) {
      bots.set(tok, info);
    },
    close: () =>
      new Promise<void>((r) => {
        server.closeAllConnections?.();
        server.close(() => r());
      }),
  };
}

test("telegram markdown to HTML escaping, formatting and 4096-char splitting", () => {
  const html = markdownToTelegramHtml(
    'Hello <script>alert("x")</script> **bold** and *italic* and `a < b` and [docs](https://circlechat.co/docs) and [bad](javascript:alert(1))\n```js\nif (x < 1 && y > 2) {}\n```',
  );
  assert.ok(!html.includes("<script>"), "raw script tag escaped");
  assert.ok(html.includes("&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;"));
  assert.ok(html.includes("<b>bold</b>"));
  assert.ok(html.includes("<i>italic</i>"));
  assert.ok(html.includes("<code>a &lt; b</code>"));
  assert.ok(html.includes('<a href="https://circlechat.co/docs">docs</a>'));
  assert.ok(!html.includes('href="javascript:'), "javascript links never become anchors");
  assert.ok(html.includes('<pre><code class="language-js">if (x &lt; 1 &amp;&amp; y &gt; 2) {}</code></pre>'));

  const longBody = Array.from({ length: 120 }, (_, i) => `Line ${i + 1}: **item** with some text to exceed the Telegram message limit safely.`).join("\n");
  const chunks = splitTelegramHtml("<b>Wren</b>\n", longBody, TELEGRAM_MAX_MESSAGE_LEN);
  assert.ok(chunks.length >= 2, "long message split into multiple chunks");
  for (const ch of chunks) assert.ok(ch.length <= TELEGRAM_MAX_MESSAGE_LEN, `chunk len ${ch.length} <= 4096`);
  assert.ok(chunks[0].startsWith("<b>Wren</b>\n"));

  const secretTok = "123456789:AAFakeSecretTokenValue_99999";
  const masked = maskTelegramToken(`GET https://api.telegram.org/bot${secretTok}/getUpdates failed`, secretTok);
  assert.ok(!masked.includes(secretTok), "exact token masked");
  assert.ok(masked.includes("/bot[redacted]/getUpdates"));
});

test("telegram bridge: link flow, wrong/reused codes, unlinked ignored, in/out text, photo in, file out, replies, unlink, permissions, limits, token secrecy", async () => {
  const tg = await startFakeTelegram();
  const h = await startApp();
  const botToken = "777000111:AAFakeTelegramTokenSecret_XYZ123";
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const chat = (await owner.post("/api/chats", { name: "Support", agents: [pip.id] })).json.chat;
    const secretChat = (await owner.post("/api/chats", { name: "Private", agents: [pip.id] })).json.chat;

    // Create a member (not in secretChat) and a builder (in chat, not in secretChat).
    const memberUser = (await owner.post("/api/users", { email: "mem@lumen.test", name: "Sam", role: "member", password: "password123" })).json.user;
    const builderUser = (await owner.post("/api/users", { email: "bld@lumen.test", name: "Dana", role: "builder", password: "password123" })).json.user;
    await owner.post(`/api/chats/${chat.id}/members`, { type: "user", id: builderUser.id });
    const member = new Client(h.url);
    await member.post("/api/login", { email: "mem@lumen.test", password: "password123" });
    const builder = new Client(h.url);
    await builder.post("/api/login", { email: "bld@lumen.test", password: "password123" });

    // Member cannot add a bot.
    assert.equal((await member.post("/api/telegram/bots", { token: botToken, apiBase: tg.url })).status, 403);

    // Rejected token returns 400 and never echoes token.
    const badTok = "111222333:AABadRejectedToken_9999";
    tg.setRejectToken(badTok, true);
    const badRes = await builder.post("/api/telegram/bots", { token: badTok, apiBase: tg.url });
    assert.equal(badRes.status, 400);
    assert.ok(!JSON.stringify(badRes.json).includes(badTok), "token not in error response");

    // Builder adds bot.
    const addRes = await builder.post("/api/telegram/bots", { token: botToken, apiBase: tg.url });
    assert.equal(addRes.status, 200, JSON.stringify(addRes.json));
    const bot = addRes.json.bot;
    assert.equal(bot.username, "lumen_bot");
    assert.ok(!JSON.stringify(addRes.json).includes(botToken), "token not in add response");

    // Wait for bot to connect via getUpdates.
    await waitFor(async () => {
      const r = await builder.get("/api/telegram/bots");
      return r.json.bots[0]?.status === "connected";
    }, "bot connected");
    const botsJson = JSON.stringify((await builder.get("/api/telegram/bots")).json);
    assert.ok(!botsJson.includes(botToken), "token never in list response");

    // Unlinked Telegram chat gets one polite reply, second message is ignored silently.
    tg.pushUpdate({ message: { message_id: 1, chat: { id: -1001, type: "group", title: "Random Group" }, from: { id: 42, first_name: "Alex" }, text: "hello?" } });
    await waitFor(() => tg.sentMessages.some((m) => String(m.chat_id) === "-1001" && m.text === "This chat is not linked yet"), "one polite reply");
    const sentBeforeSecond = tg.sentMessages.filter((m) => String(m.chat_id) === "-1001").length;
    tg.pushUpdate({ message: { message_id: 2, chat: { id: -1001, type: "group", title: "Random Group" }, from: { id: 42, first_name: "Alex" }, text: "anyone there?" } });
    await new Promise((r) => setTimeout(r, 150));
    assert.equal(tg.sentMessages.filter((m) => String(m.chat_id) === "-1001").length, sentBeforeSecond, "unlinked chat only gets one polite reply");
    // Ensure nothing leaked into CircleChat.
    assert.equal((await owner.get(`/api/chats/${chat.id}/messages`)).json.messages.filter((m: any) => m.kind !== "system").length, 0);

    // Builder cannot create link code for a chat they are not in.
    assert.equal((await builder.post(`/api/telegram/bots/${bot.id}/link-code`, { chatId: secretChat.id })).status, 403);
    // Member cannot create link code.
    assert.equal((await member.post(`/api/telegram/bots/${bot.id}/link-code`, { chatId: chat.id })).status, 403);

    // Builder creates a one-time link code for Support chat.
    const codeRes = await builder.post(`/api/telegram/bots/${bot.id}/link-code`, { chatId: chat.id });
    assert.equal(codeRes.status, 200);
    const { code, command } = codeRes.json;
    assert.equal(command, `/link ${code}`);

    // Wrong code is rejected.
    tg.pushUpdate({ message: { message_id: 3, chat: { id: -2001, type: "group", title: "Field Team" }, from: { id: 50, first_name: "Nadia" }, text: "/link WRONGCODE" } });
    await waitFor(() => tg.sentMessages.some((m) => String(m.chat_id) === "-2001" && /invalid or expired/i.test(m.text)), "wrong code rejected");

    // Valid code links the chat!
    tg.pushUpdate({ message: { message_id: 4, chat: { id: -2001, type: "group", title: "Field Team" }, from: { id: 50, first_name: "Nadia" }, text: `/link ${code}` } });
    await waitFor(() => tg.sentMessages.some((m) => String(m.chat_id) === "-2001" && /Linked to "Support"/i.test(m.text)), "linked confirmation");

    // Reused code is rejected from another chat.
    tg.pushUpdate({ message: { message_id: 5, chat: { id: -2002, type: "group", title: "Other" }, from: { id: 51, first_name: "Kai" }, text: `/link ${code}` } });
    await waitFor(() => tg.sentMessages.some((m) => String(m.chat_id) === "-2002" && /invalid or expired/i.test(m.text)), "reused code rejected");

    // Member who is NOT in Support cannot see the link in GET /api/telegram/bots, while builder sees it.
    const memBots = (await member.get("/api/telegram/bots")).json.bots;
    assert.equal(memBots[0].links.length, 0, "member does not see links for chats they are not in");
    const bldBots = (await builder.get("/api/telegram/bots")).json.bots;
    assert.equal(bldBots[0].links.length, 1);
    assert.equal(bldBots[0].links[0].telegramTitle, "Field Team");

    // Inbound text from Telegram guest -> CircleChat -> agent replies -> outbound HTML to Telegram.
    const t0 = Date.now();
    tg.pushUpdate({
      message: {
        message_id: 10,
        chat: { id: -2001, type: "group", title: "Field Team" },
        from: { id: 50, first_name: "Nadia", last_name: "K" },
        text: "@pip hello from telegram",
      },
    });
    const reply = await agentReply(owner, chat.id, pip.id, t0);
    assert.equal(reply.body, "pip got: @pip hello from telegram");
    const msgs = (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages;
    const guestMsg = msgs.find((m: any) => m.meta?.source === "telegram");
    assert.equal(guestMsg.meta.displayName, "Nadia K");
    assert.equal(guestMsg.authorId, "telegram:50");

    // Outbound agent reply reached Telegram as HTML (and Telegram's own message was NOT echoed back).
    await waitFor(
      () => tg.sentMessages.some((m) => String(m.chat_id) === "-2001" && m.parse_mode === "HTML" && String(m.text).includes("<b>Pip</b>") && String(m.text).includes("pip got: @pip hello from telegram")),
      "agent reply sent to Telegram",
    );
    assert.ok(!tg.sentMessages.some((m) => String(m.text).includes("Nadia K")), "no echo of telegram guest message");

    // Inbound photo with caption + reply to Pip's Telegram message.
    const pipTgMsg = tg.sentMessages.find((m) => String(m.chat_id) === "-2001" && String(m.text).includes("pip got: @pip hello from telegram"));
    tg.setFile("photo_big", "photos/field.png", TINY_PNG);
    tg.pushUpdate({
      message: {
        message_id: 11,
        chat: { id: -2001, type: "group", title: "Field Team" },
        from: { id: 52, first_name: "Omar" },
        caption: "Look at this screenshot",
        photo: [
          { file_id: "photo_small", width: 10, height: 10, file_size: 10 },
          { file_id: "photo_big", width: 100, height: 100, file_size: TINY_PNG.length },
        ],
        reply_to_message: { message_id: pipTgMsg.message_id },
      },
    });
    const photoMsg = await waitFor(async () => {
      const list = (await owner.get(`/api/chats/${chat.id}/messages`)).json.messages;
      return list.find((m: any) => m.meta?.telegramMessageId === 11);
    }, "photo message in CircleChat");
    assert.equal(photoMsg.body, "Look at this screenshot");
    assert.equal(photoMsg.meta.files.length, 1);
    assert.equal(photoMsg.meta.files[0].mime, "image/png");
    assert.equal(photoMsg.meta.replyTo?.id, reply.id, "Telegram reply mapped to CircleChat replyTo");

    // Outbound file (document) and long message from CircleChat -> Telegram.
    const upRes = await fetch(`${h.url}/api/chats/${chat.id}/files`, {
      method: "POST",
      headers: { cookie: owner.cookie, "x-file-name": "notes.txt", "content-type": "application/octet-stream" },
      body: Buffer.from("Launch notes from CircleChat"),
    });
    const uploadedFile = (await upRes.json()).file;
    const longMsg = "Here is **bold** and <script>x</script>\n" + "word ".repeat(900);
    await owner.post(`/api/chats/${chat.id}/messages`, { body: longMsg, files: [uploadedFile.id] });

    await waitFor(() => tg.sentDocuments.some((d) => d.raw.includes("notes.txt") && d.raw.includes("Launch notes from CircleChat")), "file sent as document to Telegram");
    const longOutbound = tg.sentMessages.filter((m) => String(m.chat_id) === "-2001" && String(m.text).includes("word "));
    assert.ok(longOutbound.length >= 2, "long outbound message split across chunks");
    for (const chunk of longOutbound) {
      assert.ok(chunk.text.length <= TELEGRAM_MAX_MESSAGE_LEN);
      assert.ok(!chunk.text.includes("<script>"));
    }

    // Outbound approval card goes out as a short text line with a link to CircleChat.
    const apMsg = h.app.svc.insertMessage({
      chatId: chat.id,
      authorType: "system",
      authorId: "",
      kind: "approval",
      body: "Pip wants to use github_comment",
      meta: { approvalId: "ap_demo1" },
    });
    assert.ok(apMsg.id);
    await waitFor(
      () => tg.sentMessages.some((m) => String(m.chat_id) === "-2001" && String(m.text).includes("Approval needed") && String(m.text).includes("/needs/ap_demo1")),
      "approval card sent to Telegram with link",
    );

    // /unlink in Telegram removes the link.
    tg.pushUpdate({ message: { message_id: 12, chat: { id: -2001, type: "group", title: "Field Team" }, from: { id: 50, first_name: "Nadia" }, text: "/unlink" } });
    await waitFor(() => tg.sentMessages.some((m) => String(m.chat_id) === "-2001" && /no longer linked/i.test(m.text)), "unlink reply");
    assert.equal((await builder.get("/api/telegram/bots")).json.bots[0].links.length, 0);

    // 20 linked chats per bot limit.
    for (let i = 0; i < 20; i++) {
      const c = (await builder.post(`/api/telegram/bots/${bot.id}/link-code`, { chatId: chat.id })).json;
      assert.ok(c.code);
      const claim = h.app.telegram.claimLinkCode(bot.id, c.code, String(-9000 - i), `Group ${i}`, "group");
      assert.equal(claim.linked, true);
    }
    const overLimit = await builder.post(`/api/telegram/bots/${bot.id}/link-code`, { chatId: chat.id });
    assert.equal(overLimit.status, 400, "21st link refused");

    // Workspace bot limit: max 3 bots.
    tg.setBotInfo("777000222:AAFakeBotTwo_XYZ123", { id: 9002, username: "bot2", first_name: "Bot 2" });
    tg.setBotInfo("777000333:AAFakeBotThree_XYZ123", { id: 9003, username: "bot3", first_name: "Bot 3" });
    tg.setBotInfo("777000444:AAFakeBotFour_XYZ123", { id: 9004, username: "bot4", first_name: "Bot 4" });
    assert.equal((await builder.post("/api/telegram/bots", { token: "777000222:AAFakeBotTwo_XYZ123", apiBase: tg.url })).status, 200);
    assert.equal((await builder.post("/api/telegram/bots", { token: "777000333:AAFakeBotThree_XYZ123", apiBase: tg.url })).status, 200);
    assert.equal((await builder.post("/api/telegram/bots", { token: "777000444:AAFakeBotFour_XYZ123", apiBase: tg.url })).status, 400);
  } finally {
    await h.close();
    await tg.close();
  }
});

test("telegram bridge: restart preserves update_offset so updates are never repeated", async () => {
  const tg = await startFakeTelegram();
  const dataDir = mkdtempSync(join(tmpdir(), "cc-tg-restart-"));
  const masterKey = newMasterKey();
  const botToken = "888000111:AARestartOffsetToken_XYZ123";

  const boot = async () => {
    const app = new App({ dataDir, masterKey, idleSleepMs: 0, telegramPollTimeoutSec: 1, telegramBackoffBaseMs: 50 });
    const server = createHttpServer(app);
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const port = (server.address() as AddressInfo).port;
    app.gateway.publicUrl = `http://127.0.0.1:${port}`;
    app.start();
    return {
      app,
      url: `http://127.0.0.1:${port}`,
      async stop() {
        await app.stop();
        await new Promise<void>((r) => server.close(() => r()));
        server.closeAllConnections?.();
      },
    };
  };

  let run1: Awaited<ReturnType<typeof boot>> | undefined;
  let run2: Awaited<ReturnType<typeof boot>> | undefined;
  try {
    run1 = await boot();
    const c1 = new Client(run1.url);
    await c1.post("/api/setup", { email: "tash@lumen.test", name: "Tash", password: "correct horse battery", workspace: "Lumen" });
    const chat = (await c1.post("/api/chats", { name: "Ops" })).json.chat;
    const bot = (await c1.post("/api/telegram/bots", { token: botToken, apiBase: tg.url })).json.bot;
    const { code } = (await c1.post(`/api/telegram/bots/${bot.id}/link-code`, { chatId: chat.id })).json;

    tg.pushUpdate({ message: { message_id: 1, chat: { id: -5001, type: "group", title: "Ops TG" }, from: { id: 9, first_name: "Lee" }, text: `/link ${code}` } });
    await waitFor(() => tg.sentMessages.some((m) => /Linked to "Ops"/i.test(m.text)), "linked");

    tg.pushUpdate({ message: { message_id: 2, chat: { id: -5001, type: "group", title: "Ops TG" }, from: { id: 9, first_name: "Lee" }, text: "Only once before restart" } });
    await waitFor(async () => (await c1.get(`/api/chats/${chat.id}/messages`)).json.messages.some((m: any) => m.body === "Only once before restart"), "message delivered");

    const savedOffset = (run1.app.db.prepare("SELECT update_offset FROM telegram_bots WHERE id = ?").get(bot.id) as any).update_offset;
    assert.ok(savedOffset > 100, "update_offset persisted in sqlite");

    // Stop server completely and boot a fresh App against the same dataDir.
    await run1.stop();
    run1 = undefined;

    run2 = await boot();
    const c2 = new Client(run2.url);
    await c2.post("/api/login", { email: "tash@lumen.test", password: "correct horse battery" });

    // Wait for restarted poller to call getUpdates with the saved offset.
    await waitFor(() => tg.calls.filter((x) => x.method === "getUpdates" && Number(x.body?.offset) === savedOffset).length > 0, "restarted poller uses saved offset");
    await new Promise((r) => setTimeout(r, 120));

    const msgs = (await c2.get(`/api/chats/${chat.id}/messages`)).json.messages;
    assert.equal(msgs.filter((m: any) => m.body === "Only once before restart").length, 1, "message not repeated after restart");
  } finally {
    await run1?.stop();
    await run2?.stop();
    await tg.close();
    rmSync(dataDir, { recursive: true, force: true });
  }
});
