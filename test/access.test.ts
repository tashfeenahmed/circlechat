// SPDX-License-Identifier: AGPL-3.0-only
// Integration and unit tests for access features: outgoing email, password reset,
// email invites, and push notifications.
import { test } from "node:test";
import assert from "node:assert/strict";
import vm from "node:vm";
import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import WebSocket from "ws";
import { startApp, setupOwner, mockAgent, waitFor, Client } from "./helpers.ts";
import { openDb } from "../server/src/db.ts";
import { sha256 } from "../server/src/crypto.ts";
import { staticHandler } from "../server/src/api.ts";
import { REPO_ROOT } from "../server/src/agents/engines.ts";
import { setMailTransportForTests, setMailResolverForTests, renderEmail, mailConfigured, sendMail, type SentMail, type MailTransportTarget } from "../server/src/mail.ts";
import { setHosting } from "../server/src/hosting.ts";
import { decidePushTargets, deviceLabel, setPushSenderForTests, type PushDelivery, type PushDecisionInput } from "../server/src/push.ts";

test("A1 outgoing email: settings, encryption, env fallback, HTML escaping, test send, errors, permissions, rate limit", async () => {
  const h = await startApp({ trustProxy: true });
  const sent: SentMail[] = [];
  const prevUrl = process.env.CIRCLECHAT_SMTP_URL;
  const prevFrom = process.env.CIRCLECHAT_MAIL_FROM;
  delete process.env.CIRCLECHAT_SMTP_URL;
  delete process.env.CIRCLECHAT_MAIL_FROM;
  setMailTransportForTests((m) => {
    sent.push(m);
  });
  try {
    const owner = await setupOwner(h);

    // create a member, builder, and admin to check permissions
    await owner.post("/api/users", { email: "mem@lumen.test", name: "Mem", role: "member", password: "member-pass-123" });
    await owner.post("/api/users", { email: "bld@lumen.test", name: "Bld", role: "builder", password: "builder-pass-123" });
    await owner.post("/api/users", { email: "adm@lumen.test", name: "Adm", role: "admin", password: "admin-pass-123" });
    const member = new Client(h.url);
    await member.post("/api/login", { email: "mem@lumen.test", password: "member-pass-123" });
    const builder = new Client(h.url);
    await builder.post("/api/login", { email: "bld@lumen.test", password: "builder-pass-123" });
    const admin = new Client(h.url);
    await admin.post("/api/login", { email: "adm@lumen.test", password: "admin-pass-123" });

    // permissions: member & builder refused
    for (const c of [member, builder]) {
      assert.equal((await c.get("/api/mail")).status, 403);
      assert.equal((await c.put("/api/mail", { host: "smtp.lumen.test", fromEmail: "no@lumen.test" })).status, 403);
      assert.equal((await c.del("/api/mail")).status, 403);
      assert.equal((await c.post("/api/mail/test")).status, 403);
    }

    // initially unconfigured
    const init = await admin.get("/api/mail");
    assert.equal(init.status, 200);
    assert.equal(init.json.configured, false);
    assert.equal(init.json.source, "none");
    assert.equal(mailConfigured(h.app.db, h.app.vault), false);
    assert.equal((await admin.post("/api/mail/test")).status, 400);

    // bad inputs rejected
    assert.equal((await admin.put("/api/mail", { host: "", fromEmail: "no@lumen.test" })).status, 400);
    assert.equal((await admin.put("/api/mail", { host: "smtp.lumen.test\r\nBcc: x", fromEmail: "no@lumen.test" })).status, 400);
    assert.equal((await admin.put("/api/mail", { host: "smtp.lumen.test", port: 99999, fromEmail: "no@lumen.test" })).status, 400);
    assert.equal((await admin.put("/api/mail", { host: "smtp.lumen.test", port: 587, fromEmail: "not-an-email" })).status, 400);

    // save settings in DB
    const secretPw = "super-secret-smtp-pass-99";
    const saved = await admin.put("/api/mail", {
      host: "smtp.lumen.test",
      port: 465,
      secure: true,
      username: "mailer",
      password: secretPw,
      fromName: "Lumen Team",
      fromEmail: "noreply@lumen.test",
    });
    assert.equal(saved.status, 200, JSON.stringify(saved.json));
    assert.equal(saved.json.configured, true);
    assert.equal(saved.json.source, "settings");
    assert.equal(saved.json.hasPassword, true);
    assert.equal(saved.json.secure, true);
    assert.equal(JSON.stringify(saved.json).includes(secretPw), false, "response never includes password");

    // DB stores encrypted password, never plaintext
    const row = h.app.db.prepare("SELECT password_enc FROM mail_settings WHERE id = 1").get() as any;
    assert.ok(row.password_enc && !row.password_enc.includes(secretPw), "password encrypted at rest");

    // updating without password keeps existing password
    const updated = await admin.put("/api/mail", {
      host: "smtp2.lumen.test",
      port: 587,
      secure: false,
      username: "mailer",
      fromName: "Lumen",
      fromEmail: "noreply@lumen.test",
    });
    assert.equal(updated.status, 200);
    assert.equal(updated.json.hasPassword, true, "omitting password preserves stored password");
    assert.equal(updated.json.host, "smtp2.lumen.test");

    // test email goes to signed-in admin's own email
    const testRes = await admin.post("/api/mail/test");
    assert.equal(testRes.status, 200);
    assert.equal(testRes.json.ok, true);
    assert.equal(testRes.json.to, "adm@lumen.test");
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "adm@lumen.test");
    assert.ok(sent[0].from.includes("noreply@lumen.test"));
    assert.ok(sent[0].html.includes("Email is working"));
    assert.ok(sent[0].html.includes("cid:circlechat-logo"));
    assert.equal(sent[0].attachments?.length, 1, "the logo travels inside the email");
    assert.ok(existsSync(sent[0].attachments![0].path));
    assert.doesNotMatch(sent[0].html, /<img[^>]+src="http/, "no picture is loaded from a server");
    assert.match(sent[0].text, /because you tested its email settings\.$/);
    assert.ok(sent[0].text.includes("Email is working"));

    // mail server error is shortened and never leaks the password
    setMailTransportForTests(() => {
      throw new Error(`535 Authentication failed for password ${secretPw} ` + "x".repeat(300));
    });
    const failRes = await admin.post("/api/mail/test");
    assert.equal(failRes.status, 200);
    assert.equal(failRes.json.ok, false);
    assert.ok(failRes.json.error.length <= 180, "error shortened");
    assert.equal(failRes.json.error.includes(secretPw), false, "password redacted from error");

    // rate limit on /api/mail/test (5 tries per 15 min per user; already used 2)
    setMailTransportForTests((m) => {
      sent.push(m);
    });
    for (let i = 0; i < 3; i++) assert.equal((await admin.post("/api/mail/test")).status, 200);
    assert.equal((await admin.post("/api/mail/test")).status, 429, "test email route is rate limited");

    // env fallback and DB precedence
    process.env.CIRCLECHAT_SMTP_URL = "smtps://envuser:envpass@smtp.env.test:465";
    process.env.CIRCLECHAT_MAIL_FROM = "Env Mail <env@lumen.test>";
    // DB still takes precedence over env
    assert.equal((await owner.get("/api/mail")).json.source, "settings");
    // deleting DB row falls back to env
    const delRes = await owner.del("/api/mail");
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.configured, true);
    assert.equal(delRes.json.source, "env");
    assert.equal(delRes.json.host, "smtp.env.test");
    assert.equal(delRes.json.port, 465);
    assert.equal(delRes.json.secure, true);
    assert.equal(delRes.json.fromName, "Env Mail");
    assert.equal(delRes.json.fromEmail, "env@lumen.test");
    assert.equal(delRes.json.hasPassword, true);
    assert.equal(JSON.stringify(delRes.json).includes("envpass"), false, "env password never returned");

    // renderEmail escapes HTML and blocks non-http(s) URLs
    const rendered = renderEmail({
      heading: `Hi <script>alert(1)</script>`,
      body: `Click & "enjoy" 'it'`,
      ctaLabel: `<b>Go</b>`,
      ctaUrl: "javascript:alert(1)",
    });
    assert.ok(!rendered.html.includes("<script>"));
    assert.ok(rendered.html.includes("&lt;script&gt;"));
    assert.ok(!rendered.html.includes("javascript:"));
    const renderedOk = renderEmail({
      heading: "Reset",
      body: "Use this link.",
      ctaLabel: "Reset password",
      ctaUrl: "https://chat.lumen.test/reset/abc?a=1&b=2",
    });
    assert.ok(renderedOk.html.includes("https://chat.lumen.test/reset/abc?a=1&amp;b=2"));
    assert.ok(renderedOk.text.includes("https://chat.lumen.test/reset/abc?a=1&b=2"));
  } finally {
    setMailTransportForTests(null);
    if (prevUrl === undefined) delete process.env.CIRCLECHAT_SMTP_URL;
    else process.env.CIRCLECHAT_SMTP_URL = prevUrl;
    if (prevFrom === undefined) delete process.env.CIRCLECHAT_MAIL_FROM;
    else process.env.CIRCLECHAT_MAIL_FROM = prevFrom;
    await h.close();
  }
});

test("A2 password reset: self-service email, admin link, roles, single-use race, session wipe, API keys kept, limits, SW bypass", async () => {
  const h = await startApp({ trustProxy: true });
  const sent: SentMail[] = [];
  setMailTransportForTests((m) => {
    sent.push(m);
  });
  try {
    const owner = await setupOwner(h);
    const sam = (await owner.post("/api/users", { email: "sam@lumen.test", name: "Sam", role: "member", password: "old-sam-password" })).json.user;
    const adm = (await owner.post("/api/users", { email: "adm@lumen.test", name: "Adm", role: "admin", password: "old-adm-password" })).json.user;
    const ownerUser = (await owner.get("/api/me")).json.user;

    const samClient1 = new Client(h.url);
    await samClient1.post("/api/login", { email: "sam@lumen.test", password: "old-sam-password" });
    const samClient2 = new Client(h.url);
    await samClient2.post("/api/login", { email: "sam@lumen.test", password: "old-sam-password" });
    const samKey = (await samClient1.post("/api/keys", { name: "Sam CLI" })).json.token as string;

    const admClient = new Client(h.url);
    await admClient.post("/api/login", { email: "adm@lumen.test", password: "old-adm-password" });
    const admKey = (await admClient.post("/api/keys", { name: "Adm CLI" })).json.token as string;

    // 1. Auth options before and after mail setup
    const anon = new Client(h.url);
    assert.deepEqual((await anon.get("/api/auth/options")).json, { emailReset: false, providers: [] });
    assert.equal((await anon.get("/api/state")).json.emailReset, false);

    // forgot without mail configured: still returns ok, sends nothing
    assert.equal((await anon.post("/api/auth/forgot", { email: "sam@lumen.test" })).status, 200);
    assert.equal(sent.length, 0);

    // configure mail
    await owner.put("/api/mail", { host: "smtp.lumen.test", port: 587, secure: false, fromName: "Lumen", fromEmail: "no@lumen.test" });
    assert.deepEqual((await anon.get("/api/auth/options")).json, { emailReset: true, providers: [] });
    assert.equal((await anon.get("/api/state")).json.emailReset, true);

    // 2. Unknown email returns identical { ok: true } and sends nothing
    const unknownRes = await anon.post("/api/auth/forgot", { email: "nobody@lumen.test" });
    assert.equal(unknownRes.status, 200);
    assert.deepEqual(unknownRes.json, { ok: true });
    assert.equal(sent.length, 0);

    // 3. Existing email sends reset link, stores only SHA-256, cancels older tokens, caps at 3/hour
    const r1 = await anon.post("/api/auth/forgot", { email: "sam@lumen.test" });
    assert.equal(r1.status, 200);
    assert.equal(sent.length, 1);
    const m1 = /\/reset\/([A-Za-z0-9_-]+)/.exec(sent[0].text);
    assert.ok(m1, "reset link in email");
    const tok1 = m1[1];
    const row1 = h.app.db.prepare("SELECT token_hash, expires_at, created_at FROM password_resets WHERE user_id = ?").get(sam.id) as any;
    assert.equal(row1.token_hash, sha256(tok1));
    assert.ok(row1.expires_at - row1.created_at === 3600_000, "self-service valid 1 hour");

    // second forgot cancels tok1
    await anon.post("/api/auth/forgot", { email: "sam@lumen.test" });
    assert.equal(sent.length, 2);
    const tok2 = /\/reset\/([A-Za-z0-9_-]+)/.exec(sent[1].text)![1];
    assert.equal((await anon.get(`/api/auth/reset/${tok1}`)).status, 404, "older unused token cancelled");

    // third forgot succeeds, fourth is silently capped at 3/hour
    await anon.post("/api/auth/forgot", { email: "sam@lumen.test" });
    assert.equal(sent.length, 3);
    const tok3 = /\/reset\/([A-Za-z0-9_-]+)/.exec(sent[2].text)![1];
    const r4 = await anon.post("/api/auth/forgot", { email: "sam@lumen.test" });
    assert.equal(r4.status, 200);
    assert.deepEqual(r4.json, { ok: true });
    assert.equal(sent.length, 3, "capped at 3 self-service resets per user per hour");

    // 4. GET /api/auth/reset/:token returns safe info; POST validates password, resets, wipes sessions, keeps API keys
    const info = await anon.get(`/api/auth/reset/${tok3}`);
    assert.equal(info.status, 200);
    assert.deepEqual(info.json, { name: "Sam", email: "sam@lumen.test", workspace: "Lumen" });

    assert.equal((await anon.post(`/api/auth/reset/${tok3}`, { password: "short" })).status, 400);

    // single-use race on tok3
    const cA = new Client(h.url);
    const cB = new Client(h.url);
    const [pA, pB] = await Promise.all([
      cA.post(`/api/auth/reset/${tok3}`, { password: "new-sam-password-1" }),
      cB.post(`/api/auth/reset/${tok3}`, { password: "new-sam-password-2" }),
    ]);
    assert.deepEqual([pA.status, pB.status].sort(), [200, 404], "exactly one wins reset race");
    const winner = pA.status === 200 ? cA : cB;
    assert.ok(winner.cookie.startsWith("cc_session="), "signed in after reset");
    assert.equal((await winner.get("/api/me")).json.user.email, "sam@lumen.test");

    // old sessions ended
    assert.equal((await samClient1.get("/api/me")).status, 401, "old session 1 ended");
    assert.equal((await samClient2.get("/api/me")).status, 401, "old session 2 ended");
    // personal API key kept
    const keyMe = await fetch(h.url + "/api/me", { headers: { authorization: `Bearer ${samKey}` } });
    assert.equal(keyMe.status, 200, "personal API key kept after password reset");

    // 5. Admin reset-link permissions and 24-hour TTL
    assert.equal((await winner.post(`/api/users/${adm.id}/reset-link`)).status, 403, "member cannot make reset link");
    const keyTry = await fetch(`${h.url}/api/users/${sam.id}/reset-link`, {
      method: "POST",
      headers: { authorization: `Bearer ${admKey}` },
    });
    assert.equal(keyTry.status, 403, "API key cannot make reset link");
    assert.equal((await admClient.post(`/api/users/${ownerUser.id}/reset-link`)).status, 403, "admin cannot make reset link for owner");

    const adminLinkRes = await admClient.post(`/api/users/${sam.id}/reset-link`);
    assert.equal(adminLinkRes.status, 200);
    const admTok = adminLinkRes.json.link.split("/reset/")[1];
    const admRow = h.app.db.prepare("SELECT created_by, created_at, expires_at FROM password_resets WHERE token_hash = ?").get(sha256(admTok)) as any;
    assert.equal(admRow.created_by, adm.id);
    assert.equal(admRow.expires_at - admRow.created_at, 24 * 3600_000, "admin link valid 24 hours");

    // owner can create reset link for admin
    const ownerForAdm = await owner.post(`/api/users/${adm.id}/reset-link`);
    assert.equal(ownerForAdm.status, 200);

    // 6. Generic identical 404 for unknown, used, cancelled, expired
    const expRes = await owner.post(`/api/users/${sam.id}/reset-link`);
    const expTok = expRes.json.link.split("/reset/")[1];
    h.app.db.prepare("UPDATE password_resets SET expires_at = ? WHERE token_hash = ?").run(Date.now() - 1000, sha256(expTok));
    const dead = await Promise.all([
      new Client(h.url).get("/api/auth/reset/does-not-exist"),
      new Client(h.url).get(`/api/auth/reset/${tok3}`),
      new Client(h.url).get(`/api/auth/reset/${tok2}`),
      new Client(h.url).get(`/api/auth/reset/${expTok}`),
    ]);
    for (const r of dead) {
      assert.equal(r.status, 404);
      assert.equal(r.json.error, dead[0].json.error, "identical generic 404");
    }

    // 7. Rate limit on reset and forgot routes per IP
    const guessReset = (p: string) => fetch(h.url + p, { headers: { "x-forwarded-for": "198.51.100.77" } });
    for (let i = 0; i < 20; i++) assert.equal((await guessReset(`/api/auth/reset/bad-${i}`)).status, 404);
    assert.equal((await guessReset("/api/auth/reset/bad-21")).status, 429);

    const spamForgot = () =>
      fetch(h.url + "/api/auth/forgot", {
        method: "POST",
        headers: { "x-forwarded-for": "198.51.100.88", "content-type": "application/json" },
        body: JSON.stringify({ email: "nobody@lumen.test" }),
      });
    for (let i = 0; i < 20; i++) assert.equal((await spamForgot()).status, 200);
    assert.equal((await spamForgot()).status, 429);

    // 8. Service worker leaves /reset/* alone
    const swFile = staticHandler(join(REPO_ROOT, "web", "public"))("/sw.js");
    const sandbox: any = { globalThis: {} };
    vm.runInNewContext(swFile!.body.toString("utf8"), sandbox);
    const classify = sandbox.globalThis.__ccSwClassify;
    assert.equal(classify("GET", "/reset/abc", "navigate", true), "bypass");
    assert.equal(classify("GET", "/reset/abc", "cors", true), "bypass");
  } finally {
    setMailTransportForTests(null);
    await h.close();
  }
});

test("A3 email invites: send flag, validation, emailed_at tracking, DB migration, send failure rollback", async () => {
  // 1. Existing DB without invites.emailed_at migrates cleanly
  const tmpDir = mkdtempSync(join(tmpdir(), "cc-inv-mig-"));
  try {
    const dbPath = join(tmpDir, "old.db");
    const oldDb = new DatabaseSync(dbPath);
    oldDb.exec(`
      CREATE TABLE invites (
        id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, role TEXT NOT NULL,
        name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', chats TEXT NOT NULL DEFAULT '[]',
        created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
        used_at INTEGER, used_by TEXT, revoked_at INTEGER
      );
      INSERT INTO invites VALUES('inv_old','h1','member','Old','old@lumen.test','[]','u_1',1,9999999999999,NULL,NULL,NULL);
    `);
    oldDb.close();
    const migrated = openDb(dbPath);
    const cols = (migrated.prepare("PRAGMA table_info(invites)").all() as any[]).map((c) => c.name);
    assert.ok(cols.includes("emailed_at"), "emailed_at column added");
    const row = migrated.prepare("SELECT emailed_at FROM invites WHERE id = 'inv_old'").get() as any;
    assert.equal(row.emailed_at, null);
    migrated.close();
  } finally {
    rmSync(tmpDir, { recursive: true, force: true });
  }

  // 2. API flow
  const h = await startApp();
  const sent: SentMail[] = [];
  setMailTransportForTests((m) => {
    sent.push(m);
  });
  try {
    const owner = await setupOwner(h);

    // send: true without mail configured -> 400
    assert.equal((await owner.post("/api/invites", { email: "sam@lumen.test", send: true })).status, 400);

    // configure mail
    await owner.put("/api/mail", { host: "smtp.lumen.test", port: 587, secure: false, fromName: "Lumen", fromEmail: "no@lumen.test" });

    // send: true without email -> 400
    assert.equal((await owner.post("/api/invites", { name: "Sam", send: true })).status, 400);

    // send: false does not email and leaves emailedAt null
    const plain = await owner.post("/api/invites", { name: "Pat", email: "pat@lumen.test" });
    assert.equal(plain.status, 200);
    assert.equal(plain.json.invite.emailedAt, null);
    assert.equal(sent.length, 0);

    // send: true sends email and records emailedAt
    const emailed = await owner.post("/api/invites", { name: "Sam", email: "sam@lumen.test", role: "builder", send: true });
    assert.equal(emailed.status, 200, JSON.stringify(emailed.json));
    assert.ok(typeof emailed.json.invite.emailedAt === "number" && emailed.json.invite.emailedAt > 0);
    assert.equal(sent.length, 1);
    assert.equal(sent[0].to, "sam@lumen.test");
    assert.ok(sent[0].text.includes(emailed.json.link));
    assert.ok(sent[0].html.includes(emailed.json.link));

    // list includes emailedAt
    const list = await owner.get("/api/invites");
    const found = list.json.invites.find((i: any) => i.id === emailed.json.invite.id);
    assert.equal(found.emailedAt, emailed.json.invite.emailedAt);

    // mail failure rolls back invite so no orphan pending invite is left
    setMailTransportForTests(() => {
      throw new Error("550 mailbox unavailable");
    });
    const beforeCount = (await owner.get("/api/invites")).json.invites.length;
    const failed = await owner.post("/api/invites", { name: "Bad", email: "bad@lumen.test", send: true });
    assert.equal(failed.status, 502);
    assert.match(failed.json.error, /550 mailbox unavailable/);
    assert.equal((await owner.get("/api/invites")).json.invites.length, beforeCount, "failed email invite rolled back");
  } finally {
    setMailTransportForTests(null);
    await h.close();
  }
});

test("A4 push send rule: pure table tests and device labels", () => {
  const maya = { id: "u_maya", name: "Maya Lin", email: "maya@lumen.test" };
  const sam = { id: "u_sam", name: "Sam Patel", email: "sam@lumen.test" };

  // Device labels
  assert.equal(deviceLabel("Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36"), "Chrome on macOS");
  assert.equal(deviceLabel("Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 Version/18.0 Mobile/15E148 Safari/604.1"), "Safari on iPhone");
  assert.equal(deviceLabel("Mozilla/5.0 (X11; Linux x86_64; rv:132.0) Gecko/20100101 Firefox/132.0"), "Firefox on Linux");
  assert.equal(deviceLabel("Mozilla/5.0 (Windows NT 10.0; Win64; x64) Chrome/131.0.0.0 Safari/537.36 Edg/131.0.0.0"), "Edge on Windows");
  assert.equal(deviceLabel(""), "Browser");

  const cases: { name: string; input: PushDecisionInput; wantUsers: string[]; checkPayload?: (p: any) => void }[] = [
    {
      name: "DM message from agent pushes to user with Markdown stripped and <= 120 chars",
      input: {
        event: {
          kind: "message",
          chatId: "c_dm",
          chatKind: "dm",
          chatName: "Pip",
          msgKind: "text",
          authorType: "agent",
          authorId: "a_pip",
          authorName: "Pip",
          body: "**Done!** Here is [the report](https://example.com) " + "word ".repeat(40),
        },
        chatUsers: [maya],
        visibleUserIds: new Set(),
      },
      wantUsers: ["u_maya"],
      checkPayload: (p) => {
        assert.deepEqual(Object.keys(p).sort(), ["body", "chatId", "title", "url"]);
        assert.equal(p.chatId, "c_dm");
        assert.equal(p.url, "/chats/c_dm");
        assert.ok(p.body.startsWith("Pip: Done! Here is the report "));
        assert.ok(!p.body.includes("**"));
        assert.ok(p.body.length <= "Pip: ".length + 120);
      },
    },
    {
      name: "DM message from user does not push to self",
      input: {
        event: {
          kind: "message",
          chatId: "c_dm",
          chatKind: "dm",
          chatName: "Pip",
          msgKind: "text",
          authorType: "user",
          authorId: "u_maya",
          authorName: "Maya Lin",
          body: "hello",
        },
        chatUsers: [maya],
        visibleUserIds: new Set(),
      },
      wantUsers: [],
    },
    {
      name: "group message without mention pushes to nobody",
      input: {
        event: {
          kind: "message",
          chatId: "c_grp",
          chatKind: "group",
          chatName: "Launch",
          msgKind: "text",
          authorType: "agent",
          authorId: "a_pip",
          authorName: "Pip",
          body: "Status update for the team",
        },
        chatUsers: [maya, sam],
        visibleUserIds: new Set(),
      },
      wantUsers: [],
    },
    {
      name: "group message @mentioning Maya pushes only to Maya",
      input: {
        event: {
          kind: "message",
          chatId: "c_grp",
          chatKind: "group",
          chatName: "Launch",
          msgKind: "text",
          authorType: "user",
          authorId: "u_sam",
          authorName: "Sam Patel",
          body: "Hey @maya can you check PR #42?",
        },
        chatUsers: [maya, sam],
        visibleUserIds: new Set(),
      },
      wantUsers: ["u_maya"],
      checkPayload: (p) => {
        assert.equal(p.title, "Launch");
        assert.equal(p.body, "Sam Patel: Hey @maya can you check PR #42?");
      },
    },
    {
      name: "group message mentioning self pushes to nobody",
      input: {
        event: {
          kind: "message",
          chatId: "c_grp",
          chatKind: "group",
          chatName: "Launch",
          msgKind: "text",
          authorType: "user",
          authorId: "u_maya",
          authorName: "Maya Lin",
          body: "Note to @maya",
        },
        chatUsers: [maya, sam],
        visibleUserIds: new Set(),
      },
      wantUsers: [],
    },
    {
      name: "visible WebSocket tab suppresses push",
      input: {
        event: {
          kind: "message",
          chatId: "c_dm",
          chatKind: "dm",
          chatName: "Pip",
          msgKind: "text",
          authorType: "agent",
          authorId: "a_pip",
          authorName: "Pip",
          body: "Here now",
        },
        chatUsers: [maya],
        visibleUserIds: new Set(["u_maya"]),
      },
      wantUsers: [],
    },
    {
      name: "muted chat suppresses push",
      input: {
        event: {
          kind: "message",
          chatId: "c_dm",
          chatKind: "dm",
          chatName: "Pip",
          msgKind: "text",
          authorType: "agent",
          authorId: "a_pip",
          authorName: "Pip",
          body: "Muted ping",
        },
        chatUsers: [maya],
        visibleUserIds: new Set(),
        mutedUserIds: new Set(["u_maya"]),
      },
      wantUsers: [],
    },
    {
      name: "pending approval pushes to chat members and requester, skipping visible users",
      input: {
        event: {
          kind: "approval",
          approvalId: "ap_1",
          chatId: "c_grp",
          chatName: "Launch",
          agentName: "Wren",
          title: "Post to X",
          state: "pending",
          requesterUserId: "u_maya",
        },
        chatUsers: [maya, sam],
        visibleUserIds: new Set(["u_sam"]),
      },
      wantUsers: ["u_maya"],
      checkPayload: (p) => {
        assert.equal(p.chatId, "c_grp");
        assert.equal(p.url, "/needs/ap_1");
        assert.equal(p.title, "Wren needs your OK");
      },
    },
    {
      name: "decided approval sends no push",
      input: {
        event: {
          kind: "approval",
          approvalId: "ap_1",
          chatId: "c_grp",
          chatName: "Launch",
          agentName: "Wren",
          title: "Post to X",
          state: "approved",
        },
        chatUsers: [maya, sam],
        visibleUserIds: new Set(),
      },
      wantUsers: [],
    },
    {
      name: "schedule auto-pause notice pushes to human members of that chat",
      input: {
        event: {
          kind: "message",
          chatId: "c_ops",
          chatKind: "group",
          chatName: "Ops",
          msgKind: "system",
          authorType: "system",
          authorId: "",
          authorName: "CircleChat",
          body: "Paused Morning brief after 5 failed runs. Last error: budget reached.",
          meta: { reason: "trigger_paused", triggerId: "trg_1" },
        },
        chatUsers: [maya, sam],
        visibleUserIds: new Set(),
      },
      wantUsers: ["u_maya", "u_sam"],
      checkPayload: (p) => {
        assert.equal(p.chatId, "c_ops");
        assert.equal(p.url, "/chats/c_ops");
        assert.ok(p.body.startsWith("CircleChat: Paused Morning brief"));
      },
    },
  ];

  for (const tc of cases) {
    const res = decidePushTargets(tc.input);
    assert.deepEqual(
      res.map((r) => r.userId).sort(),
      [...tc.wantUsers].sort(),
      tc.name,
    );
    if (tc.checkPayload) {
      assert.ok(res.length > 0, tc.name);
      tc.checkPayload(res[0].payload);
    }
  }
});

test("A4 push notifications: routes, session-only, limits, live delivery, WS visibility, 410 and 10-failure cleanup", async () => {
  const h = await startApp();
  const delivered: PushDelivery[] = [];
  let senderBehavior: (d: PushDelivery) => Promise<void> = async (d) => {
    delivered.push(d);
  };
  setPushSenderForTests((d) => senderBehavior(d));
  try {
    const owner = await setupOwner(h);
    const ownerUser = (await owner.get("/api/me")).json.user;
    const samUser = (await owner.post("/api/users", { email: "sam@lumen.test", name: "Sam", role: "member", password: "sam-password-123" })).json.user;
    const sam = new Client(h.url);
    await sam.post("/api/login", { email: "sam@lumen.test", password: "sam-password-123" });

    // API keys refused on all push routes
    const apiKey = (await owner.post("/api/keys", { name: "Script" })).json.token as string;
    for (const [method, path, body] of [
      ["GET", "/api/push/key", undefined],
      ["GET", "/api/push", undefined],
      ["POST", "/api/push/subscribe", { endpoint: "https://push.test/a", keys: { p256dh: "A".repeat(40), auth: "B".repeat(20) } }],
      ["DELETE", "/api/push/ps_none", undefined],
      ["POST", "/api/push/test", {}],
    ] as const) {
      const r = await fetch(h.url + path, {
        method,
        headers: { authorization: `Bearer ${apiKey}`, ...(body ? { "content-type": "application/json" } : {}) },
        body: body ? JSON.stringify(body) : undefined,
      });
      assert.equal(r.status, 403, `API key refused on ${method} ${path}`);
    }

    // VAPID key generated once and private key stored encrypted in secrets vault
    const k1 = await owner.get("/api/push/key");
    const k2 = await sam.get("/api/push/key");
    assert.equal(k1.status, 200);
    assert.ok(typeof k1.json.publicKey === "string" && k1.json.publicKey.length > 40);
    assert.equal(k1.json.publicKey, k2.json.publicKey, "VAPID public key is persisted");
    const setting = JSON.parse((h.app.db.prepare("SELECT value FROM settings WHERE key = 'push_vapid'").get() as any).value);
    assert.ok(setting.secretId && !setting.privateKey, "private key kept in vault, not plain settings");

    // validation rejects http://, bad keys, overly long endpoint
    assert.equal((await owner.post("/api/push/subscribe", { endpoint: "http://push.test/1", keys: { p256dh: "A".repeat(40), auth: "B".repeat(20) } })).status, 400);
    assert.equal((await owner.post("/api/push/subscribe", { endpoint: "https://push.test/1", keys: { p256dh: "short", auth: "B".repeat(20) } })).status, 400);
    assert.equal((await owner.post("/api/push/subscribe", { endpoint: "https://push.test/" + "x".repeat(2100), keys: { p256dh: "A".repeat(40), auth: "B".repeat(20) } })).status, 400);

    // subscribe, list (no secrets), isolation, cap at 10 (oldest dropped)
    const sub = async (client: Client, n: number, ua = "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) Chrome/131.0.0.0 Safari/537.36") => {
      const r = await fetch(h.url + "/api/push/subscribe", {
        method: "POST",
        headers: { "content-type": "application/json", cookie: client.cookie, "user-agent": ua },
        body: JSON.stringify({ endpoint: `https://push.test/dev-${n}`, keys: { p256dh: `KeyP256dh_${String(n).padStart(20, "0")}`, auth: `AuthKey_${String(n).padStart(12, "0")}` } }),
      });
      return { status: r.status, json: await r.json() };
    };
    const s1 = await sub(owner, 1);
    assert.equal(s1.status, 200);
    assert.equal(s1.json.device.label, "Chrome on macOS");

    // Sam cannot see or delete owner's device
    assert.equal((await sam.get("/api/push")).json.devices.length, 0);
    assert.equal((await sam.del(`/api/push/${s1.json.device.id}`)).status, 404);

    // 11 subscriptions for owner -> capped at 10, oldest dropped
    for (let i = 2; i <= 11; i++) {
      const r = await sub(owner, i);
      assert.equal(r.status, 200);
    }
    const ownerDevs = (await owner.get("/api/push")).json.devices;
    assert.equal(ownerDevs.length, 10, "capped at 10 per user");
    assert.equal(ownerDevs.some((d: any) => d.id === s1.json.device.id), false, "oldest subscription dropped");
    assert.equal(JSON.stringify(ownerDevs).includes("push.test"), false, "endpoint never returned by list");
    assert.equal(JSON.stringify(ownerDevs).includes("KeyP256dh"), false, "keys never returned by list");

    // test push for Sam
    assert.equal((await sam.post("/api/push/test")).status, 400, "test refused with no devices");
    const samSub = await sub(sam, 100, "Mozilla/5.0 (iPhone; CPU iPhone OS 18_0) Safari/604.1");
    assert.equal(samSub.json.device.label, "Safari on iPhone");
    const tRes = await sam.post("/api/push/test");
    assert.equal(tRes.status, 200);
    assert.equal(tRes.json.sent, 1);
    assert.equal(delivered.length, 1);
    assert.equal(delivered[0].payload.body, "Notifications are on");
    assert.equal(delivered[0].vapid.subject, `mailto:${ownerUser.email}`);
    assert.ok((await sam.get("/api/push")).json.devices[0].lastOkAt > 0, "lastOkAt recorded");

    // live event delivery: @mention in group pushes to Sam when offline, suppressed when WS visible
    const pip = await mockAgent(owner, "pip");
    const grp = (await owner.post("/api/chats", { name: "Launch", users: [samUser.id], agents: [pip.id] })).json.chat;
    // Pip answers each message in its own time, and each answer is a push too: wait, or a late one counts in the next step
    const pipIsDone = async () => {
      await waitFor(() => !h.app.db.prepare("SELECT 1 FROM deliveries WHERE state IN ('queued','injected')").get(), "pip is done");
      await new Promise((r) => setTimeout(r, 50));
    };
    delivered.length = 0;
    await owner.post(`/api/chats/${grp.id}/messages`, { body: "Hey @sam please review" });
    await waitFor(() => delivered.length >= 1, "push delivered for @mention");
    assert.equal(delivered[0].endpoint, "https://push.test/dev-100");
    assert.equal(delivered[0].payload.chatId, grp.id);
    assert.equal(delivered[0].payload.url, `/chats/${grp.id}`);

    await pipIsDone();
    // connect Sam's WebSocket and mark page visible -> suppresses push
    const ws = new WebSocket(`${h.url.replace("http", "ws")}/ws`, { headers: { cookie: sam.cookie } });
    await new Promise<void>((r) => ws.on("message", (d) => JSON.parse(String(d)).type === "hello" && r()));
    ws.send(JSON.stringify({ type: "presence", visible: true }));
    await waitFor(() => h.app.push.isUserVisible(samUser.id), "sam visible via ws");

    delivered.length = 0;
    await owner.post(`/api/chats/${grp.id}/messages`, { body: "Ping @sam while visible" });
    await new Promise((r) => setTimeout(r, 80));
    assert.equal(delivered.length, 0, "push suppressed while WS page is visible");

    await pipIsDone();
    // mark hidden -> push resumes
    ws.send(JSON.stringify({ type: "presence", visible: false }));
    await waitFor(() => !h.app.push.isUserVisible(samUser.id), "sam hidden via ws");
    await owner.post(`/api/chats/${grp.id}/messages`, { body: "Ping @sam while hidden" });
    await waitFor(() => delivered.length >= 1, "push resumes when hidden");
    ws.close();

    await pipIsDone();
    // 410 from push service deletes subscription immediately
    senderBehavior = async () => {
      const e: any = new Error("Gone");
      e.statusCode = 410;
      throw e;
    };
    const r410 = await h.app.push.sendToUser(samUser.id, { chatId: "c1", title: "T", body: "B", url: "/chats/c1" });
    assert.equal(r410.failed, 1);
    assert.equal((await sam.get("/api/push")).json.devices.length, 0, "410 removes subscription");

    // 10 consecutive generic failures drop subscription
    await sub(sam, 200);
    assert.equal((await sam.get("/api/push")).json.devices.length, 1);
    senderBehavior = async () => {
      const e: any = new Error("Internal error");
      e.statusCode = 500;
      throw e;
    };
    for (let i = 0; i < 9; i++) {
      await h.app.push.sendToUser(samUser.id, { chatId: "c1", title: "T", body: "B", url: "/chats/c1" });
      assert.equal((await sam.get("/api/push")).json.devices.length, 1, `kept after ${i + 1} errors`);
    }
    await h.app.push.sendToUser(samUser.id, { chatId: "c1", title: "T", body: "B", url: "/chats/c1" });
    assert.equal((await sam.get("/api/push")).json.devices.length, 0, "dropped after 10 failures in a row");

    // rate limit on /api/push/test (5 per 15 min per user; Sam used 1 earlier)
    senderBehavior = async (d) => {
      delivered.push(d);
    };
    await sub(sam, 201);
    for (let i = 0; i < 4; i++) assert.equal((await sam.post("/api/push/test")).status, 200);
    assert.equal((await sam.post("/api/push/test")).status, 429, "push test route rate limited");
  } finally {
    setPushSenderForTests(null);
    await h.close();
  }
});

test("A4 push shutdown: closing app while slow push sends are in flight causes no late DB access or unhandled rejection", async () => {
  const h = await startApp();
  const unhandled: unknown[] = [];
  const onUnhandled = (reason: unknown) => unhandled.push(reason);
  process.on("unhandledRejection", onUnhandled);

  let dbClosed = false;
  const lateDbSqls: string[] = [];
  const origClose = h.app.db.close.bind(h.app.db);
  const origPrepare = h.app.db.prepare.bind(h.app.db);
  (h.app.db as any).close = () => {
    dbClosed = true;
    return origClose();
  };
  (h.app.db as any).prepare = (sql: string) => {
    if (dbClosed) lateDbSqls.push(sql);
    return origPrepare(sql);
  };

  const started: { endpoint: string; signal?: AbortSignal; settle: () => void }[] = [];
  setPushSenderForTests(
    (d) =>
      new Promise<void>((resolve, reject) => {
        started.push({
          endpoint: d.endpoint,
          signal: d.signal,
          settle: () => {
            if (d.endpoint.endsWith("/slow-fail")) {
              const err: any = new Error("Gone");
              err.statusCode = 410;
              reject(err);
            } else {
              resolve();
            }
          },
        });
      }),
  );

  let closed = false;
  try {
    const owner = await setupOwner(h);
    const samUser = (await owner.post("/api/users", { email: "sam@lumen.test", name: "Sam", role: "member", password: "sam-password-123" })).json.user;
    const sam = new Client(h.url);
    await sam.post("/api/login", { email: "sam@lumen.test", password: "sam-password-123" });

    // Subscribe two devices: one slow resolve, one slow 410 rejection.
    for (const suffix of ["slow-ok", "slow-fail"]) {
      const r = await sam.post("/api/push/subscribe", {
        endpoint: `https://push.test/${suffix}`,
        keys: { p256dh: `KeyP256dh_${suffix}_1234567890`, auth: `AuthKey_${suffix}_123` },
      });
      assert.equal(r.status, 200);
    }

    const pip = await mockAgent(owner, "pip");
    const grp = (await owner.post("/api/chats", { name: "Launch", users: [samUser.id], agents: [pip.id] })).json.chat;
    // Trigger both an in-flight slow mock agent delivery and fire-and-forget live pushes via bus event.
    await owner.post(`/api/chats/${grp.id}/messages`, { body: "@pip !slow 5000\nHey @sam check this while shutting down" });
    await waitFor(() => started.length === 2, "both slow push sends started");
    await waitFor(
      () => ["starting", "working"].includes(h.app.runtime.statusOf(pip.id).state),
      "mock agent delivery started",
    );

    // Close the app while both slow push sends and the mock agent delivery are still in flight.
    const t0 = Date.now();
    await h.close();
    closed = true;
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 1500, `shutdown aborted in-flight pushes promptly (${elapsed}ms)`);
    assert.equal(dbClosed, true, "database was closed");
    for (const s of started) {
      assert.equal(s.signal?.aborted, true, `push signal aborted for ${s.endpoint}`);
    }

    // Now settle both underlying slow promises after the DB is already closed.
    for (const s of started) s.settle();
    // Also verify post-stop sendToUser and bus events do nothing and never touch the closed DB.
    const after = await h.app.push.sendToUser(samUser.id, { chatId: grp.id, title: "Late", body: "Ignored", url: "/" });
    assert.deepEqual(after, { sent: 0, failed: 0 });
    h.app.bus.emitEvent({ type: "message", chatId: grp.id, message: { kind: "text", authorType: "user", authorId: "u1", body: "@sam" } });
    await new Promise((r) => setTimeout(r, 80));

    assert.deepEqual(lateDbSqls, [], "no database access after close");
    assert.deepEqual(unhandled, [], "no unhandled promise rejections");
  } finally {
    process.off("unhandledRejection", onUnhandled);
    setPushSenderForTests(null);
    if (!closed) {
      for (const s of started) s.settle();
      await h.close();
    }
  }
});

test("A5 system mail: self-hosted allows private relays, hosted blocks private IPs and pins checked IP + TLS servername", async () => {
  const h = await startApp({ trustProxy: true });
  const captured: { msg: SentMail; target: MailTransportTarget }[] = [];
  const dnsMap = new Map<string, string[]>();
  const prevUrl = process.env.CIRCLECHAT_SMTP_URL;
  const prevFrom = process.env.CIRCLECHAT_MAIL_FROM;
  delete process.env.CIRCLECHAT_SMTP_URL;
  delete process.env.CIRCLECHAT_MAIL_FROM;
  setMailTransportForTests((msg, target) => {
    captured.push({ msg, target });
  });
  setMailResolverForTests(async (host) => {
    const addrs = dnsMap.get(host.toLowerCase());
    if (!addrs) throw new Error(`ENOTFOUND ${host}`);
    return addrs;
  });

  try {
    const owner = await setupOwner(h);

    // 1. Self-hosted admin can point system mail at a private relay (127.0.0.1 / 192.168.1.10).
    const selfPriv = await owner.put("/api/mail", {
      host: "192.168.1.10",
      port: 25,
      secure: false,
      fromEmail: "noreply@lumen.test",
    });
    assert.equal(selfPriv.status, 200, JSON.stringify(selfPriv.json));
    await sendMail(h.app.db, h.app.vault, { to: "tash@lumen.test", subject: "Relay", text: "Hi", html: "<p>Hi</p>" });
    assert.equal(captured.at(-1)?.target.host, "192.168.1.10");
    assert.equal(captured.at(-1)?.target.servername, undefined);

    // 2. Switch to hosted mode: private/loopback/local/DNS-private hosts are refused on save.
    setHosting(h.app, { consoleUrl: "https://console.circlechat.test", instanceId: "inst_mail_1", secret: "host-secret" });
    dnsMap.set("private-relay.test", ["10.0.0.5"]);
    dnsMap.set("smtp.hosted.test", ["93.184.216.40"]);

    for (const badHost of ["127.0.0.1", "172.17.0.1", "169.254.169.254", "::1", "localhost", "private-relay.test"]) {
      const r = await owner.put("/api/mail", { host: badHost, port: 587, secure: false, fromEmail: "noreply@lumen.test" });
      assert.equal(r.status, 400, `hosted mode must refuse ${badHost}`);
    }

    // 3. Previously saved private IP is also refused at send time once hosted.
    const countBefore = captured.length;
    await assert.rejects(
      () => sendMail(h.app.db, h.app.vault, { to: "tash@lumen.test", subject: "Blocked", text: "Hi", html: "<p>Hi</p>" }),
      /not allowed on hosted/i,
    );
    assert.equal(captured.length, countBefore, "transport never called for private IP in hosted mode");

    // 4. Hosted public host pins the checked IP as host and keeps the original hostname as TLS servername.
    const hostedOk = await owner.put("/api/mail", {
      host: "smtp.hosted.test",
      port: 465,
      secure: true,
      username: "mailer",
      password: "secret",
      fromEmail: "noreply@lumen.test",
    });
    assert.equal(hostedOk.status, 200, JSON.stringify(hostedOk.json));
    const testSend = await owner.post("/api/mail/test");
    assert.equal(testSend.status, 200);
    assert.equal(testSend.json.ok, true);
    assert.equal(captured.at(-1)?.target.host, "93.184.216.40");
    assert.equal(captured.at(-1)?.target.servername, "smtp.hosted.test");
    assert.equal(captured.at(-1)?.target.tls?.servername, "smtp.hosted.test");

    // 5. DNS rebinding after save to Docker bridge (172.17.0.1) is blocked before transport runs.
    dnsMap.set("smtp.hosted.test", ["172.17.0.1"]);
    const beforeRebind = captured.length;
    const rebindRes = await owner.post("/api/mail/test");
    assert.equal(rebindRes.status, 200);
    assert.equal(rebindRes.json.ok, false);
    assert.match(rebindRes.json.error, /private or loopback/i);
    assert.equal(captured.length, beforeRebind, "transport never called after DNS rebinding");

    // 6. Env fallback in hosted mode is checked and pinned too.
    await owner.del("/api/mail");
    dnsMap.set("env-smtp.hosted.test", ["93.184.216.41"]);
    process.env.CIRCLECHAT_SMTP_URL = "smtps://u:p@env-smtp.hosted.test:465";
    process.env.CIRCLECHAT_MAIL_FROM = "env@lumen.test";
    await sendMail(h.app.db, h.app.vault, { to: "tash@lumen.test", subject: "Env pinned", text: "Hi", html: "<p>Hi</p>" });
    assert.equal(captured.at(-1)?.target.host, "93.184.216.41");
    assert.equal(captured.at(-1)?.target.servername, "env-smtp.hosted.test");
  } finally {
    setMailTransportForTests(null);
    setMailResolverForTests(null);
    if (prevUrl === undefined) delete process.env.CIRCLECHAT_SMTP_URL;
    else process.env.CIRCLECHAT_SMTP_URL = prevUrl;
    if (prevFrom === undefined) delete process.env.CIRCLECHAT_MAIL_FROM;
    else process.env.CIRCLECHAT_MAIL_FROM = prevFrom;
    await h.close();
  }
});

test("A6 access control: WebSocket event isolation, trigger secret redaction, trigger API chat visibility, and ownerOnly search", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const memUser = (await owner.post("/api/users", { email: "mem@lumen.test", name: "Mem", role: "member", password: "member-pass-123" })).json.user;
    const bldUser = (await owner.post("/api/users", { email: "bld@lumen.test", name: "Bld", role: "builder", password: "builder-pass-123" })).json.user;

    const member = new Client(h.url);
    await member.post("/api/login", { email: "mem@lumen.test", password: "member-pass-123" });
    const builder = new Client(h.url);
    await builder.post("/api/login", { email: "bld@lumen.test", password: "builder-pass-123" });

    // Owner's private chat vs shared chat with builder + member
    const privChat = (await owner.post("/api/chats", { name: "Owner Private", agents: [pip.id] })).json.chat;
    const sharedChat = (await owner.post("/api/chats", { name: "Shared Team", users: [memUser.id, bldUser.id], agents: [pip.id] })).json.chat;

    // Connect WebSockets for owner, builder, and member
    const connectWs = async (cookie: string) => {
      const events: any[] = [];
      const ws = new WebSocket(`${h.url.replace("http", "ws")}/ws`, { headers: { cookie } });
      await new Promise<void>((resolve, reject) => {
        ws.on("message", (d) => {
          const e = JSON.parse(String(d));
          events.push(e);
          if (e.type === "hello") resolve();
        });
        ws.on("error", reject);
      });
      return { ws, events };
    };
    const ownerWs = await connectWs(owner.cookie);
    const builderWs = await connectWs(builder.cookie);
    const memberWs = await connectWs(member.cookie);

    try {
      // 1. Private chat delivery must not leak over WebSocket to non-members
      h.app.svc.deliver({
        agentId: pip.id,
        chatId: privChat.id,
        fromType: "user",
        fromId: "u_owner",
        text: "top-secret-delivery-body",
        hop: 0,
        goalId: "g_priv",
      });
      await waitFor(() => ownerWs.events.some((e) => e.type === "delivery" && e.delivery?.text === "top-secret-delivery-body"), "owner gets delivery");

      // 2. Private chat approval must not leak to non-members; requester/shared approval is delivered
      const privAp = h.app.svc.createApproval({
        agentId: pip.id,
        chatId: privChat.id,
        source: "gateway",
        title: "Secret transfer",
        detail: { tool: "stripe_transfer", args: { amount: 5000 } },
        options: [{ id: "allow_once", label: "Approve" }],
      });
      const sharedAp = h.app.svc.createApproval({
        agentId: pip.id,
        chatId: sharedChat.id,
        source: "gateway",
        title: "Shared approval",
        detail: { tool: "github_issue" },
        options: [{ id: "allow_once", label: "Approve" }],
      });
      await waitFor(() => ownerWs.events.some((e) => e.type === "approval" && e.approval?.id === privAp.id), "owner gets private approval");
      await waitFor(() => memberWs.events.some((e) => e.type === "approval" && e.approval?.id === sharedAp.id), "member gets shared approval");

      // 3. Chat-scoped memory in private chat must not leak to non-members; team memory is delivered
      const privMem = h.app.svc.remember({
        scope: "chat",
        scopeId: privChat.id,
        text: "Private salary note",
        source: "test",
        byType: "user",
        byId: "u_owner",
      });
      const teamMem = h.app.svc.remember({
        scope: "team",
        scopeId: "",
        text: "Public team note",
        source: "test",
        byType: "user",
        byId: "u_owner",
      });
      await waitFor(() => ownerWs.events.some((e) => e.type === "memory" && e.memory?.id === privMem.id), "owner gets private chat memory");
      await waitFor(() => memberWs.events.some((e) => e.type === "memory" && e.memory?.id === teamMem.id), "member gets team memory");

      // 4. Non-chat agent_activity (empty chatId) is builder-and-above only
      h.app.bus.emitEvent({
        type: "agent_activity",
        agentId: pip.id,
        chatId: "",
        entry: { ts: Date.now(), kind: "stderr", text: "internal-engine-stderr" },
      });
      await waitFor(
        () => builderWs.events.some((e) => e.type === "agent_activity" && e.entry?.text === "internal-engine-stderr"),
        "builder gets non-chat activity",
      );

      // 5. Trigger WebSocket events redact webhook secret and respect chat visibility
      const webhookSecret = "whsec_super_secret_987654";
      const sharedTrgRes = await owner.post("/api/triggers", {
        kind: "webhook",
        name: "Shared hook",
        secret: webhookSecret,
        chatId: sharedChat.id,
        agentId: pip.id,
        prompt: "Handle event",
      });
      assert.equal(sharedTrgRes.status, 200, JSON.stringify(sharedTrgRes.json));
      const sharedTrg = sharedTrgRes.json.trigger;

      const privTrgRes = await owner.post("/api/triggers", {
        kind: "webhook",
        name: "Private hook",
        secret: "whsec_private_secret_123456",
        chatId: privChat.id,
        agentId: pip.id,
        prompt: "Handle private event",
      });
      assert.equal(privTrgRes.status, 200, JSON.stringify(privTrgRes.json));
      const privTrg = privTrgRes.json.trigger;

      await waitFor(() => memberWs.events.some((e) => e.type === "trigger" && e.trigger?.id === sharedTrg.id), "member gets shared trigger event");
      await waitFor(() => ownerWs.events.some((e) => e.type === "trigger" && e.trigger?.id === privTrg.id), "owner gets private trigger event");

      // Give WebSocket a brief tick so any leaked events would have arrived
      await new Promise((r) => setTimeout(r, 80));

      // Verify zero leakage to member and builder
      assert.equal(
        memberWs.events.some((e) => e.type === "delivery" && e.delivery?.chatId === privChat.id),
        false,
        "member never receives private chat delivery",
      );
      assert.equal(
        builderWs.events.some((e) => e.type === "delivery" && e.delivery?.chatId === privChat.id),
        false,
        "builder never receives private chat delivery",
      );
      assert.equal(
        memberWs.events.some((e) => e.type === "approval" && e.approval?.id === privAp.id),
        false,
        "member never receives private chat approval",
      );
      assert.equal(
        builderWs.events.some((e) => e.type === "approval" && e.approval?.id === privAp.id),
        false,
        "builder never receives private chat approval",
      );
      assert.equal(
        memberWs.events.some((e) => e.type === "memory" && e.memory?.id === privMem.id),
        false,
        "member never receives private chat memory",
      );
      assert.equal(
        builderWs.events.some((e) => e.type === "memory" && e.memory?.id === privMem.id),
        false,
        "builder never receives private chat memory",
      );
      assert.equal(
        memberWs.events.some((e) => e.type === "agent_activity" && e.entry?.text === "internal-engine-stderr"),
        false,
        "member never receives non-chat agent activity",
      );
      assert.equal(
        memberWs.events.some((e) => e.type === "trigger" && e.trigger?.id === privTrg.id),
        false,
        "member never receives private trigger event",
      );
      assert.equal(
        builderWs.events.some((e) => e.type === "trigger" && e.trigger?.id === privTrg.id),
        false,
        "builder never receives private trigger event",
      );
      for (const wsEvt of [ownerWs.events, builderWs.events, memberWs.events].flat()) {
        assert.equal(JSON.stringify(wsEvt).includes(webhookSecret), false, "webhook secret never sent over WebSocket");
        assert.equal(JSON.stringify(wsEvt).includes("whsec_private_secret_123456"), false, "private webhook secret never sent over WebSocket");
      }
      const memberSharedTrgEvt = memberWs.events.find((e) => e.type === "trigger" && e.trigger?.id === sharedTrg.id);
      assert.equal(memberSharedTrgEvt.trigger.hasSecret, true);
      assert.equal(memberSharedTrgEvt.trigger.secret, undefined);

      // 6. Trigger API chat-visibility enforcement for builders
      // Create a recorded run on the private trigger
      const sig = "sha256=" + (await import("../server/src/crypto.ts")).hmac("whsec_private_secret_123456", JSON.stringify({ secret: "payload" }));
      const hookRes = await fetch(`${h.url}/hooks/${privTrg.id}`, {
        method: "POST",
        headers: { "content-type": "application/json", "x-circlechat-signature": sig },
        body: JSON.stringify({ secret: "payload" }),
      });
      assert.equal(hookRes.status, 202);
      const privRuns = (await owner.get(`/api/triggers/${privTrg.id}/runs`)).json.runs;
      assert.ok(privRuns.length >= 1, "private trigger run recorded");

      // Builder cannot create, inspect runs, patch, retarget, replay, or delete triggers in a chat they cannot see
      assert.equal(
        (await builder.post("/api/triggers", { kind: "webhook", name: "Injected", chatId: privChat.id, agentId: pip.id, prompt: "p" })).status,
        403,
        "builder cannot create trigger in private chat",
      );
      assert.equal((await builder.get(`/api/triggers/${privTrg.id}/runs`)).status, 404, "builder cannot read private trigger runs");
      assert.equal(
        (await builder.patch(`/api/triggers/${privTrg.id}`, { name: "Hijacked", chatId: sharedChat.id })).status,
        404,
        "builder cannot edit or hijack private trigger",
      );
      assert.equal(
        (await builder.patch(`/api/triggers/${sharedTrg.id}`, { chatId: privChat.id })).status,
        403,
        "builder cannot retarget shared trigger into private chat",
      );
      assert.equal((await builder.post(`/api/trigger-runs/${privRuns[0].id}/replay`)).status, 404, "builder cannot replay private trigger run");
      assert.equal((await builder.del(`/api/triggers/${privTrg.id}`)).status, 404, "builder cannot delete private trigger");
      assert.ok((await owner.get("/api/triggers")).json.triggers.some((t: any) => t.id === privTrg.id), "private trigger still intact");

      // Builder can still manage triggers in their own shared chat
      assert.equal((await builder.patch(`/api/triggers/${sharedTrg.id}`, { name: "Shared hook v2" })).status, 200);
      assert.equal((await builder.get(`/api/triggers/${sharedTrg.id}/runs`)).status, 200);
      assert.equal((await builder.del(`/api/triggers/${sharedTrg.id}`)).status, 200);

      // 7. GET /api/search must exclude ownerOnly messages for non-admin users
      h.app.svc.insertMessage({
        chatId: sharedChat.id,
        authorType: "system",
        authorId: "",
        kind: "system",
        body: "This workspace is out of AI credits zebra991.",
        meta: { reason: "out_of_credits", ownerOnly: true },
      });
      h.app.svc.insertMessage({
        chatId: sharedChat.id,
        authorType: "user",
        authorId: "u_owner",
        kind: "text",
        body: "Normal team note zebra991.",
        meta: {},
      });

      const ownerSearch = (await owner.get("/api/search?q=zebra991")).json;
      assert.equal(ownerSearch.messages.length, 2, "owner sees both normal and ownerOnly messages in search");
      assert.ok(ownerSearch.messages.some((m: any) => m.body.includes("out of AI credits")), "owner sees ownerOnly message");
      const memberSearch = (await member.get("/api/search?q=zebra991")).json;
      assert.equal(memberSearch.messages.length, 1, "member does not see ownerOnly message in search");
      assert.match(memberSearch.messages[0].body, /Normal team note/);
      const builderSearch = (await builder.get("/api/search?q=zebra991")).json;
      assert.equal(builderSearch.messages.length, 1, "builder does not see ownerOnly message in search");
      assert.match(builderSearch.messages[0].body, /Normal team note/);
    } finally {
      ownerWs.ws.close();
      builderWs.ws.close();
      memberWs.ws.close();
    }
  } finally {
    await h.close();
  }
});
