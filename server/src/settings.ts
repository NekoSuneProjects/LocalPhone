// Per-user settings stored as JSON (DND, forwarding, ring time, recording, auto-reply, notifications, directory).
import type { Db } from './db.ts';
import { HttpError } from './errors.ts';

export interface UserSettings {
  /** Do Not Disturb: calls go to voicemail (favorites still ring if dndAllowFavorites). */
  dnd: boolean;
  /** Optional daily DND window "22:00"-"07:00" in the user's UTC offset. */
  dndFrom: string | null;
  dndTo: string | null;
  utcOffsetMinutes: number;
  dndAllowFavorites: boolean;
  /** null = ring normally; 'voicemail'; 'discord' (only the Discord bot); or an E.164 LocalPhone number. */
  forwardTo: string | null;
  /** Seconds to ring before voicemail (10-60). */
  ringSeconds: number;
  /** Record calls (both sides hear a notice). */
  recordCalls: boolean;
  /** Text sent back automatically while DND is on (max once per hour per sender). */
  autoReply: string | null;
  /** Which linked platforms get notifications (null = all). */
  notifyPlatforms: string[] | null;
  /** Show me in the opt-in number directory. */
  listed: boolean;
  /** App display preference. */
  displayFormat: 'auto' | 'international' | 'local'; // auto = numbers of your own country the way people write them there
  /** POST every event here (e.g. a Home Assistant webhook). */
  webhookUrl: string | null;
}

export const DEFAULT_SETTINGS: UserSettings = {
  dnd: false, dndFrom: null, dndTo: null, utcOffsetMinutes: 0, dndAllowFavorites: true,
  forwardTo: null, ringSeconds: 25, recordCalls: false, autoReply: null,
  notifyPlatforms: null, listed: false, displayFormat: 'auto', webhookUrl: null,
};

export function getSettings(db: Db, userId: number): UserSettings {
  const row = db.prepare('SELECT json FROM user_settings WHERE user_id = ?').get(userId) as { json: string } | undefined;
  return { ...DEFAULT_SETTINGS, ...(row ? JSON.parse(row.json) : {}) };
}

const TIME = /^([01]\d|2[0-3]):[0-5]\d$/;

/** Validate a partial update; throws HttpError on bad input. */
export function mergeSettings(current: UserSettings, patch: any, validForward: (e164: string) => boolean): UserSettings {
  const s = { ...current };
  if (typeof patch !== 'object' || patch === null) throw new HttpError(400, 'settings must be an object');
  const bool = (k: keyof UserSettings) => { if (k in patch) { if (typeof patch[k] !== 'boolean') throw new HttpError(400, `${k} must be true/false`); (s as any)[k] = patch[k]; } };
  bool('dnd'); bool('dndAllowFavorites'); bool('recordCalls'); bool('listed');
  for (const k of ['dndFrom', 'dndTo'] as const) {
    if (k in patch) {
      if (patch[k] !== null && !TIME.test(String(patch[k]))) throw new HttpError(400, `${k} must be HH:MM or null`);
      s[k] = patch[k];
    }
  }
  if ('utcOffsetMinutes' in patch) {
    const n = Number(patch.utcOffsetMinutes);
    if (!Number.isInteger(n) || n < -720 || n > 840) throw new HttpError(400, 'utcOffsetMinutes out of range');
    s.utcOffsetMinutes = n;
  }
  if ('ringSeconds' in patch) {
    const n = Number(patch.ringSeconds);
    if (!Number.isInteger(n) || n < 10 || n > 60) throw new HttpError(400, 'ringSeconds must be 10-60');
    s.ringSeconds = n;
  }
  if ('forwardTo' in patch) {
    const f = patch.forwardTo;
    if (f !== null && f !== 'voicemail' && f !== 'discord' && !validForward(String(f))) throw new HttpError(400, 'forwardTo must be null, "voicemail", "discord" or a LocalPhone number');
    s.forwardTo = f;
  }
  if ('autoReply' in patch) {
    if (patch.autoReply !== null && (typeof patch.autoReply !== 'string' || patch.autoReply.length > 300)) throw new HttpError(400, 'autoReply: up to 300 characters or null');
    s.autoReply = patch.autoReply || null;
  }
  if ('notifyPlatforms' in patch) {
    const v = patch.notifyPlatforms;
    if (v !== null && (!Array.isArray(v) || v.some((x: unknown) => typeof x !== 'string'))) throw new HttpError(400, 'notifyPlatforms: list of platform names or null');
    s.notifyPlatforms = v;
  }
  if ('webhookUrl' in patch) {
    const v = patch.webhookUrl;
    if (v !== null && (typeof v !== 'string' || v.length > 500 || !/^https?:\/\/[^\s]+$/.test(v))) throw new HttpError(400, 'webhookUrl must be an http(s) URL or null');
    s.webhookUrl = v;
  }
  if ('displayFormat' in patch) {
    if (!['auto', 'international', 'local'].includes(patch.displayFormat)) throw new HttpError(400, 'displayFormat: auto, international or local');
    s.displayFormat = patch.displayFormat;
  }
  return s;
}

export function saveSettings(db: Db, userId: number, s: UserSettings) {
  db.prepare('INSERT INTO user_settings (user_id, json) VALUES (?, ?) ON CONFLICT(user_id) DO UPDATE SET json = excluded.json')
    .run(userId, JSON.stringify(s));
}

/** Is DND active right now (manual switch or inside the daily window)? */
export function isDnd(s: UserSettings, now = Date.now()): boolean {
  if (s.dnd) return true;
  if (!s.dndFrom || !s.dndTo) return false;
  const local = new Date(now + s.utcOffsetMinutes * 60_000);
  const mins = local.getUTCHours() * 60 + local.getUTCMinutes();
  const toMin = (t: string) => Number(t.slice(0, 2)) * 60 + Number(t.slice(3));
  const from = toMin(s.dndFrom);
  const to = toMin(s.dndTo);
  return from <= to ? mins >= from && mins < to : mins >= from || mins < to; // window may cross midnight
}
