import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';

test('Alexa skill handler talks to the LocalPhone API', async (t) => {
  const app = createApp({ port: 0, dbPath: ':memory:', secret: 's', countries: ['US'], defaultCountry: 'US', usAreaCodes: ['202'], maxNumbersPerUser: 3,
    serviceKey: 'k', sipDomain: 'd', sipWssUrl: 'w', eslHost: '', eslPort: 0, eslPassword: '', adminUsers: [], botSip: '', botIps: [], whisperCmd: '',
    mediaDir: mkdtempSync(join(tmpdir(), 'lpalexa-')), authPerMinute: 100, usAreaCodePool: [], fcmServiceAccount: '', fcmBase: '', oauthRedirects: [] }, openDb(':memory:'));
  await new Promise<void>((r) => app.server.listen(0, () => r()));
  t.after(() => { app.server.closeAllConnections(); app.server.close(); });
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;
  process.env.LOCALPHONE_URL = base;
  const { handler } = await import('../../integrations/alexa/lambda/index.mjs' as string);

  const post = async (path: string, body: unknown, token?: string) => (await (await fetch(base + path, {
    method: 'POST', headers: { 'content-type': 'application/json', ...(token ? { authorization: `Bearer ${token}` } : {}) }, body: JSON.stringify(body) })).json()) as any;
  const me = await post('/api/register', { username: 'alexa_user', password: 'password123' });
  const sam = await post('/api/register', { username: 'sam', password: 'password123' });
  await post('/api/contacts', { number: sam.user.numbers[0].e164, name: 'Sam' }, me.token);
  await post('/api/messages', { to: me.user.numbers[0].e164, body: 'call me later' }, sam.token);
  const tok = (await post('/api/tokens', { name: 'alexa' }, me.token)).token;

  const ask = (request: any) => handler({ request, context: { System: { user: { accessToken: tok } } } });
  const say = (r: any) => r.response.outputSpeech.text as string;

  assert.equal((await handler({ request: { type: 'LaunchRequest' }, context: { System: { user: {} } } })).response.card.type, 'LinkAccount');
  assert.match(say(await ask({ type: 'LaunchRequest' })), /1 unread text/);
  assert.match(say(await ask({ type: 'IntentRequest', intent: { name: 'ReadMessagesIntent' } })), /From Sam: call me later/);
  assert.match(say(await ask({ type: 'IntentRequest', intent: { name: 'SummaryIntent' } })), /no new texts/);
  const sent = await ask({ type: 'IntentRequest', intent: { name: 'SendTextIntent', slots: { contact: { value: 'sam' }, message: { value: 'on my way' } } } });
  assert.equal(say(sent), 'Sent to Sam.');
  const samInbox = await (await fetch(`${base}/api/messages`, { headers: { authorization: `Bearer ${sam.token}` } })).json() as any;
  assert.equal(samInbox.messages[0].body, 'on my way');
  assert.match(say(await ask({ type: 'IntentRequest', intent: { name: 'CheckVoicemailIntent' } })), /no new voicemails/);
});
