// SPDX-License-Identifier: AGPL-3.0-only
// What an agent does on the web right now, in words for the chat: "Reading thisisgalway.ie".
export interface Doing {
  kind: "search" | "read" | "write";
  text: string;
  site?: string;
}
/** What the finished answer says about it. */
export interface WebUse {
  searches: number;
  sites: string[];
}

export function siteOf(url: unknown): string {
  try {
    const u = new URL(String(url));
    return /^https?:$/.test(u.protocol) ? u.hostname.replace(/^www\./, "").slice(0, 80) : "";
  } catch {
    return "";
  }
}

/** Works for CircleChat's own tools and for the ones an engine brings (WebSearch, webfetch and so on). */
export function webDoing(tool: string, args: any): Doing | null {
  const name = tool.toLowerCase().replace(/[^a-z]/g, "");
  if (/^(web_?search|websearch|searchweb)$/.test(name)) {
    const q = String(args?.query ?? "").replace(/\s+/g, " ").trim();
    if (!q) return { kind: "search", text: "Searching the web" };
    return { kind: "search", text: `Searching the web for "${q.length > 70 ? q.slice(0, 69).trimEnd() + "…" : q}"` };
  }
  if (/^(webread|webfetch|fetch|webextract|browseropen)$/.test(name)) {
    const site = siteOf(args?.url);
    return site ? { kind: "read", text: `Reading ${site}`, site } : null;
  }
  return null;
}

const PLAIN: [RegExp, string][] = [
  [/^(terminal|bash|shell|execute|exec|process|write|edit|patch|apply_patch|multiedit|read|ls|glob|grep|(read|write|edit|search|list|find)_files?|execute_code|notebook\w*)$/, "Working on files"],
  [/^(browser|vision_|screenshot|computer)/, "Looking at the page"],
  [/^(web_?fetch|web_read|fetch|web_extract)$/, "Reading a web page"],
  [/^web_?search$/, "Searching the web"],
  [/^schedule_(create|update|delete)$/, "Setting a reminder"],
  [/^schedule_|^event_/, "Looking at its schedule"],
  [/^page_create$/, "Making a page"],
  [/^page_(update|append|replace_section)$/, "Changing a page"],
  [/^page_/, "Looking at the pages"],
  [/^(chat_search|chat_history|session_search)$/, "Looking through the chat"],
  [/^chat_attach$/, "Attaching a file"],
  [/^chat_file$/, "Opening a file"],
  [/^(recall|memory)$/, "Looking in its memory"],
  [/^remember$/, "Making a note"],
  [/^email_(send|reply)$/, "Writing an email"],
  [/^email_/, "Reading email"],
  [/^(propose_plan|todo\w*|update_plan)$/, "Making a plan"],
  [/^task_(list|get)$/, "Looking at the tasks"],
  [/^task_/, "Updating the tasks"],
  [/^skills?_/, "Looking at a skill"],
  [/^(app_|agent_|event_types)/, "Looking at the apps"],
  [/^github_/, "Working in GitHub"],
  [/^(gmail|outlook)_.*(send|reply|forward|draft)/, "Writing an email"],
  [/^(gmail|outlook)_/, "Working with email"],
  [/^(gcal|googlecalendar|google_calendar)_/, "Working in the calendar"],
  [/^(gdrive|googledrive|google_drive|onedrive|one_drive)_/, "Working in the files online"],
  [/^slack_/, "Working in Slack"],
  [/^notion_/, "Working in Notion"],
  [/^(handoff|list_agents|delegate_task|task)$/, "Asking another agent"],
  [/^(image_generate|generate_image)$/, "Making a picture"],
];
const PLAIN_KIND: Record<string, string> = { read: "Working on files", edit: "Working on files", delete: "Working on files", move: "Working on files", execute: "Working on files", search: "Looking for something", fetch: "Reading a web page" };

/** The live status in words for everybody. The full technical text is in the activity log. */
export function plainDoing(tool: string, kind = ""): string {
  return PLAIN.find(([re]) => re.test(tool))?.[1] ?? (/^tool_(search|describe|call)$/.test(tool) ? "Working" : (PLAIN_KIND[kind] ?? "Working"));
}
