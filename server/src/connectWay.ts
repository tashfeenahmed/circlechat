// SPDX-License-Identifier: AGPL-3.0-only
// One place that answers two questions about an app:
//   1. Which app does a person mean by "calendar" or "google mail"?  -> findApps()
//   2. What is the best way to connect it in this workspace?          -> connectWay()
// The connect card in a chat and the Apps screen in Settings both use connectWay(), so they
// always offer the same thing.
import { json, type DB } from "./db.ts";
import { APP_CATALOG, isOAuthAppPreset, preset } from "./apps.ts";
import { BUILTIN_CATALOG_SLUGS, builtinsForCatalogSlug, type CatalogAppRow, type ComposioService } from "./composio.ts";
import { getOAuthProvider, providerDisplayName } from "./oauth.ts";

/**
 * builtin_oauth  the workspace has its own Google or Microsoft app: sign in with that
 * catalog        one-tap sign-in through the app catalog (`slug`)
 * catalog_key    a catalog app that needs a key or token, typed into a form
 * token          a built-in app that needs a token, typed into its form
 * needs_admin    an admin must do something first; `text` says what
 */
export type ConnectWayKind = "builtin_oauth" | "catalog" | "catalog_key" | "token" | "needs_admin";

export interface ConnectWay {
  way: ConnectWayKind;
  /** catalog slug, for "catalog" and "catalog_key" */
  slug?: string;
  /** the app also has a token form, as the other way next to a one-tap sign-in */
  tokenToo?: boolean;
  /** what the sign-in page will show or ask for that would surprise a person */
  note?: string;
  /** for "needs_admin": what must happen first, in plain words */
  text?: string;
  /** for "needs_admin": the sign-in provider an admin can set up in Settings */
  setupProvider?: "google" | "microsoft";
  /** for "needs_admin": nothing to set up in this workspace, `text` says why the app list is closed */
  retry?: boolean;
}

export interface AppRef {
  /** a built-in app id ("gmail", "github") or a catalog slug ("pipedrive") */
  id: string;
  name: string;
  source: "builtin" | "catalog";
}

export interface ConnectWayDeps {
  db: DB;
  composio?: ComposioService;
}

const ONE_TAP = new Set(["OAUTH2", "DCR_OAUTH", "OAUTH1"]);
const KEY_SCHEMES = new Set(["API_KEY", "BEARER_TOKEN", "BASIC"]);
const BUILTINS: readonly AppRef[] = [
  ...APP_CATALOG.map((p): AppRef => ({ id: p.id, name: p.name, source: "builtin" })),
  { id: "github", name: "GitHub", source: "builtin" },
];

const hasOneTap = (row: CatalogAppRow | undefined): boolean => !!row && !row.deprecated && row.managedAuthSchemes.some((s) => ONE_TAP.has(s.toUpperCase()));

export function builtinApp(appId: string): AppRef | undefined {
  return BUILTINS.find((a) => a.id === appId);
}

/** Why there is no app list now: our hosting service refuses it (trying again won't help), or it is away. */
export function catalogClosedText(composio?: ComposioService): string {
  return composio?.refusal() || "The list of apps can't be reached right now. Try again in a few minutes.";
}

const GOOGLE_SLUGS = new Set(["gmail", "googlecalendar", "googledrive", "googlesheets", "googledocs"]);
/** The sign-in belongs to Composio, so its page shows that name, and for Gmail asks for more than mail. */
function signInNote(composio: ComposioService, slug: string, name: string): string {
  const row = composio.getCachedApp(slug);
  if (!row || row.noAuth || !hasOneTap(row)) return "";
  const shows = GOOGLE_SLUGS.has(slug) ? "Google will show the name Composio." : `${name} may show the name Composio.`;
  const more = slug === "gmail" && !composio.limitedSignIn(slug) ? " Google will also ask for your contacts and your profile, such as address, phone and birthday. Mail does not need them." : "";
  return `${shows} That is the service we use to connect apps.${more}`;
}
/** What an agent can do with a catalog app after the sign-in, where the app's own words say less than the sign-in allows. */
const CATALOG_ABILITIES: Record<string, string[]> = {
  gmail: ["Can read mail", "Can create drafts", "Can send mail", "Can delete mail"],
  googlecalendar: ["Can see your calendars", "Can add, change and delete events"],
  googledrive: ["Can see, change, share and delete all your files"],
};
export function abilitiesOf(way: ConnectWay): string[] {
  return way.way === "catalog" ? (CATALOG_ABILITIES[way.slug ?? ""] ?? []) : [];
}

/** The best way to connect this app here. The only place with this rule. */
export function connectWay(deps: ConnectWayDeps, app: AppRef): ConnectWay {
  const w = findWay(deps, app);
  const note = w.way === "catalog" ? signInNote(deps.composio!, w.slug!, app.name) : "";
  return note ? { ...w, note } : w;
}
function findWay(deps: ConnectWayDeps, app: AppRef): ConnectWay {
  const { db, composio } = deps;
  const catalogOn = !!composio?.isConfigured() && !composio.isUnavailable();
  if (app.source === "catalog") {
    const row = composio?.getCachedApp(app.id);
    if (composio?.isConfigured() && !catalogOn) return { way: "needs_admin", retry: true, text: catalogClosedText(composio) };
    if (!catalogOn || !row || row.deprecated)
      return { way: "needs_admin", text: `${app.name} comes from the app catalog, and the catalog is not available right now. An admin can check it in Settings, Apps.` };
    if (row.noAuth || hasOneTap(row)) return { way: "catalog", slug: row.slug };
    const schemes = row.authSchemes.map((s) => s.toUpperCase());
    if (schemes.some((s) => KEY_SCHEMES.has(s))) return { way: "catalog_key", slug: row.slug };
    // with your own Composio project an admin can add a sign-in there; our hosted catalog has no such place
    if (!composio!.isManaged() && schemes.some((s) => ONE_TAP.has(s))) return { way: "catalog", slug: row.slug };
    return { way: "needs_admin", text: `${app.name} has no ready sign-in in the app catalog yet, so it can't be connected here.` };
  }
  const p = preset(app.id);
  const oauth = p && isOAuthAppPreset(p) ? p : undefined;
  if (oauth?.provider) {
    const prov = getOAuthProvider(db, oauth.provider);
    if (prov?.clientId && prov.hasSecret) return { way: "builtin_oauth" };
  }
  const slug = catalogOn ? (BUILTIN_CATALOG_SLUGS[app.id] ?? []).find((s) => hasOneTap(composio!.getCachedApp(s))) : undefined;
  if (slug) return { way: "catalog", slug, ...(oauth ? {} : { tokenToo: true }) };
  if (!oauth) return { way: "token" };
  // the catalog would do it, but it is not here yet (a new workspace) or not reachable
  if (composio?.isConfigured() && (!catalogOn || composio.cachedAppCount() === 0))
    return { way: "needs_admin", retry: true, text: catalogClosedText(composio) };
  const who = providerDisplayName(oauth.provider!);
  return {
    way: "needs_admin",
    setupProvider: oauth.provider,
    text: `An admin must set up ${who} first: in Settings, Sign-in and app connections, add the ${who} client ID and client secret. After that, ${app.name} connects with one click.`,
  };
}

/** Wait a short time for the catalog on a new workspace, so the first answer is not wrong. */
export async function catalogReady(composio: ComposioService | undefined, waitMs = 15_000): Promise<void> {
  if (!composio?.isConfigured()) return;
  let timer: NodeJS.Timeout | undefined;
  const ready = (async () => {
    await composio.ensureMeta();
    if (!composio.isUnavailable() && composio.cachedAppCount() === 0) await composio.syncCatalog(false);
  })().catch(() => {});
  await Promise.race([ready, new Promise<void>((r) => (timer = setTimeout(r, waitMs)))]);
  clearTimeout(timer);
}

// ---------------------------------------------------------------- finding the app a person means
const GOOGLE = ["gmail", "google_calendar", "google_drive", "google_sheets", "google_docs"];
const MICROSOFT = ["outlook_mail", "outlook_calendar", "onedrive", "microsoft_teams"];
const MAIL = ["gmail", "outlook_mail"];
const CALENDAR = ["google_calendar", "outlook_calendar"];
/** Common words for the built-in apps. More than one app: the agent asks which one. */
const WORDS: Record<string, string[]> = {
  "google mail": ["gmail"],
  "g mail": ["gmail"],
  googlemail: ["gmail"],
  "google email": ["gmail"],
  mail: MAIL,
  email: MAIL,
  emails: MAIL,
  "e mail": MAIL,
  inbox: MAIL,
  mailbox: MAIL,
  calendar: CALENDAR,
  calendars: CALENDAR,
  agenda: CALENDAR,
  diary: CALENDAR,
  gcal: ["google_calendar"],
  "google cal": ["google_calendar"],
  drive: ["google_drive"],
  gdrive: ["google_drive"],
  "g drive": ["google_drive"],
  files: ["google_drive", "onedrive"],
  "cloud storage": ["google_drive", "onedrive"],
  sheets: ["google_sheets"],
  "google sheet": ["google_sheets"],
  spreadsheet: ["google_sheets"],
  spreadsheets: ["google_sheets"],
  docs: ["google_docs"],
  "google doc": ["google_docs"],
  documents: ["google_docs"],
  google: GOOGLE,
  "google workspace": GOOGLE,
  "g suite": GOOGLE,
  microsoft: MICROSOFT,
  "microsoft 365": MICROSOFT,
  "office 365": MICROSOFT,
  office: MICROSOFT,
  outlook: ["outlook_mail", "outlook_calendar"],
  "outlook email": ["outlook_mail"],
  hotmail: ["outlook_mail"],
  "microsoft calendar": ["outlook_calendar"],
  "one drive": ["onedrive"],
  teams: ["microsoft_teams"],
  "ms teams": ["microsoft_teams"],
  "git hub": ["github"],
  "git lab": ["gitlab"],
  "hub spot": ["hubspot"],
  "click up": ["clickup"],
  "air table": ["airtable"],
  "mail chimp": ["mailchimp"],
};
const MAX_CHOICES = 6;

const words = (s: string) =>
  s
    .toLowerCase()
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
const squash = (s: string) => words(s).replace(/ /g, "");
/** "my Gmail account" -> "gmail" */
const core = (s: string) =>
  words(s)
    .replace(/^(?:(?:my|our|the|a|an) )+/, "")
    .replace(/(?: (?:app|account|accounts|integration|api))+$/, "");

/** The apps that fit these words: one when it is clear, several when a person must choose. */
export function findApps(deps: ConnectWayDeps, query: string): AppRef[] {
  const raw = String(query ?? "").slice(0, 80);
  const q = core(raw) || words(raw);
  if (!q) return [];
  const flat = squash(q);
  const builtins = (ids: readonly string[]) => ids.map(builtinApp).filter((a): a is AppRef => !!a);

  // 1. exact: a built-in id or name, then a common word
  const exact = BUILTINS.filter((a) => squash(a.id) === flat || squash(a.name) === flat);
  if (exact.length) return exact;
  if (Object.hasOwn(WORDS, q)) return builtins(WORDS[q]);

  // 2. the catalog, exact name or slug; a copy of a built-in app becomes that built-in app
  const { composio, db } = deps;
  const on = !!composio?.isConfigured() && !composio.isUnavailable();
  const rows = on
    ? (db.prepare("SELECT slug, name FROM catalog_apps WHERE deprecated = 0 AND slug != 'composio' ORDER BY rank ASC, name ASC").all() as { slug: string; name: string }[])
    : [];
  const refs = (list: { slug: string; name: string }[]) => {
    const out: AppRef[] = [];
    for (const r of list) {
      const own = builtinsForCatalogSlug(r.slug);
      for (const a of own.length ? builtins(own.map((b) => b.id)) : [{ id: r.slug, name: r.name, source: "catalog" as const }])
        if (!out.some((x) => x.id === a.id)) out.push(a);
    }
    return out;
  };
  const same = rows.filter((r) => squash(r.slug) === flat || squash(r.name) === flat);
  if (same.length) return refs(same).slice(0, MAX_CHOICES);

  // 3. part of a name
  const terms = q.split(" ");
  const fits = (s: string) => terms.every((t) => words(s).split(" ").some((w) => w.startsWith(t)));
  const partial = [...BUILTINS.filter((a) => fits(a.name)), ...refs(rows.filter((r) => fits(r.name)))];
  return partial.filter((a, i) => partial.findIndex((x) => x.id === a.id) === i).slice(0, MAX_CHOICES);
}

// ---------------------------------------------------------------- connections of an app
/** Is this connection row the given app, whichever way it was connected? */
export function connectionIsApp(row: { app: string; config: string }, app: AppRef): boolean {
  if (app.id === "github" && row.app === "github") return true;
  const cfg = json<Record<string, unknown>>(row.config, {});
  if (row.app === "composio") {
    const slug = String(cfg.slug ?? "");
    return app.source === "catalog" ? slug === app.id : (BUILTIN_CATALOG_SLUGS[app.id] ?? []).includes(slug);
  }
  return app.source === "builtin" && (row.app === "oauth" || row.app === "http") && cfg.preset === app.id;
}

/** The account a connection signs in with, for people to recognise. Never a secret. */
export function connectionAccount(row: { app: string; config: string }): string {
  const cfg = json<Record<string, unknown>>(row.config, {});
  const label = row.app === "oauth" ? cfg.accountEmail : row.app === "composio" && !cfg.noAuth ? cfg.accountLabel : "";
  const s = String(label ?? "").replace(/\s+/g, " ").trim();
  return s === "Connected account" ? "" : s.slice(0, 80);
}
