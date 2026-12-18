import { DatabaseSync } from 'node:sqlite';
import { randomBytes } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export const RELEASE_COOLDOWN_MS = 30 * 24 * 60 * 60 * 1000;

const SCHEMA = `
PRAGMA foreign_keys = ON;
CREATE TABLE IF NOT EXISTS users (
  id INTEGER PRIMARY KEY,
  username TEXT NOT NULL UNIQUE COLLATE NOCASE,
  display_name TEXT NOT NULL,
  pass_hash TEXT NOT NULL,
  country TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'user',          -- user | staff | admin
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS numbers (
  e164 TEXT PRIMARY KEY,
  user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  kind TEXT NOT NULL DEFAULT 'user',          -- user | system | server | reserved
  label TEXT,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  released_at INTEGER                          -- set when a user gives it up (30 day cooldown)
);
CREATE INDEX IF NOT EXISTS numbers_user ON numbers(user_id);
CREATE TABLE IF NOT EXISTS linked_accounts (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,                      -- discord | matrix | stoat | root | gamevox | ...
  platform_user_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (platform, platform_user_id)
);
CREATE TABLE IF NOT EXISTS messages (
  id INTEGER PRIMARY KEY,
  from_e164 TEXT NOT NULL,
  to_e164 TEXT NOT NULL,
  body TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  delivered_at INTEGER,
  read_at INTEGER
);
CREATE INDEX IF NOT EXISTS messages_pair ON messages(from_e164, to_e164, created_at);
CREATE TABLE IF NOT EXISTS call_logs (
  id INTEGER PRIMARY KEY,
  from_e164 TEXT NOT NULL,
  to_e164 TEXT NOT NULL,
  started_at INTEGER NOT NULL,
  answered_at INTEGER,
  ended_at INTEGER,
  result TEXT                                  -- answered | missed | busy | voicemail | blocked
);
CREATE TABLE IF NOT EXISTS sip_accounts (
  e164 TEXT PRIMARY KEY REFERENCES numbers(e164) ON DELETE CASCADE,
  a1_hash TEXT NOT NULL,                       -- md5(user:realm:password); plain password is never stored
  vm_pin TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS user_settings (
  user_id INTEGER PRIMARY KEY REFERENCES users(id) ON DELETE CASCADE,
  json TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS contacts (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  e164 TEXT NOT NULL,
  name TEXT NOT NULL,
  favorite INTEGER NOT NULL DEFAULT 0,
  speed_dial INTEGER,                          -- 1-9
  ringtone TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, e164)
);
CREATE TABLE IF NOT EXISTS thread_settings (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  peer TEXT NOT NULL,                          -- E.164 or group:<id>
  pinned INTEGER NOT NULL DEFAULT 0,
  archived INTEGER NOT NULL DEFAULT 0,
  muted_until INTEGER,
  PRIMARY KEY (user_id, peer)
);
CREATE TABLE IF NOT EXISTS scheduled_messages (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  from_e164 TEXT NOT NULL,
  to_raw TEXT,
  group_id INTEGER,
  body TEXT NOT NULL,
  send_at INTEGER NOT NULL,
  sent_at INTEGER,
  error TEXT
);
CREATE TABLE IF NOT EXISTS credit_ledger (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  amount INTEGER NOT NULL,                     -- + earned, - spent. Balance = the sum
  reason TEXT NOT NULL,                        -- ad | test_ad | admin
  ref TEXT UNIQUE,                             -- e.g. Google's id of the ad view: counts only once
  note TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS credit_ledger_user ON credit_ledger(user_id, created_at);
CREATE TABLE IF NOT EXISTS reports (
  id INTEGER PRIMARY KEY,
  reporter_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  e164 TEXT NOT NULL,
  reason TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);
CREATE TABLE IF NOT EXISTS tickets (
  id INTEGER PRIMARY KEY,
  user_e164 TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',         -- open | closed
  assigned_to TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  closed_at INTEGER
);
CREATE INDEX IF NOT EXISTS tickets_user ON tickets(user_e164, status);
CREATE TABLE IF NOT EXISTS push_tokens (
  token TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  platform TEXT NOT NULL,                      -- android | windows | linux
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS api_tokens (
  id INTEGER PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  name TEXT NOT NULL,
  hash TEXT NOT NULL UNIQUE,                   -- sha256 of the token; the token itself is never stored
  created_at INTEGER NOT NULL,
  last_used_at INTEGER
);
CREATE TABLE IF NOT EXISTS kv (
  key TEXT PRIMARY KEY,
  value TEXT NOT NULL
);
CREATE TABLE IF NOT EXISTS media (
  id TEXT PRIMARY KEY,                         -- random, unguessable
  owner_user_id INTEGER REFERENCES users(id) ON DELETE SET NULL,
  mime TEXT NOT NULL,
  size INTEGER NOT NULL,
  name TEXT NOT NULL,
  path TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS groups (
  id INTEGER PRIMARY KEY,
  name TEXT NOT NULL,
  created_by INTEGER REFERENCES users(id) ON DELETE SET NULL,
  created_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS group_members (
  group_id INTEGER NOT NULL REFERENCES groups(id) ON DELETE CASCADE,
  e164 TEXT NOT NULL,
  PRIMARY KEY (group_id, e164)
);
CREATE TABLE IF NOT EXISTS blocked_numbers (
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  e164 TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (user_id, e164)
);
CREATE TABLE IF NOT EXISTS link_codes (
  code TEXT PRIMARY KEY,
  user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  expires_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS voicemails (
  id INTEGER PRIMARY KEY,
  from_e164 TEXT NOT NULL,
  to_e164 TEXT NOT NULL,
  file TEXT NOT NULL,                          -- path under the recordings dir
  duration_s INTEGER NOT NULL DEFAULT 0,
  transcript TEXT,
  created_at INTEGER NOT NULL,
  heard_at INTEGER
);
CREATE TABLE IF NOT EXISTS blocked_attempts (
  day TEXT NOT NULL,
  code TEXT NOT NULL,
  count INTEGER NOT NULL DEFAULT 0,
  PRIMARY KEY (day, code)
);
`;

export type Db = DatabaseSync;

export function openDb(path: string): Db {
  if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
  const db = new DatabaseSync(path);
  if (path !== ':memory:') db.exec('PRAGMA journal_mode = WAL;');
  db.exec(SCHEMA);
  // Columns added after the first release (ALTER fails harmlessly if they already exist).
  for (const sql of [
    'ALTER TABLE messages ADD COLUMN media TEXT', 'ALTER TABLE messages ADD COLUMN group_id INTEGER',
    'ALTER TABLE messages ADD COLUMN reply_to INTEGER', 'ALTER TABLE messages ADD COLUMN edited_at INTEGER',
    'ALTER TABLE messages ADD COLUMN deleted_at INTEGER', 'ALTER TABLE messages ADD COLUMN reactions TEXT',
    'ALTER TABLE sip_accounts ADD COLUMN salt TEXT', 'ALTER TABLE users ADD COLUMN tokens_valid_after INTEGER NOT NULL DEFAULT 0',
    'ALTER TABLE users ADD COLUMN extension TEXT', 'ALTER TABLE call_logs ADD COLUMN duration_s INTEGER',
    'ALTER TABLE messages ADD COLUMN auto INTEGER', 'ALTER TABLE messages ADD COLUMN rich TEXT',
    'ALTER TABLE numbers ADD COLUMN burned INTEGER NOT NULL DEFAULT 0', // given up for good: nobody gets it again
    'ALTER TABLE numbers ADD COLUMN warning TEXT', // scam | fraud | abuse (by staff), or suspected (by fraud.ts)
    'ALTER TABLE numbers ADD COLUMN cleared_at INTEGER', // staff looked and removed the warning
    'ALTER TABLE numbers ADD COLUMN warning_note TEXT',
    'ALTER TABLE users ADD COLUMN verified_name TEXT', // a business whose name was checked by an admin
    'ALTER TABLE users ADD COLUMN burned_at INTEGER', 'ALTER TABLE users ADD COLUMN chose_number INTEGER NOT NULL DEFAULT 1',
  ]) {
    try { db.exec(sql); } catch { /* already there */ }
  }
  // Once: 'international' used to be the default and was saved along with any other setting. Move everybody to the new default.
  if (db.prepare("INSERT OR IGNORE INTO kv (key, value) VALUES ('display_format_auto', '1')").run().changes) {
    db.exec("UPDATE user_settings SET json = json_set(json, '$.displayFormat', 'auto') WHERE json_extract(json, '$.displayFormat') = 'international'");
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS users_extension ON users(extension) WHERE extension IS NOT NULL');
  db.exec('CREATE INDEX IF NOT EXISTS messages_group ON messages(group_id, created_at)');
  return db;
}

/** Taken = owned, system, burned, or released less than 30 days ago. */
export function isTaken(db: Db, e164: string, now = Date.now()): boolean {
  const row = db.prepare('SELECT user_id, kind, released_at, burned FROM numbers WHERE e164 = ?').get(e164) as
    | { user_id: number | null; kind: string; released_at: number | null; burned: number }
    | undefined;
  if (!row) return false;
  if (row.burned || row.user_id !== null || row.kind !== 'user') return true;
  return row.released_at !== null && now - row.released_at < RELEASE_COOLDOWN_MS;
}

/**
 * Forget everything tied to a number so its next owner starts clean: texts, voicemail, call history,
 * groups and the SIP login. Returns voicemail files to delete from disk.
 */
export function purgeNumber(db: Db, e164: string): string[] {
  const files = purgeVoicemail(db, e164);
  db.prepare('DELETE FROM messages WHERE from_e164 = ? OR to_e164 = ?').run(e164, e164);
  db.prepare('DELETE FROM voicemails WHERE from_e164 = ?').run(e164);
  db.prepare('DELETE FROM call_logs WHERE from_e164 = ? OR to_e164 = ?').run(e164, e164);
  db.prepare('DELETE FROM tickets WHERE user_e164 = ?').run(e164);
  db.prepare('DELETE FROM contacts WHERE e164 = ?').run(e164);
  db.prepare('DELETE FROM blocked_numbers WHERE e164 = ?').run(e164);
  cutAccess(db, e164);
  return files;
}

/** Delete a number's mailbox. Returns the audio files. */
export function purgeVoicemail(db: Db, e164: string): string[] {
  const files = (db.prepare("SELECT file FROM voicemails WHERE to_e164 = ? AND file <> ''").all(e164) as { file: string }[]).map((v) => v.file);
  db.prepare('DELETE FROM voicemails WHERE to_e164 = ?').run(e164);
  return files;
}

/** The old owner must not keep calling, or reading groups, as this number. */
function cutAccess(db: Db, e164: string) {
  db.prepare('DELETE FROM sip_accounts WHERE e164 = ?').run(e164);
  db.prepare('DELETE FROM group_members WHERE e164 = ?').run(e164);
  db.prepare('DELETE FROM scheduled_messages WHERE from_e164 = ? AND sent_at IS NULL').run(e164);
}

/** Take a number away from its owner and start the 30 day cooldown. `burn` = nobody ever gets it again. */
export function releaseNumber(db: Db, e164: string, now = Date.now(), burn = false) {
  if (burn) db.prepare('UPDATE numbers SET burned = 1 WHERE e164 = ?').run(e164);
  db.prepare("UPDATE numbers SET user_id = NULL, is_primary = 0, kind = 'user', label = NULL, released_at = ? WHERE e164 = ?").run(now, e164);
  cutAccess(db, e164);
}

/** Atomically give a number to a user. Returns false if someone else got it first. */
export function claimNumber(db: Db, e164: string, userId: number, primary: boolean, now = Date.now()): boolean {
  const reuse = db
    .prepare(
      `UPDATE numbers SET user_id = ?, is_primary = ?, released_at = NULL, created_at = ?, warning = NULL, warning_note = NULL, cleared_at = NULL
       WHERE e164 = ? AND user_id IS NULL AND kind = 'user' AND burned = 0 AND (released_at IS NULL OR released_at < ?)`,
    )
    .run(userId, primary ? 1 : 0, now, e164, now - RELEASE_COOLDOWN_MS);
  if (reuse.changes === 1) { purgeNumber(db, e164); return true; }
  const ins = db
    .prepare(`INSERT INTO numbers (e164, user_id, kind, is_primary, created_at) VALUES (?, ?, 'user', ?, ?) ON CONFLICT DO NOTHING`)
    .run(e164, userId, primary ? 1 : 0, now);
  return ins.changes === 1;
}

/**
 * Give a number's owner another number and take everything along: texts, calls, voicemail, groups, other people's contacts.
 * `to` must be free. The phone login is made again by the app (desk phones need the new one typed in). Returns files to delete.
 */
export function renumber(db: Db, from: string, to: string): string[] {
  const files = purgeNumber(db, to); // leftovers of an earlier owner
  db.prepare('DELETE FROM numbers WHERE e164 = ?').run(to);
  const sip = db.prepare('SELECT vm_pin FROM sip_accounts WHERE e164 = ?').get(from) as { vm_pin: string } | undefined;
  db.prepare('DELETE FROM sip_accounts WHERE e164 = ?').run(from);
  db.prepare('UPDATE numbers SET e164 = ? WHERE e164 = ?').run(to, from);
  if (sip) db.prepare('INSERT INTO sip_accounts (e164, a1_hash, vm_pin, updated_at) VALUES (?, ?, ?, ?)').run(to, randomBytes(16).toString('hex'), sip.vm_pin, Date.now());
  for (const [table, col] of [['messages', 'from_e164'], ['messages', 'to_e164'], ['call_logs', 'from_e164'], ['call_logs', 'to_e164'], ['voicemails', 'from_e164'], ['voicemails', 'to_e164'],
    ['contacts', 'e164'], ['thread_settings', 'peer'], ['scheduled_messages', 'from_e164'], ['scheduled_messages', 'to_raw'], ['reports', 'e164'], ['tickets', 'user_e164'],
    ['group_members', 'e164'], ['blocked_numbers', 'e164']]) {
    db.prepare(`UPDATE OR REPLACE ${table} SET ${col} = ? WHERE ${col} = ?`).run(to, from);
  }
  db.prepare("UPDATE user_settings SET json = json_set(json, '$.forwardTo', ?) WHERE json_extract(json, '$.forwardTo') = ?").run(to, from);
  return files;
}

export function seedSystemNumber(db: Db, e164: string, label: string) {
  db.prepare(
    `INSERT INTO numbers (e164, kind, label, created_at) VALUES (?, 'system', ?, ?)
     ON CONFLICT(e164) DO UPDATE SET kind = 'system', label = excluded.label, user_id = NULL`,
  ).run(e164, label, Date.now());
}

export function logBlocked(db: Db, code: string) {
  const day = new Date().toISOString().slice(0, 10);
  db.prepare(
    `INSERT INTO blocked_attempts (day, code, count) VALUES (?, ?, 1)
     ON CONFLICT(day, code) DO UPDATE SET count = count + 1`,
  ).run(day, code);
}
