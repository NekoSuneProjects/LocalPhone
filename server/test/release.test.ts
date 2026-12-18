// Account lifecycle, recycled numbers, proxy-aware rate limits, call outcomes, greetings, carousels, extensions.
import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { generateKeyPairSync, sign } from 'node:crypto';
import { createServer } from 'node:http';
import { Credits } from '../src/credits.ts';
import { Releases } from '../src/releases.ts';
import { createApp } from '../src/app.ts';
import type { Config } from '../src/config.ts';
import { openDb } from '../src/db.ts';
import { isPublicHost } from '../src/integrations.ts';

const dir = mkdtempSync(join(tmpdir(), 'lprel-'));
const db = openDb(':memory:');
const config = { port: 0, dbPath: ':memory:', secret: 's', countries: ['US', 'GB'], defaultCountry: 'US', usAreaCodes: ['202'], maxNumbersPerUser: 3, serviceKey: 'svc',
  sipDomain: 'lp.test', sipWssUrl: 'w', eslHost: '', eslPort: 0, eslPassword: '', adminUsers: ['boss'], botSip: '', botIps: [], whisperCmd: '', mediaDir: dir,
  authPerMinute: 6, usAreaCodePool: [], fcmServiceAccount: '', fcmBase: '', oauthRedirects: [], turnUrls: [], turnSecret: '',
  trustedProxies: ['127.0.0.1'], greetingDir: join(dir, 'greet'), mohDir: join(dir, 'moh') } as Config;
const app = createApp(config, db);
let base = '';
before(() => new Promise<void>((r) => app.server.listen(0, '127.0.0.1', () => { base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`; r(); })));
after(() => { app.server.closeAllConnections(); app.server.close(); });

let ip = 0;
const call = async (method: string, path: string, body?: unknown, token?: string, from = `10.1.0.${++ip}`) => {
  const r = await fetch(base + path, {
    method, headers: { 'content-type': 'application/json', 'x-forwarded-for': from, ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: r.status, data: (await r.json()) as any };
};
const reg = async (username: string) => {
  const r = await call('POST', '/api/register', { username, password: 'password123' });
  assert.equal(r.status, 200, JSON.stringify(r.data));
  return { token: r.data.token as string, num: r.data.user.numbers[0].e164 as string };
};
const fs = async (fields: Record<string, string>) => (await fetch(base + '/api/fs/xml', {
  method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-service-key': 'svc' }, body: new URLSearchParams(fields).toString(),
})).text();
const wav = () => {
  const b = Buffer.alloc(44 + 320);
  b.write('RIFF', 0); b.writeUInt32LE(b.length - 8, 4); b.write('WAVEfmt ', 8); b.writeUInt32LE(16, 16); b.writeUInt16LE(1, 20); b.writeUInt16LE(1, 22);
  b.writeUInt32LE(8000, 24); b.writeUInt32LE(16000, 28); b.writeUInt16LE(2, 32); b.writeUInt16LE(16, 34); b.write('data', 36); b.writeUInt32LE(320, 40);
  return b;
};
const upload = (path: string, token: string, body: Buffer) =>
  fetch(base + path, { method: 'POST', headers: { authorization: `Bearer ${token}`, 'content-type': 'audio/wav' }, body });

test('login limit is per client behind the proxy, and the client cannot fake its address', async () => {
  const tryLogin = (xff: string) => call('POST', '/api/login', { username: 'nobody', password: 'x' }, undefined, xff);
  for (let i = 0; i < 6; i++) assert.equal((await tryLogin('9.9.9.9')).status, 401);
  assert.equal((await tryLogin('9.9.9.9')).status, 429);
  assert.equal((await tryLogin('1.2.3.4, 9.9.9.9')).status, 429); // forged first entry ignored
  assert.equal((await tryLogin('8.8.8.8')).status, 401);
});

test('a recycled number never exposes the previous owner', async () => {
  const a = await reg('olduser');
  const b = await reg('friend1');
  await call('POST', '/api/messages', { to: a.num, body: 'private secret' }, b.token);
  const old = await call('POST', '/api/sip/credentials', {}, a.token);
  app.handleFsEvent({ 'Event-Subclass': 'vm::maintenance', 'VM-Action': 'leave-message', 'VM-User': a.num.slice(1), 'VM-Caller-ID-Number': b.num.slice(1), 'VM-Message-Len': '3' });

  assert.equal((await call('POST', '/api/account/delete', { password: 'wrong' }, a.token)).status, 403);
  assert.equal((await call('POST', '/api/account/delete', { password: 'password123' }, a.token)).status, 200);
  assert.equal((await call('GET', '/api/me', undefined, a.token)).status, 401);
  assert.ok((await fs({ section: 'directory', user: a.num.slice(1) })).includes('not found'));
  assert.equal((db.prepare('SELECT COUNT(*) n FROM voicemails').get() as any).n, 0);

  // 31 days later someone else claims it
  db.prepare('UPDATE numbers SET released_at = ? WHERE e164 = ?').run(Date.now() - 31 * 86400_000, a.num);
  const c = await reg('newuser');
  if (c.num !== a.num) assert.equal((await call('POST', '/api/numbers/claim', { e164: a.num }, c.token)).status, 200);
  assert.equal((await call('GET', '/api/messages', undefined, c.token)).data.messages.length, 0);
  const fresh = await call('POST', '/api/sip/credentials', { e164: a.num }, c.token);
  assert.notEqual(fresh.data.password, old.data.password);
});

test('giving up an extra number cuts off its SIP login, and nobody gets it again', async () => {
  const a = await reg('rel1');
  const b = await reg('rel2');
  const extra = (await call('POST', '/api/numbers/generate', {}, a.token)).data.e164;
  await call('POST', '/api/sip/credentials', { e164: extra }, a.token);
  await call('POST', '/api/messages', { to: extra, body: 'old text' }, b.token);
  assert.equal((await call('POST', '/api/numbers/release', { e164: extra }, a.token)).status, 200);
  assert.equal((db.prepare('SELECT COUNT(*) n FROM sip_accounts WHERE e164 = ?').get(extra) as any).n, 0);
  db.prepare('UPDATE numbers SET released_at = 1 WHERE e164 = ?').run(extra);
  assert.equal((await call('POST', '/api/numbers/claim', { e164: extra }, b.token)).status, 409);
});

test('changing the password logs out old tokens; SIP login is shared by devices until reset', async () => {
  const a = await reg('pwuser');
  const s1 = await call('POST', '/api/sip/credentials', {}, a.token);
  const s2 = await call('POST', '/api/sip/credentials', {}, a.token);
  assert.equal(s1.data.password, s2.data.password);
  assert.equal(s1.data.voicemailPin, s2.data.voicemailPin);
  const s3 = await call('POST', '/api/sip/credentials', { reset: true }, a.token);
  assert.notEqual(s3.data.password, s1.data.password);
  await new Promise((r) => setTimeout(r, 5));
  const p = await call('POST', '/api/account/password', { password: 'password123', newPassword: 'newpassword1' }, a.token);
  assert.equal(p.status, 200);
  assert.equal((await call('GET', '/api/me', undefined, a.token)).status, 401);
  assert.equal((await call('GET', '/api/me', undefined, p.data.token)).status, 200);
  assert.equal((await call('POST', '/api/login', { username: 'pwuser', password: 'newpassword1' })).status, 200);
});

test('call history records answered / missed / voicemail and duration', async () => {
  const a = await reg('cl_a');
  const b = await reg('cl_b');
  const dial = async () => /lp_log_id=(\d+)/.exec(await fs({ section: 'dialplan', 'Caller-Destination-Number': b.num.slice(1), variable_sip_auth_username: a.num.slice(1) }))![1]!;
  const hang = (id: string, extra: Record<string, string> = {}) =>
    app.handleFsEvent({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE', variable_lp_log_id: id, variable_lp_to: b.num, variable_lp_from: a.num, ...extra });
  hang(await dial(), { variable_last_bridge_to: 'x', variable_billsec: '42' });
  hang(await dial());
  const v = await dial();
  app.handleFsEvent({ 'Event-Subclass': 'vm::maintenance', 'VM-Action': 'leave-message', 'VM-User': b.num.slice(1), 'VM-Caller-ID-Number': a.num.slice(1), 'VM-Message-Len': '3' });
  hang(v);
  const calls = (await call('GET', '/api/calls', undefined, b.token)).data.calls.sort((x: any, y: any) => x.id - y.id);
  assert.deepEqual(calls.map((c: any) => c.result), ['answered', 'missed', 'voicemail']);
  assert.equal(calls[0].durationS, 42);
  assert.equal((await call('GET', '/api/summary', undefined, b.token)).data.missedCalls24h, 2);
});

test('a phone woken by push pulls the ringing call to itself', async () => {
  const a = await reg('wake_a');
  const b = await reg('wake_b');
  const sent: string[] = [];
  app.setEsl({ stop() {}, api: async (c) => { sent.push(c); return '+OK'; } });
  const uuid = '11111111-2222-3333-4444-555555555555';
  const dial = (extra = {}) => fs({ section: 'dialplan', 'Unique-ID': uuid, 'Caller-Destination-Number': b.num.slice(1), variable_sip_auth_username: a.num.slice(1), ...extra });
  const log = /lp_log_id=(\d+)/.exec(await dial())![1]!;
  assert.equal((await call('POST', '/api/calls/pickup', {}, a.token)).status, 410); // only the person being called
  assert.equal((await call('POST', '/api/calls/pickup', {}, b.token)).status, 200);
  assert.deepEqual(sent, [`uuid_transfer ${uuid} ${b.num.slice(1)} XML localphone`]);
  assert.ok((await dial({ variable_lp_log_id: log })).includes(`lp_log_id=${log}"`)); // same history entry
  assert.equal((await call('POST', '/api/calls/pickup', {}, b.token)).status, 410);
});

test('voicemail greeting and hold music uploads', async () => {
  const a = await reg('greet');
  const boss = await reg('boss');
  assert.equal((await upload('/api/voicemail/greeting', a.token, Buffer.from('not a wav'))).status, 415);
  assert.equal((await upload('/api/voicemail/greeting', a.token, wav())).status, 200);
  const x = await fs({ section: 'dialplan', 'Caller-Destination-Number': a.num.slice(1) });
  assert.ok(x.includes('skip_greeting=true') && x.includes(`${a.num.slice(1)}.wav`), x);
  await call('POST', '/api/voicemail/greeting/delete', {}, a.token);
  assert.ok(!(await fs({ section: 'dialplan', 'Caller-Destination-Number': a.num.slice(1) })).includes('skip_greeting'));

  assert.equal((await upload('/api/admin/hold-music', a.token, wav())).status, 403);
  assert.equal((await upload('/api/admin/hold-music?name=../../evil.wav', boss.token, wav())).status, 200);
  const t = (await call('GET', '/api/admin/hold-music', undefined, boss.token)).data.tracks;
  assert.equal(t.length, 1);
  assert.match(t[0], /^custom-[\w-]+\.wav$/);
  assert.equal((await call('POST', '/api/admin/hold-music/delete', { name: t[0] }, boss.token)).status, 200);
});

test('carousels, deleted rich content, staff extensions, private webhooks', async () => {
  const a = await reg('car_a');
  const b = await reg('car_b');
  const boss = (await call('POST', '/api/login', { username: 'boss', password: 'password123' })).data.token;
  const card = (title: string) => ({ title, actions: [{ type: 'reply', label: 'Pick', value: title }] });
  const sendRich = (rich: unknown) => call('POST', '/api/messages', { to: b.num, body: '', rich }, a.token);
  assert.equal((await sendRich({ carousel: [card('one')] })).status, 400);
  assert.equal((await sendRich({ carousel: [card('one'), { title: 'x', actions: [{ type: 'call', label: 'x', value: '999' }] }] })).status, 403);
  assert.equal((await sendRich({ card: { title: 'x', mediaId: 'nope' } })).status, 400);
  const m = await sendRich({ carousel: [card('one'), card('two')] });
  assert.equal(m.data.rich.carousel.length, 2);
  await call('POST', `/api/messages/${m.data.id}/delete`, {}, a.token);
  assert.equal((await call('GET', `/api/messages?with=${encodeURIComponent(a.num)}`, undefined, b.token)).data.messages[0].rich, null);

  const ext = (username: string, extension: string, token = boss) => call('POST', '/api/admin/extension', { username, extension }, token);
  assert.equal((await ext('car_a', '42', a.token)).status, 403);
  for (const bad of ['911', '12', '999']) assert.equal((await ext('car_a', bad)).status, 400);
  assert.equal((await ext('car_a', '42')).status, 200);
  assert.equal((await ext('car_b', '42')).status, 409);
  assert.ok((await fs({ section: 'dialplan', 'Caller-Destination-Number': 'lp-support-42' })).includes(`transfer" data="${a.num.slice(1)} XML`));
  assert.ok((await fs({ section: 'dialplan', 'Caller-Destination-Number': 'lp-support-43' })).includes('lp-support-noext'));
  assert.ok((await call('GET', '/api/admin/users?q=car', undefined, boss)).data.users.length >= 2);

  for (const h of ['127.0.0.1', '10.0.0.1', '192.168.1.5', '169.254.169.254', '[::1]', '[::ffff:127.0.0.1]', 'localhost']) assert.equal(await isPublicHost(h), false, h);
  assert.equal(await isPublicHost('93.184.216.34'), true);
});

test('video calls: the "video call" mark reaches the callee, and camera/screen on-off reaches their app', async () => {
  const a = await reg('vid_a');
  const b = await reg('vid_b');
  const dial = (extra: Record<string, string>) => fs({ section: 'dialplan', 'Caller-Destination-Number': b.num.slice(1), variable_sip_auth_username: a.num.slice(1), ...extra });
  assert.ok((await dial({ 'variable_sip_h_X-LP-Video': '1' })).includes('nolocal:sip_h_X-LP-Video=1'));
  assert.ok(!(await dial({})).includes('X-LP-Video'));
  assert.ok(!(await dial({ 'variable_sip_h_X-LP-Video': '1,evil=2' })).includes('evil'));

  const ctrl = new AbortController();
  const r = await fetch(`${base}/api/events?token=${encodeURIComponent(b.token)}`, { signal: ctrl.signal });
  const reader = r.body!.getReader();
  assert.equal((await call('POST', '/api/calls/media', { to: b.num, video: 'screen' }, a.token)).status, 200);
  let buf = '';
  while (!buf.includes('call.media')) buf += new TextDecoder().decode((await reader.read()).value);
  ctrl.abort();
  assert.deepEqual(JSON.parse(/event: call\.media\ndata: (.*)/.exec(buf)![1]!).data, { from: a.num, to: b.num, video: 'screen' });
  assert.equal((await call('POST', '/api/calls/media', { to: b.num, video: 'x' }, a.token)).status, 400);
  assert.equal((await call('POST', '/api/calls/media', { to: b.num, video: 'off', from: b.num }, a.token)).status, 400); // not my number
});

test('self-hosted: phones that stay connected are rung without Firebase, and STUN is our own server', async () => {
  const a = await reg('wakea'), b = await reg('wakeb');
  const plan = () => fs({ section: 'dialplan', 'Caller-Destination-Number': b.num.slice(1), variable_sip_auth_username: a.num.slice(1) });
  assert.doesNotMatch(await plan(), /ring_ready/);
  const ctrl = new AbortController();
  await fetch(`${base}/api/events?wake=1&token=${b.token}`, { signal: ctrl.signal });
  assert.match(await plan(), /ring_ready/);
  ctrl.abort();
  let xml = await plan();
  for (let i = 0; i < 100 && /ring_ready/.test(xml); i++) { await new Promise((r) => setTimeout(r, 10)); xml = await plan(); }
  assert.doesNotMatch(xml, /ring_ready/);

  const ice = async () => (await call('POST', '/api/sip/credentials', {}, a.token)).data.iceServers as { urls: string; username?: string }[];
  assert.deepEqual(await ice(), []);
  config.turnUrls = ['turn:phone.test:3478', 'turn:phone.test:3478?transport=tcp'];
  config.turnSecret = 's';
  assert.deepEqual((await ice()).map((s) => [s.urls, !!s.username]),
    [['stun:phone.test:3478', false], ['turn:phone.test:3478', true], ['turn:phone.test:3478?transport=tcp', true]]);
});

test('old 01632 numbers are replaced and nothing gets lost', async () => {
  const file = join(dir, 'old.db');
  const d = openDb(file), now = Date.now(), OLD = '+441632960449', US = '+12025550142';
  d.prepare("INSERT INTO users (id, username, display_name, pass_hash, country, created_at) VALUES (1, 'uk', 'Uk', 'x', 'GB', 1), (2, 'us', 'Us', 'x', 'US', 1)").run();
  d.prepare("INSERT INTO numbers (e164, user_id, kind, is_primary, created_at) VALUES (?, 1, 'user', 1, 1), (?, 2, 'user', 1, 1), ('+441632960500', NULL, 'user', 0, 1)").run(OLD, US);
  d.prepare("INSERT INTO sip_accounts (e164, a1_hash, vm_pin, updated_at) VALUES (?, 'h', '4321', 1)").run(OLD);
  d.prepare("INSERT INTO messages (from_e164, to_e164, body, created_at) VALUES (?, ?, 'hi', 1), (?, ?, 'what', 2)").run(OLD, US, US, OLD);
  d.prepare("INSERT INTO contacts (user_id, e164, name, created_at) VALUES (2, ?, 'My UK friend', 1)").run(OLD);
  d.prepare("INSERT INTO voicemails (from_e164, to_e164, file, created_at) VALUES (?, ?, '', 1)").run(US, OLD);
  d.prepare("INSERT INTO call_logs (from_e164, to_e164, started_at, result) VALUES (?, ?, ?, 'missed')").run(US, OLD, now);
  const cfg = { ...config, dbPath: file };
  const one = createApp(cfg, d); one.server.emit('close');
  const num = (d.prepare('SELECT e164 FROM numbers WHERE user_id = 1').get() as any).e164 as string;
  assert.match(num, /^\+447700900\d{3}$/);
  const count = (sql: string) => (d.prepare(sql).get(num) as any).n;
  assert.equal(count('SELECT COUNT(*) n FROM messages WHERE from_e164 = ?'), 1);
  assert.equal(count('SELECT COUNT(*) n FROM messages WHERE to_e164 = ?'), 2); // the old text + "your number has changed"
  assert.equal(count("SELECT COUNT(*) n FROM contacts WHERE e164 = ? AND name = 'My UK friend'"), 1);
  assert.equal(count('SELECT COUNT(*) n FROM voicemails WHERE to_e164 = ?'), 1);
  assert.equal(count('SELECT COUNT(*) n FROM call_logs WHERE to_e164 = ?'), 1);
  assert.equal((d.prepare('SELECT vm_pin FROM sip_accounts WHERE e164 = ?').get(num) as any).vm_pin, '4321');
  assert.equal((d.prepare("SELECT COUNT(*) n FROM numbers WHERE e164 LIKE '+441632%'").get() as any).n, 0);
  assert.equal(readdirSync(dir).filter((f) => f.startsWith('old.db.before-new-numbers-')).length, 1); // a copy was kept
  createApp(cfg, d).server.emit('close'); // the next start changes nothing
  assert.equal((d.prepare('SELECT e164 FROM numbers WHERE user_id = 1').get() as any).e164, num);
  d.close();
});

test('a new UK account gets a mobile number', async () => {
  const r = await call('POST', '/api/register', { username: 'ukuser', password: 'password123', country: 'GB' });
  assert.match(r.data.user.numbers[0].local, /^07700 900\d{3}$/);
});

test('live updates: every open device hears about texts, calls and contacts', async () => {
  const a = await reg('livea'), b = await reg('liveb');
  const open = async (token: string) => {
    const ctrl = new AbortController();
    const r = await fetch(`${base}/api/events?token=${encodeURIComponent(token)}`, { signal: ctrl.signal });
    const reader = r.body!.getReader();
    let buf = '';
    return { r, close: () => ctrl.abort(), wait: async (s: string) => {
      while (!buf.includes(s)) buf += new TextDecoder().decode((await reader.read()).value);
      buf = buf.slice(buf.indexOf(s) + s.length);
    } };
  };
  const ea = await open(a.token), eb = await open(b.token);
  assert.equal(ea.r.headers.get('x-accel-buffering'), 'no'); // Nginx Proxy Manager must not hold events back
  await ea.wait('event: ready');
  const what = (w: string) => `"data":{"what":"${w}"}`;

  const m = (await call('POST', '/api/messages', { to: b.num, body: 'hi' }, a.token)).data;
  await ea.wait(what('messages')); // sender's other devices
  await eb.wait('event: message.new');
  await call('POST', `/api/messages/${m.id}/read`, {}, b.token);
  await eb.wait(what('messages'));
  await ea.wait('"status":"read"');

  assert.equal((await call('POST', '/api/contacts', { number: b.num, name: 'Bee' }, a.token)).status, 200);
  await ea.wait(what('contacts'));
  assert.equal((await call('GET', '/api/contacts', undefined, a.token)).data.contacts[1].name, 'Bee');

  const last = async () => (await call('GET', '/api/calls', undefined, b.token)).data.calls[0];
  const xml = await fs({ section: 'dialplan', 'Caller-Destination-Number': b.num.slice(1), variable_sip_auth_username: a.num.slice(1) });
  const id = /lp_log_id=(\d+)/.exec(xml)![1]!;
  await ea.wait(what('calls')); await eb.wait(what('calls'));
  assert.equal((await last()).live, 'ringing');
  app.handleFsEvent({ 'Event-Name': 'CHANNEL_BRIDGE', variable_lp_log_id: id });
  await ea.wait(what('calls')); await eb.wait(what('calls'));
  assert.equal((await last()).live, 'active');
  app.handleFsEvent({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE', variable_lp_log_id: id, variable_last_bridge_to: 'x', variable_billsec: '7' });
  await ea.wait(what('calls')); await eb.wait(what('calls'));
  const done = await last();
  assert.deepEqual([done.live, done.result, done.durationS], [null, 'answered', 7]);
  ea.close(); eb.close();
});

test('the voicemail code is not shown as the support line', async () => {
  const a = await reg('vmcode');
  for (const input of ['*86', '*97']) {
    const r = (await call('POST', '/api/dial/check', { input }, a.token)).data;
    assert.deepEqual([r.kind, r.display, r.e164], ['voicemail', 'Voicemail', undefined]);
  }
  const xml = await fs({ section: 'dialplan', 'Caller-Destination-Number': '*86', variable_sip_auth_username: a.num.slice(1) });
  assert.ok(xml.includes('voicemail_authorized=true')); // no PIN question: the phone is logged in
  assert.ok(!(await fs({ section: 'dialplan', 'Caller-Destination-Number': '*86' })).includes('voicemail_authorized')); // unknown caller: refused
  assert.ok(xml.includes('lp-vm-check') && xml.includes(`check default \${domain_name} ${a.num.slice(1)}`), xml);
});

test('the web page has everything for calls in the browser', async () => {
  for (const f of ['/', '/app.js', '/phone.js', '/jssip.js']) {
    const r = await fetch(base + f);
    assert.equal(r.status, 200, f);
    assert.match(r.headers.get('content-security-policy')!, /connect-src 'self'/);
    assert.ok((await r.text()).length > 1000, f);
  }
  const html = await (await fetch(base + '/')).text();
  for (const path of ['/app', '/login', '/signup', '/tos', '/privacy']) {
    assert.ok(html.includes(`href="${path}"`), path);
    const page = await fetch(base + path);
    assert.equal(page.status, 200);
    assert.match(page.headers.get('content-type') ?? '', /text\/html/);
  }
  for (const path of ['/favicon.ico', '/apple-touch-icon.png', '/logo.png']) {
    assert.ok(html.includes(path), path);
    const response = await fetch(base + path);
    assert.equal(response.status, 200);
    assert.equal(response.headers.get('content-type'), path.endsWith('.ico') ? 'image/x-icon' : 'image/png');
    assert.ok((await response.arrayBuffer()).byteLength > 0);
  }
  assert.equal((await fetch(base + '/package.json')).status, 404);
});

test('an existing number that cannot be reached goes to its voicemail', async () => {
  const a = await reg('caller9'), b = await reg('never9'); // never9 has no phone connected at all
  const xml = await fs({ section: 'dialplan', 'Caller-Destination-Number': b.num.slice(1), variable_sip_auth_username: a.num.slice(1) });
  assert.ok(xml.includes('continue_on_fail=true'), xml); // offline, busy, declined or unanswered: go on to the next step
  assert.match(xml, new RegExp(`application="bridge".*application="answer".*application="voicemail" data="default \\$\\{domain_name\\} ${b.num.slice(1)}"`));
  assert.match(await fs({ section: 'directory', user: b.num.slice(1) }), /name="vm-enabled" value="true"/); // the mailbox exists
});

test('every account can call every other account, also in another country', async () => {
  const make = async (username: string, country: string) => {
    const r = await call('POST', '/api/register', { username, password: 'password123', country });
    assert.equal(r.status, 200, JSON.stringify(r.data));
    return { token: r.data.token as string, num: r.data.user.numbers[0].e164 as string };
  };
  const all = [await make('gbone', 'GB'), await make('gbtwo', 'GB'), await make('usone', 'US'), await make('ustwo', 'US')];
  for (const from of all) for (const to of all) {
    if (from === to) continue;
    const sip = to.num.slice(1); // what the apps, the website and transfers really dial: no +
    for (const dest of [sip, to.num, '00' + sip]) {
      const xml = await fs({ section: 'dialplan', 'Caller-Destination-Number': dest, variable_sip_auth_username: from.num.slice(1) });
      assert.ok(xml.includes('lp-internal') && xml.includes(`user/${sip}@`), `${from.num} dials ${dest}: ${xml}`);
    }
    assert.equal((await call('POST', '/api/dial/check', { input: sip }, from.token)).data.e164, to.num);
  }
  for (const from of all) for (const dest of ['911', '44999', '1911', '442079460999', '13125559999', '447911123456']) {
    const xml = await fs({ section: 'dialplan', 'Caller-Destination-Number': dest, variable_sip_auth_username: from.num.slice(1) });
    assert.ok(!xml.includes('application="bridge"'), `${dest} must never connect`);
  }
});

test('a caller is told when the other person is already in another call', async () => {
  const [a, b, c] = [await reg('busy_a'), await reg('busy_b'), await reg('busy_c')];
  const dial = (from: typeof a, to: typeof a) => fs({ section: 'dialplan', 'Caller-Destination-Number': to.num.slice(1), variable_sip_auth_username: from.num.slice(1) });
  const check = async (from: typeof a, to: typeof a) => (await call('POST', '/api/dial/check', { input: to.num }, from.token)).data.inCall;
  const first = await dial(a, b);
  assert.ok(!first.includes('already in another call'));
  const log = /lp_log_id=(\d+)/.exec(first)![1]!;
  assert.equal(await check(c, b), false, 'only ringing');
  app.handleFsEvent({ 'Event-Name': 'CHANNEL_BRIDGE', variable_lp_log_id: log });
  for (const x of [a, b]) {
    const xml = await dial(c, x);
    assert.ok(xml.includes('already in another call') && xml.indexOf('already in another call') < xml.indexOf('application="bridge"') && xml.includes('application="voicemail"'));
    assert.equal(await check(c, x), true);
  }
  await call('POST', '/api/blocks', { number: c.num }, b.token);
  app.handleFsEvent({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE', variable_lp_log_id: log, variable_last_bridge_to: 'x', variable_billsec: '5' });
  assert.ok(!(await dial(c, a)).includes('already in another call'));
  assert.equal(await check(c, a), false);
});

test('support menu: keys work while the voice talks, and pressing nothing still reaches support', async () => {
  const xml = await fs({ section: 'dialplan', 'Caller-Destination-Number': '611' });
  assert.ok(!xml.includes('application="speak"') && /play_and_get_digits" data="[^"]*'say:You have reached/.test(xml));
  const none = await fs({ section: 'dialplan', 'Caller-Destination-Number': 'lp-support-' });
  assert.ok(/lp-support-(vm|staff)/.test(none), none);
});

test('burning a number: a new one at once, the old one is gone for good, and only once every 30 days', async () => {
  const a = await reg('burner');
  const r = await call('POST', '/api/numbers/burn', {}, a.token);
  assert.equal(r.status, 200, JSON.stringify(r.data));
  assert.notEqual(r.data.e164, a.num);
  const me = (await call('GET', '/api/me', undefined, a.token)).data;
  assert.deepEqual(me.numbers.map((n: any) => [n.e164, n.primary]), [[r.data.e164, true]]);
  assert.ok(me.newNumberAfter > Date.now() + 29 * 86400_000);
  assert.equal((await call('POST', '/api/numbers/burn', {}, a.token)).status, 409);
  db.prepare('UPDATE numbers SET released_at = 1 WHERE e164 = ?').run(a.num); // years later
  assert.equal((await call('POST', '/api/numbers/claim', { e164: a.num }, a.token)).status, 409);
  const boss = (await call('POST', '/api/login', { username: 'boss', password: 'password123' })).data.token;
  assert.equal((await call('POST', '/api/admin/number/assign', { e164: a.num, username: 'burner' }, boss)).status, 409);
  db.prepare("UPDATE users SET burned_at = ? WHERE username = 'burner'").run(Date.now() - 31 * 86400_000);
  assert.equal((await call('POST', '/api/numbers/burn', {}, a.token)).status, 200);
});

test('staff flag scam numbers, admins verify business names', async () => {
  const [bad, biz, c] = [await reg('scammer'), await reg('shop'), await reg('customer')];
  const boss = (await call('POST', '/api/login', { username: 'boss', password: 'password123' })).data.token;
  const look = async (x: typeof bad) => (await call('POST', '/api/dial/check', { input: x.num }, c.token)).data;
  const flag = (token: string, warning: string | null) => call('POST', '/api/staff/flag', { number: bad.num, warning }, token);
  assert.equal((await flag(c.token, 'scam')).status, 403);
  db.prepare("UPDATE users SET role = 'staff' WHERE username = 'customer'").run();
  assert.equal((await flag(c.token, 'nonsense')).status, 400);
  assert.equal((await flag(c.token, 'scam')).status, 200);
  assert.equal((await look(bad)).warning, 'scam');
  assert.equal((await call('POST', '/api/numbers/burn', {}, bad.token)).status, 403, 'no escaping by changing numbers');
  assert.ok((await fs({ section: 'dialplan', 'Caller-Destination-Number': c.num.slice(1), variable_sip_auth_username: bad.num.slice(1), 'Caller-Caller-ID-Name': 'Bob' })).includes('SCAM WARNING Bob'));
  await flag(boss, null);
  assert.equal((await look(bad)).warning, null);

  const verify = (token: string, number: string, name: string) => call('POST', '/api/admin/verify', { number, name }, token);
  assert.equal((await verify(c.token, biz.num, 'Neko Shop')).status, 403, 'admins only');
  assert.equal((await verify(boss, biz.num, 'Neko Shop')).status, 200);
  assert.equal((await verify(boss, bad.num, 'neko shop')).status, 409);
  const info = await look(biz);
  assert.deepEqual([info.name, info.verified], ['Neko Shop', true]);
  const fake = (await call('POST', '/api/register', { username: 'faker', password: 'password123', displayName: 'Neko Shop \u2705' })).data;
  assert.equal(fake.user.displayName, 'Neko Shop');
});

test('phones stop ringing when the call goes to voicemail', async () => {
  const [a, b] = [await reg('vmring_a'), await reg('vmring_b')];
  const xml = await fs({ section: 'dialplan', 'Caller-Destination-Number': b.num.slice(1), variable_sip_auth_username: a.num.slice(1) });
  const at = (s: string) => xml.indexOf(s);
  assert.ok(at('application="bridge"') < at('lp::voicemail') && at('lp::voicemail') < at('application="answer"') && at('lp::voicemail') > 0);
  const stream = new AbortController();
  const body = (await fetch(base + '/api/events', { headers: { authorization: `Bearer ${b.token}` }, signal: stream.signal })).body!.getReader();
  setTimeout(() => app.handleFsEvent({ 'Event-Name': 'CUSTOM', 'Event-Subclass': 'lp::voicemail', 'lp-callee': b.num }), 50);
  let text = '';
  while (!text.includes('call.answered')) text += new TextDecoder().decode((await body.read()).value);
  assert.ok(text.includes('"voicemail":true'));
  stream.abort();
});

test('a voicemail deleted by phone leaves the page too', async () => {
  const [a, b] = [await reg('vmdel_a'), await reg('vmdel_b')];
  const box = mkdtempSync(join(tmpdir(), 'lpbox-'));
  const leave = (file: string) => app.handleFsEvent({ 'Event-Subclass': 'vm::maintenance', 'VM-Action': 'leave-message', 'VM-User': a.num.slice(1), 'VM-Caller-ID-Number': b.num.slice(1), 'VM-Message-Len': '3', 'VM-File-Path': file });
  const list = async () => (await call('GET', '/api/voicemail', undefined, a.token)).data.voicemails.length;
  const keep = join(box, 'msg_1.wav'), gone = join(box, 'msg_2.wav');
  for (const f of [keep, gone]) { writeFileSync(f, wav()); leave(f); }
  leave('/mailbox/we/cannot/see/msg_3.wav');
  assert.equal(await list(), 3);
  rmSync(gone);
  assert.equal(await list(), 2);
});

test('scam detection: reports, scam texts and mass contact give a warning, normal use does not', async () => {
  const warning = (n: string) => (db.prepare('SELECT warning FROM numbers WHERE e164 = ?').get(n) as any).warning;
  const people: { token: string; num: string }[] = [];
  for (let i = 0; i < 26; i++) people.push(await reg(`crowd_${i}`));
  const [reported, texter, spammer, normal] = [await reg('sus_rep'), await reg('sus_txt'), await reg('sus_mass'), await reg('sus_ok')];
  const report = (i: number) => call('POST', '/api/reports', { number: reported.num, reason: 'asked for my code' }, people[i]!.token);
  for (let i = 0; i < 4; i++) await report(i);
  assert.equal(warning(reported.num), null, 'brand-new accounts cannot get somebody flagged');
  db.prepare("UPDATE users SET created_at = created_at - 172800000 WHERE username LIKE 'crowd_%'").run();
  await report(0); await report(0);
  assert.equal(warning(reported.num), 'suspected');

  const text = (who: typeof normal, i: number, body: string) => call('POST', '/api/messages', { to: people[i]!.num, body }, who.token);
  for (let i = 0; i < 5; i++) await text(texter, i, 'Your account is locked, send me the code we texted you');
  assert.equal(warning(texter.num), 'suspected');
  for (let i = 0; i < 24; i++) await text(spammer, i, 'hi');
  assert.equal(warning(spammer.num), null);
  await text(spammer, 24, 'hi');
  assert.equal(warning(spammer.num), 'suspected');
  for (let i = 0; i < 10; i++) await text(normal, i, 'Party at my place, the door code is on the invite. See you!');
  assert.equal(warning(normal.num), null);

  const boss = (await call('POST', '/api/login', { username: 'boss', password: 'password123' })).data.token;
  assert.equal((await call('GET', '/api/admin/reports', undefined, boss)).data.suspected.length, 3);
  await call('POST', '/api/staff/flag', { number: spammer.num, warning: null }, boss);
  await text(spammer, 25, 'hello');
  assert.equal(warning(spammer.num), null, 'stays clear after staff checked it');
  assert.equal((await call('POST', '/api/staff/flag', { number: texter.num, warning: 'fraud' }, boss)).data.warning, 'fraud');
});

test('new accounts choose their number once; burning lets you choose too', async () => {
  const a = await reg('chooser');
  const free = async () => (await call('GET', '/api/numbers/suggest', undefined, a.token)).data.numbers[0].e164 as string;
  const me = async () => (await call('GET', '/api/me', undefined, a.token)).data;
  assert.equal((await me()).canChooseNumber, true);
  assert.equal((await call('POST', '/api/numbers/choose', { e164: '+12025550100' }, a.token)).status, 403);
  const first = await free();
  assert.equal((await call('POST', '/api/numbers/choose', { e164: first }, a.token)).status, 200);
  assert.deepEqual((await me()).numbers.map((n: any) => [n.e164, n.primary]), [[first, true]]);
  assert.equal((await call('POST', '/api/numbers/choose', { e164: await free() }, a.token)).status, 409, 'only once');
  const second = await free();
  assert.equal((await call('POST', '/api/numbers/burn', { e164: second }, a.token)).data.e164, second);
  for (const n of [first, '+12025550100']) assert.notEqual((await call('POST', '/api/numbers/claim', { e164: n }, a.token)).status, 200);
});

test('US numbers are chosen by state, UK numbers are always random', async () => {
  const us = await reg('region_us');
  const regions = (await call('GET', '/api/numbers/regions', undefined, us.token)).data.regions;
  assert.ok(regions.includes('Washington DC'));
  const dc = (await call('GET', '/api/numbers/suggest?region=Washington%20DC', undefined, us.token)).data.numbers;
  assert.ok(dc.length === 5 && dc.every((n: any) => n.e164.startsWith('+1202')));
  assert.equal((await call('POST', '/api/numbers/choose', { e164: dc[0].e164 }, us.token)).status, 200);

  const r = (await call('POST', '/api/register', { username: 'region_gb', password: 'password123', country: 'GB' })).data;
  assert.equal(r.user.canChooseNumber, false);
  assert.deepEqual((await call('GET', '/api/numbers/regions', undefined, r.token)).data.regions, []);
  assert.equal((await call('POST', '/api/numbers/burn', { e164: dc[1].e164 }, r.token)).status, 403);
  const fresh = await call('POST', '/api/numbers/burn', {}, r.token);
  assert.ok(fresh.status === 200 && fresh.data.e164.startsWith('+44'));
});

test('credits: only ads confirmed by Google count, once each, with a daily limit', async () => {
  const { publicKey, privateKey } = generateKeyPairSync('ec', { namedCurve: 'P-256' });
  const google = createServer((_q, r) => r.end(JSON.stringify({ keys: [{ keyId: 7, pem: publicKey.export({ type: 'spki', format: 'pem' }) }] })));
  await new Promise<void>((r) => google.listen(0, '127.0.0.1', r));
  const store = openDb(':memory:');
  const uid = Number(store.prepare("INSERT INTO users (username, display_name, pass_hash, country, created_at) VALUES ('ad', 'Ad', 'x', 'US', 1)").run().lastInsertRowid);
  const c = new Credits(store, { unit: 'ca-app-pub-1/789', credits: 2, perDay: 3, keysUrl: `http://127.0.0.1:${(google.address() as AddressInfo).port}/` });
  const signed = (tx: string, user = String(uid), unit = '789', key = privateKey, decoded = false) => {
    const q = `ad_network=5&ad_unit=${unit}&reward_amount=1&reward_item=My%20Credits&timestamp=${Date.now()}&transaction_id=${tx}&user_id=${user}`;
    return `${q}&signature=${sign('sha256', Buffer.from(decoded ? decodeURIComponent(q) : q), key).toString('base64url')}&key_id=7`;
  };
  assert.deepEqual(await c.googleSays(signed('a1')), { userId: uid });
  assert.deepEqual(await c.googleSays(signed('a1')), { userId: null }, 'the same ad counts once');
  assert.deepEqual(await c.googleSays(signed('a2', undefined, undefined, undefined, true)), { userId: uid });
  assert.equal(await c.googleSays(signed('a3', undefined, undefined, generateKeyPairSync('ec', { namedCurve: 'P-256' }).privateKey)), null, 'forged');
  assert.equal(await c.googleSays(signed('a3').replace('a3', 'a4')), null, 'changed');
  assert.deepEqual(await c.googleSays(signed('a5', undefined, '111')), { userId: null }, 'somebody else\'s ad');
  assert.deepEqual(await c.googleSays(signed('a6', `${uid}%26transaction_id=zz`)), { userId: null }, 'smuggled');
  assert.deepEqual(await c.googleSays(signed('a7')), { userId: uid });
  assert.deepEqual(await c.googleSays(signed('a8')), { userId: null }, 'daily limit');
  assert.deepEqual([c.balance(uid), c.info(uid).ads?.left], [6, 0]);
  google.close();

  const u = await reg('credit_user');
  assert.equal((await call('GET', '/api/credits', undefined, u.token)).data.balance, 0);
  assert.equal((await call('POST', '/api/credits/test-reward', {}, u.token)).status, 403);
  assert.equal((await call('GET', '/api/ads/admob?ad_unit=1&user_id=1')).status, 403);
  assert.equal((await call('POST', '/api/admin/credits', { username: 'credit_user', amount: 5 }, u.token)).status, 403);
  const boss = (await call('POST', '/api/login', { username: 'boss', password: 'password123' })).data.token;
  assert.equal((await call('POST', '/api/admin/credits', { username: 'credit_user', amount: 5 }, boss)).data.balance, 5);
  assert.equal((await call('POST', '/api/admin/credits', { username: 'credit_user', amount: -6 }, boss)).status, 400);
});

test('the website offers the newest release on GitHub', async (t) => {
  const gh = 'https://github.com/a/b/releases/download/v1.2.3/';
  const asset = (name: string, created_at: string) => ({ name, size: 5, created_at, browser_download_url: gh + name });
  let status = 404, asked = 0;
  const github = createServer((req, res) => {
    asked++;
    assert.equal(req.url, '/repos/a/b/releases/latest');
    res.writeHead(status).end(JSON.stringify({ tag_name: 'v1.2.3', published_at: '2026-12-18T20:00:00Z', assets: [
      asset('LocalPhone-Setup.exe', '2026-12-18T19:00:00Z'), asset('LocalPhone-windows-x64.zip', '2026-12-18T19:00:01Z'), asset('LocalPhone.apk', '2026-12-18T19:00:02Z'),
      { ...asset('LocalPhone-x86_64.AppImage', '2026-12-18T19:00:03Z'), browser_download_url: 'https://evil.example/x.AppImage' }] }));
  });
  await new Promise<void>((r) => github.listen(0, '127.0.0.1', r));
  t.after(() => { github.closeAllConnections(); github.close(); });
  const api = `http://127.0.0.1:${(github.address() as AddressInfo).port}`;
  assert.equal(await new Releases('a/b', api).latest(), null); // nothing published yet
  status = 200; asked = 0;
  const site = createApp({ ...config, githubRepo: 'a/b', githubApi: api }, openDb(':memory:'));
  await new Promise<void>((r) => site.server.listen(0, '127.0.0.1', () => r()));
  t.after(() => { site.server.closeAllConnections(); site.server.close(); });
  const web = `http://127.0.0.1:${(site.server.address() as AddressInfo).port}`;
  const { release } = (await (await fetch(web + '/api/releases/latest')).json()) as any;
  assert.deepEqual([release.version, release.releasedAt, release.builtAt, Object.keys(release.files)], ['1.2.3', '2026-12-18T20:00:00Z', '2026-12-18T19:00:03Z', ['windows', 'android']]);
  const to = async (path: string) => (await fetch(web + path, { redirect: 'manual' })).headers.get('location');
  assert.equal(await to('/download/windows'), gh + 'LocalPhone-Setup.exe');
  assert.equal(await to('/download/android'), gh + 'LocalPhone.apk');
  assert.equal(await to('/download/linux'), 'https://github.com/a/b/releases');
  assert.equal(await to('/download'), '/#download');
  assert.equal(asked, 1); // remembered, not asked for every visitor
});
