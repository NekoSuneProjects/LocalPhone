import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import type { AddressInfo } from 'node:net';
import { createApp } from '../../server/src/app.ts';
import { openDb } from '../../server/src/db.ts';
import { LocalPhoneApi } from '../src/core/api.ts';
import type { LpEvent } from '../src/core/api.ts';
import { Bridge } from '../src/core/bridge.ts';
import type { Adapter } from '../src/core/bridge.ts';
import { handleTextCommand } from '../src/core/textCommands.ts';

const { server } = createApp(
  { port: 0, dbPath: ':memory:', secret: 't', countries: ['US', 'GB'], defaultCountry: 'US', usAreaCodes: ['202'], maxNumbersPerUser: 3, serviceKey: 'k', sipDomain: 'lp.test', sipWssUrl: 'wss://lp.test:7443', eslHost: '', eslPort: 0, eslPassword: '', adminUsers: [], botSip: '', botIps: [], whisperCmd: '', mediaDir: 'data/test-media' },
  openDb(':memory:'),
);
let bridge: Bridge;
const inbox: { platform: string; user: string; ev: LpEvent }[] = [];
const support: LpEvent[] = [];

class FakeAdapter implements Adapter {
  platform: string;
  constructor(p: string) { this.platform = p; }
  async start() {}
  async deliver(user: string, ev: LpEvent) { inbox.push({ platform: this.platform, user, ev }); }
  async postSupport(ev: LpEvent) { if (this.platform === 'discord') support.push(ev); }
}

before(async () => {
  await new Promise<void>((r) => server.listen(0, () => r()));
  bridge = new Bridge(new LocalPhoneApi(`http://127.0.0.1:${(server.address() as AddressInfo).port}`, 'k'));
  bridge.add(new FakeAdapter('discord'));
  bridge.add(new FakeAdapter('matrix'));
  await bridge.start();
  await new Promise((r) => setTimeout(r, 200)); // let the event stream connect
});
after(async () => {
  await bridge.stop();
  server.closeAllConnections();
  await new Promise<void>((r) => server.close(() => r()));
});

const waitFor = async (fn: () => boolean) => {
  for (let i = 0; i < 50 && !fn(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.ok(fn(), 'timed out ' + JSON.stringify(inbox.map((m) => m.ev.data)));
};

test('Discord user texts a Matrix user; support tickets and emergency block work through the bridge', async () => {
  const c = bridge.commands;
  const dc = { platform: 'discord', platformUserId: '111' };
  const mx = { platform: 'matrix', platformUserId: '@m:example.org' };

  const r1 = await c.register(dc, 'Neko', 'US');
  assert.ok(r1.ok && r1.text.includes('+1 (202) 555-01'), r1.text);
  const r2 = await handleTextCommand(c, '!register GB', { account: mx, displayName: 'm', inSupportRoom: false });
  assert.ok(r2?.ok && r2.text.includes('+44'), r2?.text);

  const mxNum = (r2!.text.match(/\+44 [\d ]+/)![0]).replace(/\s/g, '');
  const sent = await c.text(dc, mxNum, 'hello matrix');
  assert.ok(sent.ok, sent.text);
  await waitFor(() => inbox.some((m) => m.platform === 'matrix' && m.ev.data.body === 'hello matrix'));

  const em = await handleTextCommand(c, '!text 911 help', { account: mx, displayName: 'm', inSupportRoom: false });
  assert.ok(!em!.ok && em!.text.includes("can't call emergency"), em!.text);
  const call = await c.checkCall(dc, '+1 999');
  assert.equal(call.kind, 'emergency');

  await handleTextCommand(c, '!support my number broke', { account: mx, displayName: 'm', inSupportRoom: false });
  await waitFor(() => support.some((s) => s.data.body === 'my number broke'));

  const notStaff = await handleTextCommand(c, `!reply ${mxNum} hi`, { account: dc, displayName: 'x', inSupportRoom: false });
  assert.equal(notStaff, null);
  const staff = await handleTextCommand(c, `!reply ${mxNum} we fixed it`, { account: dc, displayName: 'Mod', inSupportRoom: true });
  assert.ok(staff!.ok, staff!.text);
  await waitFor(() => inbox.some((m) => m.platform === 'matrix' && m.ev.data.body === 'we fixed it' && String(m.ev.data.fromName).includes('Support')));

  // groups + MMS through the bridge
  const g = await handleTextCommand(c, `!group create Pals ${mxNum}`, { account: dc, displayName: 'Neko', inSupportRoom: false });
  assert.ok(g!.ok, g!.text);
  const gid = Number(/id \*\*(\d+)\*\*/.exec(g!.text)![1]);
  const mediaId = await c.upload(dc, Buffer.from('GIF89a'), 'image/gif', 'wave.gif');
  const gs = await c.groupText(dc, gid, 'hello pals', [mediaId]);
  assert.ok(gs.ok, gs.text);
  await waitFor(() => inbox.some((m) => m.platform === 'matrix' && m.ev.data.groupName === 'Pals' && m.ev.data.media?.[0]?.name === 'wave.gif'));
  const list = await handleTextCommand(c, '!groups', { account: mx, displayName: 'm', inSupportRoom: false });
  assert.ok(list!.text.includes('Pals'));

  const unl = await c.me({ platform: 'discord', platformUserId: 'nobody' });
  assert.ok(!unl.ok && unl.text.includes('register'));
});

test('generic relay adapter (Root, Fluxer, ...): commands in, DMs out', async () => {
  const { RelayHub } = await import('../src/adapters/relay.ts');
  const hub = new RelayHub('relay-key-0123456789', 0, '127.0.0.1');
  const root = hub.adapter('root');
  bridge.add(root);
  await root.start(bridge);
  const base = `http://127.0.0.1:${hub.port}/relay/root`;
  const cmd = async (userId: string, text: string, key = 'relay-key-0123456789') => {
    const r = await fetch(`${base}/command`, { method: 'POST', headers: { 'x-relay-key': key, 'content-type': 'application/json' }, body: JSON.stringify({ userId, displayName: userId, text }) });
    return { status: r.status, data: (await r.json()) as any };
  };
  assert.equal((await cmd('r1', 'register', 'wrong-key-0123456789')).status, 401);
  const reg = await cmd('r1', 'register GB');
  assert.ok(reg.data.ok && reg.data.reply.includes('+44'), reg.data.reply);
  const rootNum = reg.data.reply.match(/\+44 [\d ]+/)[0].replace(/\s/g, '');

  const ctrl = new AbortController();
  const es = await fetch(`${base}/events`, { headers: { 'x-relay-key': 'relay-key-0123456789' }, signal: ctrl.signal });
  const reader = es.body!.getReader();
  const got = (async () => { let b = ''; while (!b.includes('hi root')) b += new TextDecoder().decode((await reader.read()).value); return b; })();
  const sent = await bridge.commands.text({ platform: 'discord', platformUserId: '111' }, rootNum, 'hi root');
  assert.ok(sent.ok, sent.text);
  const evText = await got;
  assert.ok(evText.includes('"platformUserId":"r1"'));
  ctrl.abort();
  assert.ok((await cmd('r1', '!text 999 help')).data.reply.includes("can't call emergency"));
  await hub.close();
});
