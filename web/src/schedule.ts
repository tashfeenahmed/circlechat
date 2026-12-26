// SPDX-License-Identifier: AGPL-3.0-only
// Client-side cron parsing, friendly schedule picker conversion, time zone list and next-run preview.

export type Cron = [Set<number>, Set<number>, Set<number>, Set<number>, Set<number>];

const pad2 = (n: number) => String(n).padStart(2, "0");
const WEEKDAYS: Record<string, number> = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };
const SHORT_DAYS = ["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"];
const PLURAL_DAYS = ["Sundays", "Mondays", "Tuesdays", "Wednesdays", "Thursdays", "Fridays", "Saturdays"];
const MONTH_NAMES = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
/** In the day field: "L", the last day of the month. */
const LAST = 0;
/** In the weekday field: "5L", the last Friday of the month, is kept as 10 + 5. */
const LAST_WEEKDAY = 10;
const dtfCache = new Map<string, Intl.DateTimeFormat>();

export function browserTimeZone(): string {
  try {
    return Intl.DateTimeFormat().resolvedOptions().timeZone || "";
  } catch {
    return "";
  }
}

let cachedZones: string[] | null = null;
export function supportedTimeZones(): string[] {
  if (cachedZones) return cachedZones;
  try {
    const fn = (Intl as any).supportedValuesOf;
    if (typeof fn === "function") {
      const list = fn("timeZone") as string[];
      if (Array.isArray(list) && list.length) {
        cachedZones = list.includes("UTC") ? list : ["UTC", ...list];
        return cachedZones;
      }
    }
  } catch {}
  cachedZones = ["UTC", "Europe/Dublin", "Europe/London", "Europe/Berlin", "America/New_York", "America/Chicago", "America/Los_Angeles", "Asia/Tokyo", "Australia/Sydney"];
  return cachedZones;
}

export function parseCron(expr: string): Cron {
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) throw new Error("Schedule needs 5 fields: minute hour day month weekday");
  const ranges: [number, number][] = [
    [0, 59],
    [0, 23],
    [1, 31],
    [1, 12],
    [0, 7],
  ];
  return f.map((field, i) => {
    const [lo, hi] = ranges[i];
    const set = new Set<number>();
    for (const part of field.split(",")) {
      // the last day of the month, or the last Friday of it
      if (i === 2 && /^L$/i.test(part)) {
        set.add(LAST);
        continue;
      }
      if (i === 4 && /^[0-7]L$/i.test(part)) {
        set.add(LAST_WEEKDAY + (Number(part[0]) % 7));
        continue;
      }
      const [base, stepS] = part.split("/");
      const step = stepS ? Number(stepS) : 1;
      if (!Number.isInteger(step) || step < 1) throw new Error(`Bad step in "${part}"`);
      let a = lo,
        b = hi;
      if (base !== "*") {
        const [x, y] = base.split("-").map(Number);
        if (!Number.isInteger(x) || (y !== undefined && !Number.isInteger(y))) throw new Error(`Bad value "${part}"`);
        a = x;
        b = y ?? (stepS ? hi : x);
      }
      if (a < lo || b > hi || a > b) throw new Error(`"${part}" is out of range ${lo}-${hi}`);
      for (let v = a; v <= b; v += step) set.add(i === 4 && v === 7 ? 0 : v);
    }
    return set;
  }) as Cron;
}

interface ZonedParts {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  weekday: number;
}

function partsFormatter(tz: string): Intl.DateTimeFormat {
  let fmt = dtfCache.get(tz);
  if (!fmt) {
    fmt = new Intl.DateTimeFormat("en-US", {
      timeZone: tz,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      weekday: "short",
      hourCycle: "h23",
    });
    if (dtfCache.size > 100) dtfCache.clear();
    dtfCache.set(tz, fmt);
  }
  return fmt;
}

export function zonedParts(d: Date, tz = ""): ZonedParts {
  if (!tz) return { year: d.getFullYear(), month: d.getMonth() + 1, day: d.getDate(), hour: d.getHours(), minute: d.getMinutes(), weekday: d.getDay() };
  const parts = partsFormatter(tz).formatToParts(d);
  let year = 0,
    month = 0,
    day = 0,
    hour = 0,
    minute = 0,
    weekday = 0;
  for (const p of parts) {
    if (p.type === "year") year = Number(p.value);
    else if (p.type === "month") month = Number(p.value);
    else if (p.type === "day") day = Number(p.value);
    else if (p.type === "hour") hour = Number(p.value) % 24;
    else if (p.type === "minute") minute = Number(p.value);
    else if (p.type === "weekday") weekday = WEEKDAYS[p.value] ?? 0;
  }
  return { year, month, day, hour, minute, weekday };
}

function wallKey(p: ZonedParts): string {
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
}

/** Does this day fit the day, month and weekday fields? */
function dayFits(c: Cron, p: ZonedParts): boolean {
  if (!c[3].has(p.month)) return false;
  const lastDay = new Date(Date.UTC(p.year, p.month, 0)).getUTCDate();
  if (!c[2].has(p.day) && !(c[2].has(LAST) && p.day === lastDay)) return false;
  return c[4].has(p.weekday) || (c[4].has(LAST_WEEKDAY + p.weekday) && p.day > lastDay - 7);
}

export function nextRun(expr: string, tz = "", after: Date = new Date(), untilTs = 0): Date | null {
  const c = parseCron(expr);
  let t = Math.floor(after.getTime() / 60_000) * 60_000 + 60_000;
  const maxLimit = after.getTime() + 5 * 366 * 86400_000;
  const limit = untilTs > 0 ? Math.min(untilTs, maxLimit) : maxLimit;
  while (t <= limit) {
    const p = zonedParts(new Date(t), tz);
    if (!dayFits(c, p)) {
      t += (p.hour < 22 ? (22 - p.hour) * 60 - p.minute : 60 - p.minute) * 60_000;
      continue;
    }
    if (!c[1].has(p.hour)) {
      const step = p.minute < 30 ? 30 - p.minute : 60 - p.minute;
      t += step * 60_000;
      continue;
    }
    if (!c[0].has(p.minute)) {
      t += 60_000;
      continue;
    }
    const wk = wallKey(p);
    if (wallKey(zonedParts(new Date(t - 3600_000), tz)) === wk || wallKey(zonedParts(new Date(t - 1800_000), tz)) === wk) {
      t += 60_000;
      continue;
    }
    return new Date(t);
  }
  return null;
}

/** A cron schedule in words, or "" when there is no short way to say it. */
function cronWords(expr: string): string {
  const [minF, hourF, domF, monF, dowF] = expr.trim().split(/\s+/);
  const c = parseCron(expr);
  const every = /^(?:\*|0)\/(\d+)$/;
  const anyDay = domF === "*" && monF === "*" && dowF === "*";
  if (anyDay && hourF === "*" && every.test(minF)) return 60 % Number(every.exec(minF)![1]) ? "" : `Every ${every.exec(minF)![1]} minutes`;
  if (!/^\d+$/.test(minF)) return "";
  const minute = pad2(Number(minF));
  if (anyDay && hourF === "*") return `Every hour at :${minute}`;
  if (anyDay && every.test(hourF) && Number(minF) === 0) return 24 % Number(every.exec(hourF)![1]) ? "" : `Every ${every.exec(hourF)![1]} hours`;
  if (hourF === "*" || c[1].size > 6) return "";
  const time = [...c[1]].sort((a, b) => a - b).map((h) => `${pad2(h)}:${minute}`).join(", ");
  if (/^\d+$/.test(monF) && /^\d+$/.test(domF) && dowF === "*") return `Every year on ${Number(domF)} ${MONTH_NAMES[Number(monF) - 1]} at ${time}`;
  if (monF !== "*") return "";
  if (dowF === "*") {
    if (domF === "*") return `Every day at ${time}`;
    if (c[2].size === 1 && c[2].has(LAST)) return `Last day of every month at ${time}`;
    return /^\d+$/.test(domF) ? `Monthly on day ${Number(domF)} at ${time}` : "";
  }
  const days = [1, 2, 3, 4, 5, 6, 0].filter((d) => c[4].has(d));
  const last = [1, 2, 3, 4, 5, 6, 0].filter((d) => c[4].has(LAST_WEEKDAY + d));
  if (last.length) return domF === "*" && last.length === 1 && !days.length ? `Last ${PLURAL_DAYS[last[0]].slice(0, -1)} of every month at ${time}` : "";
  const nth = ["1-7", "8-14", "15-21", "22-28"].indexOf(domF);
  if (nth >= 0 && days.length === 1) return `${["First", "Second", "Third", "Fourth"][nth]} ${PLURAL_DAYS[days[0]].slice(0, -1)} of every month at ${time}`;
  if (domF !== "*") return "";
  if (days.length === 7) return `Every day at ${time}`;
  if (days.length === 5 && !c[4].has(0) && !c[4].has(6)) return `Weekdays at ${time}`;
  if (days.length === 1) return `${PLURAL_DAYS[days[0]]} at ${time}`;
  return `${days.map((d) => SHORT_DAYS[d]).join(", ")} at ${time}`;
}

/** Plain-English summary of a 5-field cron schedule, optionally with time zone. */
export function describeCron(expr: string, tz = ""): string {
  let words = "";
  try {
    words = cronWords(expr);
  } catch {}
  return `${words || expr.trim()}, ${tz || "server time"}`;
}

export function formatInZone(ts: number, tz = ""): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz || undefined,
    weekday: "short",
    day: "numeric",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
    hourCycle: "h23",
  }).formatToParts(new Date(ts));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}, ${pad2(Number(get("hour")) % 24)}:${get("minute")}`;
}

export function formatDateInZone(ts: number, tz = ""): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tz || undefined,
    weekday: "short",
    day: "numeric",
    month: "short",
  }).formatToParts(new Date(ts));
  const get = (t: string) => parts.find((p) => p.type === t)?.value ?? "";
  return `${get("weekday")} ${get("day")} ${get("month")}`;
}

/** Convert "YYYY-MM-DDTHH:MM" interpreted in `tz` to UTC epoch milliseconds. */
export function zonedLocalToEpoch(localIso: string, tz = ""): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})(?::(\d{2}))?$/.exec(localIso.trim());
  if (!m) return NaN;
  const [, yS, moS, dS, hS, miS, sS] = m;
  const y = Number(yS),
    mo = Number(moS),
    d = Number(dS),
    h = Number(hS),
    mi = Number(miS),
    sec = Number(sS ?? 0);
  if (!tz) return new Date(y, mo - 1, d, h, mi, sec, 0).getTime();
  // Two-pass offset refinement handles DST transitions accurately.
  const target = Date.UTC(y, mo - 1, d, h, mi, sec);
  let guess = target;
  for (let i = 0; i < 3; i++) {
    const p = zonedParts(new Date(guess), tz);
    const actual = Date.UTC(p.year, p.month - 1, p.day, p.hour, p.minute, sec);
    const diff = target - actual;
    if (diff === 0) break;
    guess += diff;
  }
  return guess;
}

/** Format an epoch timestamp as "YYYY-MM-DDTHH:MM" in `tz` for <input type="datetime-local">. */
export function epochToZonedLocal(ts: number, tz = ""): string {
  if (!ts) return "";
  const p = zonedParts(new Date(ts), tz);
  return `${p.year}-${pad2(p.month)}-${pad2(p.day)}T${pad2(p.hour)}:${pad2(p.minute)}`;
}

// ---------------------------------------------------------------- friendly picker
export type ScheduleMode = "once" | "hourly" | "daily" | "weekdays" | "weekly" | "monthly" | "custom";
export const MAX_ONE_OFF_MS = 366 * 86400_000;

export interface PickerState {
  mode: ScheduleMode;
  minute: number;
  time: string; // "HH:MM"
  days: number[]; // 0-6 (Sun=0)
  dom: number; // 1-31, 0 = the last day
  custom: string;
}

export const DAY_OPTIONS: [number, string][] = [
  [1, "Mon"],
  [2, "Tue"],
  [3, "Wed"],
  [4, "Thu"],
  [5, "Fri"],
  [6, "Sat"],
  [0, "Sun"],
];

export type WatchInterval = "15m" | "30m" | "1h" | "6h" | "24h";

export const WATCH_INTERVAL_OPTIONS: [WatchInterval, string][] = [
  ["15m", "Every 15 minutes"],
  ["30m", "Every 30 minutes"],
  ["1h", "Every hour"],
  ["6h", "Every 6 hours"],
  ["24h", "Every 24 hours"],
];

export const WATCH_EVERY_LABEL: Record<WatchInterval, string> = {
  "15m": "Every 15 minutes",
  "30m": "Every 30 minutes",
  "1h": "Every hour",
  "6h": "Every 6 hours",
  "24h": "Every 24 hours",
};

export const WATCH_CHECK_LABEL: Record<WatchInterval, string> = {
  "15m": "Checks every 15 minutes",
  "30m": "Checks every 30 minutes",
  "1h": "Checks every hour",
  "6h": "Checks every 6 hours",
  "24h": "Checks every 24 hours",
};

export function cronToPicker(expr: string): PickerState {
  const fallback: PickerState = { mode: "custom", minute: 0, time: "08:00", days: [1], dom: 1, custom: expr };
  const f = expr.trim().split(/\s+/);
  if (f.length !== 5) return fallback;
  try {
    const c = parseCron(expr);
    const [minF, hourF, domF, monF, dowF] = f;
    if (/^\d+$/.test(minF) && hourF === "*" && domF === "*" && monF === "*" && dowF === "*") {
      return { mode: "hourly", minute: Number(minF), time: `08:${pad2(Number(minF))}`, days: [1], dom: 1, custom: expr };
    }
    if (/^\d+$/.test(minF) && /^\d+$/.test(hourF) && monF === "*") {
      const minute = Number(minF);
      const time = `${pad2(Number(hourF))}:${pad2(minute)}`;
      if (domF === "*" && dowF === "*") return { mode: "daily", minute, time, days: [1], dom: 1, custom: expr };
      if (domF === "*" && dowF !== "*") {
        const days = [1, 2, 3, 4, 5, 6, 0].filter((d) => c[4].has(d));
        if (days.length === 5 && [1, 2, 3, 4, 5].every((d) => c[4].has(d))) {
          return { mode: "weekdays", minute, time, days: [1, 2, 3, 4, 5], dom: 1, custom: expr };
        }
        return { mode: "weekly", minute, time, days: days.length ? days : [1], dom: 1, custom: expr };
      }
      if (/^L$/i.test(domF) && dowF === "*") return { mode: "monthly", minute, time, days: [1], dom: LAST, custom: expr };
      if (/^\d+$/.test(domF) && dowF === "*") {
        return { mode: "monthly", minute, time, days: [1], dom: Number(domF), custom: expr };
      }
    }
  } catch {}
  return fallback;
}

export function pickerToCron(p: PickerState): string {
  const [hS, mS] = (p.time || "08:00").split(":");
  const h = Math.max(0, Math.min(23, Number(hS) || 0));
  const m = Math.max(0, Math.min(59, Number(mS) || 0));
  switch (p.mode) {
    case "once":
      return "";
    case "hourly":
      return `${Math.max(0, Math.min(59, Number(p.minute) || 0))} * * * *`;
    case "daily":
      return `${m} ${h} * * *`;
    case "weekdays":
      return `${m} ${h} * * 1-5`;
    case "weekly": {
      const list = p.days.length ? p.days : [1];
      return `${m} ${h} * * ${list.join(",")}`;
    }
    case "monthly": {
      const dom = Math.max(1, Math.min(31, Number(p.dom) || 1));
      return `${m} ${h} ${p.dom === LAST ? "L" : dom} * *`;
    }
    case "custom":
      return p.custom;
  }
}
