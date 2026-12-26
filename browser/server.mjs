// SPDX-License-Identifier: AGPL-3.0-only
// Control server running inside each agent's browser container.
// Uses puppeteer-core and Node built-ins only. Authenticated with a per-container
// bearer token; only reachable by CircleChat server over the internal control relay.
import http from "node:http";
import { timingSafeEqual, randomBytes } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync, unlinkSync, renameSync, readdirSync, rmSync, statSync } from "node:fs";
import { join, basename } from "node:path";
import puppeteer from "puppeteer-core";
import { loginHostMatches, normalizeHost, validateNavUrl } from "./ipfilter.mjs";

const PORT = Number(process.env.PORT ?? 9223);
const CONTROL_TOKEN = String(process.env.CONTROL_TOKEN ?? "");
const PROXY_URL = String(process.env.PROXY_URL ?? "http://bproxy:3128");
const CHROMIUM_PATH = String(process.env.CHROMIUM_PATH ?? "/usr/bin/chromium");
const PROFILE_DIR = String(process.env.PROFILE_DIR ?? "/data/profile");
const DOWNLOADS_DIR = String(process.env.DOWNLOADS_DIR ?? "/data/downloads");
const UPLOAD_TMP_DIR = "/tmp/cc-uploads";
const MAX_DOWNLOAD_BYTES = 50 * 1024 * 1024;
const MAX_TABS = 10;
const MAX_OUTLINE_CHARS = 12_000;
const EGRESS_MODE = String(process.env.EGRESS_MODE ?? "open").toLowerCase();
const EGRESS_ALLOW = (process.env.EGRESS_ALLOW ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const TEST_ALLOW_HOSTS = (process.env.TEST_ALLOW_HOSTS ?? "").split(",").map((s) => s.trim()).filter(Boolean);
const TEST_IGNORE_HTTPS_ERRORS = process.env.TEST_IGNORE_HTTPS_ERRORS === "1";

const VIEWPORT = { width: 1280, height: 800 };

function safeEq(a, b) {
  if (!a || !b) return false;
  const x = Buffer.from(a);
  const y = Buffer.from(b);
  return x.length === y.length && timingSafeEqual(x, y);
}

function cleanName(raw) {
  const base = basename(String(raw || "file"))
    .replace(/[\x00-\x1f\x7f"';<>|:*?/\\]/g, "")
    .replace(/^\.+/, "")
    .trim();
  return (base || "download").slice(0, 180);
}

mkdirSync(UPLOAD_TMP_DIR, { recursive: true });
mkdirSync(DOWNLOADS_DIR, { recursive: true });

let browser = null;
let sandboxEnabled = true;
let pages = [];
let activeIdx = 0;

// Per-page state: navigation generation, ref map (ref -> ElementHandle), and vault-filled WeakSet marker via JS Symbol
const pageMeta = new WeakMap();
const downloads = new Map(); // guid -> { suggestedFilename, aborted }

function getMeta(page) {
  let m = pageMeta.get(page);
  if (!m) {
    m = { gen: 0, refs: new Map(), refLabels: new Map(), cdp: null };
    pageMeta.set(page, m);
  }
  return m;
}

async function clearRefs(page) {
  const m = getMeta(page);
  m.gen++;
  for (const h of m.refs.values()) {
    try {
      await h.dispose();
    } catch {}
  }
  m.refs.clear();
  m.refLabels.clear();
}

async function setupPage(page) {
  await page.setViewport(VIEWPORT);
  const m = getMeta(page);
  // Invalidate refs whenever the main frame navigates
  page.on("framenavigated", (frame) => {
    if (frame === page.mainFrame()) void clearRefs(page);
  });
  page.on("close", () => {
    void clearRefs(page);
    const idx = pages.indexOf(page);
    if (idx >= 0) {
      pages.splice(idx, 1);
      if (activeIdx >= pages.length) activeIdx = Math.max(0, pages.length - 1);
    }
  });
  // Block forbidden top-level navigation schemes at the request level too
  const cdp = await page.createCDPSession();
  m.cdp = cdp;
  await cdp.send("Browser.setDownloadBehavior", {
    behavior: "allowAndName",
    downloadPath: DOWNLOADS_DIR,
    eventsEnabled: true,
  });
  cdp.on("Browser.downloadWillBegin", (ev) => {
    downloads.set(ev.guid, { suggestedFilename: cleanName(ev.suggestedFilename), aborted: false });
  });
  cdp.on("Browser.downloadProgress", (ev) => {
    const info = downloads.get(ev.guid);
    if (!info) return;
    if (ev.receivedBytes > MAX_DOWNLOAD_BYTES && !info.aborted) {
      info.aborted = true;
      cdp.send("Browser.cancelDownload", { guid: ev.guid }).catch(() => {});
      try {
        unlinkSync(join(DOWNLOADS_DIR, ev.guid));
      } catch {}
      downloads.delete(ev.guid);
      return;
    }
    if (ev.state === "completed") {
      const src = join(DOWNLOADS_DIR, ev.guid);
      const targetName = uniqueDownloadName(info.suggestedFilename);
      try {
        if (existsSync(src)) {
          const st = statSync(src);
          if (st.size > MAX_DOWNLOAD_BYTES) {
            unlinkSync(src);
          } else {
            renameSync(src, join(DOWNLOADS_DIR, targetName));
          }
        }
      } catch {}
      downloads.delete(ev.guid);
    } else if (ev.state === "canceled") {
      try {
        unlinkSync(join(DOWNLOADS_DIR, ev.guid));
      } catch {}
      downloads.delete(ev.guid);
    }
  });
  return page;
}

function uniqueDownloadName(name) {
  if (!existsSync(join(DOWNLOADS_DIR, name))) return name;
  const dot = name.lastIndexOf(".");
  const stem = dot > 0 ? name.slice(0, dot) : name;
  const ext = dot > 0 ? name.slice(dot) : "";
  for (let i = 1; i < 1000; i++) {
    const cand = `${stem}-${i}${ext}`;
    if (!existsSync(join(DOWNLOADS_DIR, cand))) return cand;
  }
  return `${Date.now()}-${name}`;
}

/**
 * A browser that was killed (server restart, power loss) leaves its lock in the profile, with the name of
 * its container. Chromium then refuses to start in every later container: "in use on another computer".
 * Only one container at a time gets this profile, so an old lock is always stale.
 */
function clearStaleLock() {
  for (const f of ["SingletonLock", "SingletonCookie", "SingletonSocket"]) rmSync(join(PROFILE_DIR, f), { force: true });
}

async function launchBrowser() {
  clearStaleLock();
  const baseArgs = [
    `--proxy-server=${PROXY_URL}`,
    "--proxy-bypass-list=<-loopback>",
    "--force-webrtc-ip-handling-policy=disable_non_proxied_udp",
    "--disable-quic",
    "--disable-background-networking",
    "--disable-default-apps",
    "--disable-extensions",
    "--disable-sync",
    "--disable-translate",
    "--no-first-run",
    "--disable-gpu",
    "--disable-features=TranslateUI,BlinkGenPropertyTrees,MediaRouter",
    `--window-size=${VIEWPORT.width},${VIEWPORT.height}`,
    "--lang=en-US",
  ];
  try {
    browser = await puppeteer.launch({
      executablePath: CHROMIUM_PATH,
      headless: "new",
      userDataDir: PROFILE_DIR,
      // Our own shutdown closes it; Puppeteer would kill it and lose the newest sign-ins
      handleSIGINT: false,
      handleSIGTERM: false,
      handleSIGHUP: false,
      acceptInsecureCerts: TEST_IGNORE_HTTPS_ERRORS,
      args: baseArgs,
    });
    sandboxEnabled = true;
  } catch (err) {
    if (process.env.ALLOW_NO_SANDBOX_FALLBACK === "1") {
      console.warn(`Chromium sandbox launch failed (${err.message}); falling back to --no-sandbox`);
      browser = await puppeteer.launch({
        executablePath: CHROMIUM_PATH,
        headless: "new",
        userDataDir: PROFILE_DIR,
        // Our own shutdown closes it; Puppeteer would kill it and lose the newest sign-ins
        handleSIGINT: false,
        handleSIGTERM: false,
        handleSIGHUP: false,
        acceptInsecureCerts: TEST_IGNORE_HTTPS_ERRORS,
        args: [...baseArgs, "--no-sandbox"],
      });
      sandboxEnabled = false;
    } else {
      throw err;
    }
  }
  const existing = await browser.pages();
  if (existing.length) {
    for (const p of existing) {
      await setupPage(p);
      pages.push(p);
    }
  } else {
    const p = await browser.newPage();
    await setupPage(p);
    pages.push(p);
  }
  activeIdx = 0;
}

async function currentPage() {
  if (!browser) await launchBrowser();
  if (!pages.length) {
    const p = await browser.newPage();
    await setupPage(p);
    pages.push(p);
    activeIdx = 0;
  }
  if (activeIdx >= pages.length) activeIdx = pages.length - 1;
  return pages[activeIdx];
}

async function pageInfo(page) {
  let title = "";
  let url = "";
  try {
    url = page.url();
    title = await page.title();
  } catch {}
  return { url, title };
}

async function tabsSummary() {
  const out = [];
  for (let i = 0; i < pages.length; i++) {
    const info = await pageInfo(pages[i]);
    out.push({ tab: i + 1, url: info.url, title: info.title, active: i === activeIdx });
  }
  return out;
}

// ---------------------------------------------------------------- Screencast (CDP Page.startScreencast)
const screencastClients = new Set();
let screencastCdp = null;
let screencastPage = null;
let lastFrameAt = 0;
let screencastMode = "panel"; // "panel" (~15 fps, adaptive quality) | "thumb" (~2 fps, compact)
let panelQuality = 68;
let activeQuality = 68;
let activeMode = "panel";
let lastQualityChangeAt = 0;
let smallFrameStreak = 0;

function screencastParams() {
  if (screencastMode === "thumb") {
    return { minIntervalMs: 480, quality: 45, maxWidth: 480, maxHeight: 300, everyNthFrame: 4 };
  }
  return { minIntervalMs: 66, quality: panelQuality, maxWidth: VIEWPORT.width, maxHeight: VIEWPORT.height, everyNthFrame: 1 };
}

async function applyScreencastConfig(cdp) {
  const p = screencastParams();
  activeQuality = p.quality;
  activeMode = screencastMode;
  try {
    await cdp.send("Page.stopScreencast").catch(() => {});
    await cdp.send("Page.startScreencast", {
      format: "jpeg",
      quality: p.quality,
      maxWidth: p.maxWidth,
      maxHeight: p.maxHeight,
      everyNthFrame: p.everyNthFrame,
    });
  } catch {}
}

async function syncScreencast() {
  if (screencastClients.size === 0) {
    await stopScreencast();
    return;
  }
  const page = await currentPage();
  if (screencastPage === page && screencastCdp) {
    const p = screencastParams();
    if (activeMode !== screencastMode || Math.abs(activeQuality - p.quality) >= 6) {
      await applyScreencastConfig(screencastCdp);
    }
    return;
  }
  await stopScreencast();
  const cdp = await page.createCDPSession();
  screencastCdp = cdp;
  screencastPage = page;
  cdp.on("Page.screencastFrame", async (ev) => {
    try {
      await cdp.send("Page.screencastFrameAck", { sessionId: ev.sessionId });
    } catch {}
    const t = Date.now();
    const p = screencastParams();
    if (t - lastFrameAt < p.minIntervalMs) return;
    lastFrameAt = t;
    const jpeg = Buffer.from(ev.data, "base64");
    const header = Buffer.allocUnsafe(4);
    header.writeUInt32BE(jpeg.length, 0);
    const pkt = Buffer.concat([header, jpeg]);
    let dropped = false;
    for (const res of [...screencastClients]) {
      if (res.destroyed || res.writableEnded) {
        screencastClients.delete(res);
        continue;
      }
      // Drop frames for slow consumers rather than buffering
      if (res.writableLength > 256 * 1024) {
        dropped = true;
        continue;
      }
      try {
        res.write(pkt);
      } catch {
        screencastClients.delete(res);
      }
    }
    // Adaptive JPEG quality in panel mode
    if (screencastMode === "panel" && screencastCdp === cdp) {
      let nextQ = panelQuality;
      if (dropped || jpeg.length > 150_000) {
        smallFrameStreak = 0;
        nextQ = Math.max(42, panelQuality - 8);
      } else if (jpeg.length < 65_000) {
        smallFrameStreak++;
        if (smallFrameStreak >= 20) {
          smallFrameStreak = 0;
          nextQ = Math.min(74, panelQuality + 6);
        }
      } else {
        smallFrameStreak = 0;
      }
      if (nextQ !== panelQuality && t - lastQualityChangeAt >= 2000) {
        panelQuality = nextQ;
        lastQualityChangeAt = t;
        void applyScreencastConfig(cdp);
      }
    }
  });
  await applyScreencastConfig(cdp);
}

async function stopScreencast() {
  const cdp = screencastCdp;
  screencastCdp = null;
  screencastPage = null;
  if (cdp) {
    try {
      await cdp.send("Page.stopScreencast");
    } catch {}
    try {
      await cdp.detach();
    } catch {}
  }
}

// ---------------------------------------------------------------- DOM Outline & Leak Guards
async function readPage(page, mode) {
  await clearRefs(page);
  const meta = getMeta(page);
  const info = await pageInfo(page);

  if (mode === "text") {
    const res = await page.evaluate((maxChars) => {
      const vaultSet = window.__ccVaultFilled;
      // Temporarily collect text while masking password & vault-filled inputs
      const walk = (node, parts) => {
        if (!node) return;
        if (node.nodeType === 3) {
          const t = node.textContent.replace(/\s+/g, " ").trim();
          if (t) parts.push(t);
          return;
        }
        if (node.nodeType !== 1) return;
        const el = node;
        const tag = el.tagName;
        if (tag === "SCRIPT" || tag === "STYLE" || tag === "NOSCRIPT" || tag === "SVG") return;
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden") return;
        if (tag === "INPUT" || tag === "TEXTAREA") {
          const isPass = el.type === "password" || (vaultSet && vaultSet.has(el));
          const val = isPass ? "[hidden]" : (el.value || "");
          if (val) parts.push(`[input: ${val.slice(0, 120)}]`);
          return;
        }
        for (const ch of el.childNodes) walk(ch, parts);
        if (/^(P|DIV|LI|TR|H1|H2|H3|H4|H5|H6|SECTION|ARTICLE|HEADER|FOOTER|BR)$/.test(tag)) parts.push("\n");
      };
      const parts = [];
      walk(document.body, parts);
      const raw = parts
        .join(" ")
        .replace(/ *\n */g, "\n")
        .replace(/\n{3,}/g, "\n\n")
        .trim();
      const truncated = raw.length > maxChars;
      const moreBelow = window.scrollY + window.innerHeight + 40 < document.documentElement.scrollHeight;
      return { text: raw.slice(0, maxChars), truncated, moreBelow };
    }, MAX_OUTLINE_CHARS);
    let content = res.text || "(empty page)";
    if (res.truncated || res.moreBelow) content += "\n--- more below, scroll down and call browser_read again ---";
    return { ...info, content };
  }

  // mode === "outline": collect interactive elements, headings and short text blocks, keeping ElementHandles
  const handleArray = await page.evaluateHandle(() => {
    const vaultSet = window.__ccVaultFilled;
    const items = [];
    const seen = new Set();
    const isVisible = (el) => {
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const labelFor = (el) => {
      const aria = el.getAttribute("aria-label") || el.getAttribute("title");
      if (aria) return aria.trim();
      const lblBy = el.getAttribute("aria-labelledby");
      if (lblBy) {
        const t = lblBy
          .split(/\s+/)
          .map((id) => document.getElementById(id)?.textContent?.trim() || "")
          .filter(Boolean)
          .join(" ");
        if (t) return t;
      }
      if (el.id) {
        const lbl = document.querySelector(`label[for="${CSS.escape(el.id)}"]`);
        if (lbl?.textContent?.trim()) return lbl.textContent.trim();
      }
      const parentLabel = el.closest("label");
      if (parentLabel?.textContent?.trim()) return parentLabel.textContent.trim();
      return (el.getAttribute("placeholder") || el.getAttribute("name") || el.textContent || "").replace(/\s+/g, " ").trim();
    };

    const selector = 'h1,h2,h3,h4,a[href],button,input,textarea,select,[role="button"],[role="link"],[role="textbox"],[role="checkbox"],[role="radio"],[role="tab"],p,li,label';
    const nodes = document.querySelectorAll(selector);
    for (const el of nodes) {
      if (items.length >= 250) break;
      if (seen.has(el) || !isVisible(el)) continue;
      const tag = el.tagName.toLowerCase();
      const role = el.getAttribute("role") || "";
      const interactive =
        tag === "a" ||
        tag === "button" ||
        tag === "input" ||
        tag === "textarea" ||
        tag === "select" ||
        ["button", "link", "textbox", "checkbox", "radio", "tab"].includes(role);
      if (interactive) {
        if (tag === "input" && el.type === "hidden") continue;
        seen.add(el);
        const label = labelFor(el).slice(0, 140);
        const isVault = !!(vaultSet && vaultSet.has(el));
        const isPass = tag === "input" && el.type === "password";
        let desc = "";
        if (tag === "a" || role === "link") {
          desc = `link "${label || el.getAttribute("href") || ""}"`;
        } else if (tag === "button" || role === "button" || (tag === "input" && ["submit", "button", "reset"].includes(el.type))) {
          desc = `button "${label || el.value || "Submit"}"`;
        } else if (tag === "select") {
          const selText = el.options[el.selectedIndex]?.text || el.value || "";
          desc = `select "${label}" value="${selText.slice(0, 80)}"`;
        } else if (tag === "input" && (el.type === "checkbox" || el.type === "radio")) {
          desc = `${el.type} "${label}" ${el.checked ? "checked" : "unchecked"}`;
        } else if (tag === "input" && el.type === "file") {
          desc = `file input "${label}"`;
        } else if (tag === "input" || tag === "textarea" || role === "textbox") {
          const val = isVault ? "[filled from vault]" : isPass ? (el.value ? "[password set]" : "") : String(el.value || "").slice(0, 100);
          const kind = isPass ? "password input" : `${el.type || tag} input`;
          desc = `${kind} "${label}"${val ? ` value="${val}"` : ""}`;
        } else {
          desc = `${role || tag} "${label}"`;
        }
        items.push({ el, interactive: true, desc, label: label || desc });
      } else if (tag.startsWith("h")) {
        const t = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 180);
        if (t) items.push({ el: null, interactive: false, desc: `${tag}: ${t}`, label: t });
      } else if (tag === "p" || tag === "li") {
        // Avoid duplicating text already inside interactive children or nested lists
        if (el.querySelector("p,li,h1,h2,h3,h4")) continue;
        const t = (el.textContent || "").replace(/\s+/g, " ").trim().slice(0, 260);
        if (t && t.length >= 3) items.push({ el: null, interactive: false, desc: `text: ${t}`, label: "" });
      }
    }
    return items;
  });

  const props = await handleArray.getProperties();
  const lines = [];
  let refNum = 0;
  let totalChars = 0;
  let truncated = false;

  for (const prop of props.values()) {
    const item = prop.asElement() ? null : prop;
    if (!item) continue;
    const metaVal = await item.evaluate((x) => ({ interactive: x.interactive, desc: x.desc, label: x.label })).catch(() => null);
    if (!metaVal) {
      await item.dispose().catch(() => {});
      continue;
    }
    let line = metaVal.desc;
    if (metaVal.interactive) {
      const elProp = await item.getProperty("el");
      const elHandle = elProp.asElement();
      if (elHandle) {
        refNum++;
        const ref = `e${refNum}`;
        meta.refs.set(ref, elHandle);
        meta.refLabels.set(ref, metaVal.label);
        line = `[${ref}] ${metaVal.desc}`;
      } else {
        await elProp.dispose().catch(() => {});
      }
    }
    await item.dispose().catch(() => {});
    if (totalChars + line.length + 1 > MAX_OUTLINE_CHARS) {
      truncated = true;
      break;
    }
    lines.push(line);
    totalChars += line.length + 1;
  }
  await handleArray.dispose().catch(() => {});

  const moreBelow = await page
    .evaluate(() => window.scrollY + window.innerHeight + 40 < document.documentElement.scrollHeight)
    .catch(() => false);

  let content = lines.join("\n") || "(no readable elements on page)";
  if (truncated || moreBelow) content += "\n--- more below, scroll down and call browser_read again ---";
  return { ...info, content };
}

function getRefHandle(page, ref) {
  const m = getMeta(page);
  const h = m.refs.get(ref);
  if (!h) throw new Error(`ref ${ref} is gone, call browser_read again`);
  return { handle: h, label: m.refLabels.get(ref) ?? ref };
}

/** Read-only element bounding box in viewport coordinates (injects nothing into the page). */
async function getRect(handle) {
  try {
    const box = await handle.boundingBox();
    if (!box || box.width <= 0 || box.height <= 0) return undefined;
    return {
      x: Math.max(0, Math.min(VIEWPORT.width, Math.round(box.x))),
      y: Math.max(0, Math.min(VIEWPORT.height, Math.round(box.y))),
      width: Math.max(1, Math.min(VIEWPORT.width, Math.round(box.width))),
      height: Math.max(1, Math.min(VIEWPORT.height, Math.round(box.height))),
    };
  } catch {
    return undefined;
  }
}

/** Check whether any vault-filled password input is currently revealed as visible plain text. */
async function hasRevealedVaultPassword(page) {
  return page
    .evaluate(() => {
      const s = window.__ccVaultPasswords;
      if (!s) return false;
      for (const el of s) {
        if (!el.isConnected) continue;
        if (el.type !== "password" && el.value) {
          const st = getComputedStyle(el);
          const r = el.getBoundingClientRect();
          if (st.display !== "none" && st.visibility !== "hidden" && r.width > 0 && r.height > 0) return true;
        }
      }
      return false;
    })
    .catch(() => false);
}

async function fillLogin(page, { host, username, password, submit }) {
  const curUrl = page.url();
  let u;
  try {
    u = new URL(curUrl);
  } catch {
    throw new Error("no page is open");
  }
  if (u.protocol !== "https:") throw new Error("Refused: website logins can only be filled on https pages");
  if (!loginHostMatches(u.hostname, host)) {
    throw new Error(`Refused: current page host (${normalizeHost(u.hostname)}) does not match login host (${normalizeHost(host)})`);
  }

  const findFields = async () =>
    page.evaluateHandle(() => {
      const isVisible = (el) => {
        if (!el || el.disabled || el.readOnly) return false;
        const st = getComputedStyle(el);
        if (st.display === "none" || st.visibility === "hidden" || parseFloat(st.opacity) === 0) return false;
        const r = el.getBoundingClientRect();
        return r.width > 0 && r.height > 0;
      };
      const inputs = [...document.querySelectorAll("input")].filter(isVisible);
      const pass =
        inputs.find((i) => i.type === "password") ||
        inputs.find((i) => (i.getAttribute("autocomplete") || "").includes("password")) ||
        null;
      const user =
        inputs.find((i) => i !== pass && (i.getAttribute("autocomplete") || "").includes("username")) ||
        inputs.find((i) => i !== pass && i.type === "email") ||
        inputs.find((i) => i !== pass && /user|email|login|account|identifier/i.test(`${i.name} ${i.id} ${i.placeholder} ${i.getAttribute("aria-label") || ""}`)) ||
        inputs.find((i) => i !== pass && (i.type === "text" || !i.type)) ||
        null;
      return { user, pass };
    });

  const typeInto = async (elHandle, value, isPassword) => {
    await elHandle.click({ clickCount: 3 });
    await page.keyboard.press("Backspace");
    await elHandle.type(value, { delay: 10 });
    await page.evaluate(
      (el, isPwd) => {
        if (!window.__ccVaultFilled) window.__ccVaultFilled = new WeakSet();
        window.__ccVaultFilled.add(el);
        if (isPwd) {
          if (!window.__ccVaultPasswords) window.__ccVaultPasswords = new Set();
          window.__ccVaultPasswords.add(el);
        }
      },
      elHandle,
      isPassword,
    );
  };

  let filledUser = false;
  let filledPass = false;
  let rect;

  const h1 = await findFields();
  const userEl = (await h1.getProperty("user")).asElement();
  const passEl = (await h1.getProperty("pass")).asElement();

  if (userEl) {
    rect = (await getRect(userEl)) ?? rect;
    await typeInto(userEl, username, false);
    filledUser = true;
  }
  if (passEl) {
    rect = (await getRect(passEl)) ?? rect;
    await typeInto(passEl, password, true);
    filledPass = true;
    if (submit) {
      await page.keyboard.press("Enter");
      await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 5000 }).catch(() => {});
    }
  } else if (userEl && submit) {
    // Two-step sign-in form: submit username, wait for password input on same https host
    await page.keyboard.press("Enter");
    await page
      .waitForSelector('input[type="password"]', { visible: true, timeout: 5000 })
      .catch(() => {});
    const afterUrl = new URL(page.url());
    if (afterUrl.protocol === "https:" && loginHostMatches(afterUrl.hostname, host)) {
      const h2 = await findFields();
      const pass2 = (await h2.getProperty("pass")).asElement();
      if (pass2) {
        rect = (await getRect(pass2)) ?? rect;
        await typeInto(pass2, password, true);
        filledPass = true;
        await page.keyboard.press("Enter");
        await page.waitForNavigation({ waitUntil: "domcontentloaded", timeout: 5000 }).catch(() => {});
        await pass2.dispose().catch(() => {});
      }
      await h2.dispose().catch(() => {});
    }
  }

  await userEl?.dispose().catch(() => {});
  await passEl?.dispose().catch(() => {});
  await h1.dispose().catch(() => {});

  if (!filledUser && !filledPass) {
    throw new Error("Could not find a visible username or password field on this page");
  }
  const info = await pageInfo(page);
  const what = filledUser && filledPass ? "the username and password" : filledPass ? "the password" : "the username";
  return { ...info, host: normalizeHost(u.hostname), filled: what, rect };
}

async function fillCode(page, { host, code }) {
  const curUrl = page.url();
  let u;
  try {
    u = new URL(curUrl);
  } catch {
    throw new Error("no page is open");
  }
  if (u.protocol !== "https:") throw new Error("Refused: 2FA codes can only be filled on https pages");
  if (!loginHostMatches(u.hostname, host)) {
    throw new Error(`Refused: current page host (${normalizeHost(u.hostname)}) does not match login host (${normalizeHost(host)})`);
  }

  const targetHandle = await page.evaluateHandle(() => {
    const isVisible = (el) => {
      if (!el || el.disabled || el.readOnly) return false;
      const st = getComputedStyle(el);
      if (st.display === "none" || st.visibility === "hidden") return false;
      const r = el.getBoundingClientRect();
      return r.width > 0 && r.height > 0;
    };
    const active = document.activeElement;
    if (active && active.tagName === "INPUT" && ["text", "tel", "number", "password", ""].includes(active.type) && isVisible(active)) {
      return active;
    }
    const inputs = [...document.querySelectorAll("input")].filter(isVisible);
    return (
      inputs.find((i) => (i.getAttribute("autocomplete") || "").includes("one-time-code")) ||
      inputs.find((i) => /totp|otp|code|2fa|mfa|token|verify|passcode|pin/i.test(`${i.name} ${i.id} ${i.placeholder} ${i.getAttribute("aria-label") || ""}`)) ||
      inputs.find((i) => ["tel", "number", "text"].includes(i.type) && (i.maxLength === 6 || i.maxLength === 8)) ||
      inputs.find((i) => ["text", "tel", "number"].includes(i.type)) ||
      null
    );
  });

  const el = targetHandle.asElement();
  if (!el) {
    await targetHandle.dispose().catch(() => {});
    throw new Error("Could not find a 2FA code field on this page. Focus the field first or call browser_read.");
  }
  const rect = await getRect(el);
  await el.click({ clickCount: 3 });
  await page.keyboard.press("Backspace");
  await el.type(code, { delay: 10 });
  await page.evaluate((node) => {
    if (!window.__ccVaultFilled) window.__ccVaultFilled = new WeakSet();
    window.__ccVaultFilled.add(node);
  }, el);
  await el.dispose().catch(() => {});
  const info = await pageInfo(page);
  return { ...info, host: normalizeHost(u.hostname), rect };
}

// ---------------------------------------------------------------- HTTP control server
function readJson(req, limit = 70 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on("data", (c) => {
      size += c.length;
      if (size > limit) {
        reject(new Error("request body too large"));
        req.destroy();
        return;
      }
      chunks.push(c);
    });
    req.on("end", () => {
      try {
        const raw = Buffer.concat(chunks).toString("utf8");
        resolve(raw ? JSON.parse(raw) : {});
      } catch {
        reject(new Error("invalid JSON"));
      }
    });
    req.on("error", reject);
  });
}

function sendJson(res, status, obj) {
  res.writeHead(status, { "content-type": "application/json" }).end(JSON.stringify(obj));
}

const server = http.createServer(async (req, res) => {
  const path = (req.url || "/").split("?")[0];
  if (path === "/healthz") {
    return sendJson(res, 200, { ok: true, ready: !!browser, sandbox: sandboxEnabled });
  }
  const auth = String(req.headers.authorization || "");
  const tok = auth.startsWith("Bearer ") ? auth.slice(7).trim() : "";
  if (!CONTROL_TOKEN || !safeEq(tok, CONTROL_TOKEN)) {
    return sendJson(res, 401, { error: "unauthorized" });
  }

  try {
    if (req.method === "GET" && path === "/screencast") {
      const qs = new URL(req.url || "/screencast", "http://localhost").searchParams;
      const reqMode = qs.get("mode") === "thumb" ? "thumb" : "panel";
      screencastMode = reqMode;
      res.writeHead(200, {
        "content-type": "application/octet-stream",
        "cache-control": "no-store",
        "x-content-type-options": "nosniff",
      });
      screencastClients.add(res);
      req.on("close", () => {
        screencastClients.delete(res);
        void syncScreencast();
      });
      await syncScreencast();
      // Send an immediate snapshot frame so viewers don't wait for a paint event
      try {
        const page = await currentPage();
        const cdp = getMeta(page).cdp;
        const p = screencastParams();
        const shot = await cdp.send("Page.captureScreenshot", { format: "jpeg", quality: p.quality });
        const jpeg = Buffer.from(shot.data, "base64");
        const header = Buffer.allocUnsafe(4);
        header.writeUInt32BE(jpeg.length, 0);
        if (!res.destroyed && !res.writableEnded) res.write(Buffer.concat([header, jpeg]));
      } catch {}
      return;
    }

    if (req.method === "POST" && path === "/screencast-mode") {
      const b = await readJson(req, 16 * 1024);
      screencastMode = b.mode === "thumb" ? "thumb" : "panel";
      if (screencastClients.size > 0) await syncScreencast();
      return sendJson(res, 200, { ok: true, mode: screencastMode });
    }

    if (req.method === "GET" && path === "/state") {
      const page = await currentPage();
      const info = await pageInfo(page);
      return sendJson(res, 200, { ...info, tabs: await tabsSummary(), activeTab: activeIdx + 1, sandbox: sandboxEnabled });
    }

    if (req.method === "GET" && path === "/tabs") {
      await currentPage();
      return sendJson(res, 200, { tabs: await tabsSummary(), activeTab: activeIdx + 1 });
    }

    if (req.method === "GET" && path === "/downloads") {
      const files = readdirSync(DOWNLOADS_DIR)
        .filter((f) => !f.startsWith("."))
        .map((name) => {
          const st = statSync(join(DOWNLOADS_DIR, name));
          return { name, size: st.size, mtimeMs: st.mtimeMs };
        });
      return sendJson(res, 200, { files });
    }

    const body = req.method === "POST" ? await readJson(req) : {};
    const page = await currentPage();

    switch (path) {
      case "/open": {
        const check = validateNavUrl(body.url, { egressMode: EGRESS_MODE, egressAllow: EGRESS_ALLOW, testAllowHosts: TEST_ALLOW_HOSTS });
        if (!check.ok) return sendJson(res, 400, { error: check.error });
        let target = page;
        if (body.newTab) {
          if (pages.length >= MAX_TABS) return sendJson(res, 400, { error: `Too many open tabs (max ${MAX_TABS}). Close a tab first.` });
          target = await browser.newPage();
          await setupPage(target);
          pages.push(target);
          activeIdx = pages.length - 1;
          if (screencastClients.size > 0) void syncScreencast();
        }
        await target.goto(check.url, { waitUntil: "domcontentloaded", timeout: 25_000 });
        await clearRefs(target);
        return sendJson(res, 200, await pageInfo(target));
      }

      case "/back": {
        await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
        await clearRefs(page);
        return sendJson(res, 200, await pageInfo(page));
      }

      case "/reload": {
        await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
        await clearRefs(page);
        return sendJson(res, 200, await pageInfo(page));
      }

      case "/switch-tab": {
        const idx = Number(body.tab) - 1;
        if (!Number.isInteger(idx) || idx < 0 || idx >= pages.length) {
          return sendJson(res, 400, { error: `Tab ${body.tab} does not exist (open tabs: 1 to ${pages.length})` });
        }
        activeIdx = idx;
        await pages[activeIdx].bringToFront().catch(() => {});
        if (screencastClients.size > 0) void syncScreencast();
        return sendJson(res, 200, await pageInfo(pages[activeIdx]));
      }

      case "/close-tab": {
        const idx = body.tab !== undefined ? Number(body.tab) - 1 : activeIdx;
        if (!Number.isInteger(idx) || idx < 0 || idx >= pages.length) {
          return sendJson(res, 400, { error: `Tab ${body.tab} does not exist` });
        }
        const closing = pages[idx];
        await closing.close().catch(() => {});
        if (!pages.length) {
          const p = await browser.newPage();
          await setupPage(p);
          pages.push(p);
          activeIdx = 0;
        }
        if (screencastClients.size > 0) void syncScreencast();
        return sendJson(res, 200, await pageInfo(pages[activeIdx]));
      }

      case "/read": {
        const mode = body.mode === "text" ? "text" : "outline";
        const out = await readPage(page, mode);
        return sendJson(res, 200, out);
      }

      case "/click": {
        const { handle, label } = getRefHandle(page, String(body.ref ?? ""));
        const rect = await getRect(handle);
        await handle.click();
        await new Promise((r) => setTimeout(r, 350));
        return sendJson(res, 200, { ...(await pageInfo(page)), label, rect });
      }

      case "/type": {
        const { handle, label } = getRefHandle(page, String(body.ref ?? ""));
        const rect = await getRect(handle);
        const flags = await handle
          .evaluate((el) => ({
            isPassword: el.tagName === "INPUT" && el.type === "password",
            vaultFilled: !!(window.__ccVaultFilled && window.__ccVaultFilled.has(el)),
          }))
          .catch(() => ({ isPassword: false, vaultFilled: false }));
        await handle.click({ clickCount: 3 });
        await page.keyboard.press("Backspace");
        await handle.type(String(body.text ?? ""), { delay: 10 });
        if (body.submit) {
          await page.keyboard.press("Enter");
          await new Promise((r) => setTimeout(r, 500));
        }
        return sendJson(res, 200, { ...(await pageInfo(page)), label, isPassword: flags.isPassword, vaultFilled: flags.vaultFilled, rect });
      }

      case "/select": {
        const { handle, label } = getRefHandle(page, String(body.ref ?? ""));
        const rect = await getRect(handle);
        await handle.select(String(body.value ?? ""));
        return sendJson(res, 200, { ...(await pageInfo(page)), label, rect });
      }

      case "/press": {
        const key = String(body.key ?? "").trim();
        if (!key) return sendJson(res, 400, { error: "key is required" });
        await page.keyboard.press(key);
        await new Promise((r) => setTimeout(r, 200));
        return sendJson(res, 200, await pageInfo(page));
      }

      case "/scroll": {
        const dir = String(body.direction ?? "down").toLowerCase();
        const amount = Math.min(4000, Math.max(50, Number(body.amount) || 500));
        const dx = dir === "left" ? -amount : dir === "right" ? amount : 0;
        const dy = dir === "up" ? -amount : dir === "down" ? amount : 0;
        await page.evaluate((x, y) => window.scrollBy(x, y), dx, dy);
        return sendJson(res, 200, await pageInfo(page));
      }

      case "/hover": {
        const { handle, label } = getRefHandle(page, String(body.ref ?? ""));
        const rect = await getRect(handle);
        await handle.hover();
        return sendJson(res, 200, { ...(await pageInfo(page)), label, rect });
      }

      case "/upload": {
        const { handle, label } = getRefHandle(page, String(body.ref ?? ""));
        const rect = await getRect(handle);
        const filename = cleanName(body.filename || "upload");
        const buf = Buffer.from(String(body.dataBase64 ?? ""), "base64");
        if (buf.length > MAX_DOWNLOAD_BYTES) return sendJson(res, 400, { error: "File exceeds 50 MB upload cap" });
        const tmpFile = join(UPLOAD_TMP_DIR, `${randomBytes(8).toString("hex")}-${filename}`);
        writeFileSync(tmpFile, buf, { mode: 0o600 });
        try {
          await handle.uploadFile(tmpFile);
        } finally {
          setTimeout(() => {
            try {
              unlinkSync(tmpFile);
            } catch {}
          }, 5000).unref();
        }
        return sendJson(res, 200, { ...(await pageInfo(page)), label, filename, rect });
      }

      case "/wait": {
        const waitForKind = body.for === "text" ? "text" : "load";
        const seconds = Math.min(30, Math.max(1, Number(body.seconds) || 5));
        if (waitForKind === "text") {
          const needle = String(body.text ?? "").trim();
          if (!needle) return sendJson(res, 400, { error: "text is required when waiting for text" });
          await page.waitForFunction((t) => (document.body?.innerText || "").includes(t), { timeout: seconds * 1000 }, needle);
        } else {
          await page.waitForNetworkIdle({ idleTime: 400, timeout: seconds * 1000 }).catch(() => {});
        }
        return sendJson(res, 200, await pageInfo(page));
      }

      case "/screenshot": {
        if (await hasRevealedVaultPassword(page)) {
          return sendJson(res, 400, {
            error: "Refused: a vault-filled password is visible as plain text on the page. Hide it before taking a screenshot.",
          });
        }
        const png = await page.screenshot({ type: "png", fullPage: !!body.fullPage });
        const info = await pageInfo(page);
        return sendJson(res, 200, { ...info, pngBase64: Buffer.from(png).toString("base64") });
      }

      case "/fill-login": {
        const out = await fillLogin(page, {
          host: String(body.host ?? ""),
          username: String(body.username ?? ""),
          password: String(body.password ?? ""),
          submit: !!body.submit,
        });
        return sendJson(res, 200, out);
      }

      case "/fill-code": {
        const out = await fillCode(page, {
          host: String(body.host ?? ""),
          code: String(body.code ?? ""),
        });
        return sendJson(res, 200, out);
      }

      case "/input": {
        // Human control input forwarded via CDP (never logged or persisted)
        const cdp = getMeta(page).cdp;
        const kind = String(body.kind ?? "");
        if (kind === "mouse") {
          await cdp.send("Input.dispatchMouseEvent", {
            type: String(body.type || "mouseMoved"),
            x: Number(body.x) || 0,
            y: Number(body.y) || 0,
            button: body.button || "none",
            clickCount: Number(body.clickCount) || 0,
            deltaX: Number(body.deltaX) || 0,
            deltaY: Number(body.deltaY) || 0,
            modifiers: Number(body.modifiers) || 0,
          });
        } else if (kind === "touch") {
          await cdp.send("Input.dispatchTouchEvent", {
            type: String(body.type || "touchStart"),
            touchPoints: Array.isArray(body.touchPoints) ? body.touchPoints : [],
          });
        } else if (kind === "key") {
          const evType = String(body.type || "keyDown");
          await cdp.send("Input.dispatchKeyEvent", {
            type: evType,
            key: body.key,
            code: body.code,
            text: body.text,
            unmodifiedText: body.text,
            windowsVirtualKeyCode: Number(body.keyCode) || 0,
            modifiers: Number(body.modifiers) || 0,
          });
        } else if (kind === "paste") {
          const text = String(body.text ?? "").slice(0, 20_000);
          if (text) await cdp.send("Input.insertText", { text });
        } else if (kind === "back") {
          await page.goBack({ waitUntil: "domcontentloaded", timeout: 15_000 }).catch(() => {});
          await clearRefs(page);
        } else if (kind === "reload") {
          await page.reload({ waitUntil: "domcontentloaded", timeout: 20_000 }).catch(() => {});
          await clearRefs(page);
        }
        return sendJson(res, 200, await pageInfo(page));
      }

      default:
        return sendJson(res, 404, { error: "unknown command" });
    }
  } catch (e) {
    return sendJson(res, 400, { error: e?.message || "browser error" });
  }
});

// Start Chromium eagerly on container start so /healthz reports ready once Chromium is up
await launchBrowser();
server.listen(PORT, "0.0.0.0", () => {
  console.log(`browser control server on :${PORT} (sandbox=${sandboxEnabled})`);
});

const shutdown = async () => {
  await stopScreencast();
  server.close();
  await browser?.close().catch(() => {});
  process.exit(0);
};
process.on("SIGINT", shutdown);
process.on("SIGTERM", shutdown);
