// SPDX-License-Identifier: AGPL-3.0-only
// The app catalog: popular APIs that connect with a token or one-tap OAuth, ready to use.
// Token apps get five HTTP verb tools; OAuth apps get named read/write actions with automatic token refresh.
// Tokens go into the vault; agents only ever call through the gateway.
import type { OAuthProviderId } from "./oauth.ts";

export interface AppField {
  key: string;
  label: string;
  placeholder: string;
  hint?: string;
  /** what the value may look like (also stops anyone pointing the app at another host) */
  pattern: RegExp;
}

export type AppCategory =
  | "Google"
  | "Microsoft"
  | "Code"
  | "Chat"
  | "Projects and docs"
  | "Sales and support"
  | "Payments and shops"
  | "Email and texts";

export interface OAuthActionRequest {
  method: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
  path: string;
  body?: unknown;
  contentType?: string;
  headers?: Record<string, string>;
}

export interface OAuthAppAction {
  tool: string;
  label: string;
  description: string;
  category: "read" | "write" | "danger";
  inputSchema: Record<string, any>;
  buildRequest: (args: any) => OAuthActionRequest;
}

export interface AppPreset {
  id: string;
  name: string;
  category: AppCategory;
  blurb: string;
  /** may contain {field} placeholders */
  baseUrl: string;
  fields?: AppField[];
  auth: { kind: "header"; header: string; scheme: string } | { kind: "basic"; user: string } | "oauth";
  /** For auth: "oauth" apps */
  provider?: OAuthProviderId;
  scopes?: string[];
  scopeLabels?: Record<string, string>;
  actions?: OAuthAppAction[];
  headers?: Record<string, string>;
  bodyFormat?: "json" | "form";
  secretLabel: string;
  secretPlaceholder: string;
  /** where to get the token, in plain steps */
  howTo: string;
  howToUrl: string;
  /** for agents: what the API is and the calls that matter */
  hint: string;
  check: { method: "GET" | "POST"; path: string; body?: unknown; who: (j: any) => string | undefined; ok?: (status: number, j: any) => boolean };
  /** fill fields from the secret itself (Mailchimp keys end with their data centre) */
  derive?: (secret: string) => Record<string, string>;
}

const SUB = /^[a-z0-9][a-z0-9-]{0,62}$/i;
const EMAIL = /^[^@\s:/]+@[^@\s:/]+\.[^@\s:/]+$/;
const bearer = { kind: "header" as const, header: "Authorization", scheme: "Bearer " };

const S = (props: Record<string, any>, required: string[] = []) => ({ type: "object", properties: props, required, additionalProperties: false });
const str = (description: string) => ({ type: "string", description });
const num = (description: string) => ({ type: "number", description });
const arrStr = (description: string) => ({ type: "array", items: { type: "string" }, description });

/** Validate an external resource ID so it can never traverse paths or escape the base host. */
function safeId(raw: unknown, name: string): string {
  const v = String(raw ?? "").trim();
  if (!v || v.length > 256 || /[\s/\\?#]/.test(v) || v.includes("..")) {
    throw new Error(`${name} is invalid`);
  }
  return encodeURIComponent(v);
}

/** Validate a relative file path (like folder/notes.txt) with no traversal segments. */
function safeRelPath(raw: unknown, name: string): string {
  const parts = String(raw ?? "")
    .trim()
    .replace(/^\/+|\/+$/g, "")
    .split("/")
    .filter(Boolean);
  if (!parts.length || parts.some((p) => p === "." || p === ".." || /[\\?#]/.test(p))) {
    throw new Error(`${name} is invalid`);
  }
  return parts.map(encodeURIComponent).join("/");
}

/** Encode an RFC 2822 plain-text email into Gmail's base64url raw format. */
function encodeRawEmail(opts: { to: string; subject: string; body: string; cc?: string }): string {
  const cleanHeader = (v: string) => v.replace(/[\r\n]+/g, " ").trim();
  const lines = [
    `To: ${cleanHeader(opts.to)}`,
    ...(opts.cc ? [`Cc: ${cleanHeader(opts.cc)}`] : []),
    `Subject: ${cleanHeader(opts.subject)}`,
    "MIME-Version: 1.0",
    'Content-Type: text/plain; charset="UTF-8"',
    "",
    String(opts.body ?? ""),
  ];
  return Buffer.from(lines.join("\r\n"), "utf8").toString("base64url");
}

function clampTop(raw: unknown, def = 15, max = 50): number {
  const n = Math.floor(Number(raw) || def);
  return Math.min(max, Math.max(1, n));
}

const GOOGLE_USERINFO = "https://www.googleapis.com/oauth2/v3/userinfo";

export const OAUTH_APPS: AppPreset[] = [
  // ---------------------------------------------------------------- Google
  {
    id: "gmail",
    name: "Gmail",
    category: "Google",
    blurb: "Read, search, draft and send email",
    baseUrl: "https://gmail.googleapis.com/gmail/v1",
    auth: "oauth",
    provider: "google",
    scopes: [
      "https://www.googleapis.com/auth/gmail.readonly",
      "https://www.googleapis.com/auth/gmail.compose",
      "https://www.googleapis.com/auth/gmail.send",
    ],
    scopeLabels: {
      "https://www.googleapis.com/auth/gmail.readonly": "Can read mail",
      "https://www.googleapis.com/auth/gmail.compose": "Can create drafts",
      "https://www.googleapis.com/auth/gmail.send": "Can send mail",
    },
    secretLabel: "",
    secretPlaceholder: "",
    howTo: "",
    howToUrl: "",
    hint: "Gmail REST API v1.",
    check: { method: "GET", path: "/users/me/profile", who: (j) => j?.emailAddress },
    actions: [
      {
        tool: "gmail_list_messages",
        label: "List or search messages",
        description: "List or search recent Gmail messages using an optional Gmail search query.",
        category: "read",
        inputSchema: S({ q: str("optional Gmail search query, e.g. is:unread from:alice"), maxResults: num("max messages, 1 to 50, default 15") }),
        buildRequest: (a) => {
          const qs = new URLSearchParams({ maxResults: String(clampTop(a.maxResults, 15, 50)) });
          if (a.q) qs.set("q", String(a.q).slice(0, 500));
          return { method: "GET", path: `/users/me/messages?${qs.toString()}` };
        },
      },
      {
        tool: "gmail_get_message",
        label: "Read a message",
        description: "Read a Gmail message by its message ID.",
        category: "read",
        inputSchema: S({ id: str("Gmail message ID"), format: { type: "string", enum: ["full", "metadata", "minimal"], description: "detail level, default full" } }, ["id"]),
        buildRequest: (a) => {
          const fmt = ["full", "metadata", "minimal"].includes(a.format) ? a.format : "full";
          return { method: "GET", path: `/users/me/messages/${safeId(a.id, "message id")}?format=${fmt}` };
        },
      },
      {
        tool: "gmail_list_labels",
        label: "List labels",
        description: "List all Gmail labels in the mailbox.",
        category: "read",
        inputSchema: S({}),
        buildRequest: () => ({ method: "GET", path: "/users/me/labels" }),
      },
      {
        tool: "gmail_create_draft",
        label: "Create a draft",
        description: "Create a draft email in Gmail without sending it.",
        category: "write",
        inputSchema: S({ to: str("recipient email address"), subject: str("subject line"), body: str("plain text body"), cc: str("optional cc addresses") }, ["to", "subject", "body"]),
        buildRequest: (a) => ({
          method: "POST",
          path: "/users/me/drafts",
          body: { message: { raw: encodeRawEmail({ to: String(a.to), subject: String(a.subject), body: String(a.body), cc: a.cc ? String(a.cc) : undefined }) } },
        }),
      },
      {
        tool: "gmail_send_message",
        label: "Send an email",
        description: "Send an email from the connected Gmail account.",
        category: "write",
        inputSchema: S(
          { to: str("recipient email address"), subject: str("subject line"), body: str("plain text body"), cc: str("optional cc addresses"), threadId: str("optional thread ID to reply to") },
          ["to", "subject", "body"],
        ),
        buildRequest: (a) => ({
          method: "POST",
          path: "/users/me/messages/send",
          body: {
            raw: encodeRawEmail({ to: String(a.to), subject: String(a.subject), body: String(a.body), cc: a.cc ? String(a.cc) : undefined }),
            ...(a.threadId ? { threadId: String(a.threadId).trim() } : {}),
          },
        }),
      },
    ],
  },
  {
    id: "google_calendar",
    name: "Google Calendar",
    category: "Google",
    blurb: "View, create and update calendar events",
    baseUrl: "https://www.googleapis.com/calendar/v3",
    auth: "oauth",
    provider: "google",
    scopes: [
      "https://www.googleapis.com/auth/calendar.readonly",
      "https://www.googleapis.com/auth/calendar.events",
    ],
    scopeLabels: {
      "https://www.googleapis.com/auth/calendar.readonly": "Can read calendars",
      "https://www.googleapis.com/auth/calendar.events": "Can create and edit events",
    },
    secretLabel: "",
    secretPlaceholder: "",
    howTo: "",
    howToUrl: "",
    hint: "Google Calendar API v3.",
    check: { method: "GET", path: "/users/me/calendarList?maxResults=1", who: (j) => j?.items?.[0]?.id },
    actions: [
      {
        tool: "gcal_list_calendars",
        label: "List calendars",
        description: "List calendars on the connected Google account.",
        category: "read",
        inputSchema: S({}),
        buildRequest: () => ({ method: "GET", path: "/users/me/calendarList" }),
      },
      {
        tool: "gcal_list_events",
        label: "List events",
        description: "List events from a Google Calendar.",
        category: "read",
        inputSchema: S({
          calendarId: str("calendar ID, default primary"),
          timeMin: str("optional RFC3339 start time, e.g. 2026-12-01T00:00:00Z"),
          timeMax: str("optional RFC3339 end time"),
          q: str("optional search text"),
          maxResults: num("max events, 1 to 50, default 20"),
        }),
        buildRequest: (a) => {
          const cal = safeId(a.calendarId || "primary", "calendarId");
          const qs = new URLSearchParams({ singleEvents: "true", orderBy: "startTime", maxResults: String(clampTop(a.maxResults, 20, 50)) });
          if (a.timeMin) qs.set("timeMin", String(a.timeMin));
          if (a.timeMax) qs.set("timeMax", String(a.timeMax));
          if (a.q) qs.set("q", String(a.q).slice(0, 300));
          return { method: "GET", path: `/calendars/${cal}/events?${qs.toString()}` };
        },
      },
      {
        tool: "gcal_get_event",
        label: "Get an event",
        description: "Read full details for one Google Calendar event.",
        category: "read",
        inputSchema: S({ calendarId: str("calendar ID, default primary"), eventId: str("event ID") }, ["eventId"]),
        buildRequest: (a) => ({
          method: "GET",
          path: `/calendars/${safeId(a.calendarId || "primary", "calendarId")}/events/${safeId(a.eventId, "eventId")}`,
        }),
      },
      {
        tool: "gcal_create_event",
        label: "Create an event",
        description: "Create a new Google Calendar event.",
        category: "write",
        inputSchema: S(
          {
            calendarId: str("calendar ID, default primary"),
            summary: str("event title"),
            start: str("RFC3339 start timestamp, e.g. 2026-12-05T10:00:00Z"),
            end: str("RFC3339 end timestamp, e.g. 2026-12-05T10:30:00Z"),
            description: str("optional description"),
            location: str("optional location"),
            attendees: arrStr("optional attendee email addresses"),
          },
          ["summary", "start", "end"],
        ),
        buildRequest: (a) => ({
          method: "POST",
          path: `/calendars/${safeId(a.calendarId || "primary", "calendarId")}/events`,
          body: {
            summary: String(a.summary),
            start: { dateTime: String(a.start) },
            end: { dateTime: String(a.end) },
            ...(a.description ? { description: String(a.description) } : {}),
            ...(a.location ? { location: String(a.location) } : {}),
            ...(Array.isArray(a.attendees) && a.attendees.length ? { attendees: a.attendees.map((email: string) => ({ email: String(email) })) } : {}),
          },
        }),
      },
      {
        tool: "gcal_update_event",
        label: "Update an event",
        description: "Update an existing Google Calendar event.",
        category: "write",
        inputSchema: S(
          {
            calendarId: str("calendar ID, default primary"),
            eventId: str("event ID"),
            summary: str("optional new title"),
            start: str("optional new RFC3339 start timestamp"),
            end: str("optional new RFC3339 end timestamp"),
            description: str("optional new description"),
            location: str("optional new location"),
          },
          ["eventId"],
        ),
        buildRequest: (a) => {
          const body: Record<string, unknown> = {};
          if (a.summary !== undefined) body.summary = String(a.summary);
          if (a.start !== undefined) body.start = { dateTime: String(a.start) };
          if (a.end !== undefined) body.end = { dateTime: String(a.end) };
          if (a.description !== undefined) body.description = String(a.description);
          if (a.location !== undefined) body.location = String(a.location);
          return {
            method: "PATCH",
            path: `/calendars/${safeId(a.calendarId || "primary", "calendarId")}/events/${safeId(a.eventId, "eventId")}`,
            body,
          };
        },
      },
    ],
  },
  {
    id: "google_drive",
    name: "Google Drive",
    category: "Google",
    blurb: "Search, read and organise Drive files",
    baseUrl: "https://www.googleapis.com/drive/v3",
    auth: "oauth",
    provider: "google",
    scopes: [
      "https://www.googleapis.com/auth/drive.readonly",
      "https://www.googleapis.com/auth/drive.file",
    ],
    scopeLabels: {
      "https://www.googleapis.com/auth/drive.readonly": "Can read Drive files",
      "https://www.googleapis.com/auth/drive.file": "Can create and edit Drive files",
    },
    secretLabel: "",
    secretPlaceholder: "",
    howTo: "",
    howToUrl: "",
    hint: "Google Drive REST API v3.",
    check: { method: "GET", path: "/about?fields=user", who: (j) => j?.user?.emailAddress || j?.user?.displayName },
    actions: [
      {
        tool: "gdrive_list_files",
        label: "List or search files",
        description: "List or search files in Google Drive.",
        category: "read",
        inputSchema: S({ q: str("optional Drive query, e.g. name contains 'roadmap'"), pageSize: num("max files, 1 to 50, default 20") }),
        buildRequest: (a) => {
          const qs = new URLSearchParams({
            pageSize: String(clampTop(a.pageSize, 20, 50)),
            fields: "files(id,name,mimeType,modifiedTime,webViewLink)",
          });
          if (a.q) qs.set("q", String(a.q).slice(0, 500));
          return { method: "GET", path: `/files?${qs.toString()}` };
        },
      },
      {
        tool: "gdrive_get_file",
        label: "Get file details",
        description: "Read metadata for a Google Drive file by ID.",
        category: "read",
        inputSchema: S({ fileId: str("Google Drive file ID") }, ["fileId"]),
        buildRequest: (a) => ({
          method: "GET",
          path: `/files/${safeId(a.fileId, "fileId")}?fields=id,name,mimeType,size,modifiedTime,webViewLink,owners`,
        }),
      },
      {
        tool: "gdrive_export_file",
        label: "Export a Google file",
        description: "Export a Google Doc, Sheet or Slide to plain text, CSV or Markdown.",
        category: "read",
        inputSchema: S({ fileId: str("Google Drive file ID"), mimeType: str("target MIME type, default text/plain") }, ["fileId"]),
        buildRequest: (a) => ({
          method: "GET",
          path: `/files/${safeId(a.fileId, "fileId")}/export?mimeType=${encodeURIComponent(String(a.mimeType || "text/plain"))}`,
        }),
      },
      {
        tool: "gdrive_create_folder",
        label: "Create a folder",
        description: "Create a new folder in Google Drive.",
        category: "write",
        inputSchema: S({ name: str("folder name"), parentId: str("optional parent folder ID") }, ["name"]),
        buildRequest: (a) => ({
          method: "POST",
          path: "/files",
          body: {
            name: String(a.name),
            mimeType: "application/vnd.google-apps.folder",
            ...(a.parentId ? { parents: [String(a.parentId)] } : {}),
          },
        }),
      },
      {
        tool: "gdrive_update_file",
        label: "Rename or update a file",
        description: "Rename a Drive file or update its description.",
        category: "write",
        inputSchema: S({ fileId: str("Google Drive file ID"), name: str("optional new name"), description: str("optional new description") }, ["fileId"]),
        buildRequest: (a) => {
          const body: Record<string, unknown> = {};
          if (a.name !== undefined) body.name = String(a.name);
          if (a.description !== undefined) body.description = String(a.description);
          return { method: "PATCH", path: `/files/${safeId(a.fileId, "fileId")}`, body };
        },
      },
    ],
  },
  {
    id: "google_sheets",
    name: "Google Sheets",
    category: "Google",
    blurb: "Read, append and update spreadsheets",
    baseUrl: "https://sheets.googleapis.com/v4",
    auth: "oauth",
    provider: "google",
    scopes: ["https://www.googleapis.com/auth/spreadsheets"],
    scopeLabels: {
      "https://www.googleapis.com/auth/spreadsheets": "Can read and edit spreadsheets",
    },
    secretLabel: "",
    secretPlaceholder: "",
    howTo: "",
    howToUrl: "",
    hint: "Google Sheets API v4.",
    check: { method: "GET", path: GOOGLE_USERINFO, who: (j) => j?.email || j?.name },
    actions: [
      {
        tool: "gsheets_get_spreadsheet",
        label: "Get spreadsheet info",
        description: "Get a spreadsheet's title and sheet tab names.",
        category: "read",
        inputSchema: S({ spreadsheetId: str("spreadsheet ID") }, ["spreadsheetId"]),
        buildRequest: (a) => ({
          method: "GET",
          path: `/spreadsheets/${safeId(a.spreadsheetId, "spreadsheetId")}?fields=spreadsheetId,properties.title,sheets.properties`,
        }),
      },
      {
        tool: "gsheets_read_range",
        label: "Read cells",
        description: "Read cell values from an A1 range in a Google Sheet.",
        category: "read",
        inputSchema: S({ spreadsheetId: str("spreadsheet ID"), range: str("A1 range, e.g. Sheet1!A1:D20") }, ["spreadsheetId", "range"]),
        buildRequest: (a) => ({
          method: "GET",
          path: `/spreadsheets/${safeId(a.spreadsheetId, "spreadsheetId")}/values/${encodeURIComponent(String(a.range))}`,
        }),
      },
      {
        tool: "gsheets_append_rows",
        label: "Append rows",
        description: "Append one or more rows to a Google Sheet.",
        category: "write",
        inputSchema: S(
          {
            spreadsheetId: str("spreadsheet ID"),
            range: str("A1 range, e.g. Sheet1!A:D"),
            values: { type: "array", items: { type: "array", items: { type: "string" } }, description: "rows to append" },
          },
          ["spreadsheetId", "range", "values"],
        ),
        buildRequest: (a) => ({
          method: "POST",
          path: `/spreadsheets/${safeId(a.spreadsheetId, "spreadsheetId")}/values/${encodeURIComponent(String(a.range))}:append?valueInputOption=USER_ENTERED`,
          body: { values: Array.isArray(a.values) ? a.values : [] },
        }),
      },
      {
        tool: "gsheets_update_range",
        label: "Update cells",
        description: "Write cell values to an A1 range in a Google Sheet.",
        category: "write",
        inputSchema: S(
          {
            spreadsheetId: str("spreadsheet ID"),
            range: str("A1 range, e.g. Sheet1!A2:C2"),
            values: { type: "array", items: { type: "array", items: { type: "string" } }, description: "rows to write" },
          },
          ["spreadsheetId", "range", "values"],
        ),
        buildRequest: (a) => ({
          method: "PUT",
          path: `/spreadsheets/${safeId(a.spreadsheetId, "spreadsheetId")}/values/${encodeURIComponent(String(a.range))}?valueInputOption=USER_ENTERED`,
          body: { values: Array.isArray(a.values) ? a.values : [] },
        }),
      },
      {
        tool: "gsheets_create_spreadsheet",
        label: "Create a spreadsheet",
        description: "Create a new Google Sheets spreadsheet.",
        category: "write",
        inputSchema: S({ title: str("spreadsheet title") }, ["title"]),
        buildRequest: (a) => ({
          method: "POST",
          path: "/spreadsheets",
          body: { properties: { title: String(a.title) } },
        }),
      },
    ],
  },
  {
    id: "google_docs",
    name: "Google Docs",
    category: "Google",
    blurb: "Read, create and edit documents",
    baseUrl: "https://docs.googleapis.com/v1",
    auth: "oauth",
    provider: "google",
    scopes: ["https://www.googleapis.com/auth/documents"],
    scopeLabels: {
      "https://www.googleapis.com/auth/documents": "Can read and edit documents",
    },
    secretLabel: "",
    secretPlaceholder: "",
    howTo: "",
    howToUrl: "",
    hint: "Google Docs API v1.",
    check: { method: "GET", path: GOOGLE_USERINFO, who: (j) => j?.email || j?.name },
    actions: [
      {
        tool: "gdocs_get_document",
        label: "Read a document",
        description: "Read a Google Doc's title and content by document ID.",
        category: "read",
        inputSchema: S({ documentId: str("Google Doc ID") }, ["documentId"]),
        buildRequest: (a) => ({ method: "GET", path: `/documents/${safeId(a.documentId, "documentId")}` }),
      },
      {
        tool: "gdocs_create_document",
        label: "Create a document",
        description: "Create a new empty Google Doc with a title.",
        category: "write",
        inputSchema: S({ title: str("document title") }, ["title"]),
        buildRequest: (a) => ({ method: "POST", path: "/documents", body: { title: String(a.title) } }),
      },
      {
        tool: "gdocs_insert_text",
        label: "Insert text",
        description: "Insert text into a Google Doc at a given index (default start of body, index 1).",
        category: "write",
        inputSchema: S({ documentId: str("Google Doc ID"), text: str("text to insert"), index: num("character index, default 1") }, ["documentId", "text"]),
        buildRequest: (a) => ({
          method: "POST",
          path: `/documents/${safeId(a.documentId, "documentId")}:batchUpdate`,
          body: { requests: [{ insertText: { location: { index: Math.max(1, Math.floor(Number(a.index) || 1)) }, text: String(a.text) } }] },
        }),
      },
      {
        tool: "gdocs_replace_text",
        label: "Replace text",
        description: "Replace all occurrences of matching text in a Google Doc.",
        category: "write",
        inputSchema: S({ documentId: str("Google Doc ID"), find: str("text to find"), replace: str("replacement text") }, ["documentId", "find", "replace"]),
        buildRequest: (a) => ({
          method: "POST",
          path: `/documents/${safeId(a.documentId, "documentId")}:batchUpdate`,
          body: {
            requests: [
              { replaceAllText: { containsText: { text: String(a.find), matchCase: true }, replaceText: String(a.replace) } },
            ],
          },
        }),
      },
    ],
  },

  // ---------------------------------------------------------------- Microsoft
  {
    id: "outlook_mail",
    name: "Outlook mail",
    category: "Microsoft",
    blurb: "Read, search, draft and send Outlook email",
    baseUrl: "https://graph.microsoft.com/v1.0",
    auth: "oauth",
    provider: "microsoft",
    scopes: ["User.Read", "Mail.Read", "Mail.ReadWrite", "Mail.Send"],
    scopeLabels: {
      "Mail.Read": "Can read mail",
      "Mail.ReadWrite": "Can create drafts",
      "Mail.Send": "Can send mail",
    },
    secretLabel: "",
    secretPlaceholder: "",
    howTo: "",
    howToUrl: "",
    hint: "Microsoft Graph v1.0 Mail API.",
    check: { method: "GET", path: "/me", who: (j) => j?.mail || j?.userPrincipalName || j?.displayName },
    actions: [
      {
        tool: "outlook_list_messages",
        label: "List or search messages",
        description: "List recent Outlook messages or search them by keyword.",
        category: "read",
        inputSchema: S({ search: str("optional search query"), top: num("max messages, 1 to 50, default 15") }),
        buildRequest: (a) => {
          const qs = new URLSearchParams({ $top: String(clampTop(a.top, 15, 50)), $select: "id,subject,from,receivedDateTime,bodyPreview,isRead" });
          if (a.search) qs.set("$search", `"${String(a.search).replace(/"/g, "").slice(0, 300)}"`);
          return { method: "GET", path: `/me/messages?${qs.toString()}` };
        },
      },
      {
        tool: "outlook_get_message",
        label: "Read a message",
        description: "Read a single Outlook message by ID.",
        category: "read",
        inputSchema: S({ id: str("Outlook message ID") }, ["id"]),
        buildRequest: (a) => ({ method: "GET", path: `/me/messages/${safeId(a.id, "message id")}` }),
      },
      {
        tool: "outlook_list_folders",
        label: "List mail folders",
        description: "List Outlook mail folders.",
        category: "read",
        inputSchema: S({}),
        buildRequest: () => ({ method: "GET", path: "/me/mailFolders" }),
      },
      {
        tool: "outlook_create_draft",
        label: "Create a draft",
        description: "Create a draft email in Outlook.",
        category: "write",
        inputSchema: S({ to: str("recipient email address"), subject: str("subject line"), body: str("plain text body") }, ["to", "subject", "body"]),
        buildRequest: (a) => ({
          method: "POST",
          path: "/me/messages",
          body: {
            subject: String(a.subject),
            body: { contentType: "Text", content: String(a.body) },
            toRecipients: [{ emailAddress: { address: String(a.to) } }],
          },
        }),
      },
      {
        tool: "outlook_send_mail",
        label: "Send an email",
        description: "Send an email from the connected Outlook account.",
        category: "write",
        inputSchema: S({ to: str("recipient email address"), subject: str("subject line"), body: str("plain text body"), cc: str("optional cc email address") }, ["to", "subject", "body"]),
        buildRequest: (a) => ({
          method: "POST",
          path: "/me/sendMail",
          body: {
            message: {
              subject: String(a.subject),
              body: { contentType: "Text", content: String(a.body) },
              toRecipients: [{ emailAddress: { address: String(a.to) } }],
              ...(a.cc ? { ccRecipients: [{ emailAddress: { address: String(a.cc) } }] } : {}),
            },
            saveToSentItems: true,
          },
        }),
      },
    ],
  },
  {
    id: "outlook_calendar",
    name: "Outlook calendar",
    category: "Microsoft",
    blurb: "View, create and update Outlook events",
    baseUrl: "https://graph.microsoft.com/v1.0",
    auth: "oauth",
    provider: "microsoft",
    scopes: ["User.Read", "Calendars.ReadWrite"],
    scopeLabels: {
      "Calendars.ReadWrite": "Can read and edit calendars",
    },
    secretLabel: "",
    secretPlaceholder: "",
    howTo: "",
    howToUrl: "",
    hint: "Microsoft Graph v1.0 Calendar API.",
    check: { method: "GET", path: "/me", who: (j) => j?.mail || j?.userPrincipalName || j?.displayName },
    actions: [
      {
        tool: "outlook_list_calendars",
        label: "List calendars",
        description: "List Outlook calendars.",
        category: "read",
        inputSchema: S({}),
        buildRequest: () => ({ method: "GET", path: "/me/calendars" }),
      },
      {
        tool: "outlook_list_events",
        label: "List events",
        description: "List Outlook calendar events, optionally within a date range.",
        category: "read",
        inputSchema: S({
          startDateTime: str("optional ISO start date-time"),
          endDateTime: str("optional ISO end date-time"),
          top: num("max events, 1 to 50, default 20"),
        }),
        buildRequest: (a) => {
          const top = String(clampTop(a.top, 20, 50));
          if (a.startDateTime && a.endDateTime) {
            const qs = new URLSearchParams({ startDateTime: String(a.startDateTime), endDateTime: String(a.endDateTime), $top: top });
            return { method: "GET", path: `/me/calendarView?${qs.toString()}` };
          }
          return { method: "GET", path: `/me/events?$top=${top}` };
        },
      },
      {
        tool: "outlook_get_event",
        label: "Get an event",
        description: "Read details for an Outlook calendar event by ID.",
        category: "read",
        inputSchema: S({ eventId: str("event ID") }, ["eventId"]),
        buildRequest: (a) => ({ method: "GET", path: `/me/events/${safeId(a.eventId, "eventId")}` }),
      },
      {
        tool: "outlook_create_event",
        label: "Create an event",
        description: "Create a new Outlook calendar event.",
        category: "write",
        inputSchema: S(
          {
            subject: str("event title"),
            start: str("ISO start timestamp, e.g. 2026-12-05T10:00:00"),
            end: str("ISO end timestamp, e.g. 2026-12-05T10:30:00"),
            timeZone: str("time zone, default UTC"),
            body: str("optional description"),
            location: str("optional location"),
            attendees: arrStr("optional attendee email addresses"),
          },
          ["subject", "start", "end"],
        ),
        buildRequest: (a) => ({
          method: "POST",
          path: "/me/events",
          body: {
            subject: String(a.subject),
            start: { dateTime: String(a.start), timeZone: String(a.timeZone || "UTC") },
            end: { dateTime: String(a.end), timeZone: String(a.timeZone || "UTC") },
            ...(a.body ? { body: { contentType: "Text", content: String(a.body) } } : {}),
            ...(a.location ? { location: { displayName: String(a.location) } } : {}),
            ...(Array.isArray(a.attendees) && a.attendees.length
              ? { attendees: a.attendees.map((address: string) => ({ emailAddress: { address: String(address) }, type: "required" })) }
              : {}),
          },
        }),
      },
      {
        tool: "outlook_update_event",
        label: "Update an event",
        description: "Update an existing Outlook calendar event.",
        category: "write",
        inputSchema: S(
          {
            eventId: str("event ID"),
            subject: str("optional new title"),
            start: str("optional new ISO start timestamp"),
            end: str("optional new ISO end timestamp"),
            timeZone: str("time zone, default UTC"),
            body: str("optional new description"),
          },
          ["eventId"],
        ),
        buildRequest: (a) => {
          const tz = String(a.timeZone || "UTC");
          const body: Record<string, unknown> = {};
          if (a.subject !== undefined) body.subject = String(a.subject);
          if (a.start !== undefined) body.start = { dateTime: String(a.start), timeZone: tz };
          if (a.end !== undefined) body.end = { dateTime: String(a.end), timeZone: tz };
          if (a.body !== undefined) body.body = { contentType: "Text", content: String(a.body) };
          return { method: "PATCH", path: `/me/events/${safeId(a.eventId, "eventId")}`, body };
        },
      },
    ],
  },
  {
    id: "onedrive",
    name: "OneDrive",
    category: "Microsoft",
    blurb: "Search, read and upload OneDrive files",
    baseUrl: "https://graph.microsoft.com/v1.0",
    auth: "oauth",
    provider: "microsoft",
    scopes: ["User.Read", "Files.ReadWrite"],
    scopeLabels: {
      "Files.ReadWrite": "Can read and edit OneDrive files",
    },
    secretLabel: "",
    secretPlaceholder: "",
    howTo: "",
    howToUrl: "",
    hint: "Microsoft Graph v1.0 OneDrive API.",
    check: { method: "GET", path: "/me/drive", who: (j) => j?.owner?.user?.email || j?.owner?.user?.displayName },
    actions: [
      {
        tool: "onedrive_list_files",
        label: "List files",
        description: "List files in OneDrive root or a specific folder.",
        category: "read",
        inputSchema: S({ folderId: str("optional folder item ID"), top: num("max items, 1 to 50, default 20") }),
        buildRequest: (a) => {
          const top = clampTop(a.top, 20, 50);
          return {
            method: "GET",
            path: a.folderId ? `/me/drive/items/${safeId(a.folderId, "folderId")}/children?$top=${top}` : `/me/drive/root/children?$top=${top}`,
          };
        },
      },
      {
        tool: "onedrive_search_files",
        label: "Search files",
        description: "Search files in OneDrive by keyword.",
        category: "read",
        inputSchema: S({ query: str("search text"), top: num("max results, 1 to 50, default 20") }, ["query"]),
        buildRequest: (a) => {
          const q = encodeURIComponent(String(a.query).replace(/'/g, "").slice(0, 200));
          return { method: "GET", path: `/me/drive/root/search(q='${q}')?$top=${clampTop(a.top, 20, 50)}` };
        },
      },
      {
        tool: "onedrive_get_item",
        label: "Get file details",
        description: "Read metadata for a OneDrive file or folder by item ID.",
        category: "read",
        inputSchema: S({ itemId: str("OneDrive item ID") }, ["itemId"]),
        buildRequest: (a) => ({ method: "GET", path: `/me/drive/items/${safeId(a.itemId, "itemId")}` }),
      },
      {
        tool: "onedrive_create_folder",
        label: "Create a folder",
        description: "Create a new folder in OneDrive.",
        category: "write",
        inputSchema: S({ name: str("folder name"), parentId: str("optional parent folder ID") }, ["name"]),
        buildRequest: (a) => ({
          method: "POST",
          path: a.parentId ? `/me/drive/items/${safeId(a.parentId, "parentId")}/children` : "/me/drive/root/children",
          body: { name: String(a.name), folder: {}, "@microsoft.graph.conflictBehavior": "rename" },
        }),
      },
      {
        tool: "onedrive_upload_text",
        label: "Upload a text file",
        description: "Create or replace a small text or Markdown file in OneDrive.",
        category: "write",
        inputSchema: S({ path: str("relative path, e.g. Notes/summary.md"), content: str("text content") }, ["path", "content"]),
        buildRequest: (a) => ({
          method: "PUT",
          path: `/me/drive/root:/${safeRelPath(a.path, "path")}:/content`,
          body: String(a.content),
          contentType: "text/plain; charset=utf-8",
        }),
      },
    ],
  },
  {
    id: "microsoft_teams",
    name: "Microsoft Teams",
    category: "Microsoft",
    blurb: "Read and post Teams channel messages",
    baseUrl: "https://graph.microsoft.com/v1.0",
    auth: "oauth",
    provider: "microsoft",
    scopes: ["User.Read", "Team.ReadBasic.All", "Channel.ReadBasic.All", "ChannelMessage.Read.All", "ChannelMessage.Send"],
    scopeLabels: {
      "Team.ReadBasic.All": "Can list teams",
      "Channel.ReadBasic.All": "Can list channels",
      "ChannelMessage.Read.All": "Can read channel messages",
      "ChannelMessage.Send": "Can post channel messages",
    },
    secretLabel: "",
    secretPlaceholder: "",
    howTo: "",
    howToUrl: "",
    hint: "Microsoft Graph v1.0 Teams API.",
    check: { method: "GET", path: "/me", who: (j) => j?.mail || j?.userPrincipalName || j?.displayName },
    actions: [
      {
        tool: "teams_list_teams",
        label: "List teams",
        description: "List Microsoft Teams the connected account belongs to.",
        category: "read",
        inputSchema: S({}),
        buildRequest: () => ({ method: "GET", path: "/me/joinedTeams" }),
      },
      {
        tool: "teams_list_channels",
        label: "List channels",
        description: "List channels in a Microsoft Team.",
        category: "read",
        inputSchema: S({ teamId: str("team ID") }, ["teamId"]),
        buildRequest: (a) => ({ method: "GET", path: `/teams/${safeId(a.teamId, "teamId")}/channels` }),
      },
      {
        tool: "teams_list_messages",
        label: "List channel messages",
        description: "List recent messages in a Teams channel.",
        category: "read",
        inputSchema: S({ teamId: str("team ID"), channelId: str("channel ID"), top: num("max messages, 1 to 50, default 20") }, ["teamId", "channelId"]),
        buildRequest: (a) => ({
          method: "GET",
          path: `/teams/${safeId(a.teamId, "teamId")}/channels/${safeId(a.channelId, "channelId")}/messages?$top=${clampTop(a.top, 20, 50)}`,
        }),
      },
      {
        tool: "teams_send_message",
        label: "Post a channel message",
        description: "Post a new message in a Microsoft Teams channel.",
        category: "write",
        inputSchema: S({ teamId: str("team ID"), channelId: str("channel ID"), content: str("message text") }, ["teamId", "channelId", "content"]),
        buildRequest: (a) => ({
          method: "POST",
          path: `/teams/${safeId(a.teamId, "teamId")}/channels/${safeId(a.channelId, "channelId")}/messages`,
          body: { body: { contentType: "text", content: String(a.content) } },
        }),
      },
      {
        tool: "teams_reply_message",
        label: "Reply in a thread",
        description: "Reply to an existing message in a Microsoft Teams channel.",
        category: "write",
        inputSchema: S(
          { teamId: str("team ID"), channelId: str("channel ID"), messageId: str("parent message ID"), content: str("reply text") },
          ["teamId", "channelId", "messageId", "content"],
        ),
        buildRequest: (a) => ({
          method: "POST",
          path: `/teams/${safeId(a.teamId, "teamId")}/channels/${safeId(a.channelId, "channelId")}/messages/${safeId(a.messageId, "messageId")}/replies`,
          body: { body: { contentType: "text", content: String(a.content) } },
        }),
      },
    ],
  },
];

export const APP_CATALOG: AppPreset[] = [
  ...OAUTH_APPS,
  {
    id: "gitlab",
    name: "GitLab",
    category: "Code",
    blurb: "Issues, merge requests and pipelines",
    baseUrl: "https://gitlab.com/api/v4",
    auth: bearer,
    secretLabel: "Personal access token",
    secretPlaceholder: "glpat-…",
    howTo: "In GitLab, open Preferences, then Access tokens. Add a token with the api scope and copy it.",
    howToUrl: "https://gitlab.com/-/user_settings/personal_access_tokens",
    hint: "GitLab REST API v4. Projects use URL-encoded paths, e.g. /projects/group%2Frepo/issues. Common: GET /projects?membership=true, GET /projects/:id/issues, POST /projects/:id/issues {title, description}, GET /projects/:id/merge_requests.",
    check: { method: "GET", path: "/user", who: (j) => j?.username },
  },
  {
    id: "vercel",
    name: "Vercel",
    category: "Code",
    blurb: "Deployments, projects and domains",
    baseUrl: "https://api.vercel.com",
    auth: bearer,
    secretLabel: "Access token",
    secretPlaceholder: "vercel token",
    howTo: "In Vercel, open Account settings, then Tokens. Create a token and copy it.",
    howToUrl: "https://vercel.com/account/settings/tokens",
    hint: "Vercel REST API. Common: GET /v9/projects, GET /v6/deployments?projectId=ID&limit=10, GET /v13/deployments/ID, GET /v4/domains.",
    check: { method: "GET", path: "/v2/user", who: (j) => j?.user?.username },
  },
  {
    id: "floo",
    name: "Floo",
    category: "Code",
    blurb: "Apps, deploys and sandboxes for agents",
    baseUrl: "https://api.getfloo.com",
    auth: bearer,
    secretLabel: "API key",
    secretPlaceholder: "Floo API key",
    howTo: "In Floo, open Settings, then API keys. Create a key and copy it.",
    howToUrl: "https://app.getfloo.com/settings",
    hint: "Floo API v1. Common: GET /v1/apps, POST /v1/deploy/plan {app} to plan a deploy (creates nothing), GET /v1/apps/APP_ID/status, GET /v1/apps/APP_ID/deploys, GET /v1/apps/APP_ID/logs?since=15m, GET /v1/orgs/sandboxes, POST /v1/orgs/sandboxes to start a sandbox, POST /v1/orgs/sandboxes/SANDBOX_ID/exec to run a command in it. Full reference: https://api.getfloo.com/openapi.json. Floo also has a remote MCP server at https://api.getfloo.com/mcp.",
    check: { method: "GET", path: "/v1/auth/whoami", who: (j) => j?.name || j?.email },
  },
  {
    id: "sentry",
    name: "Sentry",
    category: "Code",
    blurb: "Errors and issues from your apps",
    baseUrl: "https://sentry.io/api/0",
    auth: bearer,
    secretLabel: "Auth token",
    secretPlaceholder: "sntryu_…",
    howTo: "In Sentry, open User settings, then Personal tokens. Create a token with read access to projects and issues.",
    howToUrl: "https://sentry.io/settings/account/api/auth-tokens/",
    hint: "Sentry API. Common: GET /organizations/, GET /organizations/ORG/projects/, GET /projects/ORG/PROJECT/issues/?query=is:unresolved, GET /issues/ID/events/latest/.",
    check: { method: "GET", path: "/organizations/", who: (j) => (Array.isArray(j) && j[0]?.slug ? j.map((o: any) => o.slug).join(", ") : undefined) },
  },
  {
    id: "cloudflare",
    name: "Cloudflare",
    category: "Code",
    blurb: "DNS, zones and Workers",
    baseUrl: "https://api.cloudflare.com/client/v4",
    auth: bearer,
    secretLabel: "API token",
    secretPlaceholder: "Cloudflare API token",
    howTo: "In Cloudflare, open My profile, then API tokens. Create a token with only the permissions you need.",
    howToUrl: "https://dash.cloudflare.com/profile/api-tokens",
    hint: "Cloudflare API v4. Common: GET /zones, GET /zones/ZONE_ID/dns_records, POST /zones/ZONE_ID/dns_records {type, name, content, ttl}.",
    check: { method: "GET", path: "/user/tokens/verify", who: (j) => (j?.result?.status ? `token ${j.result.status}` : undefined), ok: (s, j) => s < 300 && j?.success === true },
  },
  {
    id: "slack",
    name: "Slack",
    category: "Chat",
    blurb: "Read channels and post messages",
    baseUrl: "https://slack.com/api",
    auth: bearer,
    secretLabel: "Bot token",
    secretPlaceholder: "xoxb-…",
    howTo: "Create a Slack app, add bot scopes such as channels:read, channels:history and chat:write, install it to your workspace and copy the Bot User OAuth Token. Invite the bot to the channels it should use.",
    howToUrl: "https://api.slack.com/apps",
    hint: "Slack Web API. Every reply has ok true or false. Common: GET /conversations.list?types=public_channel, GET /conversations.history?channel=C123&limit=20, POST /chat.postMessage {channel, text}, GET /users.info?user=U123.",
    check: { method: "POST", path: "/auth.test", who: (j) => (j?.user ? `${j.user} in ${j.team}` : undefined), ok: (s, j) => s < 300 && j?.ok === true },
  },
  {
    id: "discord",
    name: "Discord",
    category: "Chat",
    blurb: "Post to channels as a bot",
    baseUrl: "https://discord.com/api/v10",
    auth: { kind: "header", header: "Authorization", scheme: "Bot " },
    secretLabel: "Bot token",
    secretPlaceholder: "Bot token",
    howTo: "In the Discord developer portal, create an application, open Bot, reset and copy the token, then invite the bot to your server.",
    howToUrl: "https://discord.com/developers/applications",
    hint: "Discord API v10. Common: GET /users/@me/guilds, GET /guilds/GUILD_ID/channels, GET /channels/CHANNEL_ID/messages?limit=20, POST /channels/CHANNEL_ID/messages {content}.",
    check: { method: "GET", path: "/users/@me", who: (j) => j?.username },
  },
  {
    id: "notion",
    name: "Notion",
    category: "Projects and docs",
    blurb: "Search, read and write pages",
    baseUrl: "https://api.notion.com/v1",
    auth: bearer,
    headers: { "Notion-Version": "2022-06-28" },
    secretLabel: "Integration secret",
    secretPlaceholder: "ntn_…",
    howTo: "In Notion, open Settings, then Connections, then Develop or manage integrations. Create an internal integration and copy its secret. Then share the pages it may use with it.",
    howToUrl: "https://www.notion.so/profile/integrations",
    hint: "Notion API (version 2022-06-28). Only pages shared with the integration are visible. Common: POST /search {query}, GET /pages/ID, GET /blocks/ID/children, POST /pages {parent, properties, children}, PATCH /blocks/ID/children {children}.",
    check: { method: "GET", path: "/users/me", who: (j) => j?.name || j?.bot?.workspace_name },
  },
  {
    id: "linear",
    name: "Linear",
    category: "Projects and docs",
    blurb: "Issues, projects and cycles",
    baseUrl: "https://api.linear.app",
    auth: { kind: "header", header: "Authorization", scheme: "" },
    secretLabel: "API key",
    secretPlaceholder: "lin_api_…",
    howTo: "In Linear, open Settings, then Security and access, and create a personal API key.",
    howToUrl: "https://linear.app/settings/account/security",
    hint: 'Linear GraphQL API: everything is POST /graphql {query, variables}. Examples: { issues(first: 20) { nodes { identifier title state { name } } } }, mutation { issueCreate(input: {teamId: "…", title: "…"}) { issue { identifier url } } }, { teams { nodes { id name } } }.',
    check: { method: "POST", path: "/graphql", body: { query: "{ viewer { name email } }" }, who: (j) => j?.data?.viewer?.name, ok: (s, j) => s < 300 && !!j?.data?.viewer },
  },
  {
    id: "jira",
    name: "Jira",
    category: "Projects and docs",
    blurb: "Issues and projects in Atlassian",
    baseUrl: "https://{site}.atlassian.net/rest/api/3",
    fields: [
      { key: "site", label: "Site", placeholder: "yourteam", hint: "The first part of yourteam.atlassian.net.", pattern: SUB },
      { key: "email", label: "Your Atlassian email", placeholder: "you@company.com", pattern: EMAIL },
    ],
    auth: { kind: "basic", user: "{email}" },
    secretLabel: "API token",
    secretPlaceholder: "Atlassian API token",
    howTo: "In your Atlassian account, open Security, then API tokens, and create a token.",
    howToUrl: "https://id.atlassian.com/manage-profile/security/api-tokens",
    hint: "Jira Cloud REST API v3. Common: GET /search/jql?jql=assignee=currentUser()&fields=summary,status, GET /issue/KEY-1, POST /issue {fields: {project: {key}, summary, issuetype: {name: 'Task'}}}, POST /issue/KEY-1/comment {body}. Text fields use Atlassian Document Format.",
    check: { method: "GET", path: "/myself", who: (j) => j?.displayName },
  },
  {
    id: "asana",
    name: "Asana",
    category: "Projects and docs",
    blurb: "Tasks and projects",
    baseUrl: "https://app.asana.com/api/1.0",
    auth: bearer,
    secretLabel: "Personal access token",
    secretPlaceholder: "Asana token",
    howTo: "In Asana, open the developer console, create a personal access token and copy it.",
    howToUrl: "https://app.asana.com/0/my-apps",
    hint: "Asana API. Replies are wrapped in data. Common: GET /workspaces, GET /projects?workspace=ID, GET /tasks?project=ID&opt_fields=name,completed, POST /tasks {data: {name, projects: [ID]}}.",
    check: { method: "GET", path: "/users/me", who: (j) => j?.data?.name },
  },
  {
    id: "todoist",
    name: "Todoist",
    category: "Projects and docs",
    blurb: "Personal and team to-dos",
    baseUrl: "https://api.todoist.com/api/v1",
    auth: bearer,
    secretLabel: "API token",
    secretPlaceholder: "Todoist API token",
    howTo: "In Todoist, open Settings, then Integrations, then Developer, and copy your API token.",
    howToUrl: "https://app.todoist.com/app/settings/integrations/developer",
    hint: "Todoist API v1. Lists are paged in results. Common: GET /projects, GET /tasks?project_id=ID, POST /tasks {content, due_string}, POST /tasks/ID/close.",
    check: { method: "GET", path: "/projects", who: (j) => (Array.isArray(j?.results) ? `${j.results.length} projects` : undefined) },
  },
  {
    id: "clickup",
    name: "ClickUp",
    category: "Projects and docs",
    blurb: "Tasks, lists and docs",
    baseUrl: "https://api.clickup.com/api/v2",
    auth: { kind: "header", header: "Authorization", scheme: "" },
    secretLabel: "API token",
    secretPlaceholder: "pk_…",
    howTo: "In ClickUp, open Settings, then Apps, and generate your personal API token.",
    howToUrl: "https://app.clickup.com/settings/apps",
    hint: "ClickUp API v2. Common: GET /team, GET /team/TEAM_ID/space, GET /space/ID/list, GET /list/ID/task, POST /list/ID/task {name, description}.",
    check: { method: "GET", path: "/user", who: (j) => j?.user?.username },
  },
  {
    id: "airtable",
    name: "Airtable",
    category: "Projects and docs",
    blurb: "Bases, tables and records",
    baseUrl: "https://api.airtable.com/v0",
    auth: bearer,
    secretLabel: "Personal access token",
    secretPlaceholder: "pat…",
    howTo: "In Airtable, open the builder hub, create a personal access token with the scopes and bases it needs.",
    howToUrl: "https://airtable.com/create/tokens",
    hint: "Airtable API. Common: GET /meta/bases, GET /meta/bases/BASE_ID/tables, GET /BASE_ID/TABLE?maxRecords=20, POST /BASE_ID/TABLE {records: [{fields}]}.",
    check: { method: "GET", path: "/meta/whoami", who: (j) => j?.email || j?.id },
  },
  {
    id: "hubspot",
    name: "HubSpot",
    category: "Sales and support",
    blurb: "Contacts, companies and deals",
    baseUrl: "https://api.hubapi.com",
    auth: bearer,
    secretLabel: "Private app token",
    secretPlaceholder: "pat-…",
    howTo: "In HubSpot, open Settings, then Integrations, then Private apps. Create an app with the CRM scopes it needs and copy its access token.",
    howToUrl: "https://app.hubspot.com/l/private-apps",
    hint: "HubSpot CRM API v3. Common: GET /crm/v3/objects/contacts?limit=20, POST /crm/v3/objects/contacts/search {filterGroups}, POST /crm/v3/objects/contacts {properties}, GET /crm/v3/objects/deals.",
    check: { method: "GET", path: "/account-info/v3/details", who: (j) => (j?.portalId ? `account ${j.portalId}` : undefined) },
  },
  {
    id: "intercom",
    name: "Intercom",
    category: "Sales and support",
    blurb: "Conversations and contacts",
    baseUrl: "https://api.intercom.io",
    auth: bearer,
    secretLabel: "Access token",
    secretPlaceholder: "Intercom access token",
    howTo: "In the Intercom developer hub, open your app, then Authentication, and copy the access token.",
    howToUrl: "https://app.intercom.com/a/apps/_/developer-hub",
    hint: "Intercom API. Common: GET /conversations?per_page=20, GET /conversations/ID, POST /conversations/ID/reply {message_type: 'comment', type: 'admin', admin_id, body}, POST /contacts/search {query}.",
    check: { method: "GET", path: "/me", who: (j) => j?.name },
  },
  {
    id: "zendesk",
    name: "Zendesk",
    category: "Sales and support",
    blurb: "Support tickets",
    baseUrl: "https://{subdomain}.zendesk.com/api/v2",
    fields: [
      { key: "subdomain", label: "Subdomain", placeholder: "yourteam", hint: "The first part of yourteam.zendesk.com.", pattern: SUB },
      { key: "email", label: "Agent email", placeholder: "you@company.com", pattern: EMAIL },
    ],
    auth: { kind: "basic", user: "{email}/token" },
    secretLabel: "API token",
    secretPlaceholder: "Zendesk API token",
    howTo: "In Zendesk Admin Center, open Apps and integrations, then Zendesk API. Turn on token access, add a token and copy it.",
    howToUrl: "https://support.zendesk.com/hc/en-us/articles/4408889192858",
    hint: "Zendesk Support API v2. Common: GET /tickets.json?sort_by=created_at&sort_order=desc, GET /tickets/ID.json, PUT /tickets/ID.json {ticket: {comment: {body, public}}}, GET /search.json?query=status:open.",
    check: { method: "GET", path: "/users/me.json", who: (j) => (j?.user?.id ? j.user.name : undefined) },
  },
  {
    id: "calendly",
    name: "Calendly",
    category: "Sales and support",
    blurb: "Meetings and booking links",
    baseUrl: "https://api.calendly.com",
    auth: bearer,
    secretLabel: "Personal access token",
    secretPlaceholder: "Calendly token",
    howTo: "In Calendly, open Integrations, then API and webhooks, and generate a personal access token.",
    howToUrl: "https://calendly.com/integrations/api_webhooks",
    hint: "Calendly API v2. Start with GET /users/me for your user URI. Common: GET /scheduled_events?user=URI&status=active, GET /event_types?user=URI.",
    check: { method: "GET", path: "/users/me", who: (j) => j?.resource?.name },
  },
  {
    id: "stripe",
    name: "Stripe",
    category: "Payments and shops",
    blurb: "Payments, customers and invoices",
    baseUrl: "https://api.stripe.com/v1",
    auth: bearer,
    bodyFormat: "form",
    secretLabel: "Restricted key",
    secretPlaceholder: "rk_live_…",
    howTo: "In Stripe, open Developers, then API keys, and create a restricted key with read access to what agents need. Avoid the full secret key.",
    howToUrl: "https://dashboard.stripe.com/apikeys",
    hint: "Stripe API. POST bodies are sent as form fields (nested keys like metadata[order]=1 work). Common: GET /balance, GET /charges?limit=10, GET /customers?email=a@b.com, GET /invoices?limit=10, GET /subscriptions?status=active.",
    check: { method: "GET", path: "/balance", who: (j) => (j?.object === "balance" ? (j.livemode ? "live account" : "test account") : undefined) },
  },
  {
    id: "shopify",
    name: "Shopify",
    category: "Payments and shops",
    blurb: "Orders, products and customers",
    baseUrl: "https://{shop}.myshopify.com/admin/api/2025-07",
    fields: [{ key: "shop", label: "Store", placeholder: "yourstore", hint: "The first part of yourstore.myshopify.com.", pattern: SUB }],
    auth: { kind: "header", header: "X-Shopify-Access-Token", scheme: "" },
    secretLabel: "Admin API access token",
    secretPlaceholder: "shpat_…",
    howTo: "In Shopify admin, open Settings, then Apps and sales channels, then Develop apps. Create an app, give it Admin API scopes, install it and copy the access token.",
    howToUrl: "https://help.shopify.com/en/manual/apps/app-types/custom-apps",
    hint: "Shopify Admin REST API 2025-07. Common: GET /orders.json?status=any&limit=20, GET /orders/ID.json, GET /products.json?limit=20, GET /customers/search.json?query=email:a@b.com.",
    check: { method: "GET", path: "/shop.json", who: (j) => j?.shop?.name },
  },
  {
    id: "mailchimp",
    name: "Mailchimp",
    category: "Email and texts",
    blurb: "Audiences and campaigns",
    baseUrl: "https://{dc}.api.mailchimp.com/3.0",
    auth: { kind: "basic", user: "circlechat" },
    secretLabel: "API key",
    secretPlaceholder: "…-us21",
    howTo: "In Mailchimp, open your profile, then Extras, then API keys, and create a key.",
    howToUrl: "https://admin.mailchimp.com/account/api/",
    hint: "Mailchimp Marketing API 3.0. Common: GET /lists, GET /lists/LIST_ID/members?count=20, POST /lists/LIST_ID/members {email_address, status: 'subscribed'}, GET /campaigns?count=10.",
    derive: (secret): Record<string, string> => {
      const m = /-([a-z]{2,4}\d{1,3})$/i.exec(secret.trim());
      return m ? { dc: m[1].toLowerCase() } : {};
    },
    check: { method: "GET", path: "/", who: (j) => j?.account_name },
  },
  {
    id: "resend",
    name: "Resend",
    category: "Email and texts",
    blurb: "Send email from your domain",
    baseUrl: "https://api.resend.com",
    auth: bearer,
    secretLabel: "API key",
    secretPlaceholder: "re_…",
    howTo: "In Resend, open API keys and create a key. Sending access is enough for sending email.",
    howToUrl: "https://resend.com/api-keys",
    hint: "Resend API. Send: POST /emails {from: 'Name <you@yourdomain.com>', to: ['a@b.com'], subject, html or text}. The from address must be on a verified domain.",
    check: {
      method: "GET",
      path: "/domains",
      who: (j) => (Array.isArray(j?.data) ? j.data.map((d: any) => d.name).join(", ") || "no domains yet" : j?.name === "restricted_api_key" ? "sending-only key" : undefined),
      // a sending-only key can't list domains, but it is a real key
      ok: (s, j) => s < 300 || j?.name === "restricted_api_key",
    },
  },
  {
    id: "twilio",
    name: "Twilio",
    category: "Email and texts",
    blurb: "Send texts and check messages",
    baseUrl: "https://api.twilio.com/2010-04-01/Accounts/{sid}",
    fields: [{ key: "sid", label: "Account SID", placeholder: "AC…", pattern: /^AC[0-9a-f]{32}$/i }],
    auth: { kind: "basic", user: "{sid}" },
    bodyFormat: "form",
    secretLabel: "Auth token",
    secretPlaceholder: "Twilio auth token",
    howTo: "In the Twilio console, the Account SID and Auth token are on the account dashboard.",
    howToUrl: "https://console.twilio.com/",
    hint: "Twilio API 2010-04-01, scoped to this account. POST bodies are form fields. Send a text: POST /Messages.json {To: '+15551234567', From: '+15557654321', Body}. List: GET /Messages.json?PageSize=20.",
    check: { method: "GET", path: ".json", who: (j) => j?.friendly_name },
  },
];

export function preset(id: string): AppPreset | undefined {
  return APP_CATALOG.find((p) => p.id === id);
}

export function isOAuthAppPreset(p: AppPreset): boolean {
  return p.auth === "oauth" && !!p.provider;
}

/** Turn granted OAuth scope strings into plain-English labels (e.g. "Can read mail, can send mail"). */
export function describeGrantedScopes(p: AppPreset, granted: string[]): string[] {
  const labels = p.scopeLabels ?? {};
  const grantedLower = new Set(granted.map((s) => s.toLowerCase()));
  const out: string[] = [];
  for (const [scope, label] of Object.entries(labels)) {
    const short = scope.split("/").pop()?.toLowerCase() ?? scope.toLowerCase();
    if (grantedLower.has(scope.toLowerCase()) || grantedLower.has(short)) {
      if (!out.includes(label)) out.push(label);
    }
  }
  if (!out.length && p.scopeLabels) {
    return Object.values(p.scopeLabels);
  }
  return out;
}

const fill = (tpl: string, vals: Record<string, string>) => tpl.replace(/\{(\w+)\}/g, (_, k) => vals[k] ?? "");

/** Turn a preset plus what the person typed into an HTTP connection config. Throws on bad input. */
export function presetConfig(p: AppPreset, input: Record<string, unknown>, secret: string): Record<string, any> {
  if (p.auth === "oauth") throw new Error(`${p.name} connects with OAuth, not a pasted token`);
  const vals: Record<string, string> = { ...(p.derive?.(secret) ?? {}) };
  for (const f of p.fields ?? []) {
    const v = String(input[f.key] ?? "").trim();
    if (!f.pattern.test(v)) throw new Error(`${f.label} doesn't look right`);
    vals[f.key] = v;
  }
  for (const k of p.baseUrl.match(/\{(\w+)\}/g) ?? []) {
    const key = k.slice(1, -1);
    if (!vals[key]) throw new Error(p.id === "mailchimp" ? "That API key should end with its data centre, like -us21" : `missing ${key}`);
    if (!/^[a-z0-9-]+$/i.test(vals[key])) throw new Error(`${key} doesn't look right`);
  }
  const cfg: Record<string, any> = {
    preset: p.id,
    baseUrl: fill(p.baseUrl, vals),
    hint: p.hint,
    fields: Object.fromEntries((p.fields ?? []).map((f) => [f.key, vals[f.key]])),
  };
  if (p.auth.kind === "header") {
    cfg.authHeader = p.auth.header;
    cfg.authScheme = p.auth.scheme;
  } else {
    cfg.authBasicUser = fill(p.auth.user, vals);
  }
  if (p.headers) cfg.headers = p.headers;
  if (p.bodyFormat === "form") cfg.bodyFormat = "form";
  return cfg;
}

/** The auth and extra headers for a connection's config and secret. */
export function connectionHeaders(cfg: any, secret: string): Record<string, string> {
  const h: Record<string, string> = { ...(cfg.headers ?? {}) };
  if (!secret) return h;
  if (cfg.authBasicUser) h.Authorization = "Basic " + Buffer.from(`${cfg.authBasicUser}:${secret}`).toString("base64");
  else h[cfg.authHeader || "Authorization"] = (cfg.authScheme ?? "Bearer ") + secret;
  return h;
}

/** Form-encode a JSON body the way Stripe and Twilio expect (a[b]=c for nested objects). */
export function formEncode(body: unknown): string {
  const out = new URLSearchParams();
  const walk = (v: unknown, key: string) => {
    if (v === null || v === undefined) return;
    if (Array.isArray(v)) v.forEach((x, i) => walk(x, `${key}[${i}]`));
    else if (typeof v === "object") for (const [k, x] of Object.entries(v as object)) walk(x, key ? `${key}[${k}]` : k);
    else out.append(key, String(v));
  };
  walk(body, "");
  return out.toString();
}

/** Call the preset's "who am I" endpoint. */
export async function checkPreset(p: AppPreset, cfg: any, secret: string, fetchImpl: typeof fetch = fetch): Promise<{ ok: boolean; detail: string }> {
  const url = /^https?:\/\//i.test(p.check.path) ? p.check.path : cfg.baseUrl + fill(p.check.path, cfg.fields ?? {});
  const res = await fetchImpl(url, {
    method: p.check.method,
    headers: {
      ...connectionHeaders(cfg, secret),
      accept: "application/json",
      ...(p.check.body ? { "content-type": "application/json" } : {}),
    },
    body: p.check.body ? JSON.stringify(p.check.body) : undefined,
    redirect: "manual",
    signal: AbortSignal.timeout(15_000),
  });
  const text = await res.text();
  let j: any = null;
  try {
    j = JSON.parse(text);
  } catch {}
  const ok = p.check.ok ? p.check.ok(res.status, j) : res.status >= 200 && res.status < 300;
  if (ok) {
    const who = p.check.who(j);
    return { ok: true, detail: who ? `Connected: ${who}` : "Connected" };
  }
  // some APIs answer a bad key with 400 (Cloudflare, Resend), Slack with 200 and ok: false
  const badKey = res.status === 400 && /invalid[^"]*(key|token|header|auth)|(key|token)[^"]*invalid|authori[sz]ation/i.test(text);
  if (res.status === 401 || res.status === 403 || badKey || j?.error === "invalid_auth" || j?.ok === false)
    return { ok: false, detail: `${p.name} didn't accept that token (${res.status}${j?.error && typeof j.error === "string" ? ", " + j.error : ""}).` };
  if (res.status === 404 && p.fields?.length)
    return { ok: false, detail: `${p.name} couldn't find that ${p.fields[0].label.toLowerCase()}. Check the spelling.` };
  return { ok: false, detail: `${p.name} answered ${res.status}. Check the details and try again.` };
}
