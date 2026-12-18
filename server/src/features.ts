// Extra features: settings, contacts (support pinned), call history, typing, edit/delete/react,
// search, thread pin/archive/mute, scheduled texts, reports, directory, support tickets,
// Discord server lines, country migration, automatic area-code expansion.
import { STAFF_WARNINGS } from './fraud.ts';
import type { Db } from './db.ts';
import type { Config } from './config.ts';
import type { Numbering } from './numbering/numbers.ts';
import { usRange, FLAGS } from './numbering/plans.ts';
import { HttpError } from './errors.ts';
import { getSettings, mergeSettings, saveSettings, isDnd } from './settings.ts';
import type { UserSettings } from './settings.ts';

type Ctx = { url: URL; params: string[]; body: any; userId: number | null; service: boolean };
type Route = [string, RegExp, (ctx: Ctx) => unknown];
interface UserRow { id: number; username: string; display_name: string; country: string; role: string }
interface Linked { platform: string; platformUserId: string }

export interface Helpers {
  db: Db;
  config: Config;
  numbering: Numbering;
  requireUser(ctx: Ctx): UserRow;
  requireAdmin(ctx: Ctx): UserRow;
  requireStaff(ctx: Ctx): UserRow;
  watchFraud(e164: string): void;
  requireService(ctx: Ctx): void;
  platformArgs(b: any): Linked;
  requireLinked(a: Linked): UserRow;
  userNumbers(id: number): { e164: string; display: string; primary: boolean; label: string | null }[];
  ownerOf(e164: string): { user_id: number | null; kind: string; display_name: string | null; label?: string | null; verified?: number; warning?: string | null } | undefined;
  getUser(id: number): UserRow | undefined;
  emit(ev: any): void;
  sendMessage(sender: UserRow | null, from: string, to: string, body: string, country: string, staffName?: string, media?: unknown, opts?: { replyTo?: number; auto?: boolean; rich?: unknown }): any;
  sendGroupMessage(sender: UserRow, from: string, groupId: number, body: string, media?: unknown): any;
  pickFrom(u: UserRow, from: unknown): string;
  groupMembers(id: number): string[];
  assignRandom(userId: number, country: string, range?: string, primary?: boolean): string;
  taken(e164: string): boolean;
}

const SUPPORT_CONTACT = (n: Numbering, country: string) => {
  const p = n.plan(country);
  const e164 = `+${p.countryCode}${p.supportNsn}`;
  return { e164, display: n.display(e164), name: 'LocalPhone Support', favorite: true, pinned: true, verified: true, removable: false, flag: FLAGS[p.country] ?? '' };
};

/** People must not be able to put a fake check mark or warning sign in their name. */
export const cleanName = (s: unknown) => String(s ?? '').replace(/[\u2611\u2705\u2713\u2714\u26a0]\ufe0f?/g, '').trim().slice(0, 64);

export function createFeatures(h: Helpers) {
  const { db, numbering } = h;
  const mineOf = (u: UserRow) => h.userNumbers(u.id).map((n) => n.e164);
  const ph = (a: unknown[]) => a.map(() => '?').join(',') || "''";
  const flagOf = (e164: string) => FLAGS[numbering.locate(e164)?.plan.country ?? ''] ?? '';
  /** For lists: is this a checked business, or a number staff warned about? */
  const trustOf = (e164: string) => { const o = h.ownerOf(e164); return { business: o?.verified ? o.display_name : null, warning: o?.warning ?? null }; };
  const settingsFor = (userId: number) => getSettings(db, userId);

  // ---------- events filter: platform choice + muted threads ----------
  const filterEvent = (ev: any) => {
    if (!ev.recipientUserId) return ev;
    const s = settingsFor(ev.recipientUserId);
    let linked = ev.recipientLinked as Linked[];
    if (s.notifyPlatforms) linked = linked.filter((l) => s.notifyPlatforms!.includes(l.platform));
    if (ev.type === 'message.new') {
      const peer = ev.data.groupId ? `group:${ev.data.groupId}` : ev.data.from;
      const t = db.prepare('SELECT muted_until FROM thread_settings WHERE user_id = ? AND peer = ?').get(ev.recipientUserId, peer) as { muted_until: number | null } | undefined;
      if (t?.muted_until && t.muted_until > Date.now()) return { ...ev, recipientLinked: [], data: { ...ev.data, muted: true } };
    }
    return { ...ev, recipientLinked: linked };
  };

  // ---------- DND auto-reply ----------
  const lastAuto = new Map<string, number>();
  const afterDirectMessage = (msg: any, recipientUserId: number) => {
    if (msg.auto) return; // never reply to an auto-reply
    const s = settingsFor(recipientUserId);
    if (!s.autoReply || !isDnd(s)) return;
    const key = `${msg.to}>${msg.from}`;
    if ((lastAuto.get(key) ?? 0) > Date.now() - 3600_000) return;
    lastAuto.set(key, Date.now());
    const u = h.getUser(recipientUserId);
    if (!u) return;
    try {
      h.sendMessage(u, msg.to, msg.from, `🤖 ${s.autoReply}`, u.country, undefined, undefined, { auto: true });
    } catch { /* sender may have blocked us etc. */ }
  };

  // ---------- support tickets ----------
  const openTicket = (userE164: string): { id: number; created: boolean } => {
    const t = db.prepare("SELECT id FROM tickets WHERE user_e164 = ? AND status = 'open' ORDER BY id DESC").get(userE164) as { id: number } | undefined;
    if (t) {
      db.prepare('UPDATE tickets SET updated_at = ? WHERE id = ?').run(Date.now(), t.id);
      return { id: t.id, created: false };
    }
    return { id: Number(db.prepare('INSERT INTO tickets (user_e164, created_at, updated_at) VALUES (?, ?, ?)').run(userE164, Date.now(), Date.now()).lastInsertRowid), created: true };
  };

  // ---------- area code auto-expansion (+1) ----------
  const extraCodes = () => JSON.parse((db.prepare("SELECT value FROM kv WHERE key = 'us_extra_area_codes'").get() as { value: string } | undefined)?.value ?? '[]') as string[];
  for (const ac of extraCodes()) numbering.addRange('US', usRange(ac));
  const maybeExpand = () => {
    if (!numbering.plans.has('US') || !h.config.usAreaCodePool?.length) return null;
    const usage = numbering.usage(h.taken, 'US');
    const total = usage.reduce((a, r) => a + r.total, 0);
    const used = usage.reduce((a, r) => a + r.used, 0);
    if (!total || used / total < 0.9) return null;
    const have = new Set(numbering.plan('US').ranges.map((r) => r.id));
    const next = h.config.usAreaCodePool.find((ac) => !have.has(`US-${ac}`));
    if (!next) return null;
    activate(next);
    console.log(`[numbers] +1 pool over 90% full - added area code ${next}`);
    return next;
  };
  /** Start giving out numbers with this +1 area code. */
  const activate = (next: string) => {
    if (numbering.plan('US').ranges.some((r) => r.id === `US-${next}`)) return;
    numbering.addRange('US', usRange(next));
    db.prepare("INSERT INTO kv (key, value) VALUES ('us_extra_area_codes', ?) ON CONFLICT(key) DO UPDATE SET value = excluded.value")
      .run(JSON.stringify([...extraCodes(), next]));
  };

  // ---------- scheduled texts ----------
  const processScheduled = (now = Date.now()) => {
    const due = db.prepare('SELECT * FROM scheduled_messages WHERE sent_at IS NULL AND error IS NULL AND send_at <= ? LIMIT 50').all(now) as any[];
    for (const m of due) {
      const u = h.getUser(m.user_id);
      try {
        if (!u) throw new Error('user gone');
        if (m.group_id) h.sendGroupMessage(u, m.from_e164, m.group_id, m.body);
        else h.sendMessage(u, m.from_e164, m.to_raw, m.body, u.country);
        db.prepare('UPDATE scheduled_messages SET sent_at = ? WHERE id = ?').run(now, m.id);
      } catch (e: any) {
        db.prepare('UPDATE scheduled_messages SET error = ? WHERE id = ?').run(String(e?.message ?? e).slice(0, 200), m.id);
      }
    }
    return due.length;
  };

  const validForward = (u: UserRow) => (raw: string) => {
    const r = numbering.resolveDial(raw, u.country);
    return r.kind === 'internal' && !mineOf(u).includes(r.e164) && !!h.ownerOf(r.e164)?.user_id;
  };

  const messageParticipant = (u: UserRow, id: number) => {
    const m = db.prepare('SELECT * FROM messages WHERE id = ?').get(id) as any;
    if (!m) throw new HttpError(404, 'Message not found');
    const mine = mineOf(u);
    const inGroup = m.group_id ? h.groupMembers(m.group_id).some((x) => mine.includes(x)) : false;
    if (!mine.includes(m.from_e164) && !mine.includes(m.to_e164) && !inGroup) throw new HttpError(404, 'Message not found');
    return { m, mine };
  };
  const notifyUpdate = (m: any, mine: string[]) => {
    const targets = m.group_id ? h.groupMembers(m.group_id) : [m.from_e164, m.to_e164];
    const seen = new Set<number>();
    const fresh = db.prepare('SELECT * FROM messages WHERE id = ?').get(m.id) as any;
    for (const t of targets) {
      const o = h.ownerOf(t);
      if (!o?.user_id || seen.has(o.user_id) || mine.includes(t)) continue;
      seen.add(o.user_id);
      h.emit({ type: 'message.updated', recipientUserId: o.user_id, recipientLinked: [], data: { ...fresh, reactions: fresh.reactions ? JSON.parse(fresh.reactions) : {} } });
    }
  };

  const routes: Route[] = [
    // ----- settings -----
    ['GET', /^\/api\/settings$/, (ctx) => settingsFor(h.requireUser(ctx).id)],
    ['POST', /^\/api\/settings$/, (ctx) => {
      const u = h.requireUser(ctx);
      const s = mergeSettings(settingsFor(u.id), ctx.body, validForward(u));
      if (s.forwardTo && s.forwardTo.startsWith('+')) s.forwardTo = numbering.resolveDial(s.forwardTo, u.country).kind === 'internal'
        ? (numbering.resolveDial(s.forwardTo, u.country) as any).e164 : null;
      saveSettings(db, u.id, s);
      return s;
    }],

    // ----- contacts (support line always pinned + verified, can't be removed) -----
    ['GET', /^\/api\/contacts$/, (ctx) => {
      const u = h.requireUser(ctx);
      const rows = db.prepare('SELECT * FROM contacts WHERE user_id = ? ORDER BY favorite DESC, name').all(u.id) as any[];
      return {
        contacts: [SUPPORT_CONTACT(numbering, u.country), ...rows.map((c) => ({
          e164: c.e164, display: numbering.display(c.e164), name: c.name, favorite: !!c.favorite, speedDial: c.speed_dial,
          ringtone: c.ringtone, pinned: false, verified: false, removable: true, flag: flagOf(c.e164), ...trustOf(c.e164),
        }))],
      };
    }],
    ['POST', /^\/api\/contacts$/, (ctx) => {
      const u = h.requireUser(ctx);
      const r = numbering.resolveDial(String(ctx.body.number ?? ''), u.country);
      if (r.kind === 'emergency') throw new HttpError(403, r.message, { kind: 'emergency' });
      if (r.kind !== 'internal') throw new HttpError(400, r.kind === 'support' ? 'Support is already pinned in your contacts' : 'Not a LocalPhone number');
      const name = String(ctx.body.name ?? '').trim().slice(0, 64) || r.display;
      const sd = ctx.body.speedDial === undefined || ctx.body.speedDial === null ? null : Number(ctx.body.speedDial);
      if (sd !== null && (!Number.isInteger(sd) || sd < 2 || sd > 9)) throw new HttpError(400, 'speedDial must be 2-9 (1 is voicemail)');
      if (sd !== null) db.prepare('UPDATE contacts SET speed_dial = NULL WHERE user_id = ? AND speed_dial = ?').run(u.id, sd);
      db.prepare(`INSERT INTO contacts (user_id, e164, name, favorite, speed_dial, ringtone, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)
                  ON CONFLICT(user_id, e164) DO UPDATE SET name = excluded.name, favorite = excluded.favorite, speed_dial = excluded.speed_dial, ringtone = excluded.ringtone`)
        .run(u.id, r.e164, name, ctx.body.favorite ? 1 : 0, sd, ctx.body.ringtone ? String(ctx.body.ringtone).slice(0, 64) : null, Date.now());
      return { e164: r.e164, display: r.display, name };
    }],
    ['POST', /^\/api\/contacts\/remove$/, (ctx) => {
      const u = h.requireUser(ctx);
      const e164 = String(ctx.body.e164 ?? '');
      if (numbering.isSystem(e164)) throw new HttpError(400, 'LocalPhone Support can not be removed');
      return { removed: db.prepare('DELETE FROM contacts WHERE user_id = ? AND e164 = ?').run(u.id, e164).changes === 1 };
    }],

    // ----- call history -----
    ['GET', /^\/api\/calls$/, (ctx) => {
      const u = h.requireUser(ctx);
      const mine = mineOf(u);
      if (!mine.length) return { calls: [] };
      const rows = db.prepare(`SELECT * FROM call_logs WHERE from_e164 IN (${ph(mine)}) OR to_e164 IN (${ph(mine)}) ORDER BY started_at DESC LIMIT 100`).all(...mine, ...mine) as any[];
      return {
        calls: rows.map((c) => {
          const outgoing = mine.includes(c.from_e164);
          const other = outgoing ? c.to_e164 : c.from_e164;
          return { id: c.id, direction: outgoing ? 'out' : 'in', number: other, display: numbering.display(other), name: h.ownerOf(other)?.display_name ?? null,
            result: c.result, startedAt: c.started_at, answeredAt: c.answered_at ?? null,
            // what is happening right now (the time limits catch calls that were cut off by a server restart)
            live: c.ended_at ? null : c.result === 'answered' && c.answered_at > Date.now() - 12 * 3600_000 ? 'active' : c.result === 'dialed' && c.started_at > Date.now() - 120_000 ? 'ringing' : null,
            durationS: c.duration_s ?? null, flag: flagOf(other), ...trustOf(other) };
        }),
      };
    }],

    // ----- typing indicator -----
    ['POST', /^\/api\/typing$/, (ctx) => {
      const u = h.requireUser(ctx);
      const from = h.pickFrom(u, ctx.body.from);
      const targets = ctx.body.group !== undefined ? h.groupMembers(Number(ctx.body.group)) : [numbering.toE164(String(ctx.body.to ?? ''), u.country) ?? ''];
      if (ctx.body.group !== undefined && !targets.includes(from)) throw new HttpError(404, 'Group not found');
      for (const t of targets) {
        const o = h.ownerOf(t);
        if (o?.user_id && o.user_id !== u.id) h.emit({ type: 'typing', recipientUserId: o.user_id, recipientLinked: [], data: { from, group: ctx.body.group ?? null } });
      }
      return { ok: true };
    }],

    // ----- in a call: "my camera / screen is now on (or off)", so the other app shows or hides the picture -----
    ['POST', /^\/api\/calls\/media$/, (ctx) => {
      const u = h.requireUser(ctx);
      const from = h.pickFrom(u, ctx.body.from);
      const video = String(ctx.body.video ?? '');
      if (!['off', 'camera', 'screen'].includes(video)) throw new HttpError(400, 'video must be off, camera or screen');
      const to = numbering.toE164(String(ctx.body.to ?? ''), u.country);
      const o = to ? h.ownerOf(to) : undefined;
      // Only a hint: the app ignores it unless it is in a call with this number.
      if (o?.user_id) h.emit({ type: 'call.media', recipientUserId: o.user_id, recipientLinked: [], data: { from, to, video } });
      return { ok: true };
    }],

    // ----- edit / delete / react / search -----
    ['POST', /^\/api\/messages\/(\d+)\/edit$/, (ctx) => {
      const u = h.requireUser(ctx);
      const { m, mine } = messageParticipant(u, Number(ctx.params[0]));
      if (!mine.includes(m.from_e164)) throw new HttpError(403, 'You can only edit your own messages');
      if (m.deleted_at) throw new HttpError(400, 'Message was deleted');
      if (Date.now() - m.created_at > 15 * 60_000) throw new HttpError(400, 'Messages can only be edited for 15 minutes');
      const body = String(ctx.body.body ?? '').trim();
      if (!body || body.length > 2000) throw new HttpError(400, 'Message must be 1-2000 characters');
      db.prepare('UPDATE messages SET body = ?, edited_at = ? WHERE id = ?').run(body, Date.now(), m.id);
      notifyUpdate(m, mine);
      return { ok: true };
    }],
    ['POST', /^\/api\/messages\/(\d+)\/delete$/, (ctx) => {
      const u = h.requireUser(ctx);
      const { m, mine } = messageParticipant(u, Number(ctx.params[0]));
      if (!mine.includes(m.from_e164)) throw new HttpError(403, 'You can only delete your own messages');
      db.prepare("UPDATE messages SET body = '', media = NULL, rich = NULL, reactions = NULL, deleted_at = ? WHERE id = ?").run(Date.now(), m.id);
      notifyUpdate(m, mine);
      return { ok: true };
    }],
    ['POST', /^\/api\/messages\/(\d+)\/react$/, (ctx) => {
      const u = h.requireUser(ctx);
      const { m, mine } = messageParticipant(u, Number(ctx.params[0]));
      const emoji = String(ctx.body.emoji ?? '');
      if (!emoji || [...emoji].length > 2 || emoji.length > 16) throw new HttpError(400, 'One emoji please');
      const reactions: Record<string, string[]> = m.reactions ? JSON.parse(m.reactions) : {};
      const me = h.pickFrom(u, undefined);
      const list = new Set(reactions[emoji] ?? []);
      if (list.has(me)) list.delete(me); else list.add(me);
      if (list.size) reactions[emoji] = [...list]; else delete reactions[emoji];
      db.prepare('UPDATE messages SET reactions = ? WHERE id = ?').run(JSON.stringify(reactions), m.id);
      notifyUpdate(m, mine);
      return { reactions };
    }],
    ['GET', /^\/api\/messages\/search$/, (ctx) => {
      const u = h.requireUser(ctx);
      const q = String(ctx.url.searchParams.get('q') ?? '').trim();
      if (q.length < 2) throw new HttpError(400, 'Search needs at least 2 characters');
      const mine = mineOf(u);
      if (!mine.length) return { messages: [] };
      const like = `%${q.replace(/[\\%_]/g, (c) => '\\' + c)}%`;
      const groupIds = (db.prepare(`SELECT DISTINCT group_id FROM group_members WHERE e164 IN (${ph(mine)})`).all(...mine) as { group_id: number }[]).map((g) => g.group_id);
      const rows = db.prepare(`SELECT * FROM messages WHERE deleted_at IS NULL AND body LIKE ? ESCAPE '\\' AND
        (from_e164 IN (${ph(mine)}) OR to_e164 IN (${ph(mine)}) OR group_id IN (${ph(groupIds)})) ORDER BY created_at DESC LIMIT 50`)
        .all(like, ...mine, ...mine, ...groupIds);
      return { messages: rows };
    }],

    // ----- thread pin / archive / mute -----
    ['GET', /^\/api\/threads$/, (ctx) => ({ threads: db.prepare('SELECT peer, pinned, archived, muted_until FROM thread_settings WHERE user_id = ?').all(h.requireUser(ctx).id) })],
    ['POST', /^\/api\/threads$/, (ctx) => {
      const u = h.requireUser(ctx);
      const peer = String(ctx.body.peer ?? '');
      if (!/^(\+\d{6,15}|group:\d+)$/.test(peer)) throw new HttpError(400, 'peer must be a number or group:<id>');
      const cur = (db.prepare('SELECT * FROM thread_settings WHERE user_id = ? AND peer = ?').get(u.id, peer) as any) ?? { pinned: 0, archived: 0, muted_until: null };
      const next = {
        pinned: 'pinned' in ctx.body ? (ctx.body.pinned ? 1 : 0) : cur.pinned,
        archived: 'archived' in ctx.body ? (ctx.body.archived ? 1 : 0) : cur.archived,
        muted_until: 'mutedUntil' in ctx.body ? (ctx.body.mutedUntil === null ? null : Number(ctx.body.mutedUntil)) : cur.muted_until,
      };
      db.prepare(`INSERT INTO thread_settings (user_id, peer, pinned, archived, muted_until) VALUES (?, ?, ?, ?, ?)
                  ON CONFLICT(user_id, peer) DO UPDATE SET pinned = excluded.pinned, archived = excluded.archived, muted_until = excluded.muted_until`)
        .run(u.id, peer, next.pinned, next.archived, next.muted_until);
      return { peer, ...next };
    }],

    // ----- scheduled texts -----
    ['POST', /^\/api\/messages\/schedule$/, (ctx) => {
      const u = h.requireUser(ctx);
      const sendAt = Number(ctx.body.sendAt);
      if (!Number.isFinite(sendAt) || sendAt < Date.now() + 30_000 || sendAt > Date.now() + 365 * 86400_000) throw new HttpError(400, 'sendAt must be 30s to 1 year in the future (ms timestamp)');
      const body = String(ctx.body.body ?? '').trim();
      if (!body || body.length > 2000) throw new HttpError(400, 'Message must be 1-2000 characters');
      const from = h.pickFrom(u, ctx.body.from);
      const group = ctx.body.group !== undefined ? Number(ctx.body.group) : null;
      if (group !== null && !h.groupMembers(group).includes(from)) throw new HttpError(404, 'Group not found');
      if (group === null) {
        const r = numbering.resolveDial(String(ctx.body.to ?? ''), u.country);
        if (r.kind === 'emergency') throw new HttpError(403, r.message, { kind: 'emergency' });
        if (r.kind !== 'internal' && r.kind !== 'support') throw new HttpError(400, 'Not a LocalPhone number');
      }
      const pending = (db.prepare('SELECT COUNT(*) n FROM scheduled_messages WHERE user_id = ? AND sent_at IS NULL AND error IS NULL').get(u.id) as { n: number }).n;
      if (pending >= 50) throw new HttpError(409, 'Max 50 scheduled messages');
      const id = Number(db.prepare('INSERT INTO scheduled_messages (user_id, from_e164, to_raw, group_id, body, send_at) VALUES (?, ?, ?, ?, ?, ?)')
        .run(u.id, from, group === null ? String(ctx.body.to) : null, group, body, sendAt).lastInsertRowid);
      return { id, sendAt };
    }],
    ['GET', /^\/api\/messages\/scheduled$/, (ctx) => ({
      scheduled: db.prepare('SELECT id, to_raw, group_id, body, send_at, sent_at, error FROM scheduled_messages WHERE user_id = ? ORDER BY send_at DESC LIMIT 100').all(h.requireUser(ctx).id),
    })],
    ['POST', /^\/api\/messages\/scheduled\/(\d+)\/cancel$/, (ctx) => ({
      cancelled: db.prepare('DELETE FROM scheduled_messages WHERE id = ? AND user_id = ? AND sent_at IS NULL').run(Number(ctx.params[0]), h.requireUser(ctx).id).changes === 1,
    })],

    // ----- admin: staff extensions (dial them in the support menu) -----
    ['POST', /^\/api\/admin\/extension$/, (ctx) => {
      h.requireAdmin(ctx);
      const ext = ctx.body.extension === null || ctx.body.extension === '' ? null : String(ctx.body.extension ?? '');
      // 4-9 first: 1, 2 and 3 are menu choices.
      if (ext !== null && (!/^[4-9]\d{1,3}$/.test(ext) || numbering.emergency.check(ext).blocked)) throw new HttpError(400, 'Extension: 2-4 digits starting with 4-9, and not an emergency number');
      const t = db.prepare('SELECT id FROM users WHERE username = ?').get(String(ctx.body.username ?? '')) as { id: number } | undefined;
      if (!t) throw new HttpError(404, 'User not found');
      if (ext && db.prepare('SELECT 1 FROM users WHERE extension = ? AND id <> ?').get(ext, t.id)) throw new HttpError(409, 'Extension already used');
      db.prepare('UPDATE users SET extension = ? WHERE id = ?').run(ext, t.id);
      return { extension: ext };
    }],

    // ----- voicemail list for bots -----
    ['POST', /^\/api\/bridge\/voicemail$/, (ctx) => {
      h.requireService(ctx);
      const mine = mineOf(h.requireLinked(h.platformArgs(ctx.body)));
      const rows = db.prepare(`SELECT id, from_e164, duration_s, transcript, created_at, heard_at FROM voicemails WHERE to_e164 IN (${ph(mine)}) ORDER BY created_at DESC LIMIT 10`).all(...mine) as any[];
      const unheard = (db.prepare(`SELECT COUNT(*) n FROM voicemails WHERE to_e164 IN (${ph(mine)}) AND heard_at IS NULL`).get(...mine) as { n: number }).n;
      return { unheard, voicemails: rows.map((v) => ({ ...v, fromDisplay: numbering.display(v.from_e164) })) };
    }],

    // ----- reports (spam/abuse) -----
    ['POST', /^\/api\/reports$/, (ctx) => {
      const u = h.requireUser(ctx);
      const r = numbering.resolveDial(String(ctx.body.number ?? ''), u.country);
      if (r.kind !== 'internal') throw new HttpError(400, 'Not a LocalPhone user number');
      const reason = String(ctx.body.reason ?? '').trim().slice(0, 500) || 'No reason given';
      const id = Number(db.prepare('INSERT INTO reports (reporter_user_id, e164, reason, created_at) VALUES (?, ?, ?, ?)').run(u.id, r.e164, reason, Date.now()).lastInsertRowid);
      h.emit({ type: 'support.message', recipientUserId: null, recipientLinked: [], data: {
        from: h.pickFrom(u, undefined), fromDisplay: numbering.display(h.pickFrom(u, undefined)), fromName: `${u.display_name} (report #${id})`,
        body: `🚩 Report against ${r.display}: ${reason}`, createdAt: Date.now(), reportId: id } });
      h.watchFraud(r.e164);
      return { reported: true, id, tip: 'You can also block this number in Settings.' };
    }],
    ['GET', /^\/api\/admin\/reports$/, (ctx) => {
      h.requireStaff(ctx);
      return { reports: (db.prepare('SELECT * FROM reports ORDER BY created_at DESC LIMIT 200').all() as any[]).map((r) => ({ ...r, warning: h.ownerOf(r.e164)?.warning ?? null })),
        // found by fraud.ts, nobody has checked them yet
        suspected: db.prepare("SELECT e164, warning_note reason FROM numbers WHERE warning = 'suspected'").all() };
    }],
    // Staff warn everyone about a number. The owner can't get rid of the warning by changing numbers.
    ['POST', /^\/api\/staff\/flag$/, (ctx) => {
      const staff = h.requireStaff(ctx);
      const r = numbering.resolveDial(String(ctx.body.number ?? ''), staff.country);
      const owner = r.kind === 'internal' ? h.ownerOf(r.e164) : undefined;
      if (r.kind !== 'internal' || !owner?.user_id) throw new HttpError(400, 'Not a LocalPhone user number');
      const warning = ctx.body.warning ? String(ctx.body.warning) : null;
      if (warning && !STAFF_WARNINGS.includes(warning)) throw new HttpError(400, 'warning must be scam, fraud, abuse or empty');
      db.prepare('UPDATE numbers SET warning = ?, cleared_at = ?, warning_note = ? WHERE e164 = ?').run(warning, warning ? null : Date.now(), warning ? `${staff.username}: ${String(ctx.body.note ?? '').slice(0, 300)}` : null, r.e164);
      console.log(`[staff] ${staff.username} ${warning ? `flagged ${r.e164} as ${warning}` : `removed the warning from ${r.e164}`}`);
      return { e164: r.e164, warning };
    }],
    // A business whose name was checked: everyone sees this name with a check mark.
    ['POST', /^\/api\/admin\/verify$/, (ctx) => {
      const admin = h.requireAdmin(ctx);
      const r = numbering.resolveDial(String(ctx.body.number ?? ''), admin.country);
      const owner = r.kind === 'internal' ? h.ownerOf(r.e164) : undefined;
      if (r.kind !== 'internal' || !owner?.user_id) throw new HttpError(400, 'Not a LocalPhone user number');
      const name = cleanName(ctx.body.name) || null;
      if (name && db.prepare('SELECT 1 FROM users WHERE lower(verified_name) = lower(?) AND id <> ?').get(name, owner.user_id)) throw new HttpError(409, 'Another account already has this verified name');
      db.prepare('UPDATE users SET verified_name = ? WHERE id = ?').run(name, owner.user_id);
      return { e164: r.e164, business: name };
    }],

    // ----- opt-in directory -----
    ['GET', /^\/api\/directory$/, (ctx) => {
      h.requireUser(ctx);
      const q = String(ctx.url.searchParams.get('q') ?? '').trim().toLowerCase();
      if (q.length < 2) throw new HttpError(400, 'Search needs at least 2 characters');
      const rows = db.prepare(`SELECT u.id, COALESCE(u.verified_name, u.display_name) display_name, s.json FROM users u JOIN user_settings s ON s.user_id = u.id
                               WHERE lower(COALESCE(u.verified_name, u.display_name)) LIKE ? LIMIT 100`).all(`%${q.replace(/[%_]/g, '')}%`) as any[];
      return {
        results: rows.filter((r) => JSON.parse(r.json).listed).slice(0, 25).map((r) => {
          const n = h.userNumbers(r.id)[0];
          return n ? { name: r.display_name, e164: n.e164, display: n.display, flag: flagOf(n.e164), ...trustOf(n.e164) } : null;
        }).filter(Boolean),
      };
    }],

    // ----- support tickets (staff on Discord/Matrix/...) -----
    ['POST', /^\/api\/bridge\/tickets$/, (ctx) => {
      h.requireService(ctx);
      const action = String(ctx.body.action ?? 'list');
      if (action === 'list') {
        return { tickets: (db.prepare("SELECT * FROM tickets WHERE status = 'open' ORDER BY updated_at DESC LIMIT 25").all() as any[])
          .map((t) => ({ ...t, display: numbering.display(t.user_e164), name: h.ownerOf(t.user_e164)?.display_name ?? null })) };
      }
      const id = Number(ctx.body.id);
      const t = db.prepare('SELECT * FROM tickets WHERE id = ?').get(id) as any;
      if (!t) throw new HttpError(404, `Ticket #${id} not found`);
      const staff = String(ctx.body.staffName ?? 'Staff').slice(0, 32);
      if (action === 'close') {
        db.prepare("UPDATE tickets SET status = 'closed', closed_at = ?, updated_at = ? WHERE id = ?").run(Date.now(), Date.now(), id);
        try {
          const loc = numbering.locate(t.user_e164);
          if (loc) h.sendMessage(null, `+${loc.plan.countryCode}${loc.plan.supportNsn}`, t.user_e164, `✅ Your support ticket #${id} was closed by ${staff}. Text 0 if you need more help.`, loc.plan.country, staff);
        } catch { /* user may be gone */ }
        return { closed: id };
      }
      if (action === 'assign') {
        db.prepare('UPDATE tickets SET assigned_to = ?, updated_at = ? WHERE id = ?').run(staff, Date.now(), id);
        return { assigned: id, to: staff };
      }
      throw new HttpError(400, 'action must be list, close or assign');
    }],

    // ----- Discord server lines: a number that rings a "lobby" voice channel -----
    ['POST', /^\/api\/bridge\/server-line$/, (ctx) => {
      h.requireService(ctx);
      const u = h.requireLinked(h.platformArgs(ctx.body));
      const guildId = String(ctx.body.guildId ?? '');
      const channelId = String(ctx.body.channelId ?? '');
      if (!/^\d{5,25}$/.test(guildId) || !/^\d{5,25}$/.test(channelId)) throw new HttpError(400, 'guildId + channelId required');
      const label = `server:${guildId}:${channelId}`;
      const existing = db.prepare("SELECT e164 FROM numbers WHERE kind = 'server' AND label LIKE ?").get(`server:${guildId}:%`) as { e164: string } | undefined;
      if (existing) {
        db.prepare('UPDATE numbers SET label = ? WHERE e164 = ?').run(label, existing.e164);
        return { e164: existing.e164, display: numbering.display(existing.e164), updated: true };
      }
      const e164 = h.assignRandom(u.id, String(ctx.body.country ?? u.country).toUpperCase());
      db.prepare("UPDATE numbers SET kind = 'server', label = ? WHERE e164 = ?").run(label, e164);
      return { e164, display: numbering.display(e164), created: true };
    }],

    // ----- admin: give everyone a number in another country (old numbers stay) -----
    ['POST', /^\/api\/admin\/migrate-country$/, (ctx) => {
      h.requireAdmin(ctx);
      const country = String(ctx.body.country ?? '').toUpperCase();
      if (!numbering.plans.has(country)) throw new HttpError(400, 'Country not enabled');
      const plan = numbering.plan(country);
      const users = db.prepare('SELECT id FROM users').all() as { id: number }[];
      let added = 0;
      for (const { id } of users) {
        const has = h.userNumbers(id).some((n) => n.e164.startsWith(`+${plan.countryCode}`) && numbering.locate(n.e164)?.plan.country === country);
        if (has) continue;
        try { h.assignRandom(id, country); added++; } catch { break; }
      }
      return { added };
    }],
    ['POST', /^\/api\/admin\/expand$/, (ctx) => {
      h.requireAdmin(ctx);
      return { added: maybeExpand() };
    }],
  ];

  return { routes, filterEvent, afterDirectMessage, openTicket, maybeExpand, activate, processScheduled, settingsFor };
}

export type Features = ReturnType<typeof createFeatures>;
export type { UserSettings };
