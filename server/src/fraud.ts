// Spots numbers that behave like scammers and warns people ("possible scam") until staff have looked at it.
import type { Db } from './db.ts';

/** What people see in front of the name. */
export const WARNING_LABEL: Record<string, string> = { scam: 'SCAM WARNING', fraud: 'FRAUD WARNING', abuse: 'ABUSE WARNING', suspected: 'POSSIBLE SCAM' };
export const STAFF_WARNINGS = ['scam', 'fraud', 'abuse'];

const HOUR = 3600_000, DAY = 24 * HOUR;
const REPORTERS = 3, STRANGERS_PER_HOUR = 25, SCAM_TEXTS = 5;
/** Asking for codes, passwords or money that can't be got back, fake prizes and account threats. */
const SCAM_TEXT = [
  /\b(send|give|tell|share|text|read|confirm|verify)\b.{0,40}\b(code|otp|pin|password|passcode|seed phrase|card number|bank details)\b/i,
  /\bgift ?cards?\b.{0,60}\b(buy|send|code|pay|scratch)|\b(buy|send|pay).{0,40}\bgift ?cards?\b/i,
  /\b(you('ve| have)? won|claim your (prize|reward|refund)|guaranteed (profit|returns?)|double your (money|bitcoin|crypto))\b/i,
  /\b(account|card|number|parcel|package)\b.{0,40}\b(suspended|locked|blocked|on hold|deactivated)\b.{0,80}(https?:\/\/|\bclick\b|\bcall\b|\bverify\b)/i,
];

/** Why this number looks like a scammer, or null. Only looks at what happened after staff last cleared it. */
export function suspicious(db: Db, e164: string, now = Date.now()): string | null {
  const n = db.prepare(`SELECT n.warning, n.cleared_at, u.role, u.verified_name FROM numbers n JOIN users u ON u.id = n.user_id WHERE n.e164 = ?`)
    .get(e164) as { warning: string | null; cleared_at: number | null; role: string; verified_name: string | null } | undefined;
  if (!n || n.warning || n.role !== 'user') return null;
  const since = (ms: number) => Math.max(now - ms, n.cleared_at ?? 0);

  // Several people reported it. Brand-new accounts don't count, so one person can't get somebody flagged with a few fake accounts.
  const reporters = (db.prepare(`SELECT COUNT(DISTINCT r.reporter_user_id) c FROM reports r JOIN users u ON u.id = r.reporter_user_id
    WHERE r.e164 = ? AND r.created_at > ? AND u.created_at < r.created_at - ?`).get(e164, since(30 * DAY), DAY) as { c: number }).c;
  if (reporters >= REPORTERS) return `${reporters} people reported it`;

  const texts = db.prepare('SELECT to_e164, body FROM messages WHERE from_e164 = ? AND to_e164 IS NOT NULL AND group_id IS NULL AND created_at > ?').all(e164, since(DAY)) as { to_e164: string; body: string }[];
  const got = new Set(texts.filter((t) => SCAM_TEXT.some((r) => r.test(t.body))).map((t) => t.to_e164));
  if (got.size >= SCAM_TEXTS) return `sent texts that look like a scam to ${got.size} people`;

  // Calling or texting many strangers in a short time. Checked businesses may do that.
  if (n.verified_name) return null;
  const strangers = (db.prepare(`SELECT COUNT(*) c FROM (
      SELECT to_e164 t FROM messages WHERE from_e164 = :me AND group_id IS NULL AND created_at > :t UNION SELECT to_e164 FROM call_logs WHERE from_e164 = :me AND started_at > :t)
    WHERE t IN (SELECT e164 FROM numbers WHERE kind = 'user')
      AND NOT EXISTS (SELECT 1 FROM messages m WHERE m.from_e164 = t AND m.to_e164 = :me)
      AND NOT EXISTS (SELECT 1 FROM contacts c JOIN numbers o ON o.user_id = c.user_id WHERE o.e164 = t AND c.e164 = :me)`)
    .get({ me: e164, t: since(HOUR) }) as { c: number }).c;
  return strangers >= STRANGERS_PER_HOUR ? `contacted ${strangers} strangers within an hour` : null;
}
