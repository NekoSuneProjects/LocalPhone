// Three real browsers call each other through the real Docker stack.
import { spawn, execFileSync } from 'node:child_process';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
const base = 'https://localhost:8443', sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const dir = mkdtempSync(join(tmpdir(), 'lpweb-')); let ok = true;
const fscli = (x) => execFileSync('docker', ['compose', 'exec', '-T', 'freeswitch', 'fs_cli', '-p', process.env.ESL, '-x', x]).toString();
const reg = async (username) => { const r = await (await fetch(base + '/api/register', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ username, password: 'password123' }) })).json(); if (!r.token) throw new Error(JSON.stringify(r)); return { t: r.token, n: r.user.numbers[0].e164 }; };
const chromes = []; process.on('exit', () => chromes.forEach((c) => c.kill()));
let port = 9381;
async function open(name, token) {
  const cport = port++;
  chromes.push(spawn('google-chrome', ['--headless=new', '--no-sandbox', '--ignore-certificate-errors', '--remote-debugging-port=' + cport, '--user-data-dir=' + join(dir, name), '--no-first-run', '--use-fake-device-for-media-stream', '--use-fake-ui-for-media-stream', '--autoplay-policy=no-user-gesture-required', '--disable-background-timer-throttling', '--disable-renderer-backgrounding', 'about:blank'], { stdio: 'ignore' }));
  let p; for (let i = 0; i < 60 && !p; i++) { await sleep(300); p = await fetch(`http://127.0.0.1:${cport}/json`).then((r) => r.json()).then((l) => l.find((x) => x.type === 'page')).catch(() => null); }
  const ws = new WebSocket(p.webSocketDebuggerUrl); await new Promise((r) => { ws.onopen = r; });
  let id = 0; const logs = []; const wait = new Map();
  ws.onmessage = (e) => { const m = JSON.parse(e.data); if (m.id) wait.get(m.id)(m.result); if (m.method === 'Log.entryAdded') logs.push(m.params.entry.text + ' ' + (m.params.entry.url || '')); if (m.method === 'Network.webSocketFrameSent' || m.method === 'Network.webSocketFrameReceived') logs.push(m.method.slice(21) + ' ' + m.params.response.payloadData.slice(0, 700)); if ((m.method || '').startsWith?.('Network.webSocket') && m.params.errorMessage) logs.push(m.params.errorMessage); if (m.method === 'Runtime.exceptionThrown') console.log('SCRIPT ERROR', name, m.params.exceptionDetails.exception?.description); };
  const cdp = (method, params = {}) => new Promise((r) => { wait.set(++id, r); ws.send(JSON.stringify({ id, method, params })); });
  const js = async (x) => { const r = await cdp('Runtime.evaluate', { expression: x, awaitPromise: true, returnByValue: true, userGesture: true }); if (r.exceptionDetails) console.log('JS', name, x, r.exceptionDetails.exception?.description); return r.result?.value; };
  const until = async (what, x, ms = 15000) => { const t0 = Date.now(); while (Date.now() - t0 < ms) { if (await js(x)) { console.log(`ok   ${name}: ${what} (${Date.now() - t0} ms)`); return true; } await sleep(40); } ok = false; console.log('FAIL', name, what, '|', await js(`$('cState').textContent + ' / ' + $('cNote').textContent`)); return false; };
  await cdp('Runtime.enable'); await cdp('Log.enable'); await cdp('Network.enable'); await cdp('Page.enable'); await cdp('Page.navigate', { url: base }); await sleep(1000);
  await js(`localStorage.setItem('lp.token', ${JSON.stringify(token)}); location.reload(); 1`); await sleep(1500);
  if (!await until('ready for calls', `$('phState').textContent.includes('Ready')`)) { console.log('PAGE', await js(`$('phState').textContent + ' | ' + $('me').textContent + ' | ' + location.href + ' | secure ' + isSecureContext`), '| log', logs.slice(-25).join('\n')); process.exit(1); }
  return { js, until, logs };
}
const chan = async (what, re, ms = 15000) => { const t0 = Date.now(); let o = ''; while (Date.now() - t0 < ms) { o = fscli('show channels'); if (re.test(o)) return console.log(`ok   server: ${what} (${Date.now() - t0} ms)`); await sleep(200); } ok = false; console.log('FAIL server', what, o); };
const peak = `(async () => { const el = $('raudio'); if (!el.srcObject) return 0; const c = new AudioContext(); const an = c.createAnalyser(); c.createMediaStreamSource(el.srcObject).connect(an); const d = new Float32Array(2048); let m = 0; for (let i = 0; i < 30; i++) { await new Promise((r) => setTimeout(r, 50)); an.getFloatTimeDomainData(d); for (const v of d) m = Math.max(m, Math.abs(v)); } c.close(); return m > 0.01; })()`;
const u = [await reg('trial_a'), await reg('trial_b'), await reg('trial_c')];
const [A, B, C] = [await open('a', u[0].t), await open('b', u[1].t), await open('c', u[2].t)];
const key = (p, k) => p.js(`$('cPad').click(); [...document.querySelectorAll('#cKeys button')].find((b) => b.textContent.trim().startsWith('${k}')).click(); $('cPad').click(); 1`);
const end = async (p) => { await p.js(`$('cEnd').click(); 1`); await p.until('call ended', `$('cMain').hidden`); await sleep(1500); };
for (let i = 0; i < 2; i++) {
  await A.js(`callNumber('${u[1].n}'); 1`); await B.until('RINGS after pressing Call', `!$('cMain').hidden && $('cState').textContent === 'Incoming call'`);
  if (!i) { const n = B.logs.length; await end(A); if (!await B.until('stops ringing when the caller hangs up', `$('cMain').hidden`, 6000)) { console.log('BLOG', B.logs.slice(Math.max(0, n - 4)).join('\nBLOG ').replace(/\r\n/g, ' ~ ')); console.log('BLOG A', A.logs.slice(-12).join('\nBLOG ').replace(/\r\n/g, ' ~ ')); } }
}
await B.js(`$('cAnswer').click(); 1`);
for (const p of [A, B]) { await p.until('in a call', `!$('cMain').hidden && $('cState').textContent === 'In a call'`); await p.until('hears the other side', peak); }
await C.js(`callNumber('${u[1].n}'); 1`);
await C.until('told: already in another call', `/already in another call/.test($('cNote').textContent)`);
await C.until('hears the voice', peak);
await chan('busy call goes to voicemail', /voicemail/, 25000);
await end(C); await end(A); await sleep(1000);
for (const [k, re] of [['3', /lp-support-3/], ['2', /lp-support-2/], ['1', /lp-support-1/]]) {
  await C.js(`callNumber('611'); 1`); await C.until('Support answers', `!$('cMain').hidden && $('cState').textContent === 'In a call'`);
  await sleep(2000); await key(C, k); await chan(`Support takes key ${k} while the voice talks`, re);
  await end(C);
}
await C.js(`callNumber('611'); 1`); await C.until('Support answers', `!$('cMain').hidden && $('cState').textContent === 'In a call'`); await sleep(1500); await key(C, '8'); await sleep(2500);
await key(C, '3'); await sleep(200); await chan('Support: wrong key, then 3', /lp-support-3/, 25000); await end(C);
await C.js(`callNumber('*86'); 1`); await C.until('voicemail answers', `!$('cMain').hidden && $('cState').textContent === 'In a call'`); await C.until('voicemail talks', peak); await end(C);
await C.js(`window.confirm = () => true; window.alert = (x) => { sessionStorage.said = x; }; $('burnBtn').click(); 1`);
await C.until('states to choose from', `[...document.querySelectorAll('dialog button')].some((b) => b.textContent.includes('Texas'))`);
await C.js(`[...document.querySelectorAll('dialog button')].find((b) => b.textContent.includes('Texas')).click(); 1`);
await C.until('Texas numbers', `[...document.querySelectorAll('dialog button')].some((b) => /555/.test(b.textContent))`);
await C.js(`[...document.querySelectorAll('dialog button')].find((b) => /555/.test(b.textContent)).click(); 1`);
await C.until('told the new number', `!!sessionStorage.said`); console.log('ok   ', await C.js(`sessionStorage.said`)); await sleep(4000);
await C.until('ready with the new number', `$('phState').textContent.includes('Ready')`);
await A.js(`$('cMain').hidden || $('cEnd').click(); 1`); await A.js(`callNumber('${u[2].n}'); 1`); await A.until('old number is gone', `/not in service/i.test(document.body.innerText)`);
await A.js(`document.querySelector('dialog[open]')?.close(); api('POST', '/api/calls/click-to-call', { to: '${u[1].n}' }).catch(() => {}); 1`); await A.until('click-to-call rings my own phone', `!$('cMain').hidden && $('cState').textContent === 'Incoming call'`);
await A.js(`$('cAnswer').click(); 1`); await B.until('click-to-call then rings the other person', `!$('cMain').hidden && $('cState').textContent === 'Incoming call'`);
console.log(ok ? 'ALL OK' : 'SOME FAILED'); process.exit(ok ? 0 : 1);
