// Test stand-in for FreeSWITCH: lets two copies of the app call each other on this PC (signalling only, media goes direct).
//   node integration_test/sip_relay.mjs      (needs `npm install` in ../bridge for the "ws" package)
import { createRequire } from 'node:module';
const { WebSocketServer } = createRequire(new URL('../../bridge/package.json', import.meta.url))('ws');
const users = new Map(); // number -> socket
const userOf = (h) => /sip:([^@;>]+)/.exec(h ?? '')?.[1];
const get = (m, name) => new RegExp(`^${name}: *(.*)$`, 'im').exec(m)?.[1].trim();
const all = (m, name) => [...m.matchAll(new RegExp(`^${name}: *(.*)$`, 'gim'))].map((x) => x[0].trim());
const branches = new Map(); // Via branch -> socket that sent the request
const reinviters = new Map(); // Call-ID -> last INVITE, so the test can ask for a refresh

new WebSocketServer({ port: 8798, handleProtocols: () => 'sip' }).on('connection', (ws) => {
  ws.on('message', (raw) => {
    const m = raw.toString();
    if (!m.trim()) return;
    const first = m.split('\r\n', 1)[0];
    if (first.startsWith('SIP/2.0')) { // response: back to whoever sent the request
      const b = /branch=([^;\s]+)/.exec(get(m, 'Via'))?.[1];
      branches.get(b)?.send(m);
      return;
    }
    const method = first.split(' ')[0];
    if (method === 'REGISTER') {
      users.set(userOf(get(m, 'From')), ws);
      const c = get(m, 'Contact');
      const to = get(m, 'To');
      ws.send(['SIP/2.0 200 OK', ...all(m, 'Via'), `From: ${get(m, 'From')}`, `To: ${/tag=/.test(to) ? to : to + ';tag=srv'}`, `Call-ID: ${get(m, 'Call-ID')}`, `CSeq: ${get(m, 'CSeq')}`,
        ...(c ? [`Contact: ${c.replace(/;expires=\d+/, '')};expires=600`] : []), 'Content-Length: 0', '', ''].join('\r\n'));
      return;
    }
    branches.set(/branch=([^;\s]+)/.exec(get(m, 'Via'))?.[1], ws);
    const target = [...users].find(([, s]) => s !== ws)?.[1]; // two phones only: everything goes to the other one
    if (method === 'INVITE') console.log('INVITE', userOf(get(m, 'From')), '->', userOf(get(m, 'To')), '| video line:', /m=video [1-9]/.test(m));
    target?.send(m);
  });
});
console.log('relay ready on ws://127.0.0.1:8798');
