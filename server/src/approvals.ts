// SPDX-License-Identifier: AGPL-3.0-only
// Workspace approval mode ("Ask first" vs "Work on its own") and admin always-ask guard rails.
import type { DB } from "./db.ts";
import { getSetting, json, setSetting } from "./db.ts";
import type { Agent } from "./services.ts";
import { innerCalls, outward } from "./outward.ts";

export type ToolDecision = "allow" | "ask" | "block" | "off";

export interface AlwaysAskRule {
  id: string;
  kind: "tool" | "tag";
  value: string;
  label?: string;
}

export const DEFAULT_ALWAYS_ASK_RULES: readonly AlwaysAskRule[] = [
  { id: "preset_email_send", kind: "tool", value: "email_send", label: "Emails, texts, invites and sharing with people" },
  { id: "preset_browser_fill_login", kind: "tool", value: "browser_fill_login", label: "Fill a saved website login" },
  { id: "preset_browser_fill_code", kind: "tool", value: "browser_fill_code", label: "Fill a website 2FA code" },
  { id: "preset_browser_upload", kind: "tool", value: "browser_upload", label: "Upload a file to a website" },
  { id: "preset_tag_destructive", kind: "tag", value: "destructive", label: "Deleting or destructive actions" },
  { id: "preset_tag_payment", kind: "tag", value: "payment", label: "Payments, refunds and transfers" },
];

const MAX_ALWAYS_ASK_RULES = 100;
const DESTRUCTIVE_NAME_RE = /(?:^|_)(delete|destroy|remove|purge|drop|wipe|terminate|erase|revoke)(?:_|$)/i;
const PAYMENT_NAME_RE = /(?:^|_)(pay|payment|charge|refund|transfer|payout|wire|withdraw|capture_payment|create_charge|create_refund|create_payout|create_transfer|send_money|billing_charge)(?:_|$)/i;
const PAYMENT_HTTP_RE = /(?:^|_)(stripe|paddle|paypal)_(post|put|patch|delete)$/i;
const PAYMENT_TAGS = new Set(["payment", "payments", "billing", "refund", "transfer", "payout", "financial"]);
const DESTRUCTIVE_TAGS = new Set(["destructive", "destructivehint", "delete", "danger"]);

export function getAutoApprovalsEnabled(db: DB): boolean {
  return getSetting(db, "auto_approvals_enabled") !== "0";
}

export function setAutoApprovalsEnabled(db: DB, enabled: boolean): void {
  setSetting(db, "auto_approvals_enabled", enabled ? "1" : "0");
}

export function getAlwaysAskRules(db: DB): AlwaysAskRule[] {
  const raw = getSetting(db, "always_ask_rules");
  if (raw === undefined) return DEFAULT_ALWAYS_ASK_RULES.map((r) => ({ ...r }));
  const parsed = json<unknown>(raw, null);
  if (!Array.isArray(parsed)) return DEFAULT_ALWAYS_ASK_RULES.map((r) => ({ ...r }));
  return normalizeAlwaysAskRules(parsed);
}

export function normalizeAlwaysAskRules(raw: unknown[]): AlwaysAskRule[] {
  const seen = new Set<string>();
  const out: AlwaysAskRule[] = [];
  for (const item of raw) {
    if (!item || typeof item !== "object") continue;
    const rec = item as Record<string, unknown>;
    const kind = rec.kind === "tag" ? "tag" : rec.kind === "tool" ? "tool" : null;
    if (!kind) continue;
    const value = String(rec.value ?? "")
      .trim()
      .toLowerCase()
      .replace(/[^a-z0-9_.:-]/g, "")
      .slice(0, 80);
    if (!value) continue;
    const key = `${kind}:${value}`;
    if (seen.has(key)) continue;
    seen.add(key);
    // our own presets keep our words, also in a list that was saved some time ago
    const preset = DEFAULT_ALWAYS_ASK_RULES.find((d) => d.id === rec.id && d.kind === kind && d.value === value);
    const label = preset?.label ? preset.label : typeof rec.label === "string" ? rec.label.replace(/\s*[—–]\s*/g, ", ").trim().slice(0, 120) : "";
    const idStr = typeof rec.id === "string" && rec.id.trim() ? rec.id.trim().slice(0, 64) : `rule_${kind}_${value}`;
    out.push(label ? { id: idStr, kind, value, label } : { id: idStr, kind, value });
    if (out.length >= MAX_ALWAYS_ASK_RULES) break;
  }
  return out;
}

export function saveAlwaysAskRules(db: DB, raw: unknown[]): AlwaysAskRule[] {
  if (!Array.isArray(raw)) throw new Error("alwaysAskRules must be a list");
  if (raw.length > MAX_ALWAYS_ASK_RULES) throw new Error(`At most ${MAX_ALWAYS_ASK_RULES} always-ask rules are allowed`);
  const clean = normalizeAlwaysAskRules(raw);
  setSetting(db, "always_ask_rules", JSON.stringify(clean));
  return clean;
}

export function resetAlwaysAskRules(db: DB): AlwaysAskRule[] {
  const defaults = DEFAULT_ALWAYS_ASK_RULES.map((r) => ({ ...r }));
  setSetting(db, "always_ask_rules", JSON.stringify(defaults));
  return defaults;
}

export function matchesAlwaysAsk(
  tool: { name: string; policyTool?: string; category?: string; tags?: string[]; args?: unknown; http?: { method: string; host: string } },
  rules: readonly AlwaysAskRule[],
): AlwaysAskRule | null {
  const nameLow = String(tool.name ?? "").trim().toLowerCase();
  const policyLow = String(tool.policyTool ?? tool.name ?? "").trim().toLowerCase();
  const cat = String(tool.category ?? "").toLowerCase();
  const normTags = new Set(
    (Array.isArray(tool.tags) ? tool.tags : [])
      .map((t) => String(t).trim().toLowerCase())
      .filter(Boolean)
      .flatMap((t) => (t.endsWith("hint") ? [t, t.slice(0, -4)] : [t])),
  );

  for (const r of rules) {
    const val = r.value.toLowerCase();
    if (!val) continue;
    if (r.kind === "tool") {
      if (nameLow === val || policyLow === val) return r;
      // a connected app sends as a person: the same rule as our own email_send. (email_reply is the agent's own mailbox
      // and only answers the sender.)
      if (val === "email_send" && nameLow !== "email_reply" && outward({ name: tool.policyTool ?? tool.name, category: cat, args: tool.args, http: tool.http })) return r;
      continue;
    }
    // Tag rules never block/gate purely read-only tools.
    if (cat === "read") continue;
    if (val === "destructive") {
      if (cat === "danger") return r;
      for (const t of normTags) if (DESTRUCTIVE_TAGS.has(t)) return r;
      if (DESTRUCTIVE_NAME_RE.test(nameLow) || DESTRUCTIVE_NAME_RE.test(policyLow)) return r;
      continue;
    }
    if (val === "payment") {
      for (const t of normTags) if (PAYMENT_TAGS.has(t)) return r;
      if (
        PAYMENT_NAME_RE.test(nameLow) ||
        PAYMENT_NAME_RE.test(policyLow) ||
        PAYMENT_HTTP_RE.test(nameLow) ||
        PAYMENT_HTTP_RE.test(policyLow)
      ) {
        return r;
      }
      continue;
    }
    if (normTags.has(val) || nameLow.includes(val) || policyLow.includes(val)) {
      return r;
    }
  }
  // a tool that runs other tools is as careful as the tools it runs
  if (cat !== "read" && cat !== "core")
    for (const c of innerCalls(tool.args)) {
      const r = matchesAlwaysAsk({ name: c.name, category: "write", args: c.args }, rules);
      if (r) return r;
    }
  return null;
}

/**
 * Resolve final tool execution decision given:
 * - rule: the tool's effective policy/default (allow | ask | block | off)
 * - autonomy: agent's mode (ask | act | auto)
 * - autoEnabled: workspace-level admin switch "Agents may work without approvals"
 * - alwaysAskMatched: whether the tool matches the workspace always-ask list
 */
export function resolveToolApproval(input: {
  rule: ToolDecision;
  autonomy: Agent["autonomy"];
  autoEnabled: boolean;
  alwaysAskMatched: boolean;
}): { action: ToolDecision; autoBypassed: boolean } {
  if (input.rule === "off") return { action: "off", autoBypassed: false };
  if (input.rule === "block") return { action: "block", autoBypassed: false };
  if (input.rule === "allow") return { action: "allow", autoBypassed: false };
  // rule === "ask"
  if (input.autonomy === "auto" && input.autoEnabled && !input.alwaysAskMatched) {
    return { action: "allow", autoBypassed: true };
  }
  return { action: "ask", autoBypassed: false };
}
