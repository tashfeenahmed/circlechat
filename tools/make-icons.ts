// SPDX-License-Identifier: AGPL-3.0-only
// Generates PWA PNG icons from docs/assets/logo-light.svg using Chrome via puppeteer-core.
// Usage: node tools/make-icons.ts
import { mkdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import puppeteer from "puppeteer-core";

const ROOT = join(import.meta.dirname, "..");
const OUT = join(ROOT, "web", "public", "icons");
const CHROME = process.env.CHROME_PATH ?? "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome";

const logoSvg = readFileSync(join(ROOT, "docs", "assets", "logo-light.svg"), "utf8").replaceAll("#111111", "#17181F");

const SPECS = [
  { file: "icon-192.png", size: 192, paddingPct: 18, bg: "#F4F5F8" },
  { file: "icon-512.png", size: 512, paddingPct: 18, bg: "#F4F5F8" },
  { file: "icon-512-maskable.png", size: 512, paddingPct: 24, bg: "#F4F5F8" },
  { file: "apple-touch-icon.png", size: 180, paddingPct: 18, bg: "#F4F5F8" },
];

mkdirSync(OUT, { recursive: true });
const browser = await puppeteer.launch({ executablePath: CHROME, headless: true, args: ["--no-sandbox"] });
try {
  const page = await browser.newPage();
  for (const s of SPECS) {
    await page.setViewport({ width: s.size, height: s.size, deviceScaleFactor: 1 });
    const iconPx = Math.round(s.size * (1 - (s.paddingPct * 2) / 100));
    await page.setContent(`<!doctype html>
<html>
<body style="margin:0;width:${s.size}px;height:${s.size}px;background:${s.bg};display:grid;place-items:center;overflow:hidden;">
  <div style="width:${iconPx}px;height:${iconPx}px;display:grid;place-items:center;">
    ${logoSvg.replace(/width="64" height="64"/, `width="${iconPx}" height="${iconPx}"`)}
  </div>
</body>
</html>`);
    await page.screenshot({ path: join(OUT, s.file) });
    console.log("wrote", join(OUT, s.file));
  }
} finally {
  await browser.close();
}
