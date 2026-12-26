// SPDX-License-Identifier: AGPL-3.0-only
// SQLite storage (node:sqlite, no native deps). One file, WAL mode.
import { DatabaseSync } from "node:sqlite";
import { mkdirSync } from "node:fs";
import { dirname } from "node:path";

export type DB = DatabaseSync;

const SCHEMA = `
CREATE TABLE IF NOT EXISTS settings (key TEXT PRIMARY KEY, value TEXT NOT NULL);

CREATE TABLE IF NOT EXISTS users (
  id TEXT PRIMARY KEY, email TEXT UNIQUE NOT NULL, name TEXT NOT NULL,
  pass_hash TEXT NOT NULL, role TEXT NOT NULL CHECK (role IN ('owner','admin','builder','member')),
  tz TEXT NOT NULL DEFAULT '',
  left_at INTEGER, left_by TEXT NOT NULL DEFAULT '', -- set when an admin removed this person (people.ts)
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS sessions (token TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE, expires_at INTEGER NOT NULL);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY, handle TEXT UNIQUE NOT NULL, name TEXT NOT NULL, role_title TEXT NOT NULL DEFAULT '',
  style TEXT NOT NULL DEFAULT 'classic', colour TEXT NOT NULL DEFAULT 'coral', avatar TEXT NOT NULL DEFAULT '',
  engine TEXT NOT NULL, model TEXT NOT NULL DEFAULT '', instructions TEXT NOT NULL DEFAULT '',
  autonomy TEXT NOT NULL DEFAULT 'act' CHECK (autonomy IN ('ask','act','auto')),
  sandbox TEXT NOT NULL DEFAULT 'docker', email TEXT NOT NULL DEFAULT '',
  budget_cents INTEGER NOT NULL DEFAULT 0, created_by TEXT, archived INTEGER NOT NULL DEFAULT 0,
  template_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS chats (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('group','dm','agents')), name TEXT NOT NULL,
  created_by TEXT, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_members (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  member_type TEXT NOT NULL CHECK (member_type IN ('user','agent')), member_id TEXT NOT NULL,
  last_read_ts INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (chat_id, member_type, member_id)
);
CREATE TABLE IF NOT EXISTS chat_reads (chat_id TEXT NOT NULL, user_id TEXT NOT NULL, ts INTEGER NOT NULL, marked_unread INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (chat_id, user_id));
CREATE TABLE IF NOT EXISTS chat_pins (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);
CREATE INDEX IF NOT EXISTS chat_pins_user ON chat_pins(user_id);
CREATE TABLE IF NOT EXISTS chat_starters_hidden (
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  ts INTEGER NOT NULL,
  PRIMARY KEY (chat_id, user_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  author_type TEXT NOT NULL CHECK (author_type IN ('user','agent','system')), author_id TEXT NOT NULL DEFAULT '',
  kind TEXT NOT NULL DEFAULT 'text', body TEXT NOT NULL DEFAULT '', meta TEXT NOT NULL DEFAULT '{}', ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS messages_chat_ts ON messages(chat_id, ts);
CREATE TABLE IF NOT EXISTS reactions (
  message_id TEXT NOT NULL REFERENCES messages(id) ON DELETE CASCADE,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  emoji TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (message_id, user_id, emoji)
);
CREATE INDEX IF NOT EXISTS reactions_message ON reactions(message_id);
CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  message_id TEXT NOT NULL DEFAULT '',
  uploader_type TEXT NOT NULL CHECK (uploader_type IN ('user','agent')), uploader_id TEXT NOT NULL,
  name TEXT NOT NULL, mime TEXT NOT NULL, size INTEGER NOT NULL,
  width INTEGER, height INTEGER, sha256 TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS files_chat ON files(chat_id);
CREATE INDEX IF NOT EXISTS files_message ON files(message_id);

CREATE TABLE IF NOT EXISTS agent_sessions (
  agent_id TEXT NOT NULL, scope TEXT NOT NULL, engine_session_id TEXT NOT NULL, updated_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, scope)
);
CREATE TABLE IF NOT EXISTS agent_instruction_versions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  instructions TEXT NOT NULL,
  saved_by TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_instruction_versions_agent_ts ON agent_instruction_versions(agent_id, ts);
CREATE TABLE IF NOT EXISTS deliveries (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, chat_id TEXT NOT NULL, from_type TEXT NOT NULL, from_id TEXT NOT NULL,
  text TEXT NOT NULL, hop INTEGER NOT NULL DEFAULT 0, goal_id TEXT NOT NULL DEFAULT '',
  source_message_id TEXT NOT NULL DEFAULT '',
  state TEXT NOT NULL DEFAULT 'queued' CHECK (state IN ('queued','injected','answered','failed','dropped')),
  idem TEXT UNIQUE, error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS deliveries_agent_state ON deliveries(agent_id, state);

CREATE TABLE IF NOT EXISTS approvals (
  id TEXT PRIMARY KEY, agent_id TEXT NOT NULL, chat_id TEXT NOT NULL DEFAULT '', source TEXT NOT NULL,
  title TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '{}', options TEXT NOT NULL DEFAULT '[]',
  state TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending','approved','denied','expired','cancelled')),
  decision TEXT NOT NULL DEFAULT '', decided_by TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS tool_calls (
  seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT UNIQUE NOT NULL, agent_id TEXT NOT NULL, chat_id TEXT NOT NULL DEFAULT '',
  tool TEXT NOT NULL, args TEXT NOT NULL DEFAULT '{}', as_identity TEXT NOT NULL DEFAULT '',
  approval TEXT NOT NULL DEFAULT '', status TEXT NOT NULL, result TEXT NOT NULL DEFAULT '',
  cost_micros INTEGER NOT NULL DEFAULT 0, request_id TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL, prev_hash TEXT NOT NULL, hash TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS memories (
  id TEXT PRIMARY KEY, scope TEXT NOT NULL CHECK (scope IN ('team','chat','agent')), scope_id TEXT NOT NULL DEFAULT '',
  text TEXT NOT NULL, source TEXT NOT NULL DEFAULT '', by_type TEXT NOT NULL, by_id TEXT NOT NULL,
  created_at INTEGER NOT NULL, forgotten_at INTEGER, forgotten_by TEXT
);

CREATE TABLE IF NOT EXISTS tasks (
  id TEXT PRIMARY KEY, chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE, title TEXT NOT NULL,
  assignee_type TEXT NOT NULL DEFAULT '', assignee_id TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'todo' CHECK (status IN ('todo','working','needs_you','checking','done')),
  plan_id TEXT NOT NULL DEFAULT '', created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL,
  description TEXT NOT NULL DEFAULT '', priority TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS task_comments (
  id TEXT PRIMARY KEY, task_id TEXT NOT NULL REFERENCES tasks(id) ON DELETE CASCADE,
  author_type TEXT NOT NULL CHECK (author_type IN ('user','agent')), author_id TEXT NOT NULL,
  body TEXT NOT NULL, ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS task_comments_task_ts ON task_comments(task_id, ts);

CREATE TABLE IF NOT EXISTS secrets (
  id TEXT PRIMARY KEY, name TEXT NOT NULL, iv TEXT NOT NULL, tag TEXT NOT NULL, data TEXT NOT NULL, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS connections (
  id TEXT PRIMARY KEY, app TEXT NOT NULL, name TEXT NOT NULL,
  identity TEXT NOT NULL CHECK (identity IN ('agent','user')), owner_user_id TEXT NOT NULL DEFAULT '',
  secret_id TEXT NOT NULL DEFAULT '', config TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'ok',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS mcp_servers (
  id TEXT PRIMARY KEY, name TEXT UNIQUE NOT NULL, transport TEXT NOT NULL CHECK (transport IN ('http','stdio')),
  url TEXT NOT NULL DEFAULT '', command TEXT NOT NULL DEFAULT '', args TEXT NOT NULL DEFAULT '[]',
  env_secrets TEXT NOT NULL DEFAULT '{}', tools TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL DEFAULT 'new',
  error TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL
);
-- who may use a connection or MCP server: workspace, a chat or an agent. Nothing = off everywhere.
CREATE TABLE IF NOT EXISTS grants (
  resource_type TEXT NOT NULL CHECK (resource_type IN ('connection','mcp')), resource_id TEXT NOT NULL,
  target_type TEXT NOT NULL CHECK (target_type IN ('workspace','chat','agent')), target_id TEXT NOT NULL DEFAULT '',
  PRIMARY KEY (resource_type, resource_id, target_type, target_id)
);
CREATE TABLE IF NOT EXISTS policies (
  resource_type TEXT NOT NULL, resource_id TEXT NOT NULL, tool TEXT NOT NULL,
  decision TEXT NOT NULL CHECK (decision IN ('allow','ask','block','off')),
  PRIMARY KEY (resource_type, resource_id, tool)
);

CREATE TABLE IF NOT EXISTS triggers (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL CHECK (kind IN ('webhook','schedule')), name TEXT NOT NULL,
  secret TEXT NOT NULL DEFAULT '', schedule TEXT NOT NULL DEFAULT '', tz TEXT NOT NULL DEFAULT '', filter TEXT NOT NULL DEFAULT '{}',
  chat_id TEXT NOT NULL, agent_id TEXT NOT NULL, prompt TEXT NOT NULL, enabled INTEGER NOT NULL DEFAULT 1,
  last_run_minute TEXT NOT NULL DEFAULT '', until_ts INTEGER NOT NULL DEFAULT 0, paused_reason TEXT NOT NULL DEFAULT '',
  fail_streak INTEGER NOT NULL DEFAULT 0, run_at INTEGER NOT NULL DEFAULT 0,
  created_by_type TEXT NOT NULL DEFAULT 'user', created_by_id TEXT NOT NULL DEFAULT '', requested_by TEXT NOT NULL DEFAULT '',
  watch_url TEXT NOT NULL DEFAULT '', watch_config TEXT NOT NULL DEFAULT '{}', watch_state TEXT NOT NULL DEFAULT '{}',
  quiet INTEGER NOT NULL DEFAULT 0, purpose TEXT NOT NULL DEFAULT '',
  event_config TEXT NOT NULL DEFAULT '', event_state TEXT NOT NULL DEFAULT '{}', event_remote TEXT NOT NULL DEFAULT '',
  skip TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS trigger_runs (
  id TEXT PRIMARY KEY, trigger_id TEXT NOT NULL REFERENCES triggers(id) ON DELETE CASCADE,
  status TEXT NOT NULL, summary TEXT NOT NULL DEFAULT '', payload TEXT NOT NULL DEFAULT '',
  delivery_id TEXT NOT NULL DEFAULT '', error TEXT NOT NULL DEFAULT '', ts INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS usage (
  agent_id TEXT NOT NULL, day TEXT NOT NULL, tokens INTEGER NOT NULL DEFAULT 0, cost_micros INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (agent_id, day)
);
-- hosted installs: one-time sign-in tokens already used (kept until they expire)
CREATE TABLE IF NOT EXISTS sso_used (nonce TEXT PRIMARY KEY, expires_at INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS bridges (
  id TEXT PRIMARY KEY, kind TEXT NOT NULL, chat_id TEXT NOT NULL, external_id TEXT NOT NULL,
  secret_id TEXT NOT NULL DEFAULT '', config TEXT NOT NULL DEFAULT '{}', enabled INTEGER NOT NULL DEFAULT 1, created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS telegram_bots (
  id TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL DEFAULT '',
  username TEXT NOT NULL DEFAULT '',
  name TEXT NOT NULL DEFAULT '',
  secret_id TEXT NOT NULL,
  api_base TEXT NOT NULL DEFAULT '',
  update_offset INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'stopped',
  last_error TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS telegram_link_codes (
  code TEXT PRIMARY KEY,
  bot_id TEXT NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER,
  linked_bridge_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS telegram_link_codes_bot ON telegram_link_codes(bot_id);
CREATE TABLE IF NOT EXISTS telegram_message_map (
  bot_id TEXT NOT NULL REFERENCES telegram_bots(id) ON DELETE CASCADE,
  telegram_chat_id TEXT NOT NULL,
  telegram_msg_id INTEGER NOT NULL,
  circlechat_msg_id TEXT NOT NULL,
  ts INTEGER NOT NULL,
  PRIMARY KEY (bot_id, telegram_chat_id, telegram_msg_id)
);
CREATE INDEX IF NOT EXISTS telegram_message_map_cc ON telegram_message_map(bot_id, telegram_chat_id, circlechat_msg_id);
-- Slack and Microsoft Teams (bridges/chatApps.ts)
CREATE TABLE IF NOT EXISTS chat_app_links (
  app TEXT PRIMARY KEY CHECK (app IN ('slack','teams')),
  external_id TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '',
  secret_id TEXT NOT NULL DEFAULT '',
  bot_user_id TEXT NOT NULL DEFAULT '',
  agent_id TEXT NOT NULL DEFAULT '',
  channels TEXT NOT NULL DEFAULT '[]',
  dm INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'setup',
  last_error TEXT NOT NULL DEFAULT '',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS chat_app_threads (
  app TEXT NOT NULL,
  external_id TEXT NOT NULL,
  thread_key TEXT NOT NULL,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (app, external_id, thread_key)
);
CREATE INDEX IF NOT EXISTS chat_app_threads_chat ON chat_app_threads(chat_id);
CREATE TABLE IF NOT EXISTS chat_app_events (id TEXT PRIMARY KEY, ts INTEGER NOT NULL);
CREATE TABLE IF NOT EXISTS mailboxes (
  id TEXT PRIMARY KEY,
  agent_id TEXT UNIQUE NOT NULL REFERENCES agents(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL REFERENCES chats(id) ON DELETE CASCADE,
  address TEXT NOT NULL,
  imap_host TEXT NOT NULL,
  imap_port INTEGER NOT NULL DEFAULT 993,
  imap_secure INTEGER NOT NULL DEFAULT 1,
  smtp_host TEXT NOT NULL,
  smtp_port INTEGER NOT NULL DEFAULT 465,
  smtp_secure INTEGER NOT NULL DEFAULT 1,
  username TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  auth_kind TEXT NOT NULL DEFAULT 'password',
  oauth_tokens_enc TEXT NOT NULL DEFAULT '',
  oauth_expires_at INTEGER NOT NULL DEFAULT 0,
  oauth_scopes TEXT NOT NULL DEFAULT '[]',
  oauth_reauth_required INTEGER NOT NULL DEFAULT 0,
  folder TEXT NOT NULL DEFAULT 'INBOX',
  mode TEXT NOT NULL DEFAULT 'all' CHECK (mode IN ('all','unread_only')),
  allow_from TEXT NOT NULL DEFAULT '',
  mark_read INTEGER NOT NULL DEFAULT 0,
  allow_new_email INTEGER NOT NULL DEFAULT 0,
  allow_private_net INTEGER NOT NULL DEFAULT 0,
  allow_insecure INTEGER NOT NULL DEFAULT 0,
  instruction TEXT NOT NULL DEFAULT 'Read this email. Draft a reply and ask before sending.',
  filter_from TEXT NOT NULL DEFAULT '',
  filter_subject TEXT NOT NULL DEFAULT '',
  last_uid INTEGER NOT NULL DEFAULT 0,
  uid_validity INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL DEFAULT 'stopped',
  last_error TEXT NOT NULL DEFAULT '',
  fail_streak INTEGER NOT NULL DEFAULT 0,
  last_checked_at INTEGER NOT NULL DEFAULT 0,
  last_email_at INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  paused_at INTEGER
);
CREATE TABLE IF NOT EXISTS mail_messages (
  id TEXT PRIMARY KEY,
  mailbox_id TEXT NOT NULL REFERENCES mailboxes(id) ON DELETE CASCADE,
  direction TEXT NOT NULL CHECK (direction IN ('in','out')),
  message_id_header TEXT NOT NULL DEFAULT '',
  in_reply_to TEXT NOT NULL DEFAULT '',
  references_header TEXT NOT NULL DEFAULT '',
  thread_key TEXT NOT NULL DEFAULT '',
  from_addr TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  to_addrs TEXT NOT NULL DEFAULT '',
  subject TEXT NOT NULL DEFAULT '',
  body_text TEXT NOT NULL DEFAULT '',
  chat_message_id TEXT NOT NULL DEFAULT '',
  uid INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS mail_messages_mailbox_ts ON mail_messages(mailbox_id, ts);
CREATE INDEX IF NOT EXISTS mail_messages_msgid ON mail_messages(mailbox_id, message_id_header);
CREATE INDEX IF NOT EXISTS mail_messages_thread ON mail_messages(mailbox_id, thread_key);
CREATE TABLE IF NOT EXISTS invites (
  id TEXT PRIMARY KEY, token_hash TEXT UNIQUE NOT NULL, role TEXT NOT NULL,
  name TEXT NOT NULL DEFAULT '', email TEXT NOT NULL DEFAULT '', chats TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL DEFAULT '', created_at INTEGER NOT NULL, expires_at INTEGER NOT NULL,
  used_at INTEGER, used_by TEXT, revoked_at INTEGER, emailed_at INTEGER
);
CREATE TABLE IF NOT EXISTS api_keys (
  id TEXT PRIMARY KEY, user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL, prefix TEXT NOT NULL, key_hash TEXT UNIQUE NOT NULL,
  created_at INTEGER NOT NULL, last_used_at INTEGER, revoked_at INTEGER
);
CREATE INDEX IF NOT EXISTS api_keys_user ON api_keys(user_id);

CREATE TABLE IF NOT EXISTS mail_settings (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  host TEXT NOT NULL DEFAULT '',
  port INTEGER NOT NULL DEFAULT 587,
  secure INTEGER NOT NULL DEFAULT 0,
  username TEXT NOT NULL DEFAULT '',
  password_enc TEXT NOT NULL DEFAULT '',
  from_name TEXT NOT NULL DEFAULT '',
  from_email TEXT NOT NULL DEFAULT '',
  updated_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);

CREATE TABLE IF NOT EXISTS oauth_providers (
  id TEXT PRIMARY KEY CHECK (id IN ('google','microsoft')),
  client_id TEXT NOT NULL DEFAULT '',
  client_secret_enc TEXT NOT NULL DEFAULT '',
  tenant TEXT NOT NULL DEFAULT 'common',
  enabled_login INTEGER NOT NULL DEFAULT 0,
  allowed_domains TEXT NOT NULL DEFAULT '[]',
  auto_join INTEGER NOT NULL DEFAULT 0,
  created_by TEXT NOT NULL DEFAULT '',
  updated_at INTEGER NOT NULL DEFAULT 0
);
CREATE TABLE IF NOT EXISTS oauth_states (
  state TEXT PRIMARY KEY,
  provider TEXT NOT NULL CHECK (provider IN ('google','microsoft')),
  purpose TEXT NOT NULL CHECK (purpose IN ('login','invite','connect')),
  verifier TEXT NOT NULL,
  nonce TEXT NOT NULL DEFAULT '',
  browser_hash TEXT NOT NULL,
  meta TEXT NOT NULL DEFAULT '{}',
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS oauth_states_expires ON oauth_states(expires_at);
CREATE TABLE IF NOT EXISTS user_identities (
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  provider TEXT NOT NULL CHECK (provider IN ('google','microsoft')),
  subject TEXT NOT NULL,
  email TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (provider, subject)
);
CREATE INDEX IF NOT EXISTS user_identities_user ON user_identities(user_id);

CREATE TABLE IF NOT EXISTS password_resets (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  token_hash TEXT UNIQUE NOT NULL,
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  used_at INTEGER
);
CREATE INDEX IF NOT EXISTS password_resets_user ON password_resets(user_id);

CREATE TABLE IF NOT EXISTS push_subscriptions (
  id TEXT PRIMARY KEY,
  user_id TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  endpoint TEXT UNIQUE NOT NULL,
  p256dh TEXT NOT NULL,
  auth TEXT NOT NULL,
  user_agent TEXT NOT NULL DEFAULT '',
  fail_count INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  last_ok_at INTEGER
);
CREATE INDEX IF NOT EXISTS push_subscriptions_user ON push_subscriptions(user_id);

CREATE TABLE IF NOT EXISTS pages (
  id TEXT PRIMARY KEY,
  title TEXT NOT NULL,
  icon TEXT NOT NULL DEFAULT '',
  body TEXT NOT NULL DEFAULT '',
  chat_id TEXT REFERENCES chats(id) ON DELETE SET NULL,
  scope TEXT NOT NULL DEFAULT 'chat' CHECK (scope IN ('chat','workspace')),
  version INTEGER NOT NULL DEFAULT 1,
  created_by_type TEXT NOT NULL CHECK (created_by_type IN ('user','agent')),
  created_by_id TEXT NOT NULL,
  updated_by_type TEXT NOT NULL CHECK (updated_by_type IN ('user','agent')),
  updated_by_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER,
  share_token_hash TEXT UNIQUE,
  share_created_at INTEGER,
  share_created_by TEXT
);
CREATE INDEX IF NOT EXISTS pages_chat ON pages(chat_id);
CREATE INDEX IF NOT EXISTS pages_updated ON pages(updated_at);
CREATE TABLE IF NOT EXISTS page_versions (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  title TEXT NOT NULL,
  body TEXT NOT NULL,
  author_type TEXT NOT NULL CHECK (author_type IN ('user','agent')),
  author_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL,
  UNIQUE (page_id, n)
);
CREATE INDEX IF NOT EXISTS page_versions_page_n ON page_versions(page_id, n);
CREATE TABLE IF NOT EXISTS page_comments (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL REFERENCES pages(id) ON DELETE CASCADE,
  author_type TEXT NOT NULL CHECK (author_type IN ('user','agent')),
  author_id TEXT NOT NULL,
  body TEXT NOT NULL,
  ts INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE INDEX IF NOT EXISTS page_comments_page_ts ON page_comments(page_id, ts);

CREATE TABLE IF NOT EXISTS logins (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  host TEXT NOT NULL,
  username TEXT NOT NULL,
  password_enc TEXT NOT NULL,
  totp_secret_enc TEXT NOT NULL DEFAULT '',
  totp_digits INTEGER NOT NULL DEFAULT 6,
  totp_period INTEGER NOT NULL DEFAULT 30,
  totp_algo TEXT NOT NULL DEFAULT 'SHA1',
  notes TEXT NOT NULL DEFAULT '',
  agents TEXT NOT NULL DEFAULT '[]',
  created_by TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_used_by TEXT NOT NULL DEFAULT ''
);

CREATE TABLE IF NOT EXISTS catalog_apps (
  slug TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  description TEXT NOT NULL DEFAULT '',
  categories TEXT NOT NULL DEFAULT '[]',
  logo_url TEXT NOT NULL DEFAULT '',
  auth_schemes TEXT NOT NULL DEFAULT '[]',
  managed_auth_schemes TEXT NOT NULL DEFAULT '[]',
  no_auth INTEGER NOT NULL DEFAULT 0,
  tools_count INTEGER NOT NULL DEFAULT 0,
  triggers_count INTEGER NOT NULL DEFAULT 0,
  deprecated INTEGER NOT NULL DEFAULT 0,
  rank INTEGER NOT NULL DEFAULT 0,
  fetched_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS catalog_apps_rank ON catalog_apps(deprecated, rank);

CREATE TABLE IF NOT EXISTS catalog_states (
  state TEXT PRIMARY KEY,
  slug TEXT NOT NULL,
  user_id TEXT NOT NULL,
  identity TEXT NOT NULL CHECK (identity IN ('agent','user')),
  composio_user_id TEXT NOT NULL,
  connected_account_id TEXT NOT NULL DEFAULT '',
  reconnect_id TEXT NOT NULL DEFAULT '',
  alias TEXT NOT NULL DEFAULT '',
  browser_hash TEXT NOT NULL,
  expires_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS catalog_states_expires ON catalog_states(expires_at);

CREATE TABLE IF NOT EXISTS catalog_calls (
  day TEXT PRIMARY KEY,
  count INTEGER NOT NULL DEFAULT 0
);

-- cards an agent posts to connect an app or set up an agent; id = the message id
CREATE TABLE IF NOT EXISTS setup_cards (
  id TEXT PRIMARY KEY REFERENCES messages(id) ON DELETE CASCADE,
  chat_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  target_key TEXT NOT NULL,
  state TEXT NOT NULL DEFAULT 'waiting',
  goal_id TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  decided_by TEXT NOT NULL DEFAULT '',
  decided_at INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS setup_cards_chat ON setup_cards(chat_id, target_key, state);
CREATE TABLE IF NOT EXISTS skills (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL UNIQUE,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  body TEXT NOT NULL,
  files TEXT NOT NULL DEFAULT '[]',
  source TEXT NOT NULL DEFAULT 'written' CHECK (source IN ('written','agent','ready','imported')),
  source_url TEXT NOT NULL DEFAULT '',
  enabled INTEGER NOT NULL DEFAULT 1,
  access TEXT NOT NULL DEFAULT 'all' CHECK (access IN ('all','chosen')),
  agent_ids TEXT NOT NULL DEFAULT '[]',
  version INTEGER NOT NULL DEFAULT 1,
  created_by_type TEXT NOT NULL,
  created_by_id TEXT NOT NULL,
  updated_by_type TEXT NOT NULL,
  updated_by_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  last_used_at INTEGER,
  last_used_by TEXT NOT NULL DEFAULT ''
);
CREATE TABLE IF NOT EXISTS skill_versions (
  id TEXT PRIMARY KEY,
  skill_id TEXT NOT NULL REFERENCES skills(id) ON DELETE CASCADE,
  n INTEGER NOT NULL,
  title TEXT NOT NULL,
  description TEXT NOT NULL,
  body TEXT NOT NULL,
  files TEXT NOT NULL DEFAULT '[]',
  author_type TEXT NOT NULL,
  author_id TEXT NOT NULL,
  note TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL,
  UNIQUE (skill_id, n)
);
`;

// Columns added to existing tables after 2.0. CREATE TABLE IF NOT EXISTS does not change a table that
// is already there, so every new column on an old table goes in this list: [table, column, definition].
// New tables go in SCHEMA above. Never edit or remove a line here once it has shipped; only add lines.
const ADDED_COLUMNS: [table: string, column: string, definition: string][] = [
  ["agents", "template_id", "TEXT NOT NULL DEFAULT ''"],
  ["tasks", "description", "TEXT NOT NULL DEFAULT ''"],
  ["tasks", "priority", "TEXT NOT NULL DEFAULT ''"],
  ["users", "tz", "TEXT NOT NULL DEFAULT ''"],
  ["triggers", "tz", "TEXT NOT NULL DEFAULT ''"],
  ["triggers", "until_ts", "INTEGER NOT NULL DEFAULT 0"],
  ["triggers", "paused_reason", "TEXT NOT NULL DEFAULT ''"],
  ["triggers", "fail_streak", "INTEGER NOT NULL DEFAULT 0"],
  ["trigger_runs", "delivery_id", "TEXT NOT NULL DEFAULT ''"],
  ["trigger_runs", "error", "TEXT NOT NULL DEFAULT ''"],
  ["triggers", "run_at", "INTEGER NOT NULL DEFAULT 0"],
  ["triggers", "created_by_type", "TEXT NOT NULL DEFAULT 'user'"],
  ["triggers", "created_by_id", "TEXT NOT NULL DEFAULT ''"],
  ["triggers", "requested_by", "TEXT NOT NULL DEFAULT ''"],
  ["chat_reads", "marked_unread", "INTEGER NOT NULL DEFAULT 0"],
  ["deliveries", "source_message_id", "TEXT NOT NULL DEFAULT ''"],
  ["agents", "avatar", "TEXT NOT NULL DEFAULT ''"],
  ["invites", "emailed_at", "INTEGER"],
  ["triggers", "watch_url", "TEXT NOT NULL DEFAULT ''"],
  ["triggers", "watch_config", "TEXT NOT NULL DEFAULT '{}'"],
  ["triggers", "watch_state", "TEXT NOT NULL DEFAULT '{}'"],
  ["tool_calls", "request_id", "TEXT NOT NULL DEFAULT ''"],
  ["mailboxes", "auth_kind", "TEXT NOT NULL DEFAULT 'password'"],
  ["mailboxes", "oauth_tokens_enc", "TEXT NOT NULL DEFAULT ''"],
  ["mailboxes", "oauth_expires_at", "INTEGER NOT NULL DEFAULT 0"],
  ["mailboxes", "oauth_scopes", "TEXT NOT NULL DEFAULT '[]'"],
  ["mailboxes", "oauth_reauth_required", "INTEGER NOT NULL DEFAULT 0"],
  ["triggers", "quiet", "INTEGER NOT NULL DEFAULT 0"],
  ["triggers", "purpose", "TEXT NOT NULL DEFAULT ''"],
  ["triggers", "event_config", "TEXT NOT NULL DEFAULT ''"],
  ["triggers", "event_state", "TEXT NOT NULL DEFAULT '{}'"],
  ["triggers", "event_remote", "TEXT NOT NULL DEFAULT ''"],
  ["triggers", "skip", "TEXT NOT NULL DEFAULT '[]'"],
  ["catalog_states", "card", "TEXT NOT NULL DEFAULT ''"],
  ["agent_sessions", "skills_seen", "TEXT NOT NULL DEFAULT ''"],
  ["agent_sessions", "briefed", "TEXT NOT NULL DEFAULT ''"],
  ["chat_app_links", "app_secret_id", "TEXT NOT NULL DEFAULT ''"],
  ["users", "left_at", "INTEGER"],
  ["users", "left_by", "TEXT NOT NULL DEFAULT ''"],
  ["chats", "origin", "TEXT NOT NULL DEFAULT ''"],
];

function addMissingColumns(db: DB): void {
  for (const [table, column, definition] of ADDED_COLUMNS) {
    const have = db.prepare(`PRAGMA table_info(${table})`).all() as { name: string }[];
    if (!have.some((c) => c.name === column)) db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

/**
 * Text for a search: small letters without their marks, so "zurek" and "żurek" both find "Żurek".
 * SQLite's own LOWER only knows A to Z. The length stays the same, so a place in it is a place in the text.
 */
export function foldText(text: string): string {
  const low = text.toLowerCase();
  return low.replace(/[\u00df-\u024f\u1e00-\u1eff]/g, (c) => (({ ł: "l", ø: "o", đ: "d", ı: "i" }) as Record<string, string>)[c] ?? c.normalize("NFD")[0]);
}
export function openDb(path: string): DB {
  if (path !== ":memory:") mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  db.exec("PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;");
  db.function("FOLD", { deterministic: true }, (v) => (typeof v === "string" ? foldText(v) : v));
  db.exec(SCHEMA);
  addMissingColumns(db);
  return db;
}

export function now(): number {
  return Date.now();
}

/** Was this person removed from the workspace? False for ids that are not a person here, like slack:U1. */
export function hasLeft(db: DB, userId: string): boolean {
  return !!userId && !!db.prepare("SELECT 1 FROM users WHERE id = ? AND left_at IS NOT NULL").get(userId);
}
/** Is this a person who works here now? Ask this, not only "is there a row", before giving somebody a right. */
export function isActiveUser(db: DB, userId: string): boolean {
  return !!userId && !!db.prepare("SELECT 1 FROM users WHERE id = ? AND left_at IS NULL").get(userId);
}
export function userName(db: DB, userId: string): string {
  return (db.prepare("SELECT name FROM users WHERE id = ?").get(userId) as { name: string } | undefined)?.name ?? "";
}

export function getSetting(db: DB, key: string): string | undefined {
  const r = db.prepare("SELECT value FROM settings WHERE key = ?").get(key) as { value: string } | undefined;
  return r?.value;
}
export function setSetting(db: DB, key: string, value: string): void {
  db.prepare("INSERT INTO settings(key, value) VALUES(?, ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value").run(key, value);
}

export function json<T>(s: string | null | undefined, fallback: T): T {
  if (!s) return fallback;
  try {
    return JSON.parse(s) as T;
  } catch {
    return fallback;
  }
}
