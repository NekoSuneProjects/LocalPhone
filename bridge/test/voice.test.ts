import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SipUA, parseSip, userOf, displayOf } from '../src/voice/sip.ts';
import type { IncomingCall } from '../src/voice/sip.ts';
import { linearToUlaw, ulawToLinear, discordToPcmu, pcmuToDiscord, buildRtp, parseRtp } from '../src/voice/audio.ts';

test('G.711 u-law round trip and resampling sizes', () => {
  for (const v of [0, 100, -100, 1000, -1000, 12000, -32768, 32767]) {
    const back = ulawToLinear(linearToUlaw(v));
    assert.ok(Math.abs(back - v) <= Math.max(16, Math.abs(v) * 0.07), `${v} -> ${back}`);
  }
  const pcm = Buffer.alloc(3840);
  for (let i = 0; i < 960; i++) { const s = Math.round(8000 * Math.sin((i / 48) * 2 * Math.PI)); pcm.writeInt16LE(s, i * 4); pcm.writeInt16LE(s, i * 4 + 2); }
  const u = discordToPcmu(pcm);
  assert.equal(u.length, 160);
  const back = pcmuToDiscord(u);
  assert.equal(back.length, 3840);
  // 1 kHz tone survives (peak roughly preserved)
  let peak = 0;
  for (let i = 0; i < 960; i++) peak = Math.max(peak, Math.abs(back.readInt16LE(i * 4)));
  assert.ok(peak > 5000 && peak < 9000, String(peak));
  const p = parseRtp(buildRtp({ payloadType: 0, seq: 65535, timestamp: 123, ssrc: 9, payload: u, marker: true }))!;
  assert.deepEqual([p.payloadType, p.seq, p.timestamp, p.ssrc, p.marker, p.payload.length], [0, 65535, 123, 9, true, 160]);
});

test('SIP header helpers', () => {
  const m = parseSip('INVITE sip:12025550142@1.2.3.4 SIP/2.0\r\nf: "Neko Sune" <sip:12025550100@host>;tag=abc\r\nv: SIP/2.0/UDP x;branch=z9\r\nCSeq: 1 INVITE\r\n\r\n')!;
  assert.equal(m.method, 'INVITE');
  assert.equal(userOf(m.headers.find(([n]) => n === 'from')![1]), '12025550100');
  assert.equal(displayOf(m.headers.find(([n]) => n === 'from')![1]), 'Neko Sune');
});

const mk = async () => {
  const ua = new SipUA({ bindHost: '127.0.0.1', port: 0, publicHost: '127.0.0.1', proxyHost: '127.0.0.1', proxyPort: 0 });
  await ua.start();
  return ua;
};

test('two SIP agents: call, ring, answer, audio both ways, hang up; reject; cancel', async () => {
  const server = await mk(); // stands in for FreeSWITCH
  const client = await mk(); // the bot
  client.cfg.proxyPort = server.cfg.port;

  // 1. answered call with audio
  let incoming!: IncomingCall;
  server.once('invite', (inc: IncomingCall) => { incoming = inc; setTimeout(() => inc.accept(), 50); });
  const p = client.call('12025550142', '12025550177', 'Neko');
  const out = await p;
  assert.equal(incoming.toUser, '12025550177');
  assert.equal(incoming.fromUser, '12025550142');
  assert.equal(incoming.fromName, 'Neko');

  const gotAtServer = new Promise<Buffer>((r) => { incoming.call.rtp.onAudio = r; });
  const gotAtClient = new Promise<Buffer>((r) => { out.rtp.onAudio = r; });
  out.rtp.push(Buffer.alloc(160, 0x11));
  incoming.call.rtp.push(Buffer.alloc(160, 0x22));
  assert.ok((await gotAtServer).length === 160);
  assert.ok((await gotAtClient).length === 160);

  const ended = new Promise((r) => incoming.call.once('ended', r));
  out.hangup();
  assert.equal(await ended, 'remote hangup');

  // 2. rejected (busy)
  server.once('invite', (inc: IncomingCall) => inc.reject(486, 'Busy Here'));
  await assert.rejects(client.call('12025550142', '12025550178', 'Neko'), /486/);

  // 3. caller cancels while ringing
  const cancelled = new Promise<string>((r) => server.once('invite', (inc: IncomingCall) => inc.call.once('ended', r)));
  const pending = client.call('12025550142', '12025550179', 'Neko');
  pending.catch(() => {});
  await new Promise((r) => setTimeout(r, 100));
  [...client.calls.values()][0]!.hangup();
  assert.equal(await cancelled, 'caller cancelled');

  client.stop();
  server.stop();
});
