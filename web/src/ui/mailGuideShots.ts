// SPDX-License-Identifier: AGPL-3.0-only
// Manifest of real provider settings-page screenshots for the agent mailbox setup wizard.
// PNGs live in web/public/mail-guides/ (see SOURCES.md beside them; do not link SOURCES.md in the UI).
// Fastmail has screenshotsAllowed: false in mailProviders.ts and always ignores manifest entries.
import type { MailProviderId } from "../api.ts";
import type { MailProvider } from "./mailProviders.ts";

export interface MailGuideShot {
  src: string;
  width: number;
  height: number;
  alt: string;
  marker?: { x: number; y: number };
  capturedOn: string;
}

export const MAIL_GUIDE_SHOTS: Record<string, MailGuideShot> = {
  "gmail-1": {
    src: "/mail-guides/gmail-1.png",
    width: 1458,
    height: 690,
    alt: "Google Account Security & sign-in page showing 2-Step Verification turned on",
    capturedOn: "2026-11",
  },
  "gmail-2": {
    src: "/mail-guides/gmail-2.png",
    width: 1440,
    height: 716,
    alt: "Google App passwords page with an example app name typed in and the Create button",
    capturedOn: "2026-11",
  },
  "gmail-3": {
    src: "/mail-guides/gmail-3.png",
    width: 1440,
    height: 716,
    alt: "Google Generated app password dialog showing the 16-character password to copy",
    marker: { x: 64, y: 39 },
    capturedOn: "2026-11",
  },
  "yahoo-1": {
    src: "/mail-guides/yahoo-1.png",
    width: 820,
    height: 380,
    alt: "Yahoo Account Security tab showing 2-step verification turned ON",
    capturedOn: "2025-10",
  },
  "yahoo-2": {
    src: "/mail-guides/yahoo-2.png",
    width: 820,
    height: 364,
    alt: "Yahoo Generate an app password dialog with an example app name and Generate password button",
    capturedOn: "2025-10",
  },
  "yahoo-3": {
    src: "/mail-guides/yahoo-3.png",
    width: 820,
    height: 364,
    alt: "Yahoo Your app password dialog showing the generated password to copy and Done button",
    capturedOn: "2025-10",
  },
  "icloud-1": {
    src: "/mail-guides/icloud-1.png",
    width: 1440,
    height: 1116,
    alt: "Apple Account Sign-In and Security screen showing the App-Specific Passwords card",
    capturedOn: "2024-06",
  },
  "icloud-2": {
    src: "/mail-guides/icloud-2.png",
    width: 874,
    height: 716,
    alt: "Apple Generate App-Specific Password dialog with an example name and the Create button",
    marker: { x: 86, y: 84 },
    capturedOn: "2024-06",
  },
  "icloud-3": {
    src: "/mail-guides/icloud-3.png",
    width: 870,
    height: 572,
    alt: "Apple dialog showing Your app-specific password is with the password highlighted and Done button",
    capturedOn: "2024-06",
  },
};

export function mailGuideShotKey(providerId: MailProviderId, stepNumber: number): string {
  return `${providerId}-${stepNumber}`;
}

export function isSafeMailGuideSrc(src: string, allowLoopbackHttp = false): boolean {
  if (typeof src !== "string") return false;
  const s = src.trim();
  if (!s || /[\x00-\x1f\\]/.test(s)) return false;
  if (s.startsWith("/") && !s.startsWith("//")) return true;
  if (allowLoopbackHttp) {
    try {
      const u = new URL(s);
      return u.protocol === "http:" && (u.hostname === "127.0.0.1" || u.hostname === "localhost");
    } catch {
      return false;
    }
  }
  return false;
}

export function validateMailGuideShot(raw: unknown, allowLoopbackHttp = false): MailGuideShot | null {
  if (!raw || typeof raw !== "object") return null;
  const r = raw as Record<string, unknown>;
  if (!isSafeMailGuideSrc(String(r.src ?? ""), allowLoopbackHttp)) return null;
  const width = Number(r.width);
  const height = Number(r.height);
  if (!Number.isFinite(width) || !Number.isFinite(height) || width <= 0 || height <= 0) return null;
  const alt = typeof r.alt === "string" ? r.alt.trim() : "";
  const capturedOn = typeof r.capturedOn === "string" ? r.capturedOn.trim() : "";
  if (!alt || !capturedOn) return null;
  let marker: { x: number; y: number } | undefined;
  if (r.marker !== undefined) {
    if (!r.marker || typeof r.marker !== "object") return null;
    const m = r.marker as Record<string, unknown>;
    const x = Number(m.x);
    const y = Number(m.y);
    if (!Number.isFinite(x) || !Number.isFinite(y) || x < 0 || x > 100 || y < 0 || y > 100) return null;
    marker = { x, y };
  }
  return { src: String(r.src).trim(), width, height, alt, ...(marker ? { marker } : {}), capturedOn };
}

function canReadTestSeam(): boolean {
  if (typeof window === "undefined") return false;
  const meta = import.meta as unknown as { env?: { MODE?: string } };
  if (meta?.env?.MODE === "test") return true;
  const host = window.location?.hostname ?? "";
  if (host !== "127.0.0.1" && host !== "localhost") return false;
  return new URLSearchParams(window.location?.search ?? "").get("mailGuideTest") === "1";
}

/** Returns the active manifest, merging the guarded test seam when enabled in browser tests. */
export function getActiveMailGuideShots(): Record<string, MailGuideShot> {
  if (!canReadTestSeam()) return MAIL_GUIDE_SHOTS;
  const injected = (window as unknown as { __ccMailGuideShots?: Record<string, unknown> }).__ccMailGuideShots;
  if (!injected || typeof injected !== "object") return MAIL_GUIDE_SHOTS;
  const merged: Record<string, MailGuideShot> = { ...MAIL_GUIDE_SHOTS };
  for (const [key, val] of Object.entries(injected)) {
    if (val === null) {
      delete merged[key];
      continue;
    }
    const valid = validateMailGuideShot(val, true);
    if (valid) merged[key] = valid;
  }
  return merged;
}

/** Looks up a validated guide screenshot for a provider step, always returning null if screenshots are disallowed. */
export function getMailGuideShot(
  provider: Pick<MailProvider, "id" | "screenshotsAllowed">,
  stepNumber: number,
  shotsOverride?: Record<string, MailGuideShot>,
): MailGuideShot | null {
  if (!provider.screenshotsAllowed) return null;
  const map = shotsOverride ?? getActiveMailGuideShots();
  const entry = map[mailGuideShotKey(provider.id, stepNumber)];
  if (!entry) return null;
  return validateMailGuideShot(entry, shotsOverride === undefined && canReadTestSeam());
}

/** True when at least one step on the provider's guide screen falls back to an illustration. */
export function hasIllustrationStep(
  provider: Pick<MailProvider, "id" | "screenshotsAllowed" | "steps">,
  shotsOverride?: Record<string, MailGuideShot>,
): boolean {
  return provider.steps.some((s) => !getMailGuideShot(provider, s.number, shotsOverride));
}

const SHORT_MONTHS = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const FULL_MONTHS = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

/** Formats YYYY-MM as "November 2026" and YYYY-MM-DD as "1 Dec 2026" without timezone drift. */
export function formatMailGuideDate(capturedOn: string): string {
  const s = capturedOn.trim();
  const ym = /^(\d{4})-(\d{2})$/.exec(s);
  if (ym) {
    const year = Number(ym[1]);
    const month = Number(ym[2]);
    if (month >= 1 && month <= 12) return `${FULL_MONTHS[month - 1]} ${year}`;
  }
  const ymd = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s);
  if (ymd) {
    const year = Number(ymd[1]);
    const month = Number(ymd[2]);
    const day = Number(ymd[3]);
    if (month >= 1 && month <= 12 && day >= 1 && day <= 31) return `${day} ${SHORT_MONTHS[month - 1]} ${year}`;
  }
  return s;
}

/** Builds the plain-English capture caption under a guide screenshot. */
export function formatMailGuideCaption(capturedOn: string): string {
  const s = capturedOn.trim();
  if (/^\d{4}-\d{2}-\d{2}$/.test(s)) {
    return `Screenshot taken on ${formatMailGuideDate(s)}. The page may have changed.`;
  }
  return `Screenshot from ${formatMailGuideDate(s)}. The page may have changed.`;
}
