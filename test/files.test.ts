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
import { cleanFileName, contentDisposition, fileDiskPath, formatBytes, formulasWithoutResult, sniffFile } from "../server/src/files.ts";
import { writeZip } from "../server/src/zip.ts";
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

    // Sent on from the inbox, the file has its own name again
    const on = (await owner.post(`/api/chats/${dm.id}/messages`, { body: `!tool chat_attach {"path":"inbox/${dm.id}/${f.id}-metrics.csv"}\n!silent` })).json.message;
    const back = await waitFor(async () => {
      const ms = (await owner.get(`/api/chats/${dm.id}/messages`)).json.messages;
      return ms.find((m: any) => m.ts > on.ts && m.authorType === "agent" && m.meta?.files?.length);
    }, "the file from the inbox");
    assert.equal(back.meta.files[0].name, "metrics.csv");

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

    // Agent uses chat_attach with ~/work/... path and mid-turn interim meta (so agentReply waits for final reply)
    writeFileSync(join(work, "scores.csv"), "name,score\nAlice,10\n");
    const mTilde = (await owner.post(`/api/chats/${dm.id}/messages`, { body: '!tool chat_attach {"path":"~/work/scores.csv","caption":"Scores CSV"}' })).json.message;
    const tildeReply = await agentReply(owner, dm.id, pip.id, mTilde.ts);
    assert.match(tildeReply.body, /chat_attach -> Attached scores\.csv/);
    const tildeAttachMsg = (await owner.get(`/api/chats/${dm.id}/messages`)).json.messages.find(
      (x: any) => x.ts > mTilde.ts && x.authorType === "agent" && x.meta?.files?.[0]?.name === "scores.csv",
    );
    assert.ok(tildeAttachMsg, "chat_attach with ~/ path succeeded");
    assert.equal(tildeAttachMsg.meta.interim, true, "chat_attach message marked interim so turn waiters wait for final reply");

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

test("Files library (GET /api/files): membership isolation, admin parity, filters, search, paging, deleted messages", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip", { style: "twin", colour: "mint" });

    // Create two regular members: Sam and Pat
    const samUser = (await owner.post("/api/users", { email: "sam@lumen.test", name: "Sam", password: "sam-password-1", role: "member" })).json.user;
    const patUser = (await owner.post("/api/users", { email: "pat@lumen.test", name: "Pat", password: "pat-password-1", role: "member" })).json.user;
    const sam = new Client(h.url);
    await sam.post("/api/login", { email: "sam@lumen.test", password: "sam-password-1" });
    const pat = new Client(h.url);
    await pat.post("/api/login", { email: "pat@lumen.test", password: "pat-password-1" });

    // Chat A: owner and Sam (add Pip after user uploads so Pip only runs the chat_attach turn). Chat B: Pat only (owner is NOT a member!).
    const chatA = (await owner.post("/api/chats", { name: "Launch", users: [samUser.id], agents: [] })).json.chat;
    const chatB = (await pat.post("/api/chats", { name: "Pat Private", agents: [] })).json.chat;

    // Unauthenticated request refused
    assert.equal((await new Client(h.url).get("/api/files")).status, 401);

    // Upload files into Chat A: 2 images (same message -> tests time+id cursor), 1 PDF, 1 CSV, 1 MD, 1 ZIP, plus 1 unattached orphan
    const fImg1 = (await uploadRaw(h.url, owner.cookie, chatA.id, "hero-banner.png", makePng(320, 200))).json.file;
    const fImg2 = (await uploadRaw(h.url, owner.cookie, chatA.id, "pricing-card.jpg", makeJpeg(320, 200))).json.file;
    const mImgs = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: "Visuals", files: [fImg1.id, fImg2.id] })).json.message;

    const fPdf = (await uploadRaw(h.url, sam.cookie, chatA.id, "launch-brief.pdf", "%PDF-1.7\nhello")).json.file;
    const mPdf = (await sam.post(`/api/chats/${chatA.id}/messages`, { body: "Brief", files: [fPdf.id] })).json.message;

    const fCsv = (await uploadRaw(h.url, owner.cookie, chatA.id, "beta-metrics.csv", "day,signups\nMon,42\n")).json.file;
    await owner.post(`/api/chats/${chatA.id}/messages`, { body: "Metrics", files: [fCsv.id] });

    const fMd = (await uploadRaw(h.url, owner.cookie, chatA.id, "release-notes.md", "# Release 2.0\n")).json.file;
    await owner.post(`/api/chats/${chatA.id}/messages`, { body: "Notes", files: [fMd.id] });

    const fZip = (await uploadRaw(h.url, owner.cookie, chatA.id, "press-kit.zip", Buffer.from([0x50, 0x4b, 0x03, 0x04]))).json.file;
    await owner.post(`/api/chats/${chatA.id}/messages`, { body: "Archive", files: [fZip.id] });

    // Unattached file should NOT appear in library
    const fOrphan = (await uploadRaw(h.url, owner.cookie, chatA.id, "draft-orphan.png", makePng(10, 10))).json.file;

    // Agent attaches a file in Chat A via chat_attach
    await owner.post(`/api/chats/${chatA.id}/members`, { type: "agent", id: pip.id });
    const { work } = agentDirs(h.dir, pip.id);
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "agent-chart.png"), makePng(120, 90));
    const ask = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: '!tool chat_attach {"path":"agent-chart.png","caption":"Latest chart"}' })).json.message;
    const attachReply = await waitFor(async () => {
      const msgs = (await owner.get(`/api/chats/${chatA.id}/messages`)).json.messages as any[];
      return msgs.find((m) => m.authorType === "agent" && m.authorId === pip.id && m.ts > ask.ts && /Attached agent-chart\.png/.test(m.body));
    }, "pip chat_attach reply");
    assert.ok(attachReply);

    // Upload a secret file into Chat B (Pat's private chat)
    const fSecret = (await uploadRaw(h.url, pat.cookie, chatB.id, "pat-secret.pdf", "%PDF-1.7\nsecret")).json.file;
    await pat.post(`/api/chats/${chatB.id}/messages`, { body: "Private doc", files: [fSecret.id] });

    // Membership isolation:
    // 1. Sam sees all 7 attached files in Chat A, never orphan, never Pat's file
    const samAll = await sam.get("/api/files");
    assert.equal(samAll.status, 200);
    assert.equal(samAll.json.files.length, 7);
    assert.ok(!samAll.json.files.some((f: any) => f.id === fOrphan.id), "unattached file hidden");
    assert.ok(!samAll.json.files.some((f: any) => f.id === fSecret.id), "other chat file hidden from member");
    assert.equal((await sam.get(`/api/files?chat=${chatB.id}`)).status, 403);

    // 2. Pat sees ONLY Pat's file in Chat B, never Chat A's files
    const patAll = await pat.get("/api/files");
    assert.equal(patAll.status, 200);
    assert.deepEqual(
      patAll.json.files.map((f: any) => f.name),
      ["pat-secret.pdf"],
    );
    assert.equal((await pat.get(`/api/files?chat=${chatA.id}`)).status, 403);

    // 3. Owner (admin) is NOT in Chat B -> admins get NO extra access here!
    const ownerAll = await owner.get("/api/files");
    assert.equal(ownerAll.status, 200);
    assert.equal(ownerAll.json.files.length, 7);
    assert.ok(!ownerAll.json.files.some((f: any) => f.id === fSecret.id), "admins get no extra access to chats they are not in");
    assert.equal((await owner.get(`/api/files?chat=${chatB.id}`)).status, 403);

    // Check returned shape on an agent file and a user file
    const agentFile = ownerAll.json.files.find((f: any) => f.name === "agent-chart.png");
    assert.ok(agentFile);
    assert.equal(agentFile.kind, "image");
    assert.equal(agentFile.mime, "image/png");
    assert.equal(agentFile.chatId, chatA.id);
    assert.equal(agentFile.chatName, "Launch");
    assert.ok(agentFile.messageId);
    assert.equal(typeof agentFile.ts, "number");
    assert.equal(agentFile.sender.type, "agent");
    assert.equal(agentFile.sender.id, pip.id);
    assert.equal(agentFile.sender.name, "Pip");
    assert.equal(agentFile.sender.style, "twin");
    assert.equal(agentFile.sender.colour, "mint");

    const userFile = ownerAll.json.files.find((f: any) => f.id === fPdf.id);
    assert.equal(userFile.sender.type, "user");
    assert.equal(userFile.sender.id, samUser.id);
    assert.equal(userFile.sender.name, "Sam");
    assert.equal(userFile.messageId, mPdf.id);

    // Filters: kind=image, kind=document, kind=other
    const imgs = (await owner.get("/api/files?kind=image")).json.files;
    assert.deepEqual(imgs.map((f: any) => f.name).sort(), ["agent-chart.png", "hero-banner.png", "pricing-card.jpg"]);
    const docs = (await owner.get("/api/files?kind=document")).json.files;
    assert.deepEqual(docs.map((f: any) => f.name).sort(), ["beta-metrics.csv", "launch-brief.pdf", "release-notes.md"]);
    const others = (await owner.get("/api/files?kind=other")).json.files;
    assert.deepEqual(others.map((f: any) => f.name), ["press-kit.zip"]);

    // Filter: from=agent vs from=user
    const fromAgent = (await owner.get("/api/files?from=agent")).json.files;
    assert.deepEqual(fromAgent.map((f: any) => f.name), ["agent-chart.png"]);
    const fromUser = (await owner.get("/api/files?from=user")).json.files;
    assert.equal(fromUser.length, 6);

    // Filter: chat=<id>
    const dmChat = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const fDm = (await uploadRaw(h.url, owner.cookie, dmChat.id, "dm-only.txt", "hello")).json.file;
    const dmMsg = (await owner.post(`/api/chats/${dmChat.id}/messages`, { body: "DM file", files: [fDm.id] })).json.message;
    await agentReply(owner, dmChat.id, pip.id, dmMsg.ts);
    const onlyDm = (await owner.get(`/api/files?chat=${dmChat.id}`)).json.files;
    assert.deepEqual(onlyDm.map((f: any) => f.name), ["dm-only.txt"]);
    assert.equal(onlyDm[0].chatName, "Pip");

    // Search: multi-word case-insensitive
    const searchRes = (await owner.get("/api/files?q=BRIEF%20launch")).json.files;
    assert.deepEqual(searchRes.map((f: any) => f.name), ["launch-brief.pdf"]);
    assert.equal((await owner.get("/api/files?q=nonexistent-xyz")).json.files.length, 0);

    // Paging with limit=2 across all 8 files (including 2 files in the same message mImgs!)
    const seen: string[] = [];
    let cursor: string | null = null;
    for (let i = 0; i < 10; i++) {
      const qs: string = cursor ? `/api/files?limit=2&before=${encodeURIComponent(cursor)}` : "/api/files?limit=2";
      const page = await owner.get(qs);
      assert.equal(page.status, 200);
      assert.ok(page.json.files.length <= 2);
      for (const f of page.json.files) seen.push(f.id);
      cursor = page.json.nextCursor;
      if (!cursor) break;
    }
    assert.equal(seen.length, 8, "all 8 files paged with no drops");
    assert.equal(new Set(seen).size, 8, "no duplicate files across pages");
    assert.ok(seen.includes(fImg1.id) && seen.includes(fImg2.id), "both same-timestamp files included");

    // Deleted message: deleting mImgs hides fImg1 and fImg2 from the library
    h.app.db.prepare("DELETE FROM messages WHERE id = ?").run(mImgs.id);
    const afterDel = (await owner.get(`/api/files?chat=${chatA.id}`)).json.files;
    assert.equal(afterDel.length, 5);
    assert.ok(!afterDel.some((f: any) => f.id === fImg1.id || f.id === fImg2.id), "deleted message files excluded");

    // Bad input validation
    assert.equal((await owner.get("/api/files?kind=video")).status, 400);
    assert.equal((await owner.get("/api/files?from=robot")).status, 400);
    assert.equal((await owner.get("/api/files?before=notacursor")).status, 400);
    assert.equal((await owner.get("/api/files?before=12345:badid")).status, 400);
    assert.equal((await owner.get("/api/files?limit=0")).status, 400);
    assert.equal((await owner.get("/api/files?limit=abc")).status, 400);
    assert.equal((await owner.get("/api/files?chat=c_does_not_exist")).status, 404);
    // Limit above 60 is capped safely
    assert.equal((await owner.get("/api/files?limit=999")).status, 200);
    void patUser;
  } finally {
    await h.close();
  }
});

test("Files library (GET /api/files): type buckets, sender, since, server sorting, sort paging, facets and isolation", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip", { style: "twin", colour: "mint" });
    const samUser = (await owner.post("/api/users", { email: "sam2@lumen.test", name: "Sam", password: "sam-password-2", role: "member" })).json.user;
    const patUser = (await owner.post("/api/users", { email: "pat2@lumen.test", name: "Pat", password: "pat-password-2", role: "member" })).json.user;
    const sam = new Client(h.url);
    await sam.post("/api/login", { email: "sam2@lumen.test", password: "sam-password-2" });
    const pat = new Client(h.url);
    await pat.post("/api/login", { email: "pat2@lumen.test", password: "pat-password-2" });

    const chatA = (await owner.post("/api/chats", { name: "Alpha", users: [samUser.id], agents: [] })).json.chat;
    const chatB = (await pat.post("/api/chats", { name: "Pat Secret Room", agents: [] })).json.chat;

    // Upload one file per type bucket in Chat A with distinct sizes & names (plus a size tie and a case-insensitive name tie)
    const fImg = (await uploadRaw(h.url, owner.cookie, chatA.id, "zebra-photo.png", makePng(40, 40))).json.file;
    const mImg = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: "img", files: [fImg.id] })).json.message;

    const fPdf = (await uploadRaw(h.url, sam.cookie, chatA.id, "Alpha-Brief.pdf", "%PDF-1.7\n" + "a".repeat(500))).json.file;
    const mPdf = (await sam.post(`/api/chats/${chatA.id}/messages`, { body: "pdf", files: [fPdf.id] })).json.message;

    const fCsv = (await uploadRaw(h.url, owner.cookie, chatA.id, "metrics.csv", "a,b\n1,2\n" + "x".repeat(200))).json.file;
    const mCsv = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: "csv", files: [fCsv.id] })).json.message;

    const fDoc = (await uploadRaw(h.url, sam.cookie, chatA.id, "alpha-notes.md", "# Notes\n" + "n".repeat(200))).json.file;
    const mDoc = (await sam.post(`/api/chats/${chatA.id}/messages`, { body: "doc", files: [fDoc.id] })).json.message;

    const fZip = (await uploadRaw(h.url, owner.cookie, chatA.id, "bundle.zip", Buffer.concat([Buffer.from([0x50, 0x4b, 0x03, 0x04]), Buffer.alloc(1200, 0x41)]))).json.file;
    const mZip = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: "zip", files: [fZip.id] })).json.message;

    const fOther = (await uploadRaw(h.url, owner.cookie, chatA.id, "firmware.bin", Buffer.alloc(40, 0x01))).json.file;
    const mOther = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: "bin", files: [fOther.id] })).json.message;

    // Give fDoc and fCsv identical sizes (208 bytes) to exercise size-tie keyset paging
    const nowMs = Date.now();
    const todayTs = nowMs - 60_000;
    const fiveDaysAgo = nowMs - 5 * 86400_000;
    const twentyDaysAgo = nowMs - 20 * 86400_000;
    const oldYearTs = new Date(new Date().getFullYear() - 1, 5, 15).getTime();

    h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(todayTs, mImg.id);
    h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(todayTs - 10_000, mPdf.id);
    h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(fiveDaysAgo, mCsv.id);
    h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(twentyDaysAgo, mDoc.id);
    h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(oldYearTs, mZip.id);
    h.app.db.prepare("UPDATE messages SET ts = ? WHERE id = ?").run(oldYearTs - 5000, mOther.id);
    h.app.db.prepare("UPDATE files SET size = 208 WHERE id IN (?, ?)").run(fCsv.id, fDoc.id);

    // Agent file in Chat A
    await owner.post(`/api/chats/${chatA.id}/members`, { type: "agent", id: pip.id });
    const { work } = agentDirs(h.dir, pip.id);
    mkdirSync(work, { recursive: true });
    writeFileSync(join(work, "pip-report.txt"), "Agent summary line 1\nAgent summary line 2\n");
    const ask = (await owner.post(`/api/chats/${chatA.id}/messages`, { body: '!tool chat_attach {"path":"pip-report.txt","caption":"Summary"}' })).json.message;
    await waitFor(async () => {
      const msgs = (await owner.get(`/api/chats/${chatA.id}/messages`)).json.messages as any[];
      return msgs.find((m) => m.authorType === "agent" && m.authorId === pip.id && m.ts > ask.ts && /Attached pip-report\.txt/.test(m.body));
    }, "pip attach report");

    // Pat's private chat has files across all types (must NEVER leak via any filter/sort/facets)
    const fPatPdf = (await uploadRaw(h.url, pat.cookie, chatB.id, "aaa-secret.pdf", "%PDF-1.7\n" + "z".repeat(9999))).json.file;
    await pat.post(`/api/chats/${chatB.id}/messages`, { body: "pat secret", files: [fPatPdf.id] });

    // 1. Type buckets
    const byType = async (t: string) => (await owner.get(`/api/files?type=${t}`)).json.files.map((f: any) => f.name).sort();
    assert.deepEqual(await byType("image"), ["zebra-photo.png"]);
    assert.deepEqual(await byType("pdf"), ["Alpha-Brief.pdf"]);
    assert.deepEqual(await byType("spreadsheet"), ["metrics.csv"]);
    assert.deepEqual(await byType("document"), ["alpha-notes.md", "pip-report.txt"]);
    assert.deepEqual(await byType("archive"), ["bundle.zip"]);
    assert.deepEqual(await byType("other"), ["firmware.bin"]);

    // Each file includes fileType
    const allOwner = (await owner.get("/api/files")).json;
    assert.equal(allOwner.files.length, 7);
    assert.equal(allOwner.files.find((f: any) => f.id === fCsv.id).fileType, "spreadsheet");
    assert.equal(allOwner.files.find((f: any) => f.id === fPdf.id).fileType, "pdf");
    assert.equal(allOwner.files.find((f: any) => f.id === fZip.id).fileType, "archive");

    // 2. Facets (chats & senders) obey membership strictly — Pat and Pat Secret Room never leak to owner or Sam
    assert.deepEqual(
      allOwner.chats.map((ch: any) => ch.id),
      [chatA.id],
    );
    assert.ok(!allOwner.chats.some((ch: any) => ch.name === "Pat Secret Room"), "private chat hidden from facets");
    assert.ok(!allOwner.senders.some((s: any) => s.id === patUser.id), "private chat sender hidden from facets");
    assert.ok(allOwner.senders.some((s: any) => s.type === "user" && s.id === samUser.id), "Sam in senders facet");
    assert.ok(allOwner.senders.some((s: any) => s.type === "agent" && s.id === pip.id), "Pip in senders facet");

    // 3. Sender filter (user and agent) — filtering by Pat's id returns empty for owner, never leaks Chat B
    const onlySam = (await owner.get(`/api/files?sender=user:${samUser.id}`)).json.files;
    assert.deepEqual(onlySam.map((f: any) => f.name).sort(), ["Alpha-Brief.pdf", "alpha-notes.md"]);
    const onlyPip = (await owner.get(`/api/files?sender=agent:${pip.id}`)).json.files;
    assert.deepEqual(onlyPip.map((f: any) => f.name), ["pip-report.txt"]);
    const tryPat = (await owner.get(`/api/files?sender=user:${patUser.id}`)).json.files;
    assert.equal(tryPat.length, 0, "sender filter never leaks files from chats you are not in");

    // 4. Modified (since) filter: numeric epoch and presets (7d, 30d, year, today)
    const last7 = (await owner.get("/api/files?since=7d")).json.files;
    assert.ok(last7.some((f: any) => f.id === fImg.id) && last7.some((f: any) => f.id === fCsv.id));
    assert.ok(!last7.some((f: any) => f.id === fDoc.id), "20d old excluded from 7d");
    assert.ok(!last7.some((f: any) => f.id === fZip.id), "last year excluded from 7d");
    const last30 = (await owner.get("/api/files?since=30d")).json.files;
    assert.ok(last30.some((f: any) => f.id === fDoc.id), "20d old included in 30d");
    assert.ok(!last30.some((f: any) => f.id === fZip.id), "last year excluded from 30d");
    const sinceEpoch = (await owner.get(`/api/files?since=${todayTs - 20_000}`)).json.files;
    assert.ok(sinceEpoch.some((f: any) => f.id === fImg.id) && sinceEpoch.some((f: any) => f.id === fPdf.id));
    assert.ok(!sinceEpoch.some((f: any) => f.id === fCsv.id));
    const thisYear = (await owner.get("/api/files?since=year")).json.files;
    assert.ok(!thisYear.some((f: any) => f.id === fZip.id), "previous year excluded");
    assert.ok(!thisYear.some((f: any) => f.id === fPatPdf.id), "since never leaks another chat");

    // 5. Server-side sorting + full keyset paging across every sort & direction (never leaks Chat B)
    const pageAll = async (sort: string, dir: string) => {
      const out: any[] = [];
      let cursor: string | null = null;
      for (let i = 0; i < 10; i++) {
        const qs: string = `/api/files?sort=${sort}&dir=${dir}&limit=2${cursor ? `&before=${encodeURIComponent(cursor)}` : ""}`;
        const res = await owner.get(qs);
        assert.equal(res.status, 200);
        assert.ok(res.json.files.length <= 2);
        for (const f of res.json.files) out.push(f);
        cursor = res.json.nextCursor;
        if (!cursor) break;
      }
      assert.equal(out.length, 7, `all 7 files paged for ${sort}:${dir}`);
      assert.equal(new Set(out.map((f) => f.id)).size, 7, `no duplicates for ${sort}:${dir}`);
      assert.ok(!out.some((f) => f.id === fPatPdf.id), `no leak for ${sort}:${dir}`);
      return out;
    };

    const byNameAsc = await pageAll("name", "asc");
    assert.deepEqual(
      byNameAsc.map((f) => f.name),
      ["Alpha-Brief.pdf", "alpha-notes.md", "bundle.zip", "firmware.bin", "metrics.csv", "pip-report.txt", "zebra-photo.png"],
    );
    const byNameDesc = await pageAll("name", "desc");
    assert.deepEqual(
      byNameDesc.map((f) => f.name),
      [...byNameAsc.map((f) => f.name)].reverse(),
    );

    const bySizeDesc = await pageAll("size", "desc");
    for (let i = 1; i < bySizeDesc.length; i++) {
      assert.ok(bySizeDesc[i - 1].size >= bySizeDesc[i].size, "size desc monotonic");
    }
    const bySizeAsc = await pageAll("size", "asc");
    for (let i = 1; i < bySizeAsc.length; i++) {
      assert.ok(bySizeAsc[i - 1].size <= bySizeAsc[i].size, "size asc monotonic");
    }

    const byModAsc = await pageAll("modified", "asc");
    for (let i = 1; i < byModAsc.length; i++) {
      assert.ok(byModAsc[i - 1].ts <= byModAsc[i].ts, "modified asc monotonic");
    }
    const byModDesc = await pageAll("modified", "desc");
    for (let i = 1; i < byModDesc.length; i++) {
      assert.ok(byModDesc[i - 1].ts >= byModDesc[i].ts, "modified desc monotonic");
    }

    // 6. Bad input validation for all new params
    assert.equal((await owner.get("/api/files?type=executable")).status, 400);
    assert.equal((await owner.get("/api/files?sender=invalid")).status, 400);
    assert.equal((await owner.get("/api/files?sender=bot:123")).status, 400);
    assert.equal((await owner.get("/api/files?since=yesterday")).status, 400);
    assert.equal((await owner.get("/api/files?since=-100")).status, 400);
    assert.equal((await owner.get("/api/files?sort=random")).status, 400);
    assert.equal((await owner.get("/api/files?dir=sideways")).status, 400);
    assert.equal((await owner.get("/api/files?sort=size&before=notacursor")).status, 400);
    assert.equal((await owner.get("/api/files?sort=size&before=100:badid")).status, 400);
    assert.equal((await owner.get("/api/files?sort=name&before=notacursor")).status, 400);
    assert.equal((await owner.get("/api/files?sort=name&before=badid:abc")).status, 400);
    assert.equal((await owner.get("/api/files?sort=name&before=f_abc:!!!notb64!!!")).status, 400);
  } finally {
    await h.close();
  }
});

/** A small Excel file whose cells are given as sheet XML. */
const xlsx = (cells: string) =>
  writeZip([
    { path: "[Content_Types].xml", content: "<Types/>" },
    { path: "xl/worksheets/sheet1.xml", content: `<worksheet><sheetData><row r="1">${cells}</row></sheetData></worksheet>` },
  ]);
const NO_RESULT = '<c r="A1"><v>40</v></c><c r="B1"><v>9.2</v></c><c r="C1"><f>A1+B1</f><v></v></c><c r="D1" s="2"><f>SUM(A1:B1)</f><v/></c>';

test("Excel formulas without a saved result are found", () => {
  assert.equal(formulasWithoutResult(xlsx(NO_RESULT)), 2);
  assert.equal(formulasWithoutResult(xlsx('<c r="C1" s="1"/><c r="D1"><f>A1+B1</f></c>')), 1, "no value at all, after an empty cell");
  assert.equal(formulasWithoutResult(xlsx('<c r="C1"><f>A1+B1</f><v>0</v></c><c r="D1"><f>A1*2</f><v>0</v></c>')), 2, "xlsxwriter saves 0 everywhere");
  assert.equal(formulasWithoutResult(xlsx('<c r="C1"><f>A1+B1</f><v>49.2</v></c><c r="D1"><f>A1-40</f><v>0</v></c>')), 0, "one real 0 is fine");
  assert.equal(formulasWithoutResult(xlsx('<c r="C1" t="str"><f>IF(A1,"","x")</f><v></v></c>')), 0, "an empty text is a result");
  assert.equal(formulasWithoutResult(xlsx('<c r="A1"><v>40</v></c>')), 0);
  assert.equal(formulasWithoutResult(Buffer.from("not a zip")), 0);
});

test("an agent can't send an Excel file that shows 0 on a phone, unless it says so", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const dm = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const { work } = agentDirs(h.dir, pip.id);
    const attach = async (args: object) => {
      const m = (await owner.post(`/api/chats/${dm.id}/messages`, { body: `!tool chat_attach ${JSON.stringify(args)}` })).json.message;
      return (await agentReply(owner, dm.id, pip.id, m.ts)).body as string;
    };
    writeFileSync(join(work, "quote.xlsx"), xlsx(NO_RESULT));
    assert.match(await attach({ path: "work/quote.xlsx" }), /ERROR:.*Not sent yet: 2 formulas have no saved result/);
    assert.equal((await owner.get("/api/files")).json.files.length, 0, "nothing was posted");
    assert.deepEqual(readdirSync(join(h.dir, "files")), [], "and nothing is left on disk");
    assert.match(await attach({ path: "work/quote.xlsx", as_is: true }), /Attached quote\.xlsx/);
    writeFileSync(join(work, "quote.xlsx"), xlsx(NO_RESULT.replace("<v></v>", "<v>49.2</v>").replace("<v/>", "<v>49.2</v>")));
    assert.match(await attach({ path: "work/quote.xlsx" }), /Attached quote\.xlsx/);
  } finally {
    await h.close();
  }
});

test("a file reaches the other agents: earlier in the chat, from an agent, and with a hand-off", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    const pip = await mockAgent(owner, "pip");
    const wren = await mockAgent(owner, "wren");
    const group = (await owner.post("/api/chats", { name: "Garden", agents: [pip.id, wren.id] })).json.chat;
    const dm = (await owner.post("/api/chats", { dmAgent: pip.id })).json.chat;
    const ask = async (chat: string, agent: any, body: string) => {
      const m = (await owner.post(`/api/chats/${chat}/messages`, { body })).json.message;
      return (await agentReply(owner, chat, agent.id, m.ts)).body as string;
    };

    // the owner gives a sheet to pip, then asks wren about it
    const up = (await uploadRaw(h.url, owner.cookie, group.id, "Expenses.csv", "a,b\n1,2\n")).json.file;
    const first = (await owner.post(`/api/chats/${group.id}/messages`, { body: "@pip look", files: [up.id] })).json.message;
    await agentReply(owner, group.id, pip.id, first.ts);
    const got = await ask(group.id, wren, '@wren\n!tool chat_file {"name":"expenses.csv"}');
    assert.match(got, /Expenses\.csv .* is now at /);
    assert.equal(readFileSync(join(agentDirs(h.dir, wren.id).home, "inbox", group.id, `${up.id}-Expenses.csv`), "utf8"), "a,b\n1,2\n");

    // pip makes a file, wren opens it
    writeFileSync(join(agentDirs(h.dir, pip.id).work, "care.txt"), "Water it.");
    await ask(group.id, pip, '@pip\n!tool chat_attach {"path":"work/care.txt"}');
    assert.match(await ask(group.id, wren, "@wren\n!tool chat_file {}"), /care\.txt .*Expenses\.csv/s);
    assert.match(await ask(group.id, wren, '@wren\n!tool chat_file {"name":"care"}'), /care\.txt .* is now at /);

    // a file of a chat that wren is not in stays there
    const priv = (await uploadRaw(h.url, owner.cookie, dm.id, "contract.txt", "Clause 1")).json.file;
    const m = (await owner.post(`/api/chats/${dm.id}/messages`, { body: "keep this", files: [priv.id] })).json.message;
    await agentReply(owner, dm.id, pip.id, m.ts);
    assert.match(await ask(group.id, wren, '@wren\n!tool chat_file {"name":"contract.txt"}'), /ERROR:.*No file called/);
    assert.match(await ask(group.id, wren, `@wren\n!tool chat_file {"name":"${priv.id}"}`), /ERROR:.*No file called/);

    // pip can see who else there is, and hands over that file and one of its own
    assert.match(await ask(dm.id, pip, "!tool list_agents {}"), /@pip: .*Not in this chat, reach them with handoff:\n@wren: /s);
    await ask(dm.id, pip, '!tool handoff {"agent":"wren","message":"check these","files":["contract.txt","work/care.txt"]}');
    const back = (await owner.get("/api/chats")).json.chats.find((c: any) => c.kind === "agents");
    const reply = await agentReply(owner, back.id, wren.id, 0);
    assert.match(reply.body, /check these/);
    const inbox = join(agentDirs(h.dir, wren.id).home, "inbox", back.id);
    const texts = readdirSync(inbox).map((f) => readFileSync(join(inbox, f), "utf8"));
    assert.deepEqual(texts.sort(), ["Clause 1", "Water it."]);
    const listed = (await owner.get(`/api/files?chat=${back.id}`)).json.files;
    assert.equal(listed.length, 0, "the agents chat is open to everybody, so the files are not in it");
    assert.match(await ask(dm.id, pip, '!tool handoff {"agent":"wren","message":"and this","files":["nope.pdf"]}'), /ERROR:.*Nothing was handed over/);
  } finally {
    await h.close();
  }
});

test("a browser asks before it shows a kept file again, and people outside the chat don't get it", async () => {
  const h = await startApp();
  try {
    const owner = await setupOwner(h);
    await owner.post("/api/users", { name: "Pat", email: "pat@example.com", password: "password123" });
    const pat = new Client(h.url);
    await pat.post("/api/login", { email: "pat@example.com", password: "password123" });
    const chat = (await owner.post("/api/chats", { name: "Private" })).json.chat;
    const f = (await uploadRaw(h.url, owner.cookie, chat.id, "pay.csv", "a,1\n")).json.file;
    const url = `${h.url}/api/files/${f.id}?download=1`;
    const r = await fetch(url, { headers: { cookie: owner.cookie } });
    assert.equal(r.headers.get("cache-control"), "private, no-cache");
    const etag = r.headers.get("etag")!;
    assert.ok(etag);
    await r.arrayBuffer();
    assert.equal((await fetch(url, { headers: { cookie: owner.cookie, "if-none-match": etag } })).status, 304);
    assert.equal((await fetch(url, { headers: { cookie: pat.cookie, "if-none-match": etag } })).status, 403);
  } finally {
    await h.close();
  }
});

test("files in the message box stay when you look into another chat; long names keep their end", async () => {
  const { attachmentKey, changeAttachments, dropAttachments, nextAttachmentId, onAttachments, pendingAttachments, shortFileName } = await import("../web/src/attachments.ts");
  const a = attachmentKey("u_1", "c_a");
  const b = attachmentKey("u_1", "c_b");
  let told = 0;
  let stopped = 0;
  const off = onAttachments(() => told++);
  const x = nextAttachmentId();
  const y = nextAttachmentId();
  assert.notEqual(x, y);
  changeAttachments(a, (cur) => [...cur, { localId: x, name: "a.pdf", size: 1, isImage: false, status: "uploading", progress: 0, abort: () => stopped++ }]);
  changeAttachments(a, (cur) => [...cur, { localId: y, name: "b.pdf", size: 1, isImage: false, status: "ready", progress: 100 }]);
  assert.equal(pendingAttachments(b).length, 0, "another chat has its own box");
  assert.equal(pendingAttachments(attachmentKey("u_2", "c_a")).length, 0, "and so has another person");
  assert.deepEqual(pendingAttachments(a).map((f) => f.name), ["a.pdf", "b.pdf"]);
  assert.equal(pendingAttachments(a), pendingAttachments(a), "the same list until something changes");
  dropAttachments(a, x);
  assert.equal(stopped, 1, "removing a file stops its upload");
  assert.deepEqual(pendingAttachments(a).map((f) => f.name), ["b.pdf"]);
  dropAttachments(a);
  assert.equal(pendingAttachments(a).length, 0);
  assert.equal(told, 4);
  off();

  assert.equal(shortFileName("quote.pdf"), "quote.pdf");
  const [docx, sheet] = ["docx", "xlsx"].map((e) => shortFileName(`Quote_for_the_large_garden_in_Douglas_with_gravel_path_v2.${e}`));
  assert.ok(docx.length <= 40 && docx.endsWith("path_v2.docx") && docx.startsWith("Quote_for"), docx);
  assert.notEqual(docx, sheet);
});
