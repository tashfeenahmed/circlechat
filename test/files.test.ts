// SPDX-License-Identifier: AGPL-3.0-only
// Tests for Feature 6: files and images in chat, agent inbox delivery, chat_attach,
// search, Slack bridge, orphan cleanup, export and delete.
import { test } from "node:test";
import assert from "node:assert/strict";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { execFileSync } from "node:child_process";
import { startApp, setupOwner, mockAgent, agentReply, fakeServer, waitFor, Client } from "./helpers.ts";
import { cleanFileName, contentDisposition, fileDiskPath, formatBytes, sniffFile } from "../server/src/files.ts";
import { agentDirs } from "../server/src/agents/engines.ts";
import { isLocalFileImageSrc, extractLocalMdImages } from "../web/src/ui/markdownImages.ts";
import { WebSocketServer } from "ws";
import type { AddressInfo } from "node:net";

/** Minimal valid 2x3 PNG buffer (IHDR + IDAT + IEND). */
function makePng(width = 2, height = 3): Buffer {
  const buf = Buffer.alloc(33);
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  buf.writeUInt32BE(13, 8);
  buf.write("IHDR", 12, "ascii");
  buf.writeUInt32BE(width, 16);
  buf.writeUInt32BE(height, 20);
  buf[24] = 8; // bit depth
  buf[25] = 2; // RGB
  return buf;
}

/** Minimal GIF89a header with width x height. */
function makeGif(width = 16, height = 12): Buffer {
  const buf = Buffer.alloc(14);
  buf.write("GIF89a", 0, "ascii");
  buf.writeUInt16LE(width, 6);
  buf.writeUInt16LE(height, 8);
  return buf;
}

/** Minimal JPEG with SOF0 dimensions. */
function makeJpeg(width = 32, height = 24): Buffer {
  return Buffer.from([
    0xff, 0xd8, // SOI
    0xff, 0xc0, 0x00, 0x0b, 0x08, // SOF0
    (height >> 8) & 0xff, height & 0xff,
    (width >> 8) & 0xff, width & 0xff,
    0x01, 0x01, 0x11, 0x00,
    0xff, 0xd9, // EOI
  ]);
}

/** Minimal WebP VP8X header with width x height. */
function makeWebp(width = 40, height = 30): Buffer {
  const buf = Buffer.alloc(30);
  buf.write("RIFF", 0, "ascii");
  buf.writeUInt32LE(22, 4);
  buf.write("WEBP", 8, "ascii");
  buf.write("VP8X", 12, "ascii");
  buf.writeUInt32LE(10, 16);
  const w = width - 1;
  const h = height - 1;
  buf[24] = w & 0xff;
  buf[25] = (w >> 8) & 0xff;
  buf[26] = (w >> 16) & 0xff;
  buf[27] = h & 0xff;
  buf[28] = (h >> 8) & 0xff;
  buf[29] = (h >> 16) & 0xff;
  return buf;
}

async function uploadRaw(baseUrl: string, cookie: string, chatId: string, name: string, data: Buffer | string, contentType = "application/octet-stream") {
  const r = await fetch(`${baseUrl}/api/chats/${chatId}/files`, {
    method: "POST",
    headers: { cookie, "x-file-name": encodeURIComponent(name), "content-type": contentType },
    body: typeof data === "string" ? data : new Uint8Array(data),
  });
  const text = await r.text();
  let json: any = text;
  try {
    json = JSON.parse(text);
  } catch {}
  return { status: r.status, json };
}

test("file helpers: cleanFileName, sniffFile, contentDisposition, formatBytes", () => {
  assert.equal(cleanFileName("../../etc/passwd"), "passwd");
  assert.equal(cleanFileName("...hidden\nfile\"name;.pdf"), "hiddenfilename.pdf");
  assert.equal(cleanFileName(""), "file");
  const longName = "a".repeat(250) + ".pdf";
  const cleaned = cleanFileName(longName);
  assert.equal(cleaned.length, 200);
  assert.ok(cleaned.endsWith(".pdf"));

  assert.deepEqual(sniffFile(makePng(120, 80), "x.bin"), { mime: "image/png", width: 120, height: 80 });
  assert.deepEqual(sniffFile(makeJpeg(320, 200), "x.bin"), { mime: "image/jpeg", width: 320, height: 200 });
  assert.deepEqual(sniffFile(makeGif(16, 12), "x.bin"), { mime: "image/gif", width: 16, height: 12 });
  assert.deepEqual(sniffFile(makeWebp(64, 48), "x.bin"), { mime: "image/webp", width: 64, height: 48 });
  assert.deepEqual(sniffFile(Buffer.from("%PDF-1.7\n"), "doc.pdf"), { mime: "application/pdf" });
  // SVG and HTML are never sniffed as inline image/html types
  assert.deepEqual(sniffFile(Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'><script>alert(1)</script></svg>"), "evil.svg"), { mime: "application/octet-stream" });
  assert.deepEqual(sniffFile(Buffer.from("<html><body>hi</body></html>"), "page.html"), { mime: "application/octet-stream" });

  const cd = contentDisposition("attachment", 'report "Q4" café.pdf');
  assert.match(cd, /^attachment; filename="report Q4 caf_.pdf"; filename\*=UTF-8''/);
  assert.equal(formatBytes(0), "0 B");
  assert.equal(formatBytes(512), "512 B");
  assert.equal(formatBytes(1536), "1.5 KB");
  assert.equal(formatBytes(1_500_000), "1.4 MB");
});

test("chat files: upload (raw & multipart), attach, download headers, permissions, limits, orphan cleanup", async () => {
  // Small upload limit (0.05 MB = ~52 KB) so limit enforcement is fast to test
  const h = await startApp({ maxUploadMb: 0.05 });
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");

    // Two members: Sam is in the chat, Pat is NOT
    const samUser = (await owner.post("/api/users", { email: "sam@lumen.test", name: "Sam", password: "sam-password-1", role: "member" })).json.user;
    await owner.post("/api/users", { email: "pat@lumen.test", name: "Pat", password: "pat-password-1", role: "member" });
    const sam = new Client(h.url);
    await sam.post("/api/login", { email: "sam@lumen.test", password: "sam-password-1" });
    const pat = new Client(h.url);
    await pat.post("/api/login", { email: "pat@lumen.test", password: "pat-password-1" });

    const chat = (await owner.post("/api/chats", { name: "Files", users: [samUser.id], agents: [] })).json.chat;
    const otherChat = (await owner.post("/api/chats", { name: "Other", agents: [] })).json.chat;

    // Unauthenticated upload/download refused
    assert.equal((await uploadRaw(h.url, "", chat.id, "a.png", makePng())).status, 401);

    // Non-member (Pat) cannot upload to chat
    assert.equal((await uploadRaw(h.url, pat.cookie, chat.id, "a.png", makePng())).status, 403);

    // Upload a PNG via raw streaming body (even if client lies about content-type)
    const pngBytes = makePng(100, 60);
    const upPng = await uploadRaw(h.url, owner.cookie, chat.id, "../../photo.png", pngBytes, "text/html");
    assert.equal(upPng.status, 200, JSON.stringify(upPng.json));
    const pngFile = upPng.json.file;
    assert.equal(pngFile.name, "photo.png");
    assert.equal(pngFile.mime, "image/png");
    assert.equal(pngFile.width, 100);
    assert.equal(pngFile.height, 60);
    assert.equal(pngFile.size, pngBytes.length);
    // Stored under dataDir/files/<id>, never user's filename
    assert.ok(existsSync(fileDiskPath(h.dir, pngFile.id)));
    assert.ok(!existsSync(join(h.dir, "files", "photo.png")));

    // Upload an SVG claiming image/svg+xml via multipart/form-data -> stored & served safely as attachment + octet-stream
    const form = new FormData();
    form.append("file", new Blob(["<svg><script>alert(1)</script></svg>"], { type: "image/svg+xml" }), "icon.svg");
    const upSvgRes = await fetch(`${h.url}/api/chats/${chat.id}/files`, { method: "POST", headers: { cookie: owner.cookie }, body: form });
    assert.equal(upSvgRes.status, 200);
    const svgFile = (await upSvgRes.json()).file;
    assert.equal(svgFile.name, "icon.svg");
    assert.equal(svgFile.mime, "application/octet-stream");

    // Upload a PDF
    const upPdf = await uploadRaw(h.url, owner.cookie, chat.id, "launch-brief.pdf", "%PDF-1.7\nhello pdf");
    assert.equal(upPdf.status, 200);
    const pdfFile = upPdf.json.file;
    assert.equal(pdfFile.mime, "application/pdf");

    // Oversized upload returns 413 and leaves no file on disk
    const beforeFiles = readdirSync(join(h.dir, "files")).length;
    const tooBig = await uploadRaw(h.url, owner.cookie, chat.id, "huge.bin", Buffer.alloc(60 * 1024, 1));
    assert.equal(tooBig.status, 413);
    assert.equal(readdirSync(join(h.dir, "files")).length, beforeFiles);

    // Download headers: PNG served inline with nosniff + private cache
    const dlPng = await fetch(`${h.url}/api/files/${pngFile.id}`, { headers: { cookie: sam.cookie } });
    assert.equal(dlPng.status, 200);
    assert.equal(dlPng.headers.get("content-type"), "image/png");
    assert.equal(dlPng.headers.get("x-content-type-options"), "nosniff");
    assert.match(dlPng.headers.get("cache-control") ?? "", /^private/);
    assert.match(dlPng.headers.get("content-disposition") ?? "", /^inline; filename="photo\.png"/);
    assert.deepEqual(Buffer.from(await dlPng.arrayBuffer()), pngBytes);

    // ?download=1 forces attachment even for PNG
    const dlPngAttach = await fetch(`${h.url}/api/files/${pngFile.id}?download=1`, { headers: { cookie: sam.cookie } });
    assert.equal(dlPngAttach.headers.get("content-type"), "application/octet-stream");
    assert.match(dlPngAttach.headers.get("content-disposition") ?? "", /^attachment;/);

    // SVG and PDF served as attachment + application/octet-stream
    for (const f of [svgFile, pdfFile]) {
      const dl = await fetch(`${h.url}/api/files/${f.id}`, { headers: { cookie: sam.cookie } });
      assert.equal(dl.status, 200);
      assert.equal(dl.headers.get("content-type"), "application/octet-stream");
      assert.equal(dl.headers.get("x-content-type-options"), "nosniff");
      assert.match(dl.headers.get("content-disposition") ?? "", /^attachment;/);
    }

    // Non-member Pat gets 403 on download
    const dlPat = await fetch(`${h.url}/api/files/${pngFile.id}`, { headers: { cookie: pat.cookie } });
    assert.equal(dlPat.status, 403);

    // Sam cannot attach Owner's uploaded file
    assert.equal((await sam.post(`/api/chats/${chat.id}/messages`, { body: "stealing", files: [pngFile.id] })).status, 400);

    // Owner cannot attach chat's file to otherChat
    assert.equal((await owner.post(`/api/chats/${otherChat.id}/messages`, { body: "wrong chat", files: [pngFile.id] })).status, 400);

    // Empty body with no files is refused
    assert.equal((await owner.post(`/api/chats/${chat.id}/messages`, { body: "" })).status, 400);

    // Owner attaches PNG + PDF with empty body -> succeeds!
    const msgRes = await owner.post(`/api/chats/${chat.id}/messages`, { body: "", files: [pngFile.id, pdfFile.id] });
    assert.equal(msgRes.status, 200, JSON.stringify(msgRes.json));
    const msg = msgRes.json.message;
    assert.equal(msg.body, "");
    assert.equal(msg.meta.files.length, 2);
    assert.equal(msg.meta.files[0].id, pngFile.id);
    assert.equal(msg.meta.files[0].width, 100);
    assert.equal(msg.meta.files[1].name, "launch-brief.pdf");

    // Cannot reuse an already-attached file
    assert.equal((await owner.post(`/api/chats/${chat.id}/messages`, { body: "reuse", files: [pngFile.id] })).status, 400);

    // Max 10 files per message enforced
    const elevenIds: string[] = [];
    for (let i = 0; i < 11; i++) {
      elevenIds.push((await uploadRaw(h.url, owner.cookie, chat.id, `f${i}.txt`, `hello ${i}`)).json.file.id);
    }
    assert.equal((await owner.post(`/api/chats/${chat.id}/messages`, { body: "too many", files: elevenIds })).status, 400);

    // Search matches by filename and returns files mark; Pat doesn't see it
    const srch = (await sam.get("/api/search?q=launch-brief")).json;
    assert.equal(srch.messages.length, 1);
    assert.equal(srch.messages[0].id, msg.id);
    assert.equal(srch.messages[0].files.length, 2);
    assert.equal((await pat.get("/api/search?q=launch-brief")).json.messages.length, 0);

    // Orphan cleanup removes unattached files older than 24h, keeps attached & fresh files
    const orphan = (await uploadRaw(h.url, owner.cookie, chat.id, "abandoned.txt", "bye")).json.file;
    h.app.db.prepare("UPDATE files SET created_at = ? WHERE id = ?").run(Date.now() - 25 * 3600_000, orphan.id);
    const removed = h.app.svc.cleanupOrphanFiles(h.dir);
    assert.equal(removed, 1);
    assert.equal(existsSync(fileDiskPath(h.dir, orphan.id)), false, "old unattached file removed from disk");
    assert.equal(existsSync(fileDiskPath(h.dir, pngFile.id)), true, "attached file kept");
    assert.equal(existsSync(fileDiskPath(h.dir, svgFile.id)), true, "fresh unattached file kept");

    // Chat deletion cleans up files on disk
    h.app.svc.deleteChat(chat.id, h.dir);
    assert.equal(existsSync(fileDiskPath(h.dir, pngFile.id)), false, "deleted chat file removed from disk");
    assert.equal(existsSync(fileDiskPath(h.dir, pdfFile.id)), false, "deleted chat file removed from disk");
    void pip;
  } finally {
    await h.close();
  }
});

test("agent delivery copies files link-safely to inbox and chat_attach sends files safely from agent home", async () => {
  const h = await startApp({ maxUploadMb: 0.05 });
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const dm = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;

    // Plant a symlink at pip's inbox pointing to a secret file outside home to prove link-safe copy
    const { home, work } = agentDirs(h.dir, pip.id);
    const outsideDir = mkdtempSync(join(tmpdir(), "cc-outside-"));
    const outsideFile = join(outsideDir, "secret.txt");
    writeFileSync(outsideFile, "TOP SECRET");
    symlinkSync(outsideDir, join(home, "inbox"));

    // Upload a file and send it to Pip
    const up = await uploadRaw(h.url, owner.cookie, dm.id, "metrics.csv", "day,signups\nmon,42\n");
    assert.equal(up.status, 200);
    const f = up.json.file;
    const sent = (await owner.post(`/api/chats/${dm.id}/messages`, { body: "Check this report", files: [f.id] })).json.message;
    const reply = await agentReply(owner, dm.id, pip.id, sent.ts);
    assert.match(reply.body, /pip got: Check this report/);

    // Verify file was copied safely into pip's real inbox dir, NOT through the symlink
    const expectedInbox = join(home, "inbox", dm.id, `${f.id}-metrics.csv`);
    assert.ok(existsSync(expectedInbox), "file copied into agent home/inbox");
    assert.equal(readFileSync(expectedInbox, "utf8"), "day,signups\nmon,42\n");
    assert.equal(readFileSync(outsideFile, "utf8"), "TOP SECRET");
    assert.equal(existsSync(join(outsideDir, dm.id)), false, "nothing written through symlink");

    // Agent uses chat_attach to send a PNG chart from its home/work folder
    const chartPng = makePng(200, 120);
    writeFileSync(join(work, "chart.png"), chartPng);
    const m2 = (await owner.post(`/api/chats/${dm.id}/messages`, { body: '!tool chat_attach {"path":"work/chart.png","caption":"Weekly signups chart"}\n!silent' })).json.message;
    const attachedMsg = await waitFor(async () => {
      const msgs = (await owner.get(`/api/chats/${dm.id}/messages`)).json.messages as any[];
      return msgs.find((x) => x.ts > m2.ts && x.authorType === "agent" && x.meta?.files?.length);
    }, "agent chat_attach message");
    assert.equal(attachedMsg.body, "Weekly signups chart");
    assert.equal(attachedMsg.meta.files[0].name, "chart.png");
    assert.equal(attachedMsg.meta.files[0].mime, "image/png");
    assert.equal(attachedMsg.meta.files[0].width, 200);
    assert.equal(attachedMsg.meta.files[0].height, 120);
    // Download the agent-attached image
    const dl = await fetch(`${h.url}/api/files/${attachedMsg.meta.files[0].id}`, { headers: { cookie: owner.cookie } });
    assert.equal(dl.status, 200);
    assert.equal(dl.headers.get("content-type"), "image/png");
    assert.deepEqual(Buffer.from(await dl.arrayBuffer()), chartPng);

    // Tool log recorded chat_attach
    const calls = (await owner.get(`/api/toollog?agent=${pip.id}`)).json.calls;
    assert.ok(calls.some((c: any) => c.tool === "chat_attach" && c.status === "ok"));

    // Security checks on chat_attach: .. traversal, absolute path outside home, symlink escape, directory, oversized file
    symlinkSync(outsideFile, join(work, "escape.txt"));
    writeFileSync(join(work, "too-big.bin"), Buffer.alloc(60 * 1024, 7));
    mkdirSync(join(work, "subdir"), { recursive: true });
    for (const badPath of ["../session.log.jsonl", outsideFile, "work/escape.txt", "work/subdir", "work/too-big.bin"]) {
      const mx = (await owner.post(`/api/chats/${dm.id}/messages`, { body: `!tool chat_attach ${JSON.stringify({ path: badPath })}` })).json.message;
      const rx = await agentReply(owner, dm.id, pip.id, mx.ts);
      assert.match(rx.body, /chat_attach -> ERROR:/, `expected error for ${badPath}, got: ${rx.body}`);
    }

    rmSync(outsideDir, { recursive: true, force: true });
  } finally {
    await h.close();
  }
});

test("workspace export includes files table and files folder; erase removes files; Slack bridge sends [file: name]", async () => {
  const h = await startApp();
  const extractDir = mkdtempSync(join(tmpdir(), "cc-exp-files-"));
  let wss: WebSocketServer | undefined;
  let slack: Awaited<ReturnType<typeof fakeServer>> | undefined;
  try {
    wss = new WebSocketServer({ port: 0 });
    await new Promise<void>((r) => wss!.once("listening", r));
    const wsPort = (wss.address() as AddressInfo).port;
    slack = await fakeServer((req) => {
      if (req.url === "/auth.test") return { body: { ok: true, user_id: "UBOT" } };
      if (req.url === "/apps.connections.open") return { body: { ok: true, url: `ws://127.0.0.1:${wsPort}` } };
      if (req.url === "/chat.postMessage") return { body: { ok: true } };
      return { body: { ok: true } };
    });
    const owner = await setupOwner(h);
    const chat = (await owner.post("/api/chats", { name: "Bridge Files", agents: [] })).json.chat;
    const br = await owner.post("/api/bridges", { chatId: chat.id, channel: "C123", botToken: "xoxb-1", appToken: "xapp-1", apiBase: slack.url });
    assert.equal(br.json.started, true);

    const up = await uploadRaw(h.url, owner.cookie, chat.id, "budget.pdf", "%PDF-1.7\n123");
    assert.equal(up.status, 200);
    const file = up.json.file;
    await owner.post(`/api/chats/${chat.id}/messages`, { body: "See attached", files: [file.id] });

    // Slack bridge mirrored [file: budget.pdf]
    const posted = await waitFor(
      () => slack!.calls.find((c) => c.url === "/chat.postMessage" && String(c.body?.text ?? "").includes("[file: budget.pdf]")),
      "slack attachment line",
    );
    assert.equal(posted.body.text, "See attached\n[file: budget.pdf]");

    // Export includes files table and files/<id>
    const expRes = await fetch(h.url + "/api/workspace/export", { headers: { cookie: owner.cookie } });
    assert.equal(expRes.status, 200);
    const tarFile = join(extractDir, "exp.tar.gz");
    writeFileSync(tarFile, Buffer.from(await expRes.arrayBuffer()));
    execFileSync("tar", ["-xzf", tarFile, "-C", extractDir]);
    const root = join(extractDir, "circlechat-export");
    const ws = JSON.parse(readFileSync(join(root, "workspace.json"), "utf8"));
    assert.equal(ws.tables.files.length, 1);
    assert.equal(ws.tables.files[0].id, file.id);
    assert.equal(readFileSync(join(root, "files", file.id), "utf8"), "%PDF-1.7\n123");

    // Workspace delete wipes files/ from disk
    const del = await owner.post("/api/workspace/delete", { confirm: "Lumen", password: "correct horse battery" });
    assert.equal(del.status, 200);
    assert.equal(existsSync(fileDiskPath(h.dir, file.id)), false, "workspace delete removes files from disk");
  } finally {
    for (const b of h.app.bridges.values()) b.stop();
    wss?.close();
    await slack?.close();
    rmSync(extractDir, { recursive: true, force: true });
    await h.close();
  }
});

test("markdown images allow only relative workspace /api/files/<id> URLs", () => {
  assert.equal(isLocalFileImageSrc("/api/files/f_abc123_XYZ-9"), true);
  for (const bad of [
    undefined,
    "",
    "https://evil.example/a.png",
    "http://localhost:3100/api/files/f_abc123",
    "//evil.example/api/files/f_abc123",
    "/api/files/f_abc123?download=1",
    "/api/files/f_abc123#frag",
    "/api/files/../secret",
    "/api/files/not_a_file_id",
    "data:image/png;base64,AAAA",
    "/avatars/set/classic-sky.png",
  ]) {
    assert.equal(isLocalFileImageSrc(bad), false, `should reject: ${bad}`);
  }
  const md = "See ![Chart](/api/files/f_chart1) and `![Ignored](/api/files/f_code)` and ![Remote](https://evil.test/x.png)";
  assert.deepEqual(extractLocalMdImages(md), [{ src: "/api/files/f_chart1", name: "Chart", downloadUrl: "/api/files/f_chart1?download=1" }]);
});

test("agent custom picture: upload (builder+), ETag/304, sniffed types, 2 MB cap, remove, migration, export/erase", async () => {
  const h = await startApp();
  const extractDir = mkdtempSync(join(tmpdir(), "cc-exp-av-"));
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    assert.equal(pip.avatarUrl, null);

    // Member cannot upload or delete, but CAN fetch once uploaded
    await owner.post("/api/users", { email: "mem@lumen.test", name: "Mem", password: "member-password-1", role: "member" });
    const mem = new Client(h.url);
    await mem.post("/api/login", { email: "mem@lumen.test", password: "member-password-1" });

    // No picture yet -> 404
    assert.equal((await fetch(`${h.url}/api/agents/${pip.id}/avatar`, { headers: { cookie: mem.cookie } })).status, 404);
    // Unauthenticated -> 401
    assert.equal((await fetch(`${h.url}/api/agents/${pip.id}/avatar`)).status, 401);

    // Member upload refused (403)
    const memPut = await fetch(`${h.url}/api/agents/${pip.id}/avatar`, {
      method: "PUT",
      headers: { cookie: mem.cookie, "content-type": "image/png" },
      body: new Uint8Array(makePng(64, 64)),
    });
    assert.equal(memPut.status, 403);

    // Bad types refused (GIF, SVG, HTML, empty) even with image/png header
    for (const [label, bytes] of [
      ["gif", makeGif(32, 32)],
      ["svg", Buffer.from("<svg xmlns='http://www.w3.org/2000/svg'></svg>")],
      ["html", Buffer.from("<html>hi</html>")],
      ["empty", Buffer.alloc(0)],
    ] as const) {
      const r = await fetch(`${h.url}/api/agents/${pip.id}/avatar`, {
        method: "PUT",
        headers: { cookie: owner.cookie, "content-type": "image/png" },
        body: new Uint8Array(bytes),
      });
      assert.equal(r.status, 400, `expected 400 for ${label}, got ${r.status}`);
    }

    // Over 2 MB refused (413)
    const huge = Buffer.alloc(2 * 1024 * 1024 + 1024, 0);
    makePng(10, 10).copy(huge, 0);
    const over = await fetch(`${h.url}/api/agents/${pip.id}/avatar`, {
      method: "PUT",
      headers: { cookie: owner.cookie, "content-type": "image/png" },
      body: new Uint8Array(huge),
    });
    assert.equal(over.status, 413);

    // Upload PNG -> agent JSON gains versioned avatarUrl
    const png = makePng(256, 256);
    const put1 = await fetch(`${h.url}/api/agents/${pip.id}/avatar`, {
      method: "PUT",
      headers: { cookie: owner.cookie, "content-type": "application/octet-stream" },
      body: new Uint8Array(png),
    });
    assert.equal(put1.status, 200);
    const a1 = (await put1.json()).agent;
    assert.match(a1.avatarUrl, new RegExp(`^/api/agents/${pip.id}/avatar\\?v=`));
    assert.equal((await mem.get("/api/agents")).json.agents.find((x: any) => x.id === pip.id).avatarUrl, a1.avatarUrl);

    // Member can GET avatar with ETag and long private cache; If-None-Match -> 304
    const get1 = await fetch(`${h.url}${a1.avatarUrl}`, { headers: { cookie: mem.cookie } });
    assert.equal(get1.status, 200);
    assert.equal(get1.headers.get("content-type"), "image/png");
    assert.equal(get1.headers.get("x-content-type-options"), "nosniff");
    assert.match(get1.headers.get("cache-control") ?? "", /private.*max-age=31536000/);
    const etag = get1.headers.get("etag") ?? "";
    assert.ok(etag.startsWith('"') && etag.endsWith('"'), "ETag present");
    assert.deepEqual(Buffer.from(await get1.arrayBuffer()), png);

    const get304 = await fetch(`${h.url}${a1.avatarUrl}`, { headers: { cookie: mem.cookie, "if-none-match": etag } });
    assert.equal(get304.status, 304);

    // Re-upload WebP -> version changes, new MIME sniffed
    const webp = makeWebp(128, 128);
    const put2 = await fetch(`${h.url}/api/agents/${pip.id}/avatar`, {
      method: "PUT",
      headers: { cookie: owner.cookie, "content-type": "image/png" },
      body: new Uint8Array(webp),
    });
    assert.equal(put2.status, 200);
    const a2 = (await put2.json()).agent;
    assert.notEqual(a2.avatarUrl, a1.avatarUrl, "version query updated on new upload");
    const get2 = await fetch(`${h.url}${a2.avatarUrl}`, { headers: { cookie: mem.cookie } });
    assert.equal(get2.headers.get("content-type"), "image/webp");

    // Export includes avatars/ folder
    const expRes = await fetch(h.url + "/api/workspace/export", { headers: { cookie: owner.cookie } });
    const tarFile = join(extractDir, "exp.tar.gz");
    writeFileSync(tarFile, Buffer.from(await expRes.arrayBuffer()));
    execFileSync("tar", ["-xzf", tarFile, "-C", extractDir]);
    assert.equal(existsSync(join(extractDir, "circlechat-export", "avatars", pip.id)), true);

    // Member cannot delete (403); builder/owner can delete -> avatarUrl null + 404
    assert.equal((await mem.del(`/api/agents/${pip.id}/avatar`)).status, 403);
    const delRes = await owner.del(`/api/agents/${pip.id}/avatar`);
    assert.equal(delRes.status, 200);
    assert.equal(delRes.json.agent.avatarUrl, null);
    assert.equal((await fetch(`${h.url}/api/agents/${pip.id}/avatar`, { headers: { cookie: mem.cookie } })).status, 404);
    assert.equal(existsSync(join(h.dir, "avatars", pip.id)), false);

    // Existing database migration: openDb adds agents.avatar and deliveries.source_message_id automatically
    const { DatabaseSync } = await import("node:sqlite");
    const { openDb } = await import("../server/src/db.ts");
    const oldDbPath = join(extractDir, "old.db");
    const raw = new DatabaseSync(oldDbPath);
    raw.exec(`
      CREATE TABLE agents (id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, engine TEXT NOT NULL, created_at INTEGER NOT NULL);
      CREATE TABLE deliveries (id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, chat_id TEXT NOT NULL, from_type TEXT NOT NULL, from_id TEXT NOT NULL, text TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'queued', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL);
      CREATE TABLE chat_reads (chat_id TEXT NOT NULL, user_id TEXT NOT NULL, ts INTEGER NOT NULL, PRIMARY KEY (chat_id, user_id));
    `);
    raw.close();
    const migrated = openDb(oldDbPath);
    const agentCols = (migrated.prepare("PRAGMA table_info(agents)").all() as any[]).map((c) => c.name);
    const delivCols = (migrated.prepare("PRAGMA table_info(deliveries)").all() as any[]).map((c) => c.name);
    assert.ok(agentCols.includes("avatar"), "agents.avatar migrated");
    assert.ok(delivCols.includes("source_message_id"), "deliveries.source_message_id migrated");
    migrated.close();
  } finally {
    rmSync(extractDir, { recursive: true, force: true });
    await h.close();
  }
});
