import { test } from 'node:test';
import assert from 'node:assert/strict';
import { writeFileSync, mkdtempSync } from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import type { AddressInfo } from 'node:net';
import { splitArgs, transcribe } from '../src/transcribe.ts';
import { createApp } from '../src/app.ts';
import { openDb } from '../src/db.ts';

// Fake "whisper": prints a whisper.cpp-style line containing the file name.
const FAKE = `"${process.execPath}" -e "console.log('[00:00.000 --> 00:01.500]   hello from ' + require('path').basename(process.argv[1]))" {file}`;

test('splitArgs + transcribe', async () => {
  assert.deepEqual(splitArgs(`a "b c" 'd e' {file}`), ['a', 'b c', 'd e', '{file}']);
  assert.equal(await transcribe(FAKE, '/x/msg.wav'), 'hello from msg.wav');
  assert.equal(await transcribe('definitely-not-a-real-command-xyz {file}', 'a.wav'), null);
});

test('voicemail gets transcribed and its audio can be downloaded by the bridge', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'lpvm-'));
  const wav = join(dir, 'vm1.wav');
  writeFileSync(wav, Buffer.from('RIFF....WAVEfake'));
  const db = openDb(':memory:');
  const app = createApp({ port: 0, dbPath: ':memory:', secret: 's', countries: ['US'], defaultCountry: 'US', usAreaCodes: ['202'],
    maxNumbersPerUser: 3, serviceKey: 'k', sipDomain: 'd', sipWssUrl: 'w', eslHost: '', eslPort: 0, eslPassword: '',
    adminUsers: [], botSip: '', botIps: [], whisperCmd: FAKE, mediaDir: dir }, db);
  db.prepare("INSERT INTO users (id, username, display_name, pass_hash, country, created_at) VALUES (1, 'u', 'U', 'x', 'US', 0)").run();
  db.prepare("INSERT INTO numbers (e164, user_id, kind, is_primary, created_at) VALUES ('+12025550142', 1, 'user', 1, 0)").run();
  await new Promise<void>((r) => app.server.listen(0, () => r()));
  const base = `http://127.0.0.1:${(app.server.address() as AddressInfo).port}`;

  app.handleFsEvent({ 'Event-Subclass': 'vm::maintenance', 'VM-Action': 'leave-message', 'VM-User': '12025550142',
    'VM-Caller-ID-Number': '12025550177', 'VM-File-Path': wav, 'VM-Message-Len': '3' });
  let t: any;
  for (let i = 0; i < 50 && !t?.transcript; i++) {
    await new Promise((r) => setTimeout(r, 50));
    t = db.prepare('SELECT * FROM voicemails').get();
  }
  assert.equal(t.transcript, 'hello from vm1.wav');

  const audio = await fetch(`${base}/api/voicemail/${t.id}/audio`, { headers: { 'x-service-key': 'k' } });
  assert.equal(audio.status, 200);
  assert.equal(Buffer.from(await audio.arrayBuffer()).toString(), 'RIFF....WAVEfake');
  assert.equal((await fetch(`${base}/api/voicemail/${t.id}/audio`)).status, 401);
  app.server.close();
});
