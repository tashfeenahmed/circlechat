// SPDX-License-Identifier: AGPL-3.0-only
// Parse optional hosting status fields from the control plane's hosted state.
// Absent fields (older control planes) always produce empty/false values.

export const RESIZE_RUNNING_TEXT = "Moving to a bigger server. About 2 minutes.";

export interface UpgradeQuestion {
  /** What the control plane says: the new price, what is charged and when, how long the workspace is offline. */
  lines: string[];
  /** A yearly upgrade is charged at once: sent back, so the charge is the amount shown. */
  prorationDate?: number;
  /** The amount could not be loaded and would be charged at once: the billing page asks instead. */
  billingPage?: boolean;
}

const euro = (cents: number) => `€${cents % 100 ? (cents / 100).toFixed(2) : cents / 100}`;

/** The question when the control plane has no preview: only what is true for every customer. */
export function upgradeWithoutPreview(
  plan: { label: string; monthly: number; totalCents?: number; perMonthCents?: number },
  yearly: boolean,
): UpgradeQuestion {
  const offline = "Your workspace moves to a bigger server. It is offline for about 1 to 2 minutes.";
  if (yearly) {
    const price = plan.totalCents && plan.perMonthCents ? [`${plan.label} costs ${euro(plan.totalCents)} a year (${euro(plan.perMonthCents)} a month).`] : [];
    return {
      lines: [...price, "The difference for the rest of your year is charged when you confirm. In a free trial nothing is charged before it ends.", "You see the amount on the billing page first.", offline],
      billingPage: true,
    };
  }
  const price = `€${plan.monthly}`;
  return {
    lines: [
      `${plan.label} costs ${price} a month.`,
      `Nothing is charged now. Your next payment is ${price}. If your free trial is over, the difference for the days until then is added.`,
      offline,
    ],
  };
}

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
