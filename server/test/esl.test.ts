import { test } from 'node:test';
import assert from 'node:assert/strict';
import { EslParser, parseHeaders } from '../src/esl.ts';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';

test('ESL parser handles split chunks and event bodies', () => {
  const body = 'Event-Name: CUSTOM\nEvent-Subclass: vm%3A%3Amaintenance\nVM-Action: leave-message\nVM-User: 12025550142\n\n';
  const wire = `Content-Type: auth/request\n\nContent-Length: ${Buffer.byteLength(body)}\nContent-Type: text/event-plain\n\n${body}`;
  const got: [Record<string, string>, string][] = [];
  const p = new EslParser((h, b) => got.push([h, b]));
  for (let i = 0; i < wire.length; i += 7) p.push(Buffer.from(wire.slice(i, i + 7)));
  assert.equal(got.length, 2);
  assert.equal(got[0]![0]['Content-Type'], 'auth/request');
  const ev = parseHeaders(got[1]![1], true);
  assert.equal(ev['Event-Subclass'], 'vm::maintenance');
  assert.equal(ev['VM-User'], '12025550142');
});

test('FreeSWITCH events become voicemail.new / call.missed / support events', async () => {
  const db = openDb(':memory:');
  const app = createApp({ port: 0, dbPath: ':memory:', secret: 's', countries: ['US'], defaultCountry: 'US', usAreaCodes: ['202'],
    maxNumbersPerUser: 3, serviceKey: 'k', sipDomain: 'd', sipWssUrl: 'w', eslHost: '', eslPort: 0, eslPassword: '', adminUsers: [], botSip: '', botIps: [], whisperCmd: '', mediaDir: 'data/test-media' }, db);
  db.prepare("INSERT INTO users (id, username, display_name, pass_hash, country, created_at) VALUES (1, 'u', 'U', 'x', 'US', 0)").run();
  db.prepare("INSERT INTO numbers (e164, user_id, kind, is_primary, created_at) VALUES ('+12025550142', 1, 'user', 1, 0)").run();
  db.prepare("INSERT INTO linked_accounts (user_id, platform, platform_user_id, created_at) VALUES (1, 'discord', '99', 0)").run();


  app.server.listen(0);
  await new Promise((r) => app.server.once('listening', r));
  const port = (app.server.address() as any).port;
  const ctrl = new AbortController();
  const stream = await fetch(`http://127.0.0.1:${port}/api/bridge/events`, { headers: { 'x-service-key': 'k' }, signal: ctrl.signal });
  const reader = stream.body!.getReader();
  const collect = (async () => {
    let buf = '';
    while ((buf.match(/^event:/gm) ?? []).length < 3) buf += new TextDecoder().decode((await reader.read()).value);
    return buf;
  })();

  app.handleFsEvent({ 'Event-Name': 'CUSTOM', 'Event-Subclass': 'vm::maintenance', 'VM-Action': 'leave-message', 'VM-User': '12025550142',
    'VM-Caller-ID-Number': '12025550177', 'VM-File-Path': '/tmp/x.wav', 'VM-Message-Len': '12' });
  app.handleFsEvent({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE', variable_lp_to: '+12025550142', variable_lp_from: '+12025550177' });
  app.handleFsEvent({ 'Event-Name': 'CHANNEL_HANGUP_COMPLETE', variable_lp_to: '+12025550142', variable_lp_from: '+1', variable_last_bridge_to: 'abc' });
  app.handleFsEvent({ 'Event-Name': 'CUSTOM', 'Event-Subclass': 'vm::maintenance', 'VM-Action': 'leave-message', 'VM-User': '12025550100',
    'VM-Caller-ID-Number': '12025550142', 'VM-File-Path': '/tmp/s.wav', 'VM-Message-Len': '5' });

  const text = await collect;
  ctrl.abort();
  app.server.closeAllConnections();
  app.server.close();
  assert.ok(text.includes('event: voicemail.new') && text.includes('"durationS":12') && text.includes('"platformUserId":"99"'));
  assert.equal((text.match(/event: call\.missed/g) ?? []).length, 1);
  assert.ok(text.includes('event: support.message') && text.includes('Support voicemail'));
  assert.equal((db.prepare('SELECT COUNT(*) n FROM voicemails').get() as any).n, 2);
});
