// SPDX-License-Identifier: AGPL-3.0-only
// Does this tool call reach people outside: an email, a text, an invite, a shared file?
// A connected app does this as the person who connected it, so it always asks first ("email_send" in
// the always-ask list, see approvals.ts). Tool names come from many places (our own, about 2,000
// catalog apps, MCP servers, raw web requests), so this looks at the words in the name, at the
// request and at what the call says. Team chat apps (Slack, Teams, Discord) are not in here.

export type Outward = "email" | "message" | "invite" | "share";
export interface OutwardCall {
  name: string;
  /** "core" and "read" tools never reach people */
  category?: string;
  args?: unknown;
  /** a raw web request ("Any other API" and the token apps) */
  http?: { method: string; host: string };
}

const has = (words: string[], set: Set<string>) => words.some((w) => set.has(w));
const S = (s: string) => new Set(s.split(" "));
/** "GMAIL_SEND_EMAIL", "gmail__sendEmail" and "/me/sendMail" -> single words in lower case */
export const wordsOf = (s: string): string[] =>
  String(s ?? "")
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter(Boolean);

const CHAT = S("slack slackbot discord discordbot teams telegram mattermost chat chats channel channels rocketchat webex zulip");
const MAIL_APPS = S("gmail googlesuper outlook zoho resend sendgrid mailgun postmark mailersend mailjet brevo sendinblue sparkpost agentmail mandrill fastmail loops klaviyo mailchimp ses");
const TEXT_APPS = S("twilio vonage nexmo plivo messagebird sinch clicksend whatsapp sms textmagic telnyx");
const MAIL = S("email emails mail mails sendmail inbox");
const TICKET = S("ticket tickets conversation conversations");
const READ = S("get list search find read fetch query retrieve lookup view show check count describe inspect export download");
const SEND = S("send sends sendmail resend dispatch broadcast");
const PEOPLE = S("customer customers user users contact contacts lead leads client clients guest guests subscriber subscribers person people");
const ANSWER = S("reply replies respond forward redirect");
const MAILING = S("campaign campaigns newsletter newsletters broadcast broadcasts email emails");
const START = S("schedule launch start trigger publish");
const CHANGE = S("create add insert update patch set put post enable import quick batch invite cancel accept decline tentatively modify");
const CALENDAR = S("event events meeting meetings appointment appointments calendar gcal googlecalendar");
const ACCESS = S("permission permissions acl sharing collaborator collaborators");
const GUESTS = /^(?:(?:required|optional|additional)?_?attendees?(?:_?emails?)?|attendees?_to_add|guests?(?:_?emails?)?|invitees?(?:_?emails?)?|participants?(?:_?emails?)?)$/i;
const TELLS = /^(?:send|notify)_?(?:notifications?|(?:notification_?)?e?mails?|receipt|fulfillment_receipt|invite|invitations?|customers?|guests?|attendees?)?(?:_?e?mail)?$/i;
const ADDRESS = /[^\s@<>"]+@[^\s@<>"]+\.[a-z]{2,}/i;

/** Every key and value in the arguments, at any depth. */
function* entries(v: unknown, depth = 0): Generator<[string, unknown]> {
  if (!v || typeof v !== "object" || depth > 8) return;
  for (const [k, x] of Object.entries(v as object)) {
    yield [k, x];
    yield* entries(x, depth + 1);
  }
}
const filled = (v: unknown) => (Array.isArray(v) ? v.length > 0 : typeof v === "string" ? !!v.trim() : !!v);

export function outward(call: OutwardCall): Outward | null {
  const cat = String(call.category ?? "").toLowerCase();
  if (cat === "core" || cat === "read") return null;
  if (call.http) return outwardRequest(call.http, call.args);
  // "send as" is a name for a sender address, not a sending
  const all = wordsOf(call.name.replace(/send_?as(?=_|$)/i, "sender"));
  // the first word is the app ("resend" there is a name, not an action), unless it is the action itself
  const words = all[0] !== "resend" && (SEND.has(all[0]) || ANSWER.has(all[0])) ? all : all.slice(1);
  if (!words.length) return null;
  const mailApp = has(all, MAIL_APPS);
  if (has(all, CHAT) && !has(all, MAIL)) return null;
  const args = [...entries(call.args)];
  const first = words.find((w) => READ.has(w) || CHANGE.has(w) || SEND.has(w) || ANSWER.has(w));
  const reads = !!first && READ.has(first);

  // a draft goes nowhere, whatever it is a draft of
  const draft = words.includes("draft") || words.includes("drafts");
  const sends = has(words, SEND) || (words[0] === "email" && PEOPLE.has(words[1]));
  if (sends && !reads) return mailApp || has(all, MAIL) ? "email" : "message";
  if (draft) return null;
  if (!reads && has(words, ANSWER) && (mailApp || has(all, MAIL) || has(all, TICKET))) return mailApp || has(all, MAIL) ? "email" : "message";
  if (has(words, START) && has(words, MAILING)) return "email";
  if (has(all, TEXT_APPS) && !reads && (words.includes("message") || words.includes("messages") || words.includes("call") || words.includes("calls"))) return "message";
  if (reads) return null;

  // settings that make a mailbox answer or pass on mail by itself, or answer from another address
  if (mailApp && has(words, CHANGE)) {
    if (has(words, S("vacation forwarding autoreply sender responder"))) return "email";
    if (has(words, S("filter filters rule rules settings")) && args.some(([k, v]) => /forward|redirect|auto_?matic_?repl/i.test(k) && filled(v))) return "email";
  }
  if (has(all, CALENDAR)) {
    if (has(words, S("cancel accept decline tentatively")) && words.some((w) => /^(event|meeting|appointment)/.test(w))) return "invite";
    if (args.some(([k, v]) => GUESTS.test(k) && filled(v))) return "invite";
    if (args.some(([k, v]) => /^send_?updates$/i.test(k) && /^(all|externalonly)$/i.test(String(v)))) return "invite";
    if (words.includes("quick") && args.some(([, v]) => typeof v === "string" && ADDRESS.test(v))) return "invite";
    // Outlook tells the guests by itself when an event changes, and the call does not say if there are any
    if (all.includes("outlook") && words.includes("update") && words.some((w) => /^events?$/.test(w))) return "invite";
  }
  if (has(words, S("invite invites invitation invitations"))) return "invite";
  if ((has(words, ACCESS) && has(words, CHANGE)) || (words.includes("share") && !words.includes("create"))) return "share";
  if (args.some(([k, v]) => TELLS.test(k) && k.length > 6 && v === true)) return "message";
  return null;
}

function outwardRequest(http: { method: string; host: string }, args: any): Outward | null {
  if (/^(GET|HEAD)$/i.test(http.method)) return null;
  const host = http.host.toLowerCase();
  if (/(^|\.)(slack\.com|discord(app)?\.com|telegram\.org)$/.test(host)) return null;
  const path = String(args?.path ?? "").split(/[?#]/)[0];
  const words = wordsOf(path);
  const last = path.split("/").filter(Boolean).pop()?.replace(/\.(json|xml)$/i, "").toLowerCase() ?? "";
  const body = [...entries(args?.body)];
  const mail = /mail|postmark|sendgrid|resend|sendinblue|brevo|sparkpost/.test(host) || has(words, MAIL);
  if (words.includes("drafts") && !has(words, SEND)) return null;
  if (has(words, SEND)) return mail ? "email" : "message";
  if (has(words, S("reply replyall respond forward notify"))) return mail ? "email" : "message";
  if (!words.includes("objects") && (/^e?mails?$/.test(last) || (words.includes("email") && last === "batch") || (words.includes("emails") && last === "batch"))) return "email";
  if (/^(messages?|calls)$/.test(last) && /mailgun|twilio|vonage|nexmo|plivo|messagebird|bird\.com|sinch|telnyx|intercom|clicksend/.test(host)) return /mailgun/.test(host) ? "email" : "message";
  if (words.includes("campaigns") && has(words, START)) return "email";
  if (has(words, S("invite invites invitation invitations"))) return "invite";
  if (/^(permissions|acl|collaborators)$/.test(last) || has(words, S("collaborators"))) return "share";
  // Zendesk: a comment on a ticket goes to the customer unless it is marked as a private note
  if (/zendesk\.com$/.test(host) && body.some(([k, v]) => k === "comment" && !!v && (v as any).public !== false)) return "message";
  if (body.some(([k, v]) => GUESTS.test(k) && filled(v)) && has(words, CALENDAR)) return "invite";
  if (body.some(([k, v]) => TELLS.test(k) && k.length > 6 && (v === true || v === "true"))) return "message";
  return null;
}

/**
 * Tools that run other tools ("run these five actions"): the calls inside the arguments. The rules
 * look at each of them, so a send can't hide in a batch.
 */
export function innerCalls(args: unknown, depth = 0): { name: string; args: unknown }[] {
  if (!args || typeof args !== "object" || depth > 6) return [];
  const out: { name: string; args: unknown }[] = [];
  const looksLikeTool = (v: unknown): v is string => typeof v === "string" && /^[A-Za-z][A-Za-z0-9]*(?:[_-]+[A-Za-z0-9]+)+$/.test(v) && v.length <= 120;
  if (Array.isArray(args)) return args.flatMap((x) => innerCalls(x, depth + 1));
  const o = args as Record<string, unknown>;
  for (const [k, v] of Object.entries(o)) {
    if (/^(?:tool|action|function|operation)(?:_?(?:slug|name|id|key))?$|^slug$/i.test(k) && looksLikeTool(v))
      out.push({ name: v, args: o.arguments ?? o.args ?? o.params ?? o.input ?? o.tool_input ?? o });
    else if (Array.isArray(v) && /^(?:tools|actions|functions|tool_?slugs|tool_?names)$/i.test(k)) out.push(...v.filter(looksLikeTool).map((name) => ({ name, args: {} })), ...innerCalls(v, depth + 1));
    else if (v && typeof v === "object") out.push(...innerCalls(v, depth + 1));
  }
  return out;
}

const RPC_WRITE = S("send post delete create update add remove kick invite archive unarchive join leave open close schedule upload set mark rename share unshare publish revoke end start complete push pin unpin");
/**
 * Some APIs take a change as a plain GET (Slack: GET /chat.postMessage?text=...). Such a "read" must
 * ask like any other change.
 */
export function getChanges(path: unknown): boolean {
  const last = String(path ?? "").split(/[?#]/)[0].split("/").filter(Boolean).pop() ?? "";
  if (!/[.]|[a-z][A-Z]/.test(last)) return false;
  return wordsOf(last.replace(/\.(json|xml|csv)$/i, "")).some((w) => RPC_WRITE.has(w));
}

/** Searches that an API takes as a POST. They change nothing, so they need no question. */
export function postReads(presetId: string, path: unknown, body: any): boolean {
  const p = String(path ?? "").split(/[?#]/)[0].replace(/\/+$/, "");
  if (presetId === "notion") return /^\/(?:search|(?:databases|data_sources)\/[\w-]+\/query)$/.test(p);
  if (presetId === "hubspot") return /^\/crm\/v3\/objects\/[\w-]+\/search$/.test(p);
  if (presetId === "intercom") return /^\/(?:contacts|conversations|tickets)\/search$/.test(p);
  if (presetId === "linear") return p === "/graphql" && typeof body?.query === "string" && !/\b(?:mutation|subscription)\b/i.test(body.query);
  return false;
}
