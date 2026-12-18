import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';

import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const MEDIA_DIR = mkdtempSync(join(tmpdir(), 'lpmedia-'));
const { server } = createApp(
  { port: 0, dbPath: ':memory:', secret: 'test', countries: ['US', 'GB'], defaultCountry: 'US', usAreaCodes: ['202'], maxNumbersPerUser: 3, serviceKey: 'svc', sipDomain: 'lp.test', sipWssUrl: 'wss://lp.test:7443', eslHost: '', eslPort: 0, eslPassword: '', adminUsers: ['admin'], botSip: '10.0.0.5:5070', botIps: ['10.0.0.5'], whisperCmd: '', mediaDir: MEDIA_DIR, authPerMinute: 100, usAreaCodePool: [] },
  openDb(':memory:'),
);
let base = '';
before(() => new Promise<void>((r) => server.listen(0, () => { base = `http://127.0.0.1:${(server.address() as AddressInfo).port}`; r(); })));
after(() => new Promise<void>((r) => server.close(() => r())));

async function call(method: string, path: string, body?: unknown, token?: string) {
  const res = await fetch(base + path, {
    method,
    headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  return { status: res.status, data: (await res.json()) as any };
}

test('register gives a number, texting and dialing work, emergency is blocked', async () => {
  const a = await call('POST', '/api/register', { username: 'alice', password: 'password123' });
  assert.equal(a.status, 200);
  const aliceNum = a.data.user.numbers[0].e164;
  assert.match(aliceNum, /^\+120255501\d\d$/);

  const b = await call('POST', '/api/register', { username: 'bob', password: 'password123', country: 'GB' });
  const bobNum = b.data.user.numbers[0].e164;
  assert.match(bobNum, /^\+44/);
  assert.notEqual(aliceNum, bobNum);

  assert.equal((await call('POST', '/api/register', { username: 'ALICE', password: 'password123' })).status, 409);
  assert.equal((await call('POST', '/api/login', { username: 'alice', password: 'nope' })).status, 401);

  const dial = await call('POST', '/api/dial/check', { input: bobNum }, a.data.token);
  assert.equal(dial.data.kind, 'internal');
  assert.equal(dial.data.name, 'bob');

  const em = await call('POST', '/api/dial/check', { input: '911' }, a.data.token);
  assert.equal(em.data.kind, 'emergency');
  assert.equal(em.data.openSystemDialer, true);

  const free = await call('POST', '/api/dial/check', { input: '202-555-0199' }, a.data.token);
  assert.ok(['invalid', 'internal'].includes(free.data.kind));

  const msg = await call('POST', '/api/messages', { to: bobNum, body: 'hi bob' }, a.data.token);
  assert.equal(msg.status, 200);
  const inbox = await call('GET', `/api/messages?with=${encodeURIComponent(aliceNum)}`, undefined, b.data.token);
  assert.equal(inbox.data.messages[0].body, 'hi bob');

  assert.equal((await call('POST', '/api/messages', { to: '911', body: 'help' }, a.data.token)).status, 403);
  assert.equal((await call('POST', '/api/messages', { to: '611', body: 'support pls' }, a.data.token)).status, 200);

  const sug = await call('GET', '/api/numbers/suggest', undefined, a.data.token);
  assert.equal(sug.data.numbers.length, 5);
  const claim = await call('POST', '/api/numbers/claim', { e164: sug.data.numbers[0].e164 }, a.data.token);
  assert.equal(claim.status, 200);
  assert.equal((await call('POST', '/api/numbers/claim', { e164: sug.data.numbers[0].e164 }, b.data.token)).status, 409);
  assert.equal((await call('POST', '/api/numbers/claim', { e164: '+12025550100' }, b.data.token)).status, 403);
});

async function svc(path: string, body: unknown) {
  const res = await fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', 'x-service-key': 'svc' }, body: JSON.stringify(body),
  });
  return { status: res.status, data: (await res.json()) as any };
}

test('bridge: register Discord user, link app user, texts become events, support tickets', async () => {
  assert.equal((await fetch(base + '/api/bridge/me', { method: 'POST', headers: { 'x-service-key': 'wrong' } })).status, 401);

  const d = await svc('/api/bridge/register', { platform: 'discord', platformUserId: '1234567890', displayName: 'Neko' });
  assert.equal(d.status, 200);
  assert.equal(d.data.created, true);
  const nekoNum = d.data.user.numbers[0].e164;
  assert.equal((await svc('/api/bridge/register', { platform: 'discord', platformUserId: '1234567890' })).data.created, false);

  // app user links a Matrix account with a code
  const app = await call('POST', '/api/register', { username: 'carol', password: 'password123' });
  const code = (await call('POST', '/api/link/code', {}, app.data.token)).data.code;
  assert.equal((await svc('/api/bridge/link', { platform: 'matrix', platformUserId: '@carol:example.org', code })).status, 200);
  assert.equal((await svc('/api/bridge/link', { platform: 'matrix', platformUserId: '@x:example.org', code })).status, 400); // code already used

  // listen to bridge events
  const ctrl = new AbortController();
  const stream = await fetch(base + '/api/bridge/events?platform=matrix', { headers: { 'x-service-key': 'svc' }, signal: ctrl.signal });
  const reader = stream.body!.getReader();
  const got = (async () => {
    let buf = '';
    while (!buf.includes('event: message.new')) buf += new TextDecoder().decode((await reader.read()).value);
    return buf;
  })();

  const sent = await svc('/api/bridge/messages', { platform: 'discord', platformUserId: '1234567890', to: app.data.user.numbers[0].e164, body: 'hey from discord' });
  assert.equal(sent.status, 200);
  const evText = await got;
  assert.ok(evText.includes('hey from discord') && evText.includes('@carol:example.org'));
  ctrl.abort();

  assert.equal((await svc('/api/bridge/messages', { platform: 'discord', platformUserId: '1234567890', to: '999', body: 'x' })).status, 403);
  assert.equal((await svc('/api/bridge/dial/check', { platform: 'discord', platformUserId: '1234567890', input: '*911' })).data.kind, 'emergency');

  const reply = await svc('/api/bridge/support/reply', { to: nekoNum, body: 'How can we help?', staffName: 'Mod' });
  assert.equal(reply.data.from, '+12025550100');
  const inbox = await svc('/api/bridge/inbox', { platform: 'discord', platformUserId: '1234567890' });
  assert.equal(inbox.data.messages[0].body, 'How can we help?');
});

async function fs(fields: Record<string, string>, key = 'svc') {
  const res = await fetch(base + '/api/fs/xml', {
    method: 'POST',
    headers: { 'content-type': 'application/x-www-form-urlencoded', authorization: 'Basic ' + Buffer.from(`freeswitch:${key}`).toString('base64') },
    body: new URLSearchParams(fields).toString(),
  });
  return { status: res.status, xml: await res.text() };
}

test('FreeSWITCH: dialplan routes internal only, blocks emergency, SIP directory login', async () => {
  const u = await call('POST', '/api/register', { username: 'dave', password: 'password123' });
  const num: string = u.data.user.numbers[0].e164;
  const sipU = num.slice(1);
  assert.equal((await fs({ section: 'dialplan', 'Caller-Destination-Number': '911' }, 'bad')).status, 401);

  const em = await fs({ section: 'dialplan', 'Caller-Destination-Number': '911', variable_sip_auth_username: sipU });
  assert.ok(em.xml.includes('lp-emergency-blocked') && em.xml.includes('CALL_REJECTED') && !em.xml.includes('bridge'));
  const em2 = await fs({ section: 'dialplan', 'Caller-Destination-Number': '0999', variable_sip_auth_username: sipU });
  assert.ok(em2.xml.includes('lp-emergency-blocked'));

  const ok = await fs({ section: 'dialplan', 'Caller-Destination-Number': sipU });
  assert.ok(ok.xml.includes(`user/${sipU}@\${domain_name}`) && ok.xml.includes('voicemail'), ok.xml);
  assert.ok(ok.xml.includes('ringback=%(2000,4000,440,480)'));

  const real = await fs({ section: 'dialplan', 'Caller-Destination-Number': '12125551234' });
  assert.ok(real.xml.includes('lp-invalid') && !real.xml.includes('bridge'));
  const unused = await fs({ section: 'dialplan', 'Caller-Destination-Number': '+12025550198' });
  assert.ok(unused.xml.includes('lp-not-in-service') || unused.xml.includes('lp-internal'));

  const sup = await fs({ section: 'dialplan', 'Caller-Destination-Number': '611', variable_sip_auth_username: sipU });
  assert.ok(sup.xml.includes('lp-support') && sup.xml.includes('play_and_get_digits'));

  // SIP login: no credentials yet -> random hash (nobody can log in); after generating -> real a1 hash
  const creds = await call('POST', '/api/sip/credentials', {}, u.data.token);
  assert.equal(creds.data.username, sipU);
  const dir = await fs({ section: 'directory', user: sipU, domain: 'lp.test' });
  const { createHash } = await import('node:crypto');
  const a1 = createHash('md5').update(`${sipU}:lp.test:${creds.data.password}`).digest('hex');
  assert.ok(dir.xml.includes(a1) && dir.xml.includes('user_context" value="localphone'));
  assert.ok((await fs({ section: 'directory', user: '12125551234' })).xml.includes('not found'));
  assert.equal((await call('POST', '/api/sip/credentials', { e164: '+12025550100' }, u.data.token)).status, 403);
});

test('blocking numbers, admin tools, rate limits', async () => {
  const e = await call('POST', '/api/register', { username: 'erin', password: 'password123' });
  const f = await call('POST', '/api/register', { username: 'frank', password: 'password123' });
  const erinNum = e.data.user.numbers[0].e164;
  const frankNum = f.data.user.numbers[0].e164;

  assert.equal((await call('POST', '/api/blocks', { number: '611' }, e.data.token)).status, 400);
  assert.equal((await call('POST', '/api/blocks', { number: frankNum }, e.data.token)).status, 200);
  assert.equal((await call('POST', '/api/messages', { to: erinNum, body: 'hi' }, f.data.token)).status, 403);
  const blockedCall = await fs({ section: 'dialplan', 'Caller-Destination-Number': erinNum.slice(1), variable_sip_auth_username: frankNum.slice(1) });
  assert.ok(blockedCall.xml.includes('lp-blocked-by-user'));
  assert.equal((await call('POST', '/api/blocks/remove', { e164: frankNum }, e.data.token)).data.removed, true);
  assert.equal((await call('POST', '/api/messages', { to: erinNum, body: 'hi again' }, f.data.token)).status, 200);

  // admin bootstrap via LOCALPHONE_ADMIN_USERS
  assert.equal((await call('GET', '/api/admin/usage', undefined, e.data.token)).status, 403);
  const admin = await call('POST', '/api/register', { username: 'admin', password: 'password123' });
  assert.equal(admin.data.user.role, 'admin');
  assert.equal((await call('POST', '/api/admin/number/reserve', { e164: '+12025550111', label: 'VIP' }, admin.data.token)).status, 200);
  assert.equal((await call('POST', '/api/admin/number/assign', { e164: '+12025550111', username: 'erin' }, admin.data.token)).status, 400);
  const vip: string = (await call('GET', '/api/numbers/suggest', undefined, admin.data.token)).data.numbers[0].e164;
  assert.equal((await call('POST', '/api/admin/number/reserve', { e164: vip, label: 'VIP' }, admin.data.token)).status, 200);
  assert.equal((await call('POST', '/api/numbers/claim', { e164: vip }, e.data.token)).status, 409);
  assert.equal((await call('POST', '/api/admin/number/assign', { e164: vip, username: 'erin' }, admin.data.token)).status, 200);
  assert.equal((await call('POST', '/api/admin/number/revoke', { e164: '+12025550100' }, admin.data.token)).status, 404);
  assert.equal((await call('POST', '/api/admin/role', { username: 'frank', role: 'staff' }, admin.data.token)).status, 200);
  assert.ok((await call('GET', '/api/admin/blocked-attempts', undefined, admin.data.token)).data.attempts.length > 0);

  // rate limit: 30 texts/min
  let limited = false;
  for (let i = 0; i < 35 && !limited; i++) limited = (await call('POST', '/api/messages', { to: erinNum, body: `spam ${i}` }, f.data.token)).status === 429;
  assert.ok(limited);
});

test('voice: Discord-linked numbers also ring the bot; caller ID only trusted from auth user or bot IP', async () => {
  const d = await svc('/api/bridge/register', { platform: 'discord', platformUserId: '555', displayName: 'Disco' });
  const dNum: string = d.data.user.numbers[0].e164;
  const app = await call('POST', '/api/register', { username: 'gina', password: 'password123' });
  const gNum: string = app.data.user.numbers[0].e164;

  const toDiscord = await fs({ section: 'dialplan', 'Caller-Destination-Number': dNum.slice(1), variable_sip_auth_username: gNum.slice(1) });
  assert.ok(toDiscord.xml.includes(`sofia/lp-bot/sip:${dNum.slice(1)}@10.0.0.5:5070`), toDiscord.xml);
  const toApp = await fs({ section: 'dialplan', 'Caller-Destination-Number': gNum.slice(1) });
  assert.ok(!toApp.xml.includes('10.0.0.5'));

  // Spoofed From from a normal device is ignored (caller unknown); same From from the bot IP is trusted.
  const spoof = await fs({ section: 'dialplan', 'Caller-Destination-Number': gNum.slice(1), variable_sip_from_user: dNum.slice(1), variable_sip_network_ip: '1.2.3.4' });
  assert.ok(spoof.xml.includes('effective_caller_id_number=unknown'));
  const viaProxy = await fs({ section: 'dialplan', 'Caller-Destination-Number': gNum.slice(1), variable_sip_from_user: dNum.slice(1), variable_sip_network_ip: '10.0.0.5', variable_sofia_profile_name: 'localphone' });
  assert.doesNotMatch(viaProxy.xml, new RegExp(`effective_caller_id_number=${dNum.slice(1)}`)); // the bot's address is not enough: app calls come through a proxy there
  const fromBot = await fs({ section: 'dialplan', 'Caller-Destination-Number': gNum.slice(1), variable_sip_from_user: dNum.slice(1), variable_sip_network_ip: '10.0.0.5', variable_sofia_profile_name: 'lp-bot' });
  assert.ok(fromBot.xml.includes(`effective_caller_id_number=${dNum}`));

  const owner = await svc('/api/bridge/number-owner', { e164: dNum });
  assert.equal(owner.data.linked[0].platformUserId, '555');
  assert.equal((await svc('/api/bridge/number-info', { e164: '+12025550100' })).data.name, 'LocalPhone');
});

test('MMS media upload + group texts', async () => {
  const h = await call('POST', '/api/register', { username: 'hana', password: 'password123' });
  const i = await call('POST', '/api/register', { username: 'ivan', password: 'password123' });
  const j = await svc('/api/bridge/register', { platform: 'discord', platformUserId: '777', displayName: 'Jo' });
  const iNum = i.data.user.numbers[0].e164, jNum = j.data.user.numbers[0].e164;

  const up = await fetch(base + '/api/media?name=cat.png', { method: 'POST', headers: { authorization: `Bearer ${h.data.token}`, 'content-type': 'image/png' }, body: Buffer.from('PNGDATA') });
  assert.equal(up.status, 200);
  const media = (await up.json()) as any;
  const bad = await fetch(base + '/api/media', { method: 'POST', headers: { authorization: `Bearer ${h.data.token}`, 'content-type': 'application/x-msdownload' }, body: 'MZ' });
  assert.equal(bad.status, 415);

  const sent = await call('POST', '/api/messages', { to: iNum, body: '', media: [media.id] }, h.data.token);
  assert.equal(sent.status, 200);
  assert.equal(sent.data.media[0].mime, 'image/png');
  // someone else can't reuse your media id
  assert.equal((await call('POST', '/api/messages', { to: iNum, body: 'x', media: [media.id] }, i.data.token)).status, 400);
  const got = await fetch(base + `/api/media/${media.id}`, { headers: { authorization: `Bearer ${i.data.token}` } });
  assert.equal(await got.text(), 'PNGDATA');
  assert.ok(got.headers.get('content-security-policy')?.includes('sandbox'));
  const inbox = await call('GET', '/api/messages', undefined, i.data.token);
  assert.equal(inbox.data.messages[0].media[0].id, media.id);

  // group: hana + ivan + Discord user Jo
  const g = await call('POST', '/api/groups', { name: 'Squad', members: [iNum, jNum] }, h.data.token);
  assert.equal(g.status, 200);
  assert.equal(g.data.members.length, 3);
  assert.equal((await call('POST', '/api/groups', { name: 'x', members: ['911'] }, h.data.token)).status, 403);
  const gm = await svc('/api/bridge/messages', { platform: 'discord', platformUserId: '777', group: g.data.id, body: 'hi squad' });
  assert.equal(gm.status, 200);
  assert.equal(gm.data.groupName, 'Squad');
  const thread = await call('GET', `/api/messages?group=${g.data.id}`, undefined, i.data.token);
  assert.equal(thread.data.messages[0].body, 'hi squad');
  assert.equal((await call('GET', `/api/messages?group=${g.data.id}`, undefined, (await call('POST', '/api/login', { username: 'alice', password: 'password123' })).data.token)).status, 404);
  assert.equal((await svc('/api/bridge/groups', { platform: 'discord', platformUserId: '777' })).data.groups[0].name, 'Squad');
});

test('features: settings (DND, forward, ring time, record), contacts, history, edit/react/search, threads, schedule, reports, directory', async () => {
  const k = await call('POST', '/api/register', { username: 'kim', password: 'password123' });
  const l = await call('POST', '/api/register', { username: 'lee', password: 'password123' });
  const kNum = k.data.user.numbers[0].e164, lNum = l.data.user.numbers[0].e164;
  const dial = (to: string, fromNum = lNum) => fs({ section: 'dialplan', 'Caller-Destination-Number': to.slice(1), variable_sip_auth_username: fromNum.slice(1) });

  // settings
  assert.equal((await call('POST', '/api/settings', { ringSeconds: 5 }, k.data.token)).status, 400);
  assert.equal((await call('POST', '/api/settings', { forwardTo: '911' }, k.data.token)).status, 400);
  await call('POST', '/api/settings', { ringSeconds: 40, recordCalls: true }, k.data.token);
  let x = (await dial(kNum)).xml;
  assert.ok(x.includes('call_timeout=40') && x.includes('record_session') && x.includes('This call is being recorded'), x);
  await call('POST', '/api/settings', { dnd: true, recordCalls: false, autoReply: 'Busy, back later' }, k.data.token);
  assert.ok((await dial(kNum)).xml.includes('lp-dnd'));
  // favorites bypass DND
  await call('POST', '/api/contacts', { number: lNum, name: 'Lee', favorite: true }, k.data.token);
  assert.ok((await dial(kNum)).xml.includes('lp-internal'));
  // DND auto-reply
  await call('POST', '/api/messages', { to: kNum, body: 'you there?' }, l.data.token);
  const lInbox = await call('GET', `/api/messages?with=${encodeURIComponent(kNum)}`, undefined, l.data.token);
  assert.ok(lInbox.data.messages.some((m: any) => m.body.includes('Busy, back later') && m.auto === 1));
  await call('POST', '/api/settings', { dnd: false, autoReply: null, forwardTo: lNum }, k.data.token);
  x = (await dial(kNum, '+12025550100')).xml;
  assert.ok(x.includes(`transfer" data="${lNum.slice(1)} XML localphone`), x);
  await call('POST', '/api/settings', { forwardTo: 'voicemail' }, k.data.token);
  assert.ok((await dial(kNum)).xml.includes('lp-fwd-vm'));
  await call('POST', '/api/settings', { forwardTo: null }, k.data.token);

  // contacts: support always pinned and can't be removed
  const c = await call('GET', '/api/contacts', undefined, k.data.token);
  assert.equal(c.data.contacts[0].name, 'LocalPhone Support');
  assert.equal(c.data.contacts[0].verified, true);
  assert.equal((await call('POST', '/api/contacts/remove', { e164: c.data.contacts[0].e164 }, k.data.token)).status, 400);

  // call history
  const calls = await call('GET', '/api/calls', undefined, k.data.token);
  assert.ok(calls.data.calls.length > 0 && calls.data.calls.some((cl: any) => cl.direction === 'in'));

  // edit / react / delete / search / reply-to
  const m = await call('POST', '/api/messages', { to: lNum, body: 'pizza tonight?' }, k.data.token);
  assert.equal((await call('POST', `/api/messages/${m.data.id}/edit`, { body: 'pizza tonight at 8?' }, k.data.token)).status, 200);
  assert.equal((await call('POST', `/api/messages/${m.data.id}/edit`, { body: 'hack' }, l.data.token)).status, 403);
  assert.deepEqual((await call('POST', `/api/messages/${m.data.id}/react`, { emoji: '👍' }, l.data.token)).data.reactions, { '👍': [lNum] });
  const rep = await call('POST', '/api/messages', { to: kNum, body: 'yes!', replyTo: m.data.id }, l.data.token);
  assert.equal(rep.data.replyTo, m.data.id);
  assert.equal((await call('GET', `/api/messages/search?q=${encodeURIComponent('tonight at')}`, undefined, l.data.token)).data.messages[0].id, m.data.id);
  await call('POST', `/api/messages/${m.data.id}/delete`, {}, k.data.token);
  assert.equal((await call('GET', '/api/messages/search?q=pizza', undefined, l.data.token)).data.messages.length, 0);

  // thread settings + typing
  assert.equal((await call('POST', '/api/threads', { peer: lNum, pinned: true, mutedUntil: Date.now() + 60_000 }, k.data.token)).data.pinned, 1);
  assert.equal((await call('POST', '/api/typing', { to: lNum }, k.data.token)).status, 200);

  // scheduled
  assert.equal((await call('POST', '/api/messages/schedule', { to: lNum, body: 'later', sendAt: Date.now() + 1000 }, k.data.token)).status, 400);
  const sch = await call('POST', '/api/messages/schedule', { to: lNum, body: 'happy birthday', sendAt: Date.now() + 60_000 }, k.data.token);
  assert.equal(sch.status, 200);
  assert.equal((await call('GET', '/api/messages/scheduled', undefined, k.data.token)).data.scheduled.length, 1);
  assert.equal((await call('POST', `/api/messages/scheduled/${sch.data.id}/cancel`, {}, k.data.token)).data.cancelled, true);

  // reports + directory
  assert.equal((await call('POST', '/api/reports', { number: lNum, reason: 'spam' }, k.data.token)).data.reported, true);
  await call('POST', '/api/settings', { listed: true }, l.data.token);
  const dir = await call('GET', '/api/directory?q=le', undefined, k.data.token);
  assert.ok(dir.data.results.some((r: any) => r.e164 === lNum));
  assert.ok(!dir.data.results.some((r: any) => r.e164 === kNum));

  // numbers carry flag + local format
  assert.equal(k.data.user.numbers[0].flag, '🇺🇸');
  assert.match(k.data.user.numbers[0].local, /^\(202\) 555-01\d\d$/);
});

test('tickets + Discord server line + conference + support menu', async () => {
  const d = await svc('/api/bridge/register', { platform: 'discord', platformUserId: '888', displayName: 'Mo' });
  const dNum = d.data.user.numbers[0].e164;
  await svc('/api/bridge/messages', { platform: 'discord', platformUserId: '888', to: '0', body: 'help me' });
  const list = await svc('/api/bridge/tickets', { action: 'list' });
  const t = list.data.tickets.find((x: any) => x.user_e164 === dNum);
  assert.ok(t);
  assert.equal((await svc('/api/bridge/tickets', { action: 'assign', id: t.id, staffName: 'Mod' })).data.to, 'Mod');
  assert.equal((await svc('/api/bridge/tickets', { action: 'close', id: t.id, staffName: 'Mod' })).data.closed, t.id);
  const inbox = await svc('/api/bridge/inbox', { platform: 'discord', platformUserId: '888' });
  assert.ok(inbox.data.messages[0].body.includes(`ticket #${t.id} was closed`));

  const line = await svc('/api/bridge/server-line', { platform: 'discord', platformUserId: '888', guildId: '123456789', channelId: '987654321' });
  assert.equal(line.data.created, true);
  const x = (await fs({ section: 'dialplan', 'Caller-Destination-Number': line.data.e164.slice(1) })).xml;
  assert.ok(x.includes('lp-server-line') && x.includes('10.0.0.5:5070') && !x.includes('user/'), x);
  const owner = await svc('/api/bridge/number-owner', { e164: line.data.e164 });
  assert.equal(owner.data.serverLine, 'server:123456789:987654321');

  const sup = (await fs({ section: 'dialplan', 'Caller-Destination-Number': '611' })).xml;
  assert.ok(sup.includes('play_and_get_digits') && sup.includes('lp-support-'));
  assert.ok((await fs({ section: 'dialplan', 'Caller-Destination-Number': 'lp-support-3' })).xml.includes('voicemail'));
  assert.ok((await fs({ section: 'dialplan', 'Caller-Destination-Number': '*3100' })).xml.includes('lp-100@default'));
});

test('RCS-style: rich cards, quick replies, location, voice notes, delivered/read receipts, support greeting', async () => {
  const s1 = await call('POST', '/api/register', { username: 'rcs_a', password: 'password123' });
  const s2 = await call('POST', '/api/register', { username: 'rcs_b', password: 'password123' });
  const bNum = s2.data.user.numbers[0].e164;

  // validation: emergency call buttons, non-https links, too many chips
  const bad = (rich: unknown) => call('POST', '/api/messages', { to: bNum, body: 'x', rich }, s1.data.token);
  assert.equal((await bad({ card: { title: 'Help', actions: [{ type: 'call', label: 'SOS', value: '911' }] } })).status, 403);
  assert.equal((await bad({ card: { title: 'x', actions: [{ type: 'url', label: 'x', value: 'javascript:alert(1)' }] } })).status, 400);
  assert.equal((await bad({ card: { title: 'x', actions: [{ type: 'call', label: 'x', value: '+1 212 555 1234' }] } })).status, 400);
  assert.equal((await bad({ suggestions: ['1', '2', '3', '4', '5', '6'] })).status, 400);
  assert.equal((await bad({ location: { lat: 200, lng: 0 } })).status, 400);

  // live stream for the SENDER (receipts) and RECIPIENT (delivery)
  const listen = async (token: string, until: (buf: string) => boolean) => {
    const ctrl = new AbortController();
    const r = await fetch(`${base}/api/events?token=${encodeURIComponent(token)}`, { signal: ctrl.signal });
    const reader = r.body!.getReader();
    const done = (async () => { let b = ''; while (!until(b)) b += new TextDecoder().decode((await reader.read()).value); ctrl.abort(); return b; })();
    return { done }; // wrapped, so `await listen()` means "connected", not "finished"
  };
  const senderEvents = await listen(s1.data.token, (b) => b.includes('"status":"delivered"') && b.includes('"status":"read"'));
  const recipientEvents = await listen(s2.data.token, (b) => b.includes('event: message.new'));

  const sent = await call('POST', '/api/messages', { to: bNum, body: '', rich: {
    card: { title: 'Game night?', description: 'Friday 8pm', actions: [{ type: 'reply', label: "I'm in", value: "I'm in!" }, { type: 'location', label: 'Where', value: '51.5074,-0.1278' }] },
    suggestions: ['Yes', 'No', 'Maybe'], location: { lat: 51.5074, lng: -0.1278, label: 'My place' } } }, s1.data.token);
  assert.equal(sent.status, 200, JSON.stringify(sent.data));
  assert.equal(sent.data.rich.card.actions.length, 2);
  const rec = await recipientEvents.done;
  assert.ok(rec.includes('Game night?'));
  await call('POST', `/api/messages/${sent.data.id}/read`, {}, s2.data.token);
  const evs = await senderEvents.done;
  assert.ok(evs.includes('event: message.status'));

  const list = await call('GET', `/api/messages?with=${encodeURIComponent(bNum)}`, undefined, s1.data.token);
  assert.equal(list.data.messages[0].status, 'read');
  assert.deepEqual(list.data.messages[0].rich.suggestions, ['Yes', 'No', 'Maybe']);

  // voice note
  const up = await fetch(base + '/api/media?name=note.ogg', { method: 'POST', headers: { authorization: `Bearer ${s1.data.token}`, 'content-type': 'audio/ogg' }, body: Buffer.from('OggS') });
  const media = (await up.json()) as any;
  const vn = await call('POST', '/api/messages', { to: bNum, body: '', media: [media.id], rich: { voiceNote: { durationS: 4 } } }, s1.data.token);
  assert.equal(vn.data.rich.voiceNote.durationS, 4);

  // first support message -> greeting card with quick replies (RCS business chat style)
  await call('POST', '/api/messages', { to: '611', body: 'hello support' }, s2.data.token);
  const sup = await call('GET', '/api/messages', undefined, s2.data.token);
  const greet = sup.data.messages.find((m: any) => m.rich?.card?.title?.startsWith('Ticket #'));
  assert.ok(greet, 'greeting card');
  assert.ok(greet.rich.suggestions.includes('Account help'));
  // second message doesn't greet again
  await call('POST', '/api/messages', { to: '611', body: 'still there?' }, s2.data.token);
  const again = (await call('GET', '/api/messages', undefined, s2.data.token)).data.messages.filter((m: any) => m.rich?.card?.title?.startsWith('Ticket #'));
  assert.equal(again.length, 1);
});
