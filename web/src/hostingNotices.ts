// SPDX-License-Identifier: AGPL-3.0-only
// Parse optional hosting status fields from the control plane's hosted state.
// Absent fields (older control planes) always produce empty/false values.

export const RESIZE_RUNNING_TEXT = "Moving to a bigger server. About 2 minutes.";
export const RESIZE_CONFLICT_TEXT = "A move to a bigger server is already running.";

export interface HostingNoticeState {
  paymentFailedUntil: string | null;
  paymentFailedDate: string | null;
  resizeRunning: boolean;
}

export const EMPTY_HOSTING_NOTICES: HostingNoticeState = {
  paymentFailedUntil: null,
  paymentFailedDate: null,
  resizeRunning: false,
};

export function formatHostingDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const s = raw.trim();
  if (!s) return null;
  const normalized = /^\d{4}-\d{2}-\d{2}$/.test(s)
    ? `${s}T00:00:00Z`
    : s.includes("T")
      ? s
      : s.replace(" ", "T") + "Z";
  const d = new Date(normalized);
  if (Number.isNaN(d.getTime())) return null;
  return d.toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
}

export function paymentFailedText(date: string): string {
  return `Payment failed. Update your card by ${date}.`;
}

export function parseHostingNotices(state: unknown): HostingNoticeState {
  if (!state || typeof state !== "object") return EMPTY_HOSTING_NOTICES;
  const obj = state as Record<string, unknown>;
  const paymentFailedDate = formatHostingDate(obj.payment_failed_until);
  return {
    paymentFailedUntil: paymentFailedDate && typeof obj.payment_failed_until === "string" ? obj.payment_failed_until.trim() : null,
    paymentFailedDate,
    resizeRunning: obj.resize_running === true,
  };
}
