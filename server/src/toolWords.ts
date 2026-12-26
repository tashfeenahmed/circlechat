// SPDX-License-Identifier: AGPL-3.0-only
// What a tool call does, in words for a person: the title of an approval card, the email it wants to
// send, and the other things it says. People never have to read a tool name such as gmail_send_email.
import { wordsOf } from "./outward.ts";

export interface EmailPreview {
  from?: string;
  to: string[];
  cc?: string[];
  bcc?: string[];
  subject: string;
  body: string;
  attachments?: string[];
}
export interface CardField {
  label: string;
  value: string;
}
export interface CardWords {
  /** "send an email" */
  action: string;
  emailPreview?: EmailPreview;
  fields?: CardField[];
  note?: string;
}

const MAX_TEXT = 40_000;
const oneLine = (v: unknown, max = 300) => String(v ?? "").replace(/\s+/g, " ").trim().slice(0, max);

/** Readable text from an HTML mail. Links keep their address, so nobody approves a link they can't see. */
export function htmlToText(html: string): string {
  return html
    .replace(/<(style|script|head|title)\b[\s\S]*?<\/\1\s*>/gi, "")
    .replace(/<a\b[^>]*?href\s*=\s*["']?([^"'\s>]+)["']?[^>]*>([\s\S]*?)<\/a\s*>/gi, (_, href, t) => {
      const label = t.replace(/<[^>]+>/g, "").trim();
      const url = href.replace(/^mailto:/i, "");
      return !label || label === url ? url : `${label} (${url})`;
    })
    .replace(/<li\b[^>]*>/gi, "\n- ")
    .replace(/<br\s*\/?>/gi, "\n")
    .replace(/<\/(p|div|h[1-6]|tr|table|ul|ol|blockquote)\s*>/gi, "\n")
    .replace(/<[^>]+>/g, "")
    .replace(/&nbsp;|&#160;/gi, " ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&quot;/gi, '"')
    .replace(/&#(\d+);/g, (_, n) => (Number(n) > 0 && Number(n) < 0x110000 ? String.fromCodePoint(Number(n)) : ""))
    .replace(/&#x([0-9a-f]+);/gi, (_, n) => (parseInt(n, 16) > 0 && parseInt(n, 16) < 0x110000 ? String.fromCodePoint(parseInt(n, 16)) : ""))
    .replace(/&amp;/gi, "&")
    .replace(/[ \t]+\n/g, "\n")
    .replace(/\n{3,}/g, "\n\n")
    .trim();
}
const readable = (s: string) => (/<(?:p|br|div|a|b|strong|em|ul|ol|li|table|html|body|span|h[1-6])\b[^>]*>/i.test(s) ? htmlToText(s) : s);
const capped = (s: string) => (s.length > MAX_TEXT ? `${s.slice(0, MAX_TEXT)}\n\n[There is more. Open Details to see all of it.]` : s);

// ---------------------------------------------------------------- one value, one label
const LABELS: Record<string, string> = {
  summary: "Title", title: "Title", start: "Starts", start_datetime: "Starts", start_time: "Starts", start_date: "Starts", start_date_time: "Starts",
  end: "Ends", end_datetime: "Ends", end_time: "Ends", end_date: "Ends", end_date_time: "Ends", attendees: "Guests", timezone: "Time zone", time_zone: "Time zone",
  location: "Place", description: "Text", body: "Text", content: "Text", text: "Text", text_content: "Text", markdown_text: "Text", message_body: "Text", comment: "Text",
  repo: "Repository", repository: "Repository", owner: "Account", name: "Name", file_name: "File name", path: "Address", channel: "Channel", number: "Number", issue_number: "Number", q: "Search",
  head: "From branch", base: "To branch", email_address: "Person", email_message: "Message", send_updates: "Tell the guests",
};
/** Settings that say nothing to a person who decides, and ids. "Details" shows everything. */
const QUIET = new Set("is_html user_id include_signature save_to_sent_items fields format mime_type supports_all_drives use_domain_admin_access calendar_id".split(" "));
const snake = (k: string) => wordsOf(k).join("_");
const isId = (k: string) => /(?:^|_)(?:id|ids|uid|uuid|sha|etag|token)$/.test(k);
const labelOf = (k: string) => LABELS[k] ?? (k.charAt(0).toUpperCase() + k.slice(1)).replace(/_/g, " ");
const MONTHS = "Jan Feb Mar Apr May Jun Jul Aug Sep Oct Nov Dec".split(" ");

/** "2026-12-05T10:00:00Z" -> "Sat 5 Dec 2026, 10:00 (UTC)". The same clock time as in the call. */
export function readableTime(s: string): string {
  const m = /^(\d{4})-(\d\d)-(\d\d)(?:[T ](\d\d):(\d\d)(?::\d\d(?:\.\d+)?)?\s*(Z|[+-]\d\d:?\d\d)?)?$/.exec(s.trim());
  if (!m) return s;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  if (Number.isNaN(d.getTime())) return s;
  const day = `${["Sun", "Mon", "Tue", "Wed", "Thu", "Fri", "Sat"][d.getUTCDay()]} ${d.getUTCDate()} ${MONTHS[d.getUTCMonth()]} ${d.getUTCFullYear()}`;
  return m[4] ? `${day}, ${m[4]}:${m[5]}${m[6] ? (m[6] === "Z" ? " (UTC)" : ` (UTC${m[6]})`) : ""}` : day;
}
function valueOf(v: unknown, depth = 0): string {
  if (v === null || v === undefined || v === "") return "";
  if (typeof v === "boolean") return v ? "yes" : "no";
  if (typeof v === "string") return readableTime(readable(v));
  if (typeof v !== "object") return String(v);
  if (depth > 6) return "";
  if (Array.isArray(v)) {
    const list = v.map((x) => valueOf(x, depth + 1)).filter(Boolean);
    return list.join(v.some((x) => x && typeof x === "object") || list.some((x) => x.includes("\n")) ? "\n" : ", ");
  }
  const o = v as Record<string, unknown>;
  const only = o.email ?? o.dateTime ?? o.address ?? o.plain_text;
  if (typeof only === "string") return readableTime(only);
  return Object.entries(o)
    .filter(([k]) => !isId(snake(k)) && k !== "type" && k !== "object")
    .map(([k, x]) => {
      const t = valueOf(x, depth + 1);
      return !t ? "" : /^(text|content|rich_text|paragraph|children|title|properties|emailAddress|message|parent)$/.test(k) ? t : `${labelOf(snake(k))}: ${t}`;
    })
    .filter(Boolean)
    .join("\n");
}
export function fieldsOf(args: unknown, skip: Set<string> = new Set()): CardField[] {
  if (!args || typeof args !== "object" || Array.isArray(args)) return [];
  const out: CardField[] = [];
  for (const [key, v] of Object.entries(args as object)) {
    const k = snake(key);
    if (skip.has(key) || QUIET.has(k) || isId(k)) continue;
    const value = capped(valueOf(v));
    if (value) out.push({ label: labelOf(k), value });
  }
  return out;
}

// ---------------------------------------------------------------- an email
const pickKeys = {
  from: ["from", "from_email", "from_address"],
  to: ["to", "recipient_email", "recipient", "recipients", "to_email", "to_emails", "to_recipients", "extra_recipients"],
  cc: ["cc", "cc_emails", "cc_recipients"],
  bcc: ["bcc", "bcc_emails", "bcc_recipients"],
  subject: ["subject"],
  body: ["body", "message_body", "html", "text", "comment", "additional_text", "content", "message", "html_body", "text_body"],
  attachments: ["attachment", "attachments", "attach"],
};
export function addresses(v: unknown): string[] {
  if (!v) return [];
  if (Array.isArray(v)) return v.flatMap(addresses);
  if (typeof v === "string") return v.split(/[,;]\s*(?=[^,;]*@)/).map((s) => oneLine(s)).filter(Boolean);
  if (typeof v === "object") {
    const o = v as any;
    return addresses(o.emailAddress ?? o.email_address ?? o.address ?? o.email ?? o.recipients ?? "");
  }
  return [];
}
const fileNames = (v: unknown): string[] =>
  (Array.isArray(v) ? v : v ? [v] : []).map((x: any) => oneLine(typeof x === "string" ? x.split("/").pop() : (x?.name ?? x?.filename ?? x?.file_name ?? "a file"), 120)).filter(Boolean);

/** The email in these arguments. `rest`: the keys that are not part of it. */
export function emailOf(args: any): { email: EmailPreview; rest: Record<string, unknown> } {
  const src: Record<string, unknown> = args && typeof args === "object" ? { ...(args.message && typeof args.message === "object" ? args.message : {}), ...args } : {};
  if (src.message && typeof src.message === "object") delete src.message;
  const got: Record<string, unknown[]> = {};
  const rest: Record<string, unknown> = {};
  for (const [key, v] of Object.entries(src)) {
    const k = snake(key);
    const part = Object.entries(pickKeys).find(([, names]) => names.includes(k))?.[0];
    if (!part) rest[key] = v;
    else if (v !== undefined && v !== null && v !== "") (got[part] ??= []).push(v);
  }
  const text = (v: unknown) => (v && typeof v === "object" ? String((v as any).content ?? (v as any).text ?? valueOf(v)) : String(v ?? ""));
  const bodies = [...new Set((got.body ?? []).map((v) => readable(text(v))))].filter(Boolean);
  const cc = addresses(got.cc);
  const bcc = addresses(got.bcc);
  const attachments = (got.attachments ?? []).flatMap(fileNames);
  const from = addresses(got.from)[0];
  return {
    email: {
      ...(from ? { from } : {}),
      to: [...new Set(addresses(got.to))],
      ...(cc.length ? { cc } : {}),
      ...(bcc.length ? { bcc } : {}),
      subject: oneLine(got.subject?.[0], 500),
      body: capped(bodies.join("\n\n")),
      ...(attachments.length ? { attachments } : {}),
    },
    rest,
  };
}

/** One mail as the apps send it back (Gmail's own format, Microsoft's, or the catalog's short one). */
export function mailFromResult(raw: any): (EmailPreview & { fromAddr: string; date: string }) | null {
  const found = findMail(raw);
  if (!found) return null;
  const headers: any[] = found.payload?.headers ?? found.headers ?? [];
  const head = (n: string) => (Array.isArray(headers) ? String(headers.find((h) => String(h?.name).toLowerCase() === n)?.value ?? "") : "");
  const body = found.payload ? gmailText(found.payload) : "";
  const e = emailOf({ to: found.toRecipients ?? found.to, cc: found.ccRecipients ?? found.cc, bcc: found.bccRecipients ?? found.bcc, body: found.body ?? found.messageText ?? found.message_text ?? found.snippet ?? found.bodyPreview }).email;
  const cc = addresses(head("cc"));
  const bcc = addresses(head("bcc"));
  return {
    to: addresses(head("to")).length ? addresses(head("to")) : e.to,
    ...(cc.length ? { cc } : e.cc ? { cc: e.cc } : {}),
    ...(bcc.length ? { bcc } : e.bcc ? { bcc: e.bcc } : {}),
    subject: oneLine(head("subject") || found.subject, 500),
    body: body || e.body,
    fromAddr: oneLine(head("from") || addresses(found.from ?? found.sender)[0] || ""),
    date: oneLine(head("date") || found.receivedDateTime || found.messageTimestamp || "", 60),
    ...(found.payload ? { attachments: gmailFiles(found.payload) } : {}),
  };
}
function findMail(v: any, depth = 0): any {
  if (!v || typeof v !== "object" || depth > 6) return null;
  if (Array.isArray(v)) {
    for (const x of [...v].reverse()) {
      const m = findMail(x, depth + 1);
      if (m) return m;
    }
    return null;
  }
  if (v.payload?.headers || (Array.isArray(v.headers) && v.headers[0]?.name) || (typeof v.subject === "string" && (v.toRecipients || v.to || v.from || v.sender || v.messageText))) return v;
  for (const k of ["message", "messages", "data", "response_data", "draft", "value"]) {
    const m = findMail(v[k], depth + 1);
    if (m) return m;
  }
  return null;
}
const b64 = (s: unknown) => Buffer.from(String(s ?? ""), "base64url").toString("utf8");
function gmailText(p: any): string {
  const parts: any[] = [];
  const walk = (x: any, d = 0) => {
    if (!x || d > 10) return;
    if (x.body?.data && !x.filename) parts.push(x);
    for (const y of Array.isArray(x.parts) ? x.parts : []) walk(y, d + 1);
  };
  walk(p);
  const plain = parts.filter((x) => String(x.mimeType).startsWith("text/plain")).map((x) => b64(x.body.data)).join("\n").trim();
  return (plain || parts.filter((x) => String(x.mimeType).startsWith("text/html")).map((x) => htmlToText(b64(x.body.data))).join("\n")).trim();
}
function gmailFiles(p: any, d = 0): string[] {
  if (!p || d > 10) return [];
  return [...(p.filename ? [oneLine(p.filename, 120)] : []), ...(Array.isArray(p.parts) ? p.parts : []).flatMap((x: any) => gmailFiles(x, d + 1))];
}

// ---------------------------------------------------------------- the action
const OWN: Record<string, string> = {
  email_send: "send an email",
  email_reply: "answer an email",
  schedule_create: "set up a schedule",
  schedule_update: "change a schedule",
  schedule_delete: "delete a schedule",
  event_create: "watch for something in an app",
  event_delete: "stop watching for something",
  browser_upload: "upload a file to a website",
  browser_fill_login: "sign in to a website",
  browser_fill_code: "enter a sign-in code",
};
const VERBS: Record<string, string> = {
  gmail_send_message: "send an email", gmail_send_email: "send an email", outlook_send_mail: "send an email", outlook_send_email: "send an email", outlook_outlook_send_email: "send an email",
  gmail_send_draft: "send a draft", outlook_send_draft: "send a draft", gmail_reply_to_thread: "answer an email", outlook_reply_email: "answer an email", outlook_reply_all: "answer everyone on an email",
  gmail_forward_message: "forward an email", outlook_forward_message: "forward an email",
  gmail_create_draft: "write a draft", outlook_create_draft: "write a draft", gmail_create_email_draft: "write a draft",
  gmail_update_vacation_settings: "change the automatic reply",
  github_create_issue: "open an issue", github_create_an_issue: "open an issue", github_comment: "post a comment", github_create_an_issue_comment: "post a comment",
  github_create_pull_request: "open a pull request", github_merge_pull_request: "merge a pull request", github_delete_branch: "delete a branch",
  googlecalendar_create_event: "create an event", gcal_create_event: "create an event", gcal_update_event: "change an event", googlecalendar_patch_event: "change an event", googlecalendar_update_event: "change an event", googlecalendar_delete_event: "delete an event",
  googledrive_create_permission: "share a file", googledrive_add_file_sharing_preference: "share a file",
  slack_send_message: "post a message",
};
const HTTP: Record<string, string> = { POST: "add or send something", PUT: "change something", PATCH: "change something", DELETE: "delete something", GET: "look something up" };

/** "Send Email" -> "send email", "Create a GitHub issue" -> "create a GitHub issue" */
function lowerAction(label: string): string {
  const s = oneLine(label, 80).replace(/[.\s]+$/, "");
  const parts = s.split(" ");
  const title = parts.length > 1 && parts.slice(1).every((w) => /^[A-Z0-9(]/.test(w) || w.length < 4);
  return parts.map((w, i) => ((i === 0 || title) && /^[A-Z][a-z]*$/.test(w) ? w.toLowerCase() : w)).join(" ");
}

export interface WordsFor {
  name: string;
  policyTool?: string;
  /** the name a person sees in Settings: "Send an email" */
  label?: string;
  app?: string;
  http?: { method: string; host: string };
}
export function actionOf(t: WordsFor, args?: any): string {
  const key = String(t.policyTool ?? t.name).toLowerCase();
  if (OWN[key]) return OWN[key];
  if (Object.hasOwn(VERBS, key)) return VERBS[key];
  if (t.http) {
    const p = String(args?.path ?? "").split(/[?#]/)[0].toLowerCase();
    if (t.http.method !== "GET" && /\/(e?mails?|mail\/send|messages\/send|sendmail)$/.test(p)) return "send an email";
    if (/twilio/.test(t.http.host) && /\/messages\.json$/.test(p) && t.http.method === "POST") return "send a text message";
    if (/chat\.postmessage$/.test(p)) return "post a message";
    if (/notion/.test(t.http.host) && t.http.method === "POST" && p === "/pages") return "create a page";
    return HTTP[t.http.method] ?? "change something";
  }
  if (t.label) return lowerAction(t.label);
  // an MCP tool: "files__write_note" -> "write note"
  const tail = t.name.includes("__") ? t.name.slice(t.name.indexOf("__") + 2) : t.name;
  return wordsOf(tail).join(" ") || "use a tool";
}
/** "send an email with Gmail" */
export function phraseOf(t: WordsFor, args?: any): string {
  const action = actionOf(t, args);
  return !t.app || action.toLowerCase().includes(t.app.toLowerCase()) ? action : `${action} ${/\b(?:e?mail|draft)\b/.test(action) ? "with" : "in"} ${t.app}`;
}

const looksLikeMail = (action: string) => /\b(?:email|mail|draft)\b/.test(action) && !/\b(?:automatic|label|filter|delete|move|folder)\b/.test(action);

/** Everything an approval card says about this call. */
export function cardWords(t: WordsFor, args: any): CardWords {
  const action = actionOf(t, args);
  const src = t.http ? (args?.body ?? {}) : args;
  if (looksLikeMail(action)) {
    const { email, rest } = emailOf(src);
    const fields = fieldsOf(rest);
    const draft = /\bdraft\b/.test(action) && !/^send/.test(action);
    return { action, emailPreview: email, ...(fields.length ? { fields } : {}), ...(draft ? { note: "This does not send it." } : {}) };
  }
  const fields = fieldsOf(src);
  if (t.http && args?.path) fields.push({ label: "Address", value: String(args.path).slice(0, 500) });
  return { action, fields, ...(fields.length ? {} : { note: "Open Details to see exactly what it asks for." }) };
}
