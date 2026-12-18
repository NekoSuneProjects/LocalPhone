import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer } from 'node:http';
import { generateKeyPairSync, createVerify } from 'node:crypto';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { signJwt, eventToPush } from '../src/push.ts';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';

const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
const pem = privateKey.export({ type: 'pkcs8', format: 'pem' }).toString();

test('JWT is RS256-signed and verifiable', () => {
  const jwt = signJwt({ client_email: 'svc@x.iam', private_key: pem, project_id: 'p' }, 1000);
  const [h, c, sig] = jwt.split('.');
  assert.ok(createVerify('RSA-SHA256').update(`${h}.${c}`).verify(publicKey, Buffer.from(sig!, 'base64url')));
  const claims = JSON.parse(Buffer.from(c!, 'base64url').toString());
  assert.equal(claims.iss, 'svc@x.iam');
  assert.equal(claims.exp, 4600);
});

test('eventToPush', () => {
  assert.equal(eventToPush({ type: 'typing', data: {} }), null);
  assert.equal(eventToPush({ type: 'message.new', data: { muted: true } }), null);
  const m = eventToPush({ type: 'message.new', data: { from: '+1', fromName: 'A', fromDisplay: '+1 x', body: 'hi' } })!;
  assert.equal(m.notification!.body, 'hi');
  const c = eventToPush({ type: 'call.incoming', data: { from: '+1', fromDisplay: 'x' } })!;
  assert.equal(c.notification, undefined); // data-only so the app can show a ringing screen
});

test('texts and incoming calls are pushed to registered devices; dead tokens removed', async (t) => {
  const sent: any[] = [];
  const fake = createServer(async (req, res) => {
    let body = '';
    for await (const c of req) body += c;
    if (req.url === '/token') { res.writeHead(200, { 'content-type': 'application/json' }); return res.end(JSON.stringify({ access_token: 'AT', expires_in: 3600 })); }
    const msg = JSON.parse(body).message;
    if (msg.token === 'dead-token-xxxxxxxxxxxxxxxx') { res.writeHead(404); return res.end('{"error":{"status":"NOT_FOUND"}}'); }
    sent.push({ auth: req.headers.authorization, msg });
    res.writeHead(200); res.end('{}');
  });
  await new Promise<void>((r) => fake.listen(0, () => r()));
  const fbase = `http://127.0.0.1:${(fake.address() as AddressInfo).port}`;
  const dir = mkdtempSync(join(tmpdir(), 'lpfcm-'));
  const saPath = join(dir, 'sa.json');
  writeFileSync(saPath, JSON.stringify({ client_email: 'svc@x', private_key: pem, project_id: 'proj', token_uri: `${fbase}/token` }));

  const db = openDb(':memory:');
  const app = createApp({ port: 0, dbPath: ':memory:', secret: 's', countries: ['US'], defaultCountry: 'US', usAreaCodes: ['202'], maxNumbersPerUser: 3,
    serviceKey: 'k', sipDomain: 'd', sipWssUrl: 'w', eslHost: '', eslPort: 0, eslPassword: '', adminUsers: [], botSip: '', botIps: [], whisperCmd: '',
    mediaDir: dir, authPerMinute: 100, usAreaCodePool: [], fcmServiceAccount: saPath, fcmBase: fbase }, db);
  await new Promise<void>((r) => app.server.listen(0, () => r()));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  t.after(() => { app.server.closeAllConnections(); app.server.close(); fake.closeAllConnections(); fake.close(); });
  const post = async (path: string, body: unknown, token?: string, extra: Record<string, string> = {}) => {
    const r = await fetch(base + path, { method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}), ...extra }, body: JSON.stringify(body) });
    return { status: r.status, data: (await r.json()) as any };
  };
  const a = await post('/api/register', { username: 'pusha', password: 'password123' });
  const b = await post('/api/register', { username: 'pushb', password: 'password123' });
  assert.equal(b.status, 200, JSON.stringify(b));
  const reg = await post('/api/push/register', { token: 'good-token-xxxxxxxxxxxxxxxx' }, b.data.token);
  assert.equal(reg.data.enabled, true, JSON.stringify(reg));
  await post('/api/push/register', { token: 'dead-token-xxxxxxxxxxxxxxxx' }, b.data.token);
  await post('/api/messages', { to: b.data.user.numbers[0].e164, body: 'ping' }, a.data.token);

  const xml = await fetch(base + '/api/fs/xml', { method: 'POST', headers: { 'content-type': 'application/x-www-form-urlencoded', 'x-service-key': 'k' },
    body: new URLSearchParams({ section: 'dialplan', 'Caller-Destination-Number': b.data.user.numbers[0].e164.slice(1), variable_sip_auth_username: a.data.user.numbers[0].e164.slice(1) }) });
  assert.equal(xml.status, 200);

  for (let i = 0; i < 50 && sent.length < 2; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(sent.length, 2);
  assert.equal(sent[0].auth, 'Bearer AT');
  const types = sent.map((s) => s.msg.data.type).sort();
  assert.deepEqual(types, ['call.incoming', 'message.new']);
  assert.equal(sent.find((s) => s.msg.data.type === 'message.new').msg.notification.body, 'ping');
  const dead = () => (db.prepare("SELECT COUNT(*) n FROM push_tokens WHERE token LIKE 'dead%'").get() as any).n;
  for (let i = 0; i < 100 && dead(); i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(dead(), 0);
  app.server.close();
  fake.close();
});
