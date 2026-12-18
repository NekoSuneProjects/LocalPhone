import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createServer as createHttp } from 'node:http';
import { createServer as createTcp } from 'node:net';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';
import { startEsl } from '../src/esl.ts';

test('API tokens, summary, webhooks, OAuth (Alexa), click-to-call via ESL', async (t) => {
  // Fake FreeSWITCH event socket
  const commands: string[] = [];
  const fakeFs = createTcp((sock) => {
    sock.write('Content-Type: auth/request\n\n');
    let buf = '';
    sock.on('data', (d) => {
      buf += d.toString();
      let i: number;
      while ((i = buf.indexOf('\n\n')) >= 0) {
        const cmd = buf.slice(0, i);
        buf = buf.slice(i + 2);
        if (cmd.startsWith('auth ')) sock.write(cmd === 'auth ClueCon' ? 'Content-Type: command/reply\nReply-Text: +OK accepted\n\n' : 'Content-Type: command/reply\nReply-Text: -ERR invalid\n\n');
        else if (cmd.startsWith('event ')) sock.write('Content-Type: command/reply\nReply-Text: +OK event listener enabled plain\n\n');
        else if (cmd.startsWith('api ')) {
          commands.push(cmd.slice(4));
          const body = '+OK 1234-uuid\n';
          sock.write(`Content-Type: api/response\nContent-Length: ${body.length}\n\n${body}`);
        }
      }
    });
  });
  await new Promise<void>((r) => fakeFs.listen(0, '127.0.0.1', () => r()));

  // Fake webhook receiver (Home Assistant)
  const hooks: any[] = [];
  const hookSrv = createHttp(async (req, res) => {
    let b = '';
    for await (const c of req) b += c;
    hooks.push(JSON.parse(b));
    res.end('ok');
  });
  await new Promise<void>((r) => hookSrv.listen(0, () => r()));
  const hookUrl = `http://127.0.0.1:${(hookSrv.address() as AddressInfo).port}/api/webhook/lp`;

  const app = createApp({ port: 0, dbPath: ':memory:', secret: 's', countries: ['US'], defaultCountry: 'US', usAreaCodes: ['202'], maxNumbersPerUser: 3,
    serviceKey: 'k', sipDomain: 'lp.test', sipWssUrl: 'w', eslHost: '', eslPort: 0, eslPassword: '', adminUsers: [], botSip: '', botIps: [], whisperCmd: '',
    mediaDir: mkdtempSync(join(tmpdir(), 'lpint-')), authPerMinute: 100, usAreaCodePool: [], fcmServiceAccount: '', fcmBase: '', webhookAllowPrivate: true,
    oauthRedirects: ['https://pitangui.amazon.com/', 'https://layla.amazon.com/'] }, openDb(':memory:'));
  await new Promise<void>((r) => app.server.listen(0, () => r()));
  const esl = startEsl({ host: '127.0.0.1', port: (fakeFs.address() as AddressInfo).port, password: 'ClueCon', onEvent: () => {} });
  app.setEsl(esl);
  t.after(() => { esl.stop(); app.server.closeAllConnections(); app.server.close(); fakeFs.close(); hookSrv.closeAllConnections(); hookSrv.close(); });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  const call = async (method: string, path: string, body?: unknown, token?: string) => {
    const r = await fetch(base + path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: body ? JSON.stringify(body) : undefined });
    return { status: r.status, data: (await r.json()) as any };
  };

  const a = await call('POST', '/api/register', { username: 'ha_user', password: 'password123' });
  const b = await call('POST', '/api/register', { username: 'friend', password: 'password123' });
  const aNum = a.data.user.numbers[0].e164, bNum = b.data.user.numbers[0].e164;

  // long-lived token works like a login
  const tok = await call('POST', '/api/tokens', { name: 'Home Assistant' }, a.data.token);
  assert.match(tok.data.token, /^lpat_/);
  assert.equal((await call('GET', '/api/me', undefined, tok.data.token)).data.username, 'ha_user');
  assert.equal((await call('GET', '/api/me', undefined, 'lpat_wrong')).status, 401);

  // webhook + summary
  assert.equal((await call('POST', '/api/settings', { webhookUrl: 'ftp://x' }, a.data.token)).status, 400);
  await call('POST', '/api/settings', { webhookUrl: hookUrl }, a.data.token);
  await call('POST', '/api/messages', { to: aNum, body: 'dinner?' }, b.data.token);
  for (let i = 0; i < 50 && !hooks.length; i++) await new Promise((r) => setTimeout(r, 20));
  assert.equal(hooks[0].type, 'message.new');
  assert.equal(hooks[0].data.body, 'dinner?');
  const sum = await call('GET', '/api/summary', undefined, tok.data.token);
  assert.equal(sum.data.unreadTexts, 1);
  assert.equal(sum.data.lastText.body, 'dinner?');

  // OAuth implicit grant (Alexa account linking)
  const q = new URLSearchParams({ client_id: 'alexa', response_type: 'token', state: 'xyz', redirect_uri: 'https://pitangui.amazon.com/api/skill/link/ABC' });
  const page = await fetch(`${base}/oauth/authorize?${q}`);
  assert.equal(page.status, 200);
  assert.ok((await page.text()).includes('Allow <b>alexa</b>'));
  const evil = new URLSearchParams({ ...Object.fromEntries(q), redirect_uri: 'https://evil.example/steal' });
  assert.equal((await fetch(`${base}/oauth/authorize?${evil}`)).status, 400);
  const bad = await fetch(`${base}/oauth/authorize`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...Object.fromEntries(q), username: 'ha_user', password: 'nope' }) });
  assert.equal(bad.status, 401);
  const ok = await fetch(`${base}/oauth/authorize`, { method: 'POST', redirect: 'manual', headers: { 'content-type': 'application/x-www-form-urlencoded' },
    body: new URLSearchParams({ ...Object.fromEntries(q), username: 'ha_user', password: 'password123' }) });
  assert.equal(ok.status, 302);
  const loc = new URL(ok.headers.get('location')!);
  assert.ok(loc.href.startsWith('https://pitangui.amazon.com/api/skill/link/ABC#'));
  const frag = new URLSearchParams(loc.hash.slice(1));
  assert.equal(frag.get('state'), 'xyz');
  assert.equal((await call('GET', '/api/summary', undefined, frag.get('access_token')!)).status, 200);

  // click-to-call through ESL originate
  for (let i = 0; i < 50 && !(await esl.api('status')).startsWith('+OK'); i++) await new Promise((r) => setTimeout(r, 20));
  commands.length = 0;
  assert.equal((await call('POST', '/api/calls/click-to-call', { to: '911' }, a.data.token)).status, 403);
  const c2c = await call('POST', '/api/calls/click-to-call', { to: bNum }, a.data.token);
  assert.equal(c2c.status, 200, JSON.stringify(c2c));
  assert.equal(commands.length, 1);
  assert.ok(commands[0]!.startsWith('originate {') && commands[0]!.includes(`user/${aNum.slice(1)}@lp.test ${bNum.slice(1)} XML localphone`), commands[0]);
});
