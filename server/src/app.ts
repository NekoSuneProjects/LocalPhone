import { createServer } from 'node:http';
import { createReadStream, existsSync, renameSync } from 'node:fs';
import { rm, stat, mkdir, writeFile, readFile, readdir } from 'node:fs/promises';
import { dirname, join, resolve } from 'node:path';
import { EventEmitter } from 'node:events';
import { createHash, createHmac, randomBytes, randomInt, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Config } from './config.ts';
import { buildPlans, RETIRED_PREFIXES } from './numbering/plans.ts';
import { Numbering } from './numbering/numbers.ts';
import { openDb, isTaken, claimNumber, seedSystemNumber, logBlocked, purgeNumber, purgeVoicemail, releaseNumber, renumber } from './db.ts';
import type { Db } from './db.ts';
import { hashPassword, verifyPassword, signToken, verifyToken } from './auth.ts';
import { RateLimiter } from './ratelimit.ts';
import { transcribe } from './transcribe.ts';
import { validateRich } from './rich.ts';
import { Credits } from './credits.ts';
import { US_REGIONS } from './numbering/states.ts';
import { suspicious, WARNING_LABEL } from './fraud.ts';
import { cleanName, createFeatures } from './features.ts';
import type { Features } from './features.ts';
import { isDnd } from './settings.ts';
import { FLAGS } from './numbering/plans.ts';
import { Push, eventToPush } from './push.ts';
import { Releases, type Platform } from './releases.ts';
import { createIntegrations } from './integrations.ts';
import type { EslHandle } from './esl.ts';
import { dialplanXml, directoryXml, NOT_FOUND_XML, a1Hash, newSipSalt, sipPassword, sipUser, e164FromSip } from './freeswitch.ts';

import { HttpError } from './errors.ts';
export { HttpError };

export interface UserRow { id: number; username: string; display_name: string; pass_hash: string; country: string; role: string }
export interface Ctx { req: IncomingMessage; url: URL; params: string[]; body: any; userId: number | null; service: boolean }

export interface LinkedAccount { platform: string; platformUserId: string }
/** Everything pushed to apps (/api/events) and bot bridges (/api/bridge/events). */
export interface LpEvent {
  type: 'message.new' | 'message.updated' | 'message.status' | 'support.message' | 'voicemail.new' | 'call.missed' | 'call.incoming' | 'call.answered' | 'call.media' | 'typing'
    | 'sync'; // something of yours changed (also on your other devices): data.what = messages | calls | contacts | voicemail | settings
  recipientUserId: number | null;
  recipientLinked: LinkedAccount[];
  data: Record<string, unknown>;
}

const PLATFORMS = /^[a-z0-9_-]{2,20}$/;
export type Handler = (ctx: Ctx) => unknown;
export type Route = [string, RegExp, Handler];

const MAX_BODY = 64 * 1024;
const MAX_MEDIA = 20 * 1024 * 1024;
const MAX_WAV = 10 * 1024 * 1024;
const MEDIA_TYPES = ['image/', 'video/', 'audio/', 'application/pdf', 'text/plain'];

async function readJson(req: IncomingMessage): Promise<any> {
  if (req.method === 'GET' || req.method === 'HEAD') return {};
  let size = 0;
  const chunks: Buffer[] = [];
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > MAX_BODY) throw new HttpError(413, 'Body too large');
    chunks.push(c as Buffer);
  }
  if (!chunks.length) return {};
  const text = Buffer.concat(chunks).toString('utf8');
  if (String(req.headers['content-type']).startsWith('application/x-www-form-urlencoded')) return new URLSearchParams(text);
  try {
    return JSON.parse(text);
  } catch {
    throw new HttpError(400, 'Invalid JSON');
  }
}

async function readRaw(req: IncomingMessage, max: number): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let size = 0;
  for await (const c of req) {
    size += (c as Buffer).length;
    if (size > max) throw new HttpError(413, `Max ${max / 1024 / 1024} MB`);
    chunks.push(c as Buffer);
  }
  if (!size) throw new HttpError(400, 'Empty file');
  return Buffer.concat(chunks);
}

/** FreeSWITCH plays these files, so only accept plain PCM WAV. */
function requirePcmWav(b: Buffer) {
  const fmt = b.indexOf('fmt ');
  const ok = b.length > 44 && b.toString('latin1', 0, 4) === 'RIFF' && b.toString('latin1', 8, 12) === 'WAVE' && fmt > 0 && fmt + 24 <= b.length
    && [1, 0xfffe].includes(b.readUInt16LE(fmt + 8)) && b.readUInt16LE(fmt + 22) === 16;
  if (!ok) throw new HttpError(415, 'Use a 16-bit PCM .wav file');
}

function send(res: ServerResponse, status: number, data: unknown) {
  res.writeHead(status, { 'content-type': 'application/json; charset=utf-8' });
  res.end(JSON.stringify(data));
}

export function createApp(config: Config, db: Db = openDb(config.dbPath)) {
  const numbering = new Numbering(buildPlans(config), config.defaultCountry);
  const taken = (e164: string) => isTaken(db, e164);

  // Hard-coded system lines for every enabled country.
  for (const p of numbering.plans.values()) {
    seedSystemNumber(db, `+${p.countryCode}${p.supportNsn}`, 'LocalPhone Support');
    seedSystemNumber(db, `+${p.countryCode}${p.echoNsn}`, 'Echo Test');
  }

  const discard = (files: string[]) => { for (const f of files) rm(f, { force: true }).catch(() => {}); };
  /** Voicemail audio belongs to FreeSWITCH (read-only for us in Docker), so ask it to delete the message; fall back to the file. */
  const discardVoicemail = (e164: string, files: string[]) => {
    for (const f of files) {
      const uuid = /msg_([0-9a-f-]{36})\./i.exec(f)?.[1];
      if (esl && uuid) void esl.api(`vm_delete ${sipUser(e164)}@${config.sipDomain} ${uuid}`);
      else discard([f]);
    }
  };
  const greetingPath = (e164: string) => (config.greetingDir ? join(resolve(config.greetingDir), `${e164.replace(/\D/g, '')}.wav`) : null);
  const dropGreeting = (e164: string) => { const g = greetingPath(e164); if (g) discard([g]); };

  const getUser = (id: number) => db.prepare('SELECT * FROM users WHERE id = ?').get(id) as UserRow | undefined;
  const userNumbers = (id: number) =>
    (db.prepare('SELECT e164, is_primary, label, warning FROM numbers WHERE user_id = ? ORDER BY is_primary DESC, created_at').all(id) as {
      e164: string; is_primary: number; label: string | null; warning: string | null;
    }[]).map((n) => ({ e164: n.e164, display: numbering.display(n.e164), local: numbering.displayLocal(n.e164),
      flag: FLAGS[numbering.locate(n.e164)?.plan.country ?? ''] ?? '', primary: !!n.is_primary, label: n.label, warning: n.warning }));

  const BURN_WAIT_MS = 30 * 86400_000;
  const publicUser = (u: UserRow) => ({
    id: u.id, username: u.username, displayName: u.display_name, country: u.country, role: u.role, extension: (u as any).extension ?? null, numbers: userNumbers(u.id),
    canChooseNumber: !(u as any).chose_number && homeOf(u) === 'US', verifiedName: (u as any).verified_name ?? null, newNumberAfter: ((u as any).burned_at ?? -BURN_WAIT_MS) + BURN_WAIT_MS,
  });

  /** STUN + short-lived TURN credentials (coturn --use-auth-secret REST scheme). */
  const iceServersFor = (who: string) => {
    // Only our own servers: coturn answers STUN on the same port as TURN.
    const stun = (config.turnUrls ?? []).filter((u) => u.startsWith('turn:')).map((u) => u.replace(/^turn:/, 'stun:').replace(/\?.*$/, ''));
    const servers: { urls: string; username?: string; credential?: string }[] = [...new Set(stun)].map((urls) => ({ urls }));
    if (config.turnUrls?.length && config.turnSecret) {
      const username = `${Math.floor(Date.now() / 1000) + 24 * 3600}:${who}`;
      const credential = createHmac('sha1', config.turnSecret).update(username).digest('base64');
      for (const u of config.turnUrls) servers.push({ urls: u, username, credential });
    }
    return servers;
  };

  const requireUser = (ctx: Ctx): UserRow => {
    const u = ctx.userId !== null ? getUser(ctx.userId) : undefined;
    if (!u) throw new HttpError(401, 'Login required');
    return u;
  };

  const countryOf = (c: unknown, fallback: string) => {
    const cc = String(c ?? fallback).toUpperCase();
    if (!numbering.plans.has(cc)) throw new HttpError(400, `Country ${cc} is not enabled`, { enabled: [...numbering.plans.keys()] });
    return cc;
  };

  /** Generate + atomically claim a random free number. */
  const assignRandom = (userId: number, country: string, range?: string, primary = false): string => {
    for (let attempt = 0; attempt < 5; attempt++) {
      let [pick] = numbering.suggest(taken, 1, country, range ?? numbering.plan(country).firstChoice);
      if (!pick && !range) [pick] = numbering.suggest(taken, 1, country);
      if (!pick && !range && features?.maybeExpand()) [pick] = numbering.suggest(taken, 1, country, range);
      if (!pick) throw new HttpError(409, 'No free numbers left in that area. Ask an admin to add an area code.');
      if (claimNumber(db, pick, userId, primary)) {
        if (country === 'US') features?.maybeExpand();
        return pick;
      }
    }
    throw new HttpError(503, 'Could not assign a number, try again');
  };

  /** Numbers from a range we stopped using: owners get a proper one and keep everything, unused ones are deleted. */
  const replaceRetired = () => {
    const old = (db.prepare('SELECT n.e164, n.user_id, n.kind, u.country FROM numbers n LEFT JOIN users u ON u.id = n.user_id ORDER BY n.e164').all() as
      { e164: string; user_id: number | null; kind: string; country: string | null }[]).filter((n) => RETIRED_PREFIXES.some((p) => n.e164.startsWith(p)));
    if (!old.length) return;
    if (config.dbPath !== ':memory:') {
      const copy = `${config.dbPath}.before-new-numbers-${Date.now()}`;
      db.prepare('VACUUM INTO ?').run(copy);
      console.log(`[numbers] replacing ${old.length} old number(s). Copy of the database: ${copy}`);
    }
    for (const n of old) {
      const country = [...numbering.plans.values()].find((p) => n.e164.startsWith(`+${p.countryCode}`))?.country ?? n.country ?? undefined;
      const keep = n.user_id !== null || n.kind === 'server';
      const to = keep ? numbering.suggest(taken, 1, country, numbering.plan(country).firstChoice)[0] ?? numbering.suggest(taken, 1, country)[0] : undefined;
      if (keep && !to) { console.warn(`[numbers] no free number to replace ${n.e164}`); continue; }
      db.exec('BEGIN');
      try {
        if (to) {
          discard(renumber(db, n.e164, to));
          const p = numbering.plan(country);
          if (n.user_id !== null) {
            db.prepare('INSERT INTO messages (from_e164, to_e164, body, created_at, auto) VALUES (?, ?, ?, ?, 1)').run(`+${p.countryCode}${p.supportNsn}`, to,
              `Your LocalPhone number has changed. Your new number is ${numbering.displayLocal(to)}. Your texts, contacts and voicemail are still here. Desk phones need the new phone login from Settings.`, Date.now());
          }
        } else {
          discard(purgeNumber(db, n.e164));
          db.prepare('DELETE FROM numbers WHERE e164 = ?').run(n.e164);
        }
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      const [a, b] = [greetingPath(n.e164), to ? greetingPath(to) : null];
      if (a && b && existsSync(a)) renameSync(a, b);
      console.log(`[numbers] ${n.e164} ${to ? `is now ${to}` : 'deleted (nobody used it)'}`);
    }
  };
  replaceRetired();

  const UNDER_REVIEW = 'This number has a scam or abuse warning, so it cannot be changed. Contact Support (611).';
  /** The country of somebody's number (or account, if they have none yet). */
  const homeOf = (u: UserRow) => { const n = userNumbers(u.id)[0]; return (n && numbering.locate(n.e164)?.plan.country) ?? u.country; };
  /** People may only pick numbers we would hand out ourselves, in their own country. Only US numbers can be picked. */
  const assertFree = (u: UserRow, e164: string) => {
    const loc = numbering.locate(e164);
    if (!loc) throw new HttpError(400, 'Not a LocalPhone number');
    if (loc.plan.country !== 'US' || homeOf(u) !== 'US') throw new HttpError(403, 'Only US numbers can be chosen. UK numbers are always random.');
    if (numbering.isSystem(e164) || !numbering.assignable(loc.plan.country).includes(e164)) throw new HttpError(403, 'That number is reserved');
    if (taken(e164)) throw new HttpError(409, 'Number already taken, pick another one');
  };
  const ensureCanAdd = (userId: number) => {
    const n = (db.prepare('SELECT COUNT(*) AS n FROM numbers WHERE user_id = ?').get(userId) as { n: number }).n;
    if (n >= config.maxNumbersPerUser) throw new HttpError(409, config.maxNumbersPerUser === 1 ? 'Every account has one number. You can swap it for a new one in Settings.' : `Max ${config.maxNumbersPerUser} numbers per account`);
  };

  // ---- events ----
  const bus = new EventEmitter();
  bus.setMaxListeners(0);
  /** Users with a phone that stays connected in the background (number of such connections): can be rung without Firebase. */
  const wakeable = new Map<number, number>();
  const linkedOf = (userId: number): LinkedAccount[] =>
    (db.prepare('SELECT platform, platform_user_id FROM linked_accounts WHERE user_id = ?').all(userId) as {
      platform: string; platform_user_id: string;
    }[]).map((r) => ({ platform: r.platform, platformUserId: r.platform_user_id }));
  const ownerOf = (e164: string) =>
    db.prepare('SELECT n.user_id, n.kind, n.label, n.warning, u.verified_name IS NOT NULL verified, COALESCE(u.verified_name, u.display_name) display_name FROM numbers n LEFT JOIN users u ON u.id = n.user_id WHERE n.e164 = ?')
      .get(e164) as { user_id: number | null; kind: string; label: string | null; warning: string | null; verified: number; display_name: string | null } | undefined;
  let features: Features | undefined;
  let esl: EslHandle | null = null;
  const emit = (ev: LpEvent) => bus.emit('event', features ? features.filterEvent(ev) : ev);
  /** Tell all open apps and web pages of a user to load something again. */
  const sync = (userId: number | null | undefined, what: 'messages' | 'calls' | 'contacts' | 'voicemail' | 'settings' | 'account') => {
    if (userId) emit({ type: 'sync', recipientUserId: userId, recipientLinked: [], data: { what } });
  };
  const credits = new Credits(db, { unit: config.admobRewardedUnit ?? '', credits: config.adCredits ?? 2, perDay: config.adsPerDay ?? 10, keysUrl: config.admobKeysUrl });
  const releases = new Releases(config.githubRepo || 'NekoSuneProjects/LocalPhone', config.githubApi);
  const push = new Push(db, config.fcmServiceAccount ?? '', config.fcmBase);
  bus.on('event', (ev: LpEvent) => {
    if (!ev.recipientUserId || !push.enabled) return;
    const msg = eventToPush(ev);
    if (msg) void push.toUser(ev.recipientUserId, msg);
  });


  /** Shared by the app API and the bot bridge. */
  /** Is the owner of `callee` in a call with someone other than `caller`? (The time limit catches calls cut off by a server restart.) */
  const inCall = (callee: string, caller: string | null) => {
    const owner = ownerOf(callee)?.user_id;
    if (!owner) return false;
    return !!db.prepare(`SELECT 1 FROM call_logs c JOIN numbers n ON n.e164 IN (c.from_e164, c.to_e164)
      WHERE n.user_id = ? AND c.result = 'answered' AND c.ended_at IS NULL AND c.answered_at > ? AND ? NOT IN (c.from_e164, c.to_e164)`).get(owner, Date.now() - 4 * 3600_000, caller ?? '');
  };

  /** Has the owner of `callee` blocked `caller`? Support/system lines can never be blocked. */
  const isBlockedBy = (callee: string, caller: string) => {
    if (numbering.isSystem(caller)) return false;
    const owner = ownerOf(callee);
    if (!owner?.user_id) return false;
    return !!db.prepare('SELECT 1 FROM blocked_numbers WHERE user_id = ? AND e164 = ?').get(owner.user_id, caller);
  };
  const bootstrapAdmin = (u: UserRow) => {
    if (u.role !== 'admin' && config.adminUsers.includes(u.username.toLowerCase())) {
      db.prepare("UPDATE users SET role = 'admin' WHERE id = ?").run(u.id);
      u.role = 'admin';
    }
    return u;
  };
  const requireAdmin = (ctx: Ctx) => {
    const u = requireUser(ctx);
    if (u.role !== 'admin') throw new HttpError(403, 'Admins only');
    return u;
  };

  /** Looks like a scammer: warn people right away, and ask staff to check. */
  const watchFraud = (e164: string) => {
    const why = suspicious(db, e164);
    if (!why) return;
    db.prepare("UPDATE numbers SET warning = 'suspected', warning_note = ? WHERE e164 = ?").run(`automatic: ${why}`, e164);
    console.log(`[fraud] ${e164} marked as possible scam: ${why}`);
    emit({ type: 'support.message', recipientUserId: null, recipientLinked: [], data: { from: e164, fromDisplay: numbering.display(e164), fromName: 'Scam detection',
      body: `🚨 ${numbering.display(e164)} (${ownerOf(e164)?.display_name ?? '?'}) is marked as a possible scam: ${why}. Please check it: flag it as scam or fraud, or remove the warning.`, createdAt: Date.now() } });
  };
  const requireStaff = (ctx: Ctx) => {
    const u = requireUser(ctx);
    if (u.role !== 'admin' && u.role !== 'staff') throw new HttpError(403, 'Staff only');
    return u;
  };

  /** Validate media ids (uploaded by this sender, or by a service) and return their public info. */
  const checkMedia = (ids: unknown, senderId: number | null) => {
    if (ids === undefined || ids === null) return [];
    if (!Array.isArray(ids) || ids.length > 10) throw new HttpError(400, 'media must be a list of up to 10 ids');
    return ids.map((id) => {
      const m = db.prepare('SELECT id, mime, size, name, owner_user_id FROM media WHERE id = ?').get(String(id)) as any;
      if (!m || (senderId !== null && m.owner_user_id !== senderId)) throw new HttpError(400, `Unknown media ${id}`);
      return { id: m.id as string, mime: m.mime as string, size: m.size as number, name: m.name as string };
    });
  };

  const sendMessage = (sender: UserRow | null, fromE164: string, toRaw: string, text: string, homeCountry: string, staffName?: string, mediaIds?: unknown,
    opts: { replyTo?: number; auto?: boolean; rich?: unknown } = {}) => {
    const rich = checkRich(opts.rich, homeCountry);
    const media = checkMedia(mediaIds, sender?.id ?? null);
    const body = text.trim();
    if ((!body && !media.length && !rich) || body.length > 2000) throw new HttpError(400, 'Message must be 1-2000 characters (or include media / rich content)');
    const dest = numbering.resolveDial(toRaw, homeCountry);
    if (dest.kind === 'emergency') {
      logBlocked(db, dest.code);
      throw new HttpError(403, dest.message, { kind: 'emergency' });
    }
    if (dest.kind === 'invalid' || dest.kind === 'echo' || dest.kind === 'voicemail' || dest.kind === 'conference') throw new HttpError(400, 'Cannot text that number');
    if (!taken(dest.e164)) throw new HttpError(404, 'The number you texted is not in service');
    if (isBlockedBy(dest.e164, fromE164)) throw new HttpError(403, 'This number is not accepting your messages.');
    const now = Date.now();
    const replyTo = opts.replyTo && db.prepare('SELECT 1 FROM messages WHERE id = ? AND ((from_e164 = ? AND to_e164 = ?) OR (from_e164 = ? AND to_e164 = ?))')
      .get(opts.replyTo, fromE164, dest.e164, dest.e164, fromE164) ? opts.replyTo : null;
    const r = db.prepare('INSERT INTO messages (from_e164, to_e164, body, created_at, media, reply_to, auto, rich) VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
      .run(fromE164, dest.e164, body, now, media.length ? JSON.stringify(media) : null, replyTo, opts.auto ? 1 : null, rich ? JSON.stringify(rich) : null);
    const msg = {
      id: Number(r.lastInsertRowid), from: fromE164, fromDisplay: numbering.display(fromE164),
      fromName: staffName ? `${staffName} (Support)` : (ownerOf(fromE164)?.warning ? `⚠️ ${WARNING_LABEL[ownerOf(fromE164)!.warning!]}: ` : '') + ((sender && ownerOf(fromE164)?.display_name) ?? sender?.display_name ?? 'LocalPhone'),
      to: dest.e164, toDisplay: dest.display, body, createdAt: now, media, replyTo, auto: !!opts.auto, rich,
    };
    if (dest.kind === 'support') {
      const ticket = features?.openTicket(fromE164);
      emit({ type: 'support.message', recipientUserId: null, recipientLinked: [], data: { ...msg, senderUserId: sender?.id ?? null, ticketId: ticket?.id } });
      // RCS-style business chat: greet new tickets with a card + quick replies.
      if (ticket?.created && sender) {
        try {
          sendMessage(null, dest.e164, fromE164, '', homeCountry, 'Assistant', undefined, { auto: true, rich: {
            card: { title: `Ticket #${ticket.id} opened`, description: 'Thanks! A LocalPhone staff member will reply here. Pick an option to help us:',
              actions: [{ type: 'reply', label: 'Account help', value: 'Account help' }, { type: 'reply', label: 'Report abuse', value: 'Report abuse' },
                { type: 'call', label: 'Call support', value: dest.e164 }] },
            suggestions: ['Account help', 'Report abuse', 'Number problem', 'Something else'],
          } });
        } catch { /* best effort */ }
      }
    } else {
      const owner = ownerOf(dest.e164);
      if (owner?.user_id) {
        emit({ type: 'message.new', recipientUserId: owner.user_id, recipientLinked: linkedOf(owner.user_id), data: msg });
        features?.afterDirectMessage(msg, owner.user_id);
      }
    }
    sync(sender?.id, 'messages'); // the sender's other devices
    if (sender && !opts.auto) watchFraud(fromE164);
    return { ...msg, support: dest.kind === 'support' };
  };

  const withMedia = (m: any) => ({ ...m, media: m.media ? JSON.parse(m.media) : [], reactions: m.reactions ? JSON.parse(m.reactions) : {},
    rich: m.rich ? JSON.parse(m.rich) : null, status: m.read_at ? 'read' : m.delivered_at ? 'delivered' : 'sent' });

  const checkRich = (raw: unknown, country: string) => validateRich(raw, {
    isEmergency: (n) => numbering.resolveDial(n, country).kind === 'emergency',
    isImage: (id) => !!db.prepare("SELECT 1 FROM media WHERE id = ? AND mime LIKE 'image/%'").get(id),
    isLocalNumber: (n) => ['internal', 'support', 'echo', 'voicemail'].includes(numbering.resolveDial(n, country).kind),
  });

  /** RCS-style receipts: tell the sender when a 1-to-1 message was delivered / read. */
  const notifyStatus = (msgId: number, status: 'delivered' | 'read') => {
    const m = db.prepare('SELECT id, from_e164, to_e164, delivered_at, read_at FROM messages WHERE id = ?').get(msgId) as any;
    const o = m ? ownerOf(m.from_e164) : undefined;
    if (o?.user_id) emit({ type: 'message.status', recipientUserId: o.user_id, recipientLinked: [], data: { id: m.id, to: m.to_e164, status, at: Date.now() } });
  };
  const markDelivered = (msgId: unknown) => {
    if (typeof msgId !== 'number') return;
    if (db.prepare('UPDATE messages SET delivered_at = ? WHERE id = ? AND delivered_at IS NULL AND group_id IS NULL').run(Date.now(), msgId).changes) notifyStatus(msgId, 'delivered');
  };

  // ---- group texts ----
  const groupMembers = (groupId: number) =>
    (db.prepare('SELECT e164 FROM group_members WHERE group_id = ?').all(groupId) as { e164: string }[]).map((r) => r.e164);

  const sendGroupMessage = (sender: UserRow, fromE164: string, groupId: number, text: string, mediaIds?: unknown, richRaw?: unknown) => {
    const rich = checkRich(richRaw, sender.country);
    const g = db.prepare('SELECT id, name FROM groups WHERE id = ?').get(groupId) as { id: number; name: string } | undefined;
    const members = g ? groupMembers(g.id) : [];
    if (!g || !members.includes(fromE164)) throw new HttpError(404, 'Group not found (or you are not in it)');
    const media = checkMedia(mediaIds, sender.id);
    const body = text.trim();
    if ((!body && !media.length && !rich) || body.length > 2000) throw new HttpError(400, 'Message must be 1-2000 characters (or include media / rich content)');
    const now = Date.now();
    const r = db.prepare('INSERT INTO messages (from_e164, to_e164, body, created_at, media, group_id, rich) VALUES (?, ?, ?, ?, ?, ?, ?)')
      .run(fromE164, `group:${g.id}`, body, now, media.length ? JSON.stringify(media) : null, g.id, rich ? JSON.stringify(rich) : null);
    const msg = {
      id: Number(r.lastInsertRowid), from: fromE164, fromDisplay: numbering.display(fromE164), fromName: sender.display_name,
      to: `group:${g.id}`, toDisplay: g.name, groupId: g.id, groupName: g.name, body, createdAt: now, media, rich,
    };
    const notified = new Set<number>([sender.id]);
    for (const m of members) {
      const o = ownerOf(m);
      if (!o?.user_id || notified.has(o.user_id) || isBlockedBy(m, fromE164)) continue;
      notified.add(o.user_id);
      emit({ type: 'message.new', recipientUserId: o.user_id, recipientLinked: linkedOf(o.user_id), data: msg });
    }
    sync(sender.id, 'messages');
    return msg;
  };

  const createGroup = (owner: UserRow, name: string, numbersRaw: unknown) => {
    if (!Array.isArray(numbersRaw) || numbersRaw.length < 1 || numbersRaw.length > 49) throw new HttpError(400, 'members: 1-49 numbers');
    const mine = pickFrom(owner, undefined);
    const members = new Set([mine]);
    for (const raw of numbersRaw) {
      const d = numbering.resolveDial(String(raw), owner.country);
      if (d.kind === 'emergency') throw new HttpError(403, d.message, { kind: 'emergency' });
      if (d.kind !== 'internal' || !ownerOf(d.e164)?.user_id) throw new HttpError(400, `${raw} is not a LocalPhone user number`);
      members.add(d.e164);
    }
    const r = db.prepare('INSERT INTO groups (name, created_by, created_at) VALUES (?, ?, ?)').run(String(name || 'Group').slice(0, 64), owner.id, Date.now());
    const gid = Number(r.lastInsertRowid);
    for (const m of members) db.prepare('INSERT INTO group_members (group_id, e164) VALUES (?, ?)').run(gid, m);
    return { id: gid, name: String(name || 'Group').slice(0, 64), members: [...members].map((e) => ({ e164: e, display: numbering.display(e) })) };
  };

  const myGroups = (u: UserRow) => {
    const mine = userNumbers(u.id).map((n) => n.e164);
    if (!mine.length) return [];
    return (db.prepare(`SELECT DISTINCT g.id, g.name FROM groups g JOIN group_members m ON m.group_id = g.id WHERE m.e164 IN (${mine.map(() => '?').join(',')})`)
      .all(...mine) as { id: number; name: string }[]).map((g) => ({ ...g, members: groupMembers(g.id).map((e) => ({ e164: e, display: numbering.display(e) })) }));
  };

  // ---- bridge helpers (bots acting for a linked platform user) ----
  const requireService = (ctx: Ctx) => {
    if (!ctx.service) throw new HttpError(401, 'Service key required');
  };
  const platformArgs = (b: any): LinkedAccount => {
    const platform = String(b.platform ?? '').toLowerCase();
    const platformUserId = String(b.platformUserId ?? '');
    if (!PLATFORMS.test(platform) || !platformUserId || platformUserId.length > 255) throw new HttpError(400, 'platform + platformUserId required');
    return { platform, platformUserId };
  };
  const linkedUser = (a: LinkedAccount) =>
    db.prepare('SELECT u.* FROM linked_accounts l JOIN users u ON u.id = l.user_id WHERE l.platform = ? AND l.platform_user_id = ?')
      .get(a.platform, a.platformUserId) as UserRow | undefined;
  const requireLinked = (a: LinkedAccount) => {
    const u = linkedUser(a);
    if (!u) throw new HttpError(404, 'Not linked. Use /register or /link first.', { notLinked: true });
    return u;
  };
  const pickFrom = (u: UserRow, from: unknown) => {
    const mine = userNumbers(u.id);
    const f = from ? mine.find((n) => n.e164 === from) : mine[0];
    if (!f) throw new HttpError(400, 'You do not own that "from" number');
    return f.e164;
  };

  const routes: [string, RegExp, Handler][] = [
    ['GET', /^\/api\/health$/, () => ({ ok: true })],

    // ---- credits ----
    ['GET', /^\/api\/credits$/, (ctx) => credits.info(requireUser(ctx).id)],
    // Google calls this when somebody watched an ad to the end. Its signature is the login.
    ['GET', /^\/api\/ads\/admob$/, async (ctx) => {
      const r = await credits.googleSays(ctx.url.search.slice(1));
      if (!r) throw new HttpError(403, 'Not signed by Google');
      return { ok: true, credited: r.userId !== null };
    }],
    // Practice ads have no message from Google, so here the app says it. Off as soon as a real ad unit is set.
    ['POST', /^\/api\/credits\/test-reward$/, (ctx) => {
      const u = requireUser(ctx);
      if (!credits.test) throw new HttpError(403, 'Practice ads are off');
      if (!credits.rewardAd(u.id, `test:${u.id}:${Date.now()}`)) throw new HttpError(409, 'No more ads today');
      return credits.info(u.id);
    }],
    ['POST', /^\/api\/admin\/credits$/, (ctx) => {
      const admin = requireAdmin(ctx);
      const t = db.prepare('SELECT id FROM users WHERE username = ?').get(String(ctx.body.username ?? '')) as { id: number } | undefined;
      const amount = Number(ctx.body.amount);
      if (!t) throw new HttpError(404, 'User not found');
      if (!Number.isInteger(amount) || !amount || Math.abs(amount) > 100_000) throw new HttpError(400, 'amount must be a whole number up to 100000 (negative takes credits away)');
      if (credits.balance(t.id) + amount < 0) throw new HttpError(400, 'They do not have that many credits');
      credits.add(t.id, amount, 'admin', null, String(ctx.body.note ?? '').slice(0, 200) || null);
      console.log(`[credits] ${admin.username} gave ${amount} credits to ${ctx.body.username}`);
      return { balance: credits.balance(t.id) };
    }],

    ['GET', /^\/api\/releases\/latest$/, async () => ({ release: await releases.latest(), page: releases.page })],
    ['GET', /^\/api\/plans$/, () => ({
      defaultCountry: numbering.defaultCountry,
      plans: [...numbering.plans.values()].map((p) => ({
        country: p.country, name: p.name, countryCode: `+${p.countryCode}`,
        ranges: p.ranges.map((r) => r.id),
        support: numbering.display(`+${p.countryCode}${p.supportNsn}`), supportE164: `+${p.countryCode}${p.supportNsn}`,
        echo: numbering.display(`+${p.countryCode}${p.echoNsn}`),
        shortCodes: p.shortCodes,
      })),
      notice: 'LocalPhone is not a real phone service. No emergency calling.',
    })],

    ['POST', /^\/api\/register$/, ({ body }) => {
      const username = String(body.username ?? '').trim();
      const password = String(body.password ?? '');
      if (!/^[a-zA-Z0-9_.-]{3,32}$/.test(username)) throw new HttpError(400, 'Username: 3-32 letters, numbers, _ . -');
      if (password.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
      const country = countryOf(body.country, numbering.defaultCountry);
      const displayName = cleanName(body.displayName ?? username) || username;
      let userId = 0;
      db.exec('BEGIN');
      try {
        const r = db.prepare('INSERT INTO users (username, display_name, pass_hash, country, created_at, chose_number) VALUES (?, ?, ?, ?, ?, 0)')
          .run(username, displayName, hashPassword(password), country, Date.now());
        userId = Number(r.lastInsertRowid);
        assignRandom(userId, country, body.area ? String(body.area) : undefined, true);
        db.exec('COMMIT');
      } catch (e: any) {
        db.exec('ROLLBACK');
        if (String(e?.message).includes('UNIQUE')) throw new HttpError(409, 'Username taken');
        throw e;
      }
      return { token: signToken(userId, config.secret), user: publicUser(bootstrapAdmin(getUser(userId)!)) };
    }],

    ['POST', /^\/api\/login$/, ({ body }) => {
      const u = db.prepare('SELECT * FROM users WHERE username = ?').get(String(body.username ?? '')) as UserRow | undefined;
      if (!u || !verifyPassword(String(body.password ?? ''), u.pass_hash)) throw new HttpError(401, 'Wrong username or password');
      return { token: signToken(u.id, config.secret), user: publicUser(bootstrapAdmin(u)) };
    }],

    ['POST', /^\/api\/account\/password$/, (ctx) => {
      const u = requireUser(ctx);
      const next = String(ctx.body.newPassword ?? '');
      if (!verifyPassword(String(ctx.body.password ?? ''), u.pass_hash)) throw new HttpError(403, 'Wrong password');
      if (next.length < 8) throw new HttpError(400, 'Password must be at least 8 characters');
      // Log out every other device and app token.
      const now = Date.now();
      db.prepare('UPDATE users SET pass_hash = ?, tokens_valid_after = ? WHERE id = ?').run(hashPassword(next), now, u.id);
      db.prepare('DELETE FROM api_tokens WHERE user_id = ?').run(u.id);
      db.prepare('DELETE FROM push_tokens WHERE user_id = ?').run(u.id);
      db.prepare('DELETE FROM sip_accounts WHERE e164 IN (SELECT e164 FROM numbers WHERE user_id = ?)').run(u.id);
      return { token: signToken(u.id, config.secret, now) };
    }],
    ['POST', /^\/api\/account\/delete$/, (ctx) => {
      const u = requireUser(ctx);
      if (!verifyPassword(String(ctx.body.password ?? ''), u.pass_hash)) throw new HttpError(403, 'Wrong password');
      const files = (db.prepare('SELECT path FROM media WHERE owner_user_id = ?').all(u.id) as { path: string }[]).map((m) => m.path);
      const mine = (db.prepare('SELECT e164 FROM numbers WHERE user_id = ?').all(u.id) as { e164: string }[]).map((n) => n.e164);
      const voicemail: [string, string[]][] = [];
      db.exec('BEGIN');
      try {
        for (const e164 of mine) {
          voicemail.push([e164, purgeNumber(db, e164)]);
          releaseNumber(db, e164);
        }
        db.prepare('DELETE FROM media WHERE owner_user_id = ?').run(u.id);
        db.prepare('DELETE FROM users WHERE id = ?').run(u.id);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      discard(files);
      for (const [e164, f] of voicemail) discardVoicemail(e164, f);
      mine.forEach(dropGreeting);
      return { deleted: true, numbersReusableAfterDays: 30 };
    }],

    ['GET', /^\/api\/me$/, (ctx) => publicUser(requireUser(ctx))],

    // Where can I choose a number? US: by state. Other countries hand out random numbers only.
    ['GET', /^\/api\/numbers\/regions$/, (ctx) => {
      const country = homeOf(requireUser(ctx));
      return { country, regions: country === 'US' ? [...US_REGIONS].map(([name]) => name) : [] };
    }],

    ['GET', /^\/api\/numbers\/suggest$/, (ctx) => {
      const u = requireUser(ctx);
      const region = US_REGIONS.get(ctx.url.searchParams.get('region') ?? '');
      if (region && homeOf(u) === 'US') {
        // One number from each of a few area codes of that state, more from each if it has only a few.
        const codes = [...region].sort(() => Math.random() - 0.5).slice(0, 5);
        for (const c of codes) features!.activate(c);
        const lists = codes.map((c) => numbering.suggest(taken, 5, 'US', `US-${c}`));
        const numbers = [0, 1, 2, 3, 4].flatMap((i) => lists.map((l) => l[i])).filter((n): n is string => !!n).slice(0, 5);
        return { numbers: numbers.map((e164) => ({ e164, display: numbering.display(e164) })) };
      }
      const country = countryOf(ctx.url.searchParams.get('country'), u.country);
      const area = ctx.url.searchParams.get('area') ?? undefined;
      return { numbers: numbering.suggest(taken, 5, country, area).map((e164) => ({ e164, display: numbering.display(e164) })) };
    }],

    ['POST', /^\/api\/numbers\/generate$/, (ctx) => {
      const u = requireUser(ctx);
      ensureCanAdd(u.id);
      const e164 = assignRandom(u.id, countryOf(ctx.body.country, u.country), ctx.body.area ? String(ctx.body.area) : undefined, !userNumbers(u.id).length);
      return { e164, display: numbering.display(e164) };
    }],

    ['POST', /^\/api\/numbers\/claim$/, (ctx) => {
      const u = requireUser(ctx);
      ensureCanAdd(u.id);
      const e164 = String(ctx.body.e164 ?? '');
      if (!numbering.locate(e164)) throw new HttpError(400, 'Not a LocalPhone number');
      if (numbering.isSystem(e164) || !numbering.assignable(numbering.locate(e164)!.plan.country).includes(e164)) {
        throw new HttpError(403, 'That number is reserved');
      }
      if (!claimNumber(db, e164, u.id, !userNumbers(u.id).length)) throw new HttpError(409, 'Number already taken');
      return { e164, display: numbering.display(e164) };
    }],

    ['POST', /^\/api\/numbers\/release$/, (ctx) => {
      const u = requireUser(ctx);
      const e164 = String(ctx.body.e164 ?? '');
      if (!db.prepare('SELECT 1 FROM numbers WHERE e164 = ? AND user_id = ? AND is_primary = 0').get(e164, u.id)) throw new HttpError(400, 'Not your number (or it is your primary number)');
      if (ownerOf(e164)?.warning) throw new HttpError(403, UNDER_REVIEW);
      releaseNumber(db, e164, Date.now(), true);
      discardVoicemail(e164, purgeVoicemail(db, e164));
      dropGreeting(e164);
      return { released: true };
    }],

    // A new account starts with a random number and may pick another one, once, as long as nobody has used it.
    ['POST', /^\/api\/numbers\/choose$/, (ctx) => {
      const u = requireUser(ctx);
      const old = userNumbers(u.id)[0];
      if ((u as any).chose_number || !old) throw new HttpError(409, 'You already have your number. You can burn it for a new one in Settings.');
      const e164 = String(ctx.body.e164 ?? '');
      if (e164 !== old.e164) {
        assertFree(u, e164);
        if (db.prepare('SELECT 1 FROM messages WHERE from_e164 = ?1 OR to_e164 = ?1 UNION SELECT 1 FROM call_logs WHERE from_e164 = ?1 OR to_e164 = ?1').get(old.e164)) throw new HttpError(409, 'Your number was already used. You can burn it for a new one in Settings.');
        if (!claimNumber(db, e164, u.id, true)) throw new HttpError(409, 'Number already taken');
        purgeNumber(db, old.e164);
        db.prepare('DELETE FROM numbers WHERE e164 = ?').run(old.e164); // never used: free for the next person
      }
      db.prepare('UPDATE users SET chose_number = 1 WHERE id = ?').run(u.id);
      return { e164, display: numbering.display(e164) };
    }],

    // Swap your number for a new one ({ e164 } = the one you picked). The old one is retired for good, and it works once every 30 days.
    ['POST', /^\/api\/numbers\/burn$/, (ctx) => {
      const u = requireUser(ctx);
      const old = userNumbers(u.id)[0];
      if (!old) throw new HttpError(400, 'You have no number yet');
      if (old.warning) throw new HttpError(403, UNDER_REVIEW);
      const after = ((u as any).burned_at ?? -BURN_WAIT_MS) + BURN_WAIT_MS, now = Date.now();
      if (after > now) throw new HttpError(409, `You can get another new number in ${Math.ceil((after - now) / 86400_000)} day(s).`, { after });
      let e164 = String(ctx.body.e164 ?? '');
      if (e164) assertFree(u, e164);
      db.exec('BEGIN');
      try {
        releaseNumber(db, old.e164, now, true);
        if (!e164) e164 = assignRandom(u.id, numbering.locate(old.e164)!.plan.country, undefined, true);
        else if (!claimNumber(db, e164, u.id, true)) throw new HttpError(409, 'Number already taken, pick another one');
        db.prepare('UPDATE users SET burned_at = ?, chose_number = 1 WHERE id = ?').run(now, u.id);
        db.exec('COMMIT');
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
      discardVoicemail(old.e164, purgeVoicemail(db, old.e164));
      dropGreeting(old.e164);
      sync(u.id, 'account');
      return { e164, display: numbering.display(e164), burned: old.e164, newNumberAfter: now + BURN_WAIT_MS };
    }],

    // Used by the app dialer, every bot adapter and (later) FreeSWITCH before connecting anything.
    ['POST', /^\/api\/dial\/check$/, (ctx) => {
      const u = ctx.userId !== null ? getUser(ctx.userId) : undefined;
      const result = numbering.resolveDial(String(ctx.body.input ?? ''), u?.country ?? ctx.body.country);
      if (result.kind === 'emergency') {
        logBlocked(db, result.code);
        return { ...result, openSystemDialer: true };
      }
      if (result.kind === 'internal') {
        const row = ownerOf(result.e164);
        if (!row?.user_id) return { kind: 'invalid', reason: 'not_in_service', message: 'The number you dialed is not in service.' };
        const blocked = !!u && userNumbers(u.id).some((n) => isBlockedBy(result.e164, n.e164));
        return { ...result, name: row.display_name, verified: !!row.verified, warning: row.warning, inCall: !!u && !blocked && inCall(result.e164, null) };
      }
      if (result.kind === 'invalid') return { ...result, message: result.reason === 'extra_zero' ? 'Leave out the 0 after +44, for example +44 7700 900123.' : 'Number not in the LocalPhone network.' };
      return result;
    }],

    ['POST', /^\/api\/messages$/, (ctx) => {
      const u = requireUser(ctx);
      const b = ctx.body;
      if (b.group !== undefined) return sendGroupMessage(u, pickFrom(u, b.from), Number(b.group), String(b.body ?? ''), b.media, b.rich);
      return sendMessage(u, pickFrom(u, b.from), String(b.to ?? ''), String(b.body ?? ''), u.country, undefined, b.media, { replyTo: Number(b.replyTo) || undefined, rich: b.rich });
    }],

    ['POST', /^\/api\/push\/register$/, (ctx) => {
      const u = requireUser(ctx);
      const token = String(ctx.body.token ?? '');
      if (token.length < 20 || token.length > 4096) throw new HttpError(400, 'Invalid push token');
      push.register(u.id, token, String(ctx.body.platform ?? 'android').slice(0, 16));
      return { registered: true, enabled: push.enabled };
    }],
    ['POST', /^\/api\/push\/unregister$/, (ctx) => {
      requireUser(ctx);
      push.unregister(String(ctx.body.token ?? ''));
      return { ok: true };
    }],

    ['GET', /^\/api\/groups$/, (ctx) => ({ groups: myGroups(requireUser(ctx)) })],
    ['POST', /^\/api\/groups$/, (ctx) => createGroup(requireUser(ctx), String(ctx.body.name ?? ''), ctx.body.members)],
    ['POST', /^\/api\/groups\/(\d+)\/leave$/, (ctx) => {
      const mine = userNumbers(requireUser(ctx).id).map((n) => n.e164);
      const r = db.prepare(`DELETE FROM group_members WHERE group_id = ? AND e164 IN (${mine.map(() => '?').join(',') || "''"})`).run(Number(ctx.params[0]), ...mine);
      return { left: r.changes > 0 };
    }],

    ['POST', /^\/api\/messages\/(\d+)\/read$/, (ctx) => {
      const u = requireUser(ctx);
      const mine = userNumbers(u.id).map((n) => n.e164);
      const ph = mine.map(() => '?').join(',') || "''";
      const changed = db.prepare(`UPDATE messages SET read_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND read_at IS NULL AND to_e164 IN (${ph})`)
        .run(Date.now(), Date.now(), Number(ctx.params[0]), ...mine).changes;
      if (changed) { notifyStatus(Number(ctx.params[0]), 'read'); sync(u.id, 'messages'); }
      return { ok: true };
    }],

    // App: get a code to type into a bot (/link 123456) to connect a Discord/Matrix/... account.
    ['POST', /^\/api\/link\/code$/, (ctx) => {
      const u = requireUser(ctx);
      db.prepare('DELETE FROM link_codes WHERE user_id = ? OR expires_at < ?').run(u.id, Date.now());
      const code = String(randomInt(100000, 1000000));
      db.prepare('INSERT INTO link_codes (code, user_id, expires_at) VALUES (?, ?, ?)').run(code, u.id, Date.now() + 10 * 60 * 1000);
      return { code, expiresInMinutes: 10 };
    }],
    ['GET', /^\/api\/linked$/, (ctx) => ({ linked: linkedOf(requireUser(ctx).id) })],

    ['GET', /^\/api\/voicemail$/, (ctx) => {
      const mine = userNumbers(requireUser(ctx).id).map((n) => n.e164);
      if (!mine.length) return { voicemails: [] };
      // Deleted by phone (*86)? FreeSWITCH then removed the recording. (No mailbox folder at all = we just can't see its files.)
      for (const v of db.prepare(`SELECT id, file FROM voicemails WHERE file <> '' AND to_e164 IN (${mine.map(() => '?').join(',')})`).all(...mine) as { id: number; file: string }[]) {
        if (!existsSync(v.file) && existsSync(dirname(v.file))) db.prepare('DELETE FROM voicemails WHERE id = ?').run(v.id);
      }
      const rows = db.prepare(`SELECT id, from_e164, to_e164, duration_s, transcript, created_at, heard_at FROM voicemails
                               WHERE to_e164 IN (${mine.map(() => '?').join(',')}) ORDER BY created_at DESC LIMIT 100`).all(...mine) as any[];
      return { voicemails: rows.map((v) => ({ ...v, fromDisplay: numbering.display(v.from_e164) })) };
    }],
    ['POST', /^\/api\/voicemail\/(\d+)\/heard$/, (ctx) => {
      const mine = userNumbers(requireUser(ctx).id).map((n) => n.e164);
      db.prepare(`UPDATE voicemails SET heard_at = COALESCE(heard_at, ?) WHERE id = ? AND to_e164 IN (${mine.map(() => '?').join(',') || "''"})`)
        .run(Date.now(), Number(ctx.params[0]), ...mine);
      return { ok: true };
    }],
    ['POST', /^\/api\/voicemail\/(\d+)\/delete$/, (ctx) => {
      const mine = userNumbers(requireUser(ctx).id).map((n) => n.e164);
      const v = db.prepare(`SELECT file, to_e164 FROM voicemails WHERE id = ? AND to_e164 IN (${mine.map(() => '?').join(',') || "''"})`).get(Number(ctx.params[0]), ...mine) as { file: string; to_e164: string } | undefined;
      if (!v) throw new HttpError(404, 'Voicemail not found');
      db.prepare('DELETE FROM voicemails WHERE id = ?').run(Number(ctx.params[0]));
      if (v.file) discardVoicemail(v.to_e164, [v.file]);
      return { deleted: true };
    }],

    // SIP login for the app / desk phone / ATA. Every device of a number shares it; { reset: true } makes a new one and logs out old devices.
    ['POST', /^\/api\/sip\/credentials$/, (ctx) => {
      const u = requireUser(ctx);
      const e164 = String(ctx.body.e164 ?? userNumbers(u.id)[0]?.e164 ?? '');
      if (!userNumbers(u.id).some((n) => n.e164 === e164)) throw new HttpError(403, 'Not your number');
      const username = sipUser(e164);
      const old = db.prepare('SELECT salt, vm_pin FROM sip_accounts WHERE e164 = ?').get(e164) as { salt: string | null; vm_pin: string } | undefined;
      const salt = (!ctx.body.reset && old?.salt) || newSipSalt();
      const password = sipPassword(config.secret, e164, salt);
      const vmPin = (!ctx.body.reset && old?.vm_pin) || String(randomInt(1000, 10000));
      db.prepare(`INSERT INTO sip_accounts (e164, a1_hash, vm_pin, updated_at, salt) VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT(e164) DO UPDATE SET a1_hash = excluded.a1_hash, vm_pin = excluded.vm_pin, updated_at = excluded.updated_at, salt = excluded.salt`)
        .run(e164, a1Hash(username, config.sipDomain, password), vmPin, Date.now(), salt);
      return {
        username, password, domain: config.sipDomain, wssUrl: config.sipWssUrl, voicemailPin: vmPin,
        uri: `sip:${username}@${config.sipDomain}`,
        iceServers: iceServersFor(username),
        note: 'Use the same login on all your devices. Reset it if a device is lost.',
      };
    }],

    // ---- Bridge API (service key) ----
    ['POST', /^\/api\/bridge\/register$/, (ctx) => {
      requireService(ctx);
      const a = platformArgs(ctx.body);
      const existing = linkedUser(a);
      if (existing) return { user: publicUser(existing), created: false };
      const country = countryOf(ctx.body.country, numbering.defaultCountry);
      const username = `${a.platform}_${createHash('sha256').update(a.platformUserId).digest('hex').slice(0, 16)}`.slice(0, 32);
      const displayName = cleanName(ctx.body.displayName ?? username) || username;
      db.exec('BEGIN');
      try {
        const r = db.prepare('INSERT INTO users (username, display_name, pass_hash, country, created_at) VALUES (?, ?, ?, ?, ?)')
          .run(username, displayName, `disabled$${randomBytes(8).toString('hex')}`, country, Date.now());
        const uid = Number(r.lastInsertRowid);
        db.prepare('INSERT INTO linked_accounts (user_id, platform, platform_user_id, created_at) VALUES (?, ?, ?, ?)').run(uid, a.platform, a.platformUserId, Date.now());
        assignRandom(uid, country, ctx.body.area ? String(ctx.body.area) : undefined, true);
        db.exec('COMMIT');
        return { user: publicUser(getUser(uid)!), created: true };
      } catch (e) {
        db.exec('ROLLBACK');
        throw e;
      }
    }],
    ['POST', /^\/api\/bridge\/link$/, (ctx) => {
      requireService(ctx);
      const a = platformArgs(ctx.body);
      if (linkedUser(a)) throw new HttpError(409, 'This account is already linked. Use /unlink first.');
      const row = db.prepare('SELECT user_id FROM link_codes WHERE code = ? AND expires_at > ?').get(String(ctx.body.code ?? ''), Date.now()) as { user_id: number } | undefined;
      if (!row) throw new HttpError(400, 'Invalid or expired code. Get a new one in the app (Settings > Link account).');
      db.prepare('DELETE FROM link_codes WHERE code = ?').run(String(ctx.body.code));
      db.prepare('INSERT INTO linked_accounts (user_id, platform, platform_user_id, created_at) VALUES (?, ?, ?, ?)').run(row.user_id, a.platform, a.platformUserId, Date.now());
      return { user: publicUser(getUser(row.user_id)!) };
    }],
    ['POST', /^\/api\/bridge\/unlink$/, (ctx) => {
      requireService(ctx);
      const a = platformArgs(ctx.body);
      const r = db.prepare('DELETE FROM linked_accounts WHERE platform = ? AND platform_user_id = ?').run(a.platform, a.platformUserId);
      return { unlinked: r.changes === 1 };
    }],
    ['POST', /^\/api\/bridge\/me$/, (ctx) => {
      requireService(ctx);
      return { user: publicUser(requireLinked(platformArgs(ctx.body))) };
    }],
    ['POST', /^\/api\/bridge\/messages$/, (ctx) => {
      requireService(ctx);
      const u = requireLinked(platformArgs(ctx.body));
      const b = ctx.body;
      if (b.group !== undefined) return sendGroupMessage(u, pickFrom(u, b.from), Number(b.group), String(b.body ?? ''), b.media, b.rich);
      return sendMessage(u, pickFrom(u, b.from), String(b.to ?? ''), String(b.body ?? ''), u.country, undefined, b.media, { rich: b.rich });
    }],
    ['POST', /^\/api\/bridge\/groups$/, (ctx) => {
      requireService(ctx);
      const u = requireLinked(platformArgs(ctx.body));
      return ctx.body.members ? createGroup(u, String(ctx.body.name ?? ''), ctx.body.members) : { groups: myGroups(u) };
    }],
    // Voice: who owns a number (for incoming calls to the Discord bot)?
    ['POST', /^\/api\/bridge\/number-owner$/, (ctx) => {
      requireService(ctx);
      const o = ownerOf(String(ctx.body.e164 ?? ''));
      if (!o?.user_id) throw new HttpError(404, 'Number not in service');
      return { displayName: o.display_name, linked: linkedOf(o.user_id), serverLine: o.kind === 'server' ? o.label : null };
    }],
    ['POST', /^\/api\/bridge\/number-info$/, (ctx) => {
      requireService(ctx);
      const e164 = String(ctx.body.e164 ?? '');
      const o = ownerOf(e164);
      return { e164, display: numbering.display(e164), name: o?.kind === 'system' ? 'LocalPhone' : o?.display_name ?? undefined };
    }],
    ['POST', /^\/api\/bridge\/inbox$/, (ctx) => {
      requireService(ctx);
      const u = requireLinked(platformArgs(ctx.body));
      const mine = userNumbers(u.id).map((n) => n.e164);
      const ph = mine.map(() => '?').join(',');
      const rows = db.prepare(`SELECT * FROM messages WHERE to_e164 IN (${ph}) ORDER BY created_at DESC LIMIT ?`).all(...mine, Math.min(Number(ctx.body.limit ?? 10), 50));
      return { messages: rows };
    }],
    ['POST', /^\/api\/bridge\/dial\/check$/, (ctx) => {
      requireService(ctx);
      const u = linkedUser(platformArgs(ctx.body));
      const result = numbering.resolveDial(String(ctx.body.input ?? ''), u?.country);
      if (result.kind === 'emergency') logBlocked(db, result.code);
      return result;
    }],
    // Staff answer a support ticket from Discord/Matrix/...: message goes from the support line to the user.
    ['POST', /^\/api\/bridge\/support\/reply$/, (ctx) => {
      requireService(ctx);
      const to = String(ctx.body.to ?? '');
      const loc = numbering.locate(to);
      if (!loc) throw new HttpError(400, 'Not a LocalPhone number');
      const from = `+${loc.plan.countryCode}${loc.plan.supportNsn}`;
      return sendMessage(null, from, to, String(ctx.body.body ?? ''), loc.plan.country, String(ctx.body.staffName ?? 'Staff').slice(0, 32), undefined, { rich: ctx.body.rich });
    }],

    ['GET', /^\/api\/messages$/, (ctx) => {
      const u = requireUser(ctx);
      const mine = userNumbers(u.id).map((n) => n.e164);
      if (!mine.length) return { messages: [] };
      const other = ctx.url.searchParams.get('with');
      const ph = mine.map(() => '?').join(',');
      const group = ctx.url.searchParams.get('group');
      if (group) {
        if (!groupMembers(Number(group)).some((m) => mine.includes(m))) throw new HttpError(404, 'Group not found');
        return { messages: (db.prepare('SELECT * FROM messages WHERE group_id = ? ORDER BY created_at DESC LIMIT 200').all(Number(group)) as any[]).map(withMedia) };
      }
      const rows = other
        ? db.prepare(`SELECT * FROM messages WHERE (from_e164 IN (${ph}) AND to_e164 = ?) OR (to_e164 IN (${ph}) AND from_e164 = ?) ORDER BY created_at DESC LIMIT 200`)
            .all(...mine, other, ...mine, other)
        : db.prepare(`SELECT * FROM messages WHERE from_e164 IN (${ph}) OR to_e164 IN (${ph}) ORDER BY created_at DESC LIMIT 200`)
            .all(...mine, ...mine);
      return { messages: (rows as any[]).map(withMedia) };
    }],

    ['GET', /^\/api\/blocks$/, (ctx) => {
      const u = requireUser(ctx);
      const rows = db.prepare('SELECT e164, created_at FROM blocked_numbers WHERE user_id = ? ORDER BY created_at DESC').all(u.id) as { e164: string }[];
      return { blocked: rows.map((r) => ({ ...r, display: numbering.display(r.e164) })) };
    }],
    ['POST', /^\/api\/blocks$/, (ctx) => {
      const u = requireUser(ctx);
      const r = numbering.resolveDial(String(ctx.body.number ?? ''), u.country);
      if (r.kind !== 'internal') throw new HttpError(400, r.kind === 'support' ? 'The support line cannot be blocked' : 'Not a LocalPhone user number');
      db.prepare('INSERT OR IGNORE INTO blocked_numbers (user_id, e164, created_at) VALUES (?, ?, ?)').run(u.id, r.e164, Date.now());
      return { blocked: r.e164, display: r.display };
    }],
    ['POST', /^\/api\/blocks\/remove$/, (ctx) => {
      const u = requireUser(ctx);
      const r = db.prepare('DELETE FROM blocked_numbers WHERE user_id = ? AND e164 = ?').run(u.id, String(ctx.body.e164 ?? ''));
      return { removed: r.changes === 1 };
    }],

    // ---- Admin ----
    ['POST', /^\/api\/admin\/role$/, (ctx) => {
      requireAdmin(ctx);
      const role = String(ctx.body.role ?? '');
      if (!['user', 'staff', 'admin'].includes(role)) throw new HttpError(400, 'role must be user, staff or admin');
      const r = db.prepare('UPDATE users SET role = ? WHERE username = ?').run(role, String(ctx.body.username ?? ''));
      if (r.changes !== 1) throw new HttpError(404, 'User not found');
      return { ok: true };
    }],
    ['POST', /^\/api\/admin\/number\/reserve$/, (ctx) => {
      requireAdmin(ctx);
      const e164 = String(ctx.body.e164 ?? '');
      if (!numbering.locate(e164) || numbering.isSystem(e164)) throw new HttpError(400, 'Not a reservable LocalPhone number');
      const r = db.prepare(`INSERT INTO numbers (e164, kind, label, created_at) VALUES (?, 'reserved', ?, ?)
                            ON CONFLICT(e164) DO UPDATE SET kind = 'reserved', label = excluded.label WHERE numbers.user_id IS NULL`)
        .run(e164, String(ctx.body.label ?? 'Reserved').slice(0, 64), Date.now());
      if (r.changes !== 1) throw new HttpError(409, 'Number is owned by a user; revoke it first');
      return { reserved: e164 };
    }],
    ['POST', /^\/api\/admin\/number\/assign$/, (ctx) => {
      requireAdmin(ctx);
      const e164 = String(ctx.body.e164 ?? '');
      const target = db.prepare('SELECT * FROM users WHERE username = ?').get(String(ctx.body.username ?? '')) as UserRow | undefined;
      if (!target) throw new HttpError(404, 'User not found');
      const loc = numbering.locate(e164);
      if (!loc || !numbering.assignable(loc.plan.country).includes(e164)) throw new HttpError(400, 'Not an assignable number (system, or looks like an emergency number)');
      const r = db.prepare(`INSERT INTO numbers (e164, user_id, kind, created_at) VALUES (?, ?, 'user', ?)
                            ON CONFLICT(e164) DO UPDATE SET user_id = excluded.user_id, kind = 'user', released_at = NULL, warning = NULL, warning_note = NULL, cleared_at = NULL WHERE numbers.user_id IS NULL AND numbers.burned = 0`)
        .run(e164, target.id, Date.now());
      if (r.changes !== 1) throw new HttpError(409, 'Number already owned, or burned by its last owner');
      discardVoicemail(e164, purgeNumber(db, e164));
      dropGreeting(e164);
      return { assigned: e164, to: target.username };
    }],
    ['POST', /^\/api\/admin\/number\/revoke$/, (ctx) => {
      requireAdmin(ctx);
      const e164 = String(ctx.body.e164 ?? '');
      if (!db.prepare("SELECT 1 FROM numbers WHERE e164 = ? AND kind IN ('user', 'reserved', 'server')").get(e164)) throw new HttpError(404, 'Number not found (system lines cannot be revoked)');
      releaseNumber(db, e164);
      discardVoicemail(e164, purgeVoicemail(db, e164));
      dropGreeting(e164);
      return { revoked: String(ctx.body.e164) };
    }],
    ['GET', /^\/api\/admin\/blocked-attempts$/, (ctx) => {
      requireAdmin(ctx);
      return { attempts: db.prepare('SELECT * FROM blocked_attempts ORDER BY day DESC, count DESC LIMIT 200').all() };
    }],
    ['GET', /^\/api\/admin\/users$/, (ctx) => {
      requireAdmin(ctx);
      const q = `%${String(ctx.url.searchParams.get('q') ?? '').replace(/[%_]/g, '')}%`;
      return { users: (db.prepare('SELECT * FROM users WHERE username LIKE ? OR display_name LIKE ? ORDER BY username LIMIT 100').all(q, q) as unknown as UserRow[]).map(publicUser) };
    }],
    ['GET', /^\/api\/admin\/hold-music$/, async (ctx) => {
      requireAdmin(ctx);
      if (!config.mohDir) return { enabled: false, tracks: [] };
      return { enabled: true, tracks: (await readdir(config.mohDir).catch(() => [] as string[])).filter((f) => f.endsWith('.wav')) };
    }],
    ['POST', /^\/api\/admin\/hold-music\/delete$/, async (ctx) => {
      requireAdmin(ctx);
      const name = String(ctx.body.name ?? '');
      if (!config.mohDir || !/^custom-[\w-]+\.wav$/.test(name)) throw new HttpError(400, 'Only uploaded tracks can be deleted');
      await rm(join(config.mohDir, name), { force: true });
      return { deleted: name };
    }],
    ['GET', /^\/api\/voicemail\/greeting$/, (ctx) => {
      const g = greetingPath(userNumbers(requireUser(ctx).id)[0]?.e164 ?? '');
      return { enabled: !!g, custom: !!g && existsSync(g) };
    }],
    ['POST', /^\/api\/voicemail\/greeting\/delete$/, async (ctx) => {
      for (const n of userNumbers(requireUser(ctx).id)) { const g = greetingPath(n.e164); if (g) await rm(g, { force: true }); }
      return { ok: true };
    }],
    ['GET', /^\/api\/admin\/usage$/, (ctx) => {
      requireAdmin(ctx);
      return { usage: [...numbering.plans.keys()].map((c) => ({ country: c, ranges: numbering.usage(taken, c) })) };
    }],
  ];

  features = createFeatures({
    db, config, numbering, requireUser, requireAdmin, requireStaff, watchFraud, requireService, platformArgs, requireLinked, userNumbers, ownerOf, getUser, emit,
    sendMessage, sendGroupMessage, pickFrom, groupMembers, assignRandom, taken,
  });
  routes.push(...(features.routes as Route[]));
  const integrations = createIntegrations({
    db, config, numbering, requireUser, userNumbers, ownerOf, settingsFor: features.settingsFor,
    onEvent: (fn) => bus.on('event', fn), esl: () => esl,
  });
  routes.push(...(integrations.routes as Route[]));
  const scheduler = setInterval(() => features!.processScheduled(), 15_000);
  scheduler.unref();

  /** Calls ringing right now (callee -> caller channel), so a woken phone can pull the call to itself. */
  const UUID = /^[0-9a-f-]{36}$/i;
  const ringing = new Map<string, { uuid: string; at: number }>();
  const picked = new Set<string>();
  routes.push(['POST', /^\/api\/calls\/pickup$/, async (ctx) => {
    const u = requireUser(ctx);
    if (!esl) throw new HttpError(409, 'The calling server is not connected');
    for (const n of userNumbers(u.id)) {
      const c = ringing.get(n.e164);
      if (!c || Date.now() - c.at > 90_000) continue;
      ringing.delete(n.e164);
      picked.add(c.uuid);
      const r = await esl.api(`uuid_transfer ${c.uuid} ${sipUser(n.e164)} XML localphone`);
      if (r.startsWith('+OK')) return { ok: true };
      picked.delete(c.uuid);
    }
    throw new HttpError(410, 'That call has already ended');
  }]);

  // ---- FreeSWITCH (mod_xml_curl) ----
  const syncCall = (from: string, to: string) => {
    for (const id of new Set([ownerOf(from)?.user_id, ownerOf(to)?.user_id])) sync(id, 'calls');
  };
  const logCall = (from: string, to: string, result: string) => {
    const id = Number(db.prepare('INSERT INTO call_logs (from_e164, to_e164, started_at, result) VALUES (?, ?, ?, ?)').run(from, to, Date.now(), result).lastInsertRowid);
    syncCall(from, to);
    watchFraud(from);
    return id;
  };
  const fsXml = (p: URLSearchParams): string => {
    const section = p.get('section');
    if (section === 'dialplan') {
      return dialplanXml(p, {
        numbering,
        inService: (e) => !!ownerOf(e)?.user_id || ownerOf(e)?.kind === 'system',
        isBlocked: isBlockedBy,
        settingsOf: (e164) => {
          const o = ownerOf(e164);
          if (!o?.user_id) return null;
          const st = features!.settingsFor(o.user_id);
          return { dnd: isDnd(st), allowFavorites: st.dndAllowFavorites, forwardTo: st.forwardTo, ringSeconds: st.ringSeconds, record: st.recordCalls };
        },
        isFavorite: (callee, caller) => {
          const o = ownerOf(callee);
          return !!o?.user_id && !!db.prepare('SELECT 1 FROM contacts WHERE user_id = ? AND e164 = ? AND favorite = 1').get(o.user_id, caller);
        },
        canWake: (e164) => {
          const o = ownerOf(e164);
          if (!o?.user_id) return false;
          return wakeable.has(o.user_id) || (push.enabled && !!db.prepare('SELECT 1 FROM push_tokens WHERE user_id = ?').get(o.user_id));
        },
        pickedUp: (uuid) => picked.delete(uuid),
        inCall,
        warningOf: (e164) => ownerOf(e164)?.warning ?? null,
        onRing: (callee, caller, uuid) => {
          const o = ownerOf(callee);
          if (!o?.user_id) return;
          if (UUID.test(uuid)) ringing.set(callee, { uuid, at: Date.now() });
          const who = caller ? ownerOf(caller) : undefined;
          const name = who?.display_name ? `${who.warning ? `⚠️ ${WARNING_LABEL[who.warning]}: ` : ''}${who.display_name}${who.verified ? ' ✔' : ''}` : null;
          emit({ type: 'call.incoming', recipientUserId: o.user_id, recipientLinked: [],
            data: { from: caller ?? '', fromDisplay: caller ? numbering.display(caller) : 'Unknown', fromName: name ?? '', to: callee, createdAt: Date.now() } });
        },
        serverLine: (e164) => {
          const o = ownerOf(e164);
          return o?.kind === 'server' ? o.label : null;
        },
        trustedIps: config.botIps ?? [],
        botTarget: (e164) => {
          if (!config.botSip) return null;
          const o = ownerOf(e164);
          return o?.user_id && linkedOf(o.user_id).some((l) => l.platform === 'discord') ? config.botSip : null;
        },
        logBlocked: (c) => logBlocked(db, c),
        logCall,
        greetingOf: (e164) => { const g = greetingPath(e164); return g && existsSync(g) ? g : null; },
        extensionTarget: (ext) => (db.prepare('SELECT n.e164 FROM users u JOIN numbers n ON n.user_id = u.id WHERE u.extension = ? ORDER BY n.is_primary DESC LIMIT 1').get(ext) as { e164: string } | undefined)?.e164 ?? null,
        supportTargets: () => (db.prepare(
          `SELECT n.e164 FROM users u JOIN numbers n ON n.user_id = u.id AND n.is_primary = 1 JOIN sip_accounts s ON s.e164 = n.e164
           WHERE u.role IN ('staff', 'admin')`).all() as { e164: string }[]).map((r) => r.e164),
      });
    }
    if (section === 'directory') {
      const user = p.get('user') ?? '';
      const e164 = e164FromSip(user);
      if (!e164 || !numbering.locate(e164)) return NOT_FOUND_XML;
      const owner = ownerOf(e164);
      if (!owner || (!owner.user_id && owner.kind !== 'system')) return NOT_FOUND_XML;
      const sip = db.prepare('SELECT a1_hash, vm_pin FROM sip_accounts WHERE e164 = ?').get(e164) as { a1_hash: string; vm_pin: string } | undefined;
      // Numbers without SIP login (Discord-only users, system lines) still get a mailbox; nobody can log in as them.
      const a1 = sip?.a1_hash ?? randomBytes(16).toString('hex');
      return directoryXml(config.sipDomain, user, a1, owner.display_name ?? 'LocalPhone', sip?.vm_pin ?? String(randomInt(100000, 1000000)));
    }
    return NOT_FOUND_XML;
  };

  const limiter = new RateLimiter();
  const rateRule = (path: string, method: string): { name: string; perMinute: number; by: 'ip' | 'user' } | null => {
    if (method !== 'POST') return null;
    if (path === '/api/register' || path === '/api/login' || path.startsWith('/api/account/')) return { name: 'auth', perMinute: config.authPerMinute ?? 10, by: 'ip' };
    if (path === '/api/bridge/register') return { name: 'auth', perMinute: 10, by: 'user' };
    if (path === '/api/messages' || path === '/api/bridge/messages') return { name: 'msg', perMinute: 30, by: 'user' };
    if (path.endsWith('/dial/check')) return { name: 'dial', perMinute: 60, by: 'user' };
    if (path === '/api/link/code' || path === '/api/bridge/link' || path === '/api/sip/credentials') return { name: 'link', perMinute: 5, by: 'user' };
    return null;
  };

  const proxies = new Set(config.trustedProxies ?? []);
  /** Real client IP. X-Forwarded-For is only believed from our own proxy (its last entry is the peer the proxy saw). */
  const clientIp = (req: IncomingMessage) => {
    const peer = (req.socket.remoteAddress ?? '?').replace(/^::ffff:/, '');
    if (!proxies.has(peer)) return peer;
    return String(req.headers['x-forwarded-for'] ?? '').split(',').pop()!.trim() || peer;
  };
  /** Login token -> user id, unless the password was changed (or the account deleted) since. */
  const userFromLogin = (token: string) => {
    const t = verifyToken(token, config.secret);
    const u = t && (db.prepare('SELECT tokens_valid_after v FROM users WHERE id = ?').get(t.uid) as { v: number } | undefined);
    return t && u && t.iat >= u.v ? t.uid : null;
  };

  const serviceKeyBuf = Buffer.from(config.serviceKey);
  const isService = (req: IncomingMessage) => {
    const k = req.headers['x-service-key'];
    if (!config.serviceKey || typeof k !== 'string') return false;
    const kb = Buffer.from(k);
    return kb.length === serviceKeyBuf.length && timingSafeEqual(kb, serviceKeyBuf);
  };

  /** Server-Sent Events stream. Apps get their own events; bridges get everything for their platform. */
  const openStream = (req: IncomingMessage, res: ServerResponse, filter: (ev: LpEvent) => boolean) => {
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache, no-transform', connection: 'keep-alive',
      'x-accel-buffering': 'no' }); // nginx (Nginx Proxy Manager) would otherwise hold events back
    res.write(': connected\n\n');
    const onEvent = (ev: LpEvent) => {
      if (!filter(ev)) return;
      res.write(`event: ${ev.type}\ndata: ${JSON.stringify(ev)}\n\n`);
      // Reached a live app or bot connection = delivered (RCS-style receipt). Bridges only count if a linked account exists.
      if (ev.type === 'message.new' && !ev.data.groupId && (ev.recipientUserId !== null)) markDelivered(ev.data.id);
    };
    const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
    bus.on('event', onEvent);
    req.on('close', () => {
      clearInterval(ping);
      bus.off('event', onEvent);
    });
  };

  const webTypes = new Map([
    ['/', 'text/html; charset=utf-8'],
    ['/app.js', 'text/javascript; charset=utf-8'],
    ['/home.js', 'text/javascript; charset=utf-8'],
    ['/phone.js', 'text/javascript; charset=utf-8'],
    ['/jssip.js', 'text/javascript; charset=utf-8'],
    ['/favicon.ico', 'image/x-icon'],
    ['/apple-touch-icon.png', 'image/png'],
    ['/logo.png', 'image/png'],
    ['/app', 'text/html; charset=utf-8'],
    ['/login', 'text/html; charset=utf-8'],
    ['/signup', 'text/html; charset=utf-8'],
    ['/tos', 'text/html; charset=utf-8'],
    ['/privacy', 'text/html; charset=utf-8'],
  ]);
  /** The web page may only talk to this server, and to the calling server if that has another address. */
  const wssOrigin = (() => { try { const u = new URL(config.sipWssUrl); return /^wss?:$/.test(u.protocol) ? ` ${u.protocol}//${u.host}` : ''; } catch { return ''; } })();
  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url ?? '/', 'http://localhost');
      const auth = req.headers.authorization;
      const bearer = auth?.startsWith('Bearer ') ? auth.slice(7) : url.searchParams.get('token');
      const userId = bearer ? (bearer.startsWith('lpat_') ? integrations.userFromApiToken(bearer) : userFromLogin(bearer)) : null;
      // Web client (static files from server/web)
      // Links that always give the newest app: /download/windows, /download/android, /download/linux
      const download = req.method === 'GET' && /^\/download(?:\/(windows|android|linux))?\/?$/.exec(url.pathname);
      if (download) {
        const file = download[1] ? (await releases.latest())?.files[download[1] as Platform]?.url ?? releases.page : '/#download';
        res.writeHead(302, { location: file, 'cache-control': 'no-store' });
        return res.end();
      }
      if (req.method === 'GET' && url.pathname === '/terms') { res.writeHead(308, { location: '/tos' }); return res.end(); }
      const page = url.pathname.replace(/(.)\/$/, '$1');
      const webType = webTypes.get(page);
      if (req.method === 'GET' && webType) {
        // Log in and sign up are the first screen of the web app.
        const file = page === '/' ? 'index.html' : page === '/login' || page === '/signup' ? 'app.html' : page.slice(1) + (webType.startsWith('text/html') ? '.html' : '');
        const body = await readFile(new URL(`../web/${file}`, import.meta.url));
        res.writeHead(200, {
          'content-type': webType,
          'content-security-policy': "default-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' blob:; media-src 'self' blob:; frame-ancestors 'none'; connect-src 'self'" + wssOrigin,
          'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer', 'cache-control': file === 'jssip.js' ? 'public, max-age=86400' : 'no-cache',
        });
        return res.end(body);
      }
      if (url.pathname === '/oauth/authorize') {
        if (!limiter.take(`oauth:${clientIp(req)}`, 10)) throw new HttpError(429, 'Too many attempts');
        const body = req.method === 'POST' ? await readJson(req) : null;
        if (await integrations.handleRaw(req.method ?? 'GET', url, body, res)) return;
      }
      const service = isService(req);

      if (req.method === 'GET' && url.pathname === '/api/events') {
        if (userId === null) throw new HttpError(401, 'Login required');
        if (userId !== null && url.searchParams.get('wake') === '1') {
          wakeable.set(userId, (wakeable.get(userId) ?? 0) + 1);
          req.on('close', () => {
            const n = (wakeable.get(userId) ?? 1) - 1;
            n > 0 ? wakeable.set(userId, n) : wakeable.delete(userId);
          });
        }
        openStream(req, res, (ev) => ev.recipientUserId === userId);
        res.write('event: ready\ndata: {"type":"ready","data":{}}\n\n'); // apps load what they missed while offline
        return;
      }
      if (req.method === 'GET' && url.pathname === '/api/bridge/events') {
        if (!service) throw new HttpError(401, 'Service key required');
        const platform = url.searchParams.get('platform');
        return openStream(req, res, (ev) =>
          (!platform && ev.type !== 'sync') || ev.type === 'support.message' || ev.recipientLinked.some((l) => l.platform === platform));
      }

      const audio = req.method === 'GET' ? /^\/api\/voicemail\/(\d+)\/audio$/.exec(url.pathname) : null;
      if (audio) {
        // Owner (app token) or a service (bridge sending the audio to Discord etc.)
        if (userId === null && !service) throw new HttpError(401, 'Login required');
        const v = db.prepare('SELECT file, to_e164 FROM voicemails WHERE id = ?').get(Number(audio[1])) as { file: string; to_e164: string } | undefined;
        if (!v || !v.file || (!service && ownerOf(v.to_e164)?.user_id !== userId)) throw new HttpError(404, 'Voicemail not found');
        const info = await stat(v.file).catch(() => null);
        if (!info) throw new HttpError(404, 'Audio file missing');
        res.writeHead(200, { 'content-type': v.file.endsWith('.mp3') ? 'audio/mpeg' : 'audio/wav', 'content-length': info.size });
        return createReadStream(v.file).pipe(res);
      }

      // ---- MMS media: raw upload (Content-Type = file type) / download ----
      if (req.method === 'POST' && url.pathname === '/api/media') {
        let ownerId = userId;
        if (ownerId === null && service) {
          const a = platformArgs({ platform: url.searchParams.get('platform'), platformUserId: url.searchParams.get('platformUserId') });
          ownerId = requireLinked(a).id;
        }
        if (ownerId === null) throw new HttpError(401, 'Login required');
        if (!limiter.take(`media:${ownerId}`, 20)) throw new HttpError(429, 'Too many uploads, slow down');
        const mime = String(req.headers['content-type'] ?? '').split(';')[0]!.trim().toLowerCase();
        if (!MEDIA_TYPES.some((t) => (t.endsWith('/') ? mime.startsWith(t) : mime === t))) throw new HttpError(415, 'Only images, video, audio, PDF and text files');
        const data = await readRaw(req, MAX_MEDIA);
        const size = data.length;
        const id = randomBytes(16).toString('hex');
        const name = (url.searchParams.get('name') ?? 'file').replace(/[^\w.\- ]/g, '_').slice(0, 100);
        await mkdir(config.mediaDir, { recursive: true });
        const path = join(config.mediaDir, id);
        await writeFile(path, data);
        db.prepare('INSERT INTO media (id, owner_user_id, mime, size, name, path, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)').run(id, ownerId, mime, size, name, path, Date.now());
        return send(res, 200, { id, mime, size, name });
      }
      // ---- WAV uploads FreeSWITCH plays: my voicemail greeting, admin hold music ----
      if (req.method === 'POST' && (url.pathname === '/api/voicemail/greeting' || url.pathname === '/api/admin/hold-music')) {
        const u = userId !== null ? getUser(userId) : undefined;
        if (!u) throw new HttpError(401, 'Login required');
        const music = url.pathname.endsWith('hold-music');
        if (music && u.role !== 'admin') throw new HttpError(403, 'Admins only');
        const dir = music ? config.mohDir : config.greetingDir;
        if (!dir) throw new HttpError(503, music ? 'Set LOCALPHONE_MOH_DIR on the server first' : 'Custom greetings are not enabled on this server');
        if (!limiter.take(`media:${u.id}`, 20)) throw new HttpError(429, 'Too many uploads, slow down');
        const wav = await readRaw(req, MAX_WAV);
        requirePcmWav(wav);
        await mkdir(dir, { recursive: true });
        if (music) {
          const name = `custom-${(url.searchParams.get('name') ?? 'track').replace(/\.wav$/i, '').replace(/[^\w-]/g, '_').slice(0, 40) || 'track'}.wav`;
          await writeFile(join(dir, name), wav);
          void esl?.api('local_stream reload moh');
          return send(res, 200, { name });
        }
        for (const n of userNumbers(u.id)) await writeFile(greetingPath(n.e164)!, wav);
        return send(res, 200, { custom: true });
      }

      const mediaGet = req.method === 'GET' ? /^\/api\/media\/([a-f0-9]{32})$/.exec(url.pathname) : null;
      if (mediaGet) {
        if (userId === null && !service) throw new HttpError(401, 'Login required');
        const m = db.prepare('SELECT * FROM media WHERE id = ?').get(mediaGet[1]!) as any;
        if (!m) throw new HttpError(404, 'Not found');
        res.writeHead(200, {
          'content-type': m.mime, 'content-length': m.size, 'x-content-type-options': 'nosniff', 'content-security-policy': "default-src 'none'; sandbox",
          'content-disposition': `${m.mime.startsWith('image/') || m.mime.startsWith('video/') || m.mime.startsWith('audio/') ? 'inline' : 'attachment'}; filename="${m.name}"`,
        });
        return createReadStream(m.path).pipe(res);
      }

      if (req.method === 'POST' && url.pathname === '/api/fs/xml') {
        const basic = auth?.startsWith('Basic ') ? Buffer.from(auth.slice(6), 'base64').toString().split(':').slice(1).join(':') : '';
        const okKey = service || (!!config.serviceKey && basic.length === serviceKeyBuf.length && timingSafeEqual(Buffer.from(basic), serviceKeyBuf));
        if (!okKey) throw new HttpError(401, 'Service key required');
        const p = await readJson(req);
        res.writeHead(200, { 'content-type': 'text/xml; charset=utf-8' });
        return res.end(fsXml(p instanceof URLSearchParams ? p : new URLSearchParams(p)));
      }

      let match: RegExpExecArray | null = null;
      const route = routes.find(([m, re]) => m === req.method && (match = re.exec(url.pathname)));
      if (!route) throw new HttpError(404, 'Not found');
      const body = await readJson(req);
      const limit = rateRule(url.pathname, req.method ?? '');
      if (limit) {
        const who = limit.by === 'ip' ? clientIp(req)
          : service ? `svc:${body?.platform}:${body?.platformUserId}` : `u:${userId ?? clientIp(req)}`;
        if (!limiter.take(`${limit.name}:${who}`, limit.perMinute)) throw new HttpError(429, 'Slow down - too many requests. Try again in a minute.');
      }
      const out = await route[2]({ req, url, params: (match as RegExpExecArray | null)?.slice(1) ?? [], body, userId, service });
      send(res, 200, out);
      const what = req.method === 'POST' && userId !== null
        ? /^\/api\/(contacts|voicemail|settings|threads|groups|messages\/\d+\/(?:edit|delete|react))(\/|$)/.exec(url.pathname)?.[1] : undefined;
      if (what) sync(userId, what === 'contacts' || what === 'voicemail' || what === 'settings' ? what : 'messages');
    } catch (e: any) {
      if (e instanceof HttpError) return send(res, e.status, { error: e.message, ...e.extra });
      console.error(e);
      send(res, 500, { error: 'Server error' });
    }
  });

  /** Events from FreeSWITCH's event socket (see esl.ts). */
  const handleFsEvent = (ev: Record<string, string>) => {
    if (ev['Event-Subclass'] === 'vm::maintenance' && ev['VM-Action'] === 'leave-message') {
      const to = e164FromSip(ev['VM-User'] ?? '');
      if (!to) return;
      const fromRaw = ev['VM-Caller-ID-Number'] ?? '';
      const from = e164FromSip(fromRaw) ?? fromRaw;
      const r = db.prepare('INSERT INTO voicemails (from_e164, to_e164, file, duration_s, created_at) VALUES (?, ?, ?, ?, ?)')
        .run(from, to, ev['VM-File-Path'] ?? '', Number(ev['VM-Message-Len'] ?? 0), Date.now());
      const id = Number(r.lastInsertRowid);
      db.prepare(`UPDATE call_logs SET result = 'voicemail' WHERE id = (SELECT id FROM call_logs WHERE from_e164 = ? AND to_e164 = ? AND answered_at IS NULL
                  AND started_at > ? ORDER BY id DESC LIMIT 1)`).run(from, to, Date.now() - 3600_000);
      const data = { id, from, fromDisplay: numbering.display(from), to, toDisplay: numbering.display(to), durationS: Number(ev['VM-Message-Len'] ?? 0), createdAt: Date.now() };
      const owner = ownerOf(to);
      const notify = (transcript: string | null) => {
        if (transcript) db.prepare('UPDATE voicemails SET transcript = ? WHERE id = ?').run(transcript, id);
        const full = { ...data, transcript };
        if (owner?.kind === 'system') {
          emit({ type: 'support.message', recipientUserId: null, recipientLinked: [], data: {
            ...full, fromName: 'Voicemail', body: `📼 Support voicemail (${data.durationS}s) from ${data.fromDisplay}${transcript ? `:\n"${transcript}"` : ''}` } });
        } else if (owner?.user_id) {
          emit({ type: 'voicemail.new', recipientUserId: owner.user_id, recipientLinked: linkedOf(owner.user_id), data: full });
        }
      };
      const file = ev['VM-File-Path'];
      if (config.whisperCmd && file) void transcribe(config.whisperCmd, file).then(notify);
      else notify(null);
      return;
    }
    if (ev['Event-Subclass'] === 'lp::voicemail') {
      const to = ev['lp-callee'] ?? '', o = ownerOf(to);
      ringing.delete(to);
      if (o?.user_id) emit({ type: 'call.answered', recipientUserId: o.user_id, recipientLinked: [], data: { from: ev['variable_lp_from'] ?? '', to, voicemail: true } });
      return;
    }
    // Someone listened to their mailbox by phone: they may have deleted messages.
    if (ev['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE' && ev['variable_voicemail_authorized'] === 'true') {
      sync(ownerOf('+' + (ev['variable_sip_auth_username'] ?? ''))?.user_id, 'voicemail');
    }
    const callee = ev['variable_lp_to'];
    if (callee && (ev['Event-Name'] === 'CHANNEL_BRIDGE' || ev['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE') && ringing.get(callee)?.uuid === ev['Unique-ID']) {
      ringing.delete(callee);
      const o = ownerOf(callee);
      if (ev['Event-Name'] === 'CHANNEL_BRIDGE' && o?.user_id) emit({ type: 'call.answered', recipientUserId: o.user_id, recipientLinked: [], data: { from: ev['variable_lp_from'] ?? '', to: callee } });
    }
    const logId = Number(ev['variable_lp_log_id']);
    if (ev['Event-Name'] === 'CHANNEL_BRIDGE' && logId) {
      const c = db.prepare("UPDATE call_logs SET result = 'answered', answered_at = ? WHERE id = ? AND answered_at IS NULL AND ended_at IS NULL RETURNING from_e164, to_e164").get(Date.now(), logId) as any;
      if (c) syncCall(c.from_e164, c.to_e164);
    }
    if (ev['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE' && logId) {
      const now = Date.now();
      if (ev['variable_last_bridge_to']) {
        const secs = Math.max(0, Number(ev['variable_billsec']) || 0);
        db.prepare("UPDATE call_logs SET result = 'answered', answered_at = ?, ended_at = ?, duration_s = ? WHERE id = ?").run(now - secs * 1000, now, secs, logId);
      } else {
        const busy = ev['variable_originate_disposition'] === 'USER_BUSY';
        db.prepare("UPDATE call_logs SET ended_at = ?, result = CASE WHEN result = 'dialed' THEN ? ELSE result END WHERE id = ?").run(now, busy ? 'busy' : 'missed', logId);
      }
      const c = db.prepare('SELECT from_e164, to_e164 FROM call_logs WHERE id = ?').get(logId) as any;
      if (c) syncCall(c.from_e164, c.to_e164);
    }
    if (ev['Event-Name'] === 'CHANNEL_HANGUP_COMPLETE' && ev['variable_lp_to'] && !ev['variable_last_bridge_to']) {
      // Caller side of a call that never connected = missed call for the callee.
      const to = ev['variable_lp_to'];
      const from = ev['variable_lp_from'] || 'unknown';
      const owner = ownerOf(to);
      if (owner?.user_id) {
        emit({ type: 'call.missed', recipientUserId: owner.user_id, recipientLinked: linkedOf(owner.user_id), data: { from, fromDisplay: numbering.display(from), to, createdAt: Date.now() } });
      }
    }
  };

  server.on('close', () => clearInterval(scheduler));
  return { server, db, numbering, emit, handleFsEvent, features: features!, setEsl: (h: EslHandle) => { esl = h; } };
}
