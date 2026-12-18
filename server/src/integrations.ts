// Integrations: long-lived API tokens (Home Assistant, scripts), OAuth implicit grant (Alexa account linking),
// a summary endpoint for dashboards, user webhooks, and click-to-call through FreeSWITCH.
import { createHash, randomBytes } from 'node:crypto';
import { lookup } from 'node:dns/promises';
import { BlockList, isIP } from 'node:net';
import type { Db } from './db.ts';
import type { Config } from './config.ts';
import type { Numbering } from './numbering/numbers.ts';
import { HttpError } from './errors.ts';
import { verifyPassword } from './auth.ts';

type Ctx = { url: URL; params: string[]; body: any; userId: number | null; service: boolean };
type Route = [string, RegExp, (ctx: Ctx) => unknown];
interface UserRow { id: number; username: string; display_name: string; pass_hash: string; country: string }

export interface IntegrationHelpers {
  db: Db;
  config: Config;
  numbering: Numbering;
  requireUser(ctx: Ctx): UserRow;
  userNumbers(id: number): { e164: string }[];
  ownerOf(e164: string): { user_id: number | null } | undefined;
  settingsFor(userId: number): { webhookUrl?: string | null };
  onEvent(fn: (ev: any) => void): void;
  esl(): { api(cmd: string): Promise<string> } | null;
}

const hash = (t: string) => createHash('sha256').update(t).digest('hex');
const escHtml = (s: string) => s.replace(/[&<>"']/g, (c) => `&#${c.charCodeAt(0)};`);

const PRIVATE = new BlockList();
for (const [net, bits] of [['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16], ['172.16.0.0', 12], ['192.168.0.0', 16], ['224.0.0.0', 3]] as const) PRIVATE.addSubnet(net, bits, 'ipv4');
for (const [net, bits] of [['::', 127], ['fc00::', 7], ['fe80::', 10], ['ff00::', 8]] as const) PRIVATE.addSubnet(net, bits, 'ipv6');

/** True if the host only resolves to public addresses (stops users aiming webhooks at our own internal services). */
export async function isPublicHost(hostname: string): Promise<boolean> {
  const host = hostname.replace(/^\[|\]$/g, '');
  const addrs = isIP(host) ? [{ address: host, family: isIP(host) }] : await lookup(host, { all: true }).catch(() => []);
  return addrs.length > 0 && addrs.every((a) => {
    const mapped = /^::ffff:/i.test(a.address);
    return !mapped && !PRIVATE.check(a.address, a.family === 6 ? 'ipv6' : 'ipv4');
  });
}

export function createIntegrations(h: IntegrationHelpers) {
  const { db, numbering } = h;

  /** Bearer "lpat_..." -> user id (long-lived token). */
  const userFromApiToken = (token: string): number | null => {
    if (!token.startsWith('lpat_')) return null;
    const row = db.prepare('SELECT id, user_id FROM api_tokens WHERE hash = ?').get(hash(token)) as { id: number; user_id: number } | undefined;
    if (!row) return null;
    db.prepare('UPDATE api_tokens SET last_used_at = ? WHERE id = ?').run(Date.now(), row.id);
    return row.user_id;
  };

  const createToken = (userId: number, name: string) => {
    const token = `lpat_${randomBytes(24).toString('base64url')}`;
    const id = Number(db.prepare('INSERT INTO api_tokens (user_id, name, hash, created_at) VALUES (?, ?, ?, ?)').run(userId, name.slice(0, 64), hash(token), Date.now()).lastInsertRowid);
    return { id, token };
  };

  // ----- user webhooks (Home Assistant webhook triggers, Node-RED, ...) -----
  h.onEvent((ev) => {
    if (!ev.recipientUserId || ev.type === 'typing' || ev.type === 'sync') return;
    const url = h.settingsFor(ev.recipientUserId).webhookUrl;
    if (!url) return;
    void (async () => {
      if (!h.config.webhookAllowPrivate && !(await isPublicHost(new URL(url).hostname))) return;
      await fetch(url, {
        method: 'POST', headers: { 'content-type': 'application/json' }, redirect: 'error',
        body: JSON.stringify({ type: ev.type, data: ev.data, at: Date.now() }), signal: AbortSignal.timeout(5000),
      });
    })().catch(() => {});
  });

  const loginPage = (q: URLSearchParams, error = '') => `<!DOCTYPE html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1">
<title>LocalPhone sign in</title><style>body{font-family:system-ui,sans-serif;background:#0f172a;color:#e2e8f0;display:grid;place-items:center;min-height:100vh;margin:0}
form{background:#1e293b;padding:2rem;border-radius:12px;width:min(320px,90vw)}input{width:100%;padding:.6rem;margin:.4rem 0 1rem;border-radius:6px;border:1px solid #334155;background:#0f172a;color:inherit;box-sizing:border-box}
button{width:100%;padding:.7rem;border:0;border-radius:6px;background:#14b8a6;color:#04211e;font-weight:600}.e{color:#f87171}small{color:#94a3b8}</style></head><body>
<form method="post" action="/oauth/authorize"><h2><img src="/logo.png" alt="" width="32" height="32" style="vertical-align:middle" referrerpolicy="no-referrer"> LocalPhone</h2><p>Allow <b>${escHtml(q.get('client_id') ?? 'this app')}</b> to read your texts and voicemail and send texts for you.</p>
${error ? `<p class="e">${escHtml(error)}</p>` : ''}
<label>Username<input name="username" autocomplete="username" required></label><label>Password<input name="password" type="password" autocomplete="current-password" required></label>
${['client_id', 'redirect_uri', 'state', 'response_type'].map((k) => `<input type="hidden" name="${k}" value="${escHtml(q.get(k) ?? '')}">`).join('')}
<button>Allow</button><p><small>LocalPhone is not a real phone service and cannot call emergency services.</small></p></form></body></html>`;

  const allowedRedirect = (uri: string) => (h.config.oauthRedirects ?? []).some((prefix) => prefix && uri.startsWith(prefix));

  /** Special (non-JSON) routes: returns true if handled. */
  const handleRaw = async (method: string, url: URL, body: any, res: { writeHead(s: number, h?: any): void; end(b?: string): void }) => {
    if (url.pathname !== '/oauth/authorize') return false;
    const q = method === 'GET' ? url.searchParams : body instanceof URLSearchParams ? body : new URLSearchParams(body ?? {});
    const redirect = q.get('redirect_uri') ?? '';
    if (q.get('response_type') !== 'token' || !allowedRedirect(redirect)) {
      res.writeHead(400, { 'content-type': 'text/plain' });
      res.end('Invalid OAuth request (response_type must be token and redirect_uri must be allowed in LOCALPHONE_OAUTH_REDIRECTS).');
      return true;
    }
    const html = (s: number, page: string) => { res.writeHead(s, { 'content-type': 'text/html; charset=utf-8', 'x-frame-options': 'DENY', 'content-security-policy': "default-src 'none'; img-src 'self'; style-src 'unsafe-inline'; form-action 'self'" }); res.end(page); };
    if (method === 'GET') { html(200, loginPage(q)); return true; }
    const u = db.prepare('SELECT * FROM users WHERE username = ?').get(q.get('username') ?? '') as UserRow | undefined;
    if (!u || !verifyPassword(q.get('password') ?? '', u.pass_hash)) { html(401, loginPage(q, 'Wrong username or password')); return true; }
    const { token } = createToken(u.id, `OAuth: ${q.get('client_id') ?? 'app'}`);
    const frag = new URLSearchParams({ state: q.get('state') ?? '', access_token: token, token_type: 'Bearer' });
    res.writeHead(302, { location: `${redirect}#${frag}` });
    res.end();
    return true;
  };

  const routes: Route[] = [
    ['GET', /^\/api\/tokens$/, (ctx) => ({
      tokens: db.prepare('SELECT id, name, created_at, last_used_at FROM api_tokens WHERE user_id = ? ORDER BY created_at DESC').all(h.requireUser(ctx).id),
    })],
    ['POST', /^\/api\/tokens$/, (ctx) => {
      const u = h.requireUser(ctx);
      const n = (db.prepare('SELECT COUNT(*) n FROM api_tokens WHERE user_id = ?').get(u.id) as { n: number }).n;
      if (n >= 20) throw new HttpError(409, 'Max 20 API tokens');
      const t = createToken(u.id, String(ctx.body.name ?? 'API token'));
      return { ...t, note: 'Copy this token now - it is shown only once. Use it as: Authorization: Bearer <token>' };
    }],
    ['POST', /^\/api\/tokens\/(\d+)\/revoke$/, (ctx) => ({
      revoked: db.prepare('DELETE FROM api_tokens WHERE id = ? AND user_id = ?').run(Number(ctx.params[0]), h.requireUser(ctx).id).changes === 1,
    })],

    // Dashboard counts (Home Assistant sensors, Alexa).
    ['GET', /^\/api\/summary$/, (ctx) => {
      const u = h.requireUser(ctx);
      const mine = h.userNumbers(u.id).map((n) => n.e164);
      if (!mine.length) return { unreadTexts: 0, missedCalls24h: 0, newVoicemails: 0, lastText: null };
      const ph = mine.map(() => '?').join(',');
      const unread = (db.prepare(`SELECT COUNT(*) n FROM messages WHERE to_e164 IN (${ph}) AND read_at IS NULL AND deleted_at IS NULL`).get(...mine) as { n: number }).n;
      const missed = (db.prepare(`SELECT COUNT(*) n FROM call_logs WHERE to_e164 IN (${ph}) AND result IN ('dialed','dnd','missed','voicemail','busy') AND answered_at IS NULL AND started_at > ?`).get(...mine, Date.now() - 86400_000) as { n: number }).n;
      const vms = (db.prepare(`SELECT COUNT(*) n FROM voicemails WHERE to_e164 IN (${ph}) AND heard_at IS NULL`).get(...mine) as { n: number }).n;
      const last = db.prepare(`SELECT m.from_e164, m.body, m.created_at, u.display_name FROM messages m LEFT JOIN numbers n ON n.e164 = m.from_e164
        LEFT JOIN users u ON u.id = n.user_id WHERE m.to_e164 IN (${ph}) AND m.deleted_at IS NULL ORDER BY m.created_at DESC LIMIT 1`).get(...mine) as any;
      return {
        unreadTexts: unread, missedCalls24h: missed, newVoicemails: vms,
        lastText: last ? { from: last.from_e164, fromDisplay: numbering.display(last.from_e164), fromName: last.display_name, body: last.body, at: last.created_at } : null,
      };
    }],

    // Click-to-call / call back: ring my devices first, then connect to the other number (through the normal dialplan rules).
    ['POST', /^\/api\/calls\/click-to-call$/, async (ctx) => {
      const u = h.requireUser(ctx);
      const esl = h.esl();
      if (!esl) throw new HttpError(409, 'The calling server is not connected');
      const r = numbering.resolveDial(String(ctx.body.to ?? ''), u.country);
      if (r.kind === 'emergency') throw new HttpError(403, r.message, { kind: 'emergency' });
      if (r.kind === 'invalid') throw new HttpError(400, 'Not a LocalPhone number');
      const me = h.userNumbers(u.id)[0];
      if (!me) throw new HttpError(400, 'You have no number');
      const myDigits = me.e164.slice(1);
      const target = r.kind === 'voicemail' ? '*86' : r.kind === 'conference' ? r.e164 : r.e164.slice(1);
      // No spaces in here: FreeSWITCH would read the rest as the next part of the command.
      const vars = `{origination_caller_id_number=${target},origination_caller_id_name=LocalPhone,lp_from=${me.e164},ignore_early_media=true}`;
      const reply = await esl.api(`originate ${vars}user/${myDigits}@${h.config.sipDomain} ${target} XML localphone`);
      // 409, not 502: Cloudflare and other proxies replace 502 answers with their own page, which hides the reason
      if (!reply.startsWith('+OK')) console.warn('Click-to-call failed:', reply.trim().slice(0, 100));
      if (!reply.startsWith('+OK')) throw new HttpError(409, /USER_NOT_REGISTERED/.test(reply) ? 'None of your phones is connected for calls. Open the LocalPhone app and wait for the green phone icon.'
        : /DESTINATION_OUT_OF_ORDER|RECOVERY_ON_TIMER_EXPIRE|NORMAL_TEMPORARY_FAILURE/.test(reply) ? 'Your phone lost its connection for calls. Close LocalPhone completely, open it again and wait for the green phone icon.'
        : /NO_ANSWER|CALL_REJECTED|ORIGINATOR_CANCEL/.test(reply) ? 'Your phone was not answered' : `Call failed: ${reply.trim().slice(0, 100)}`);
      return { ok: true, message: `Your phone will ring, then it connects to ${'display' in r ? r.display : target}.` };
    }],
  ];

  return { routes, userFromApiToken, handleRaw };
}
