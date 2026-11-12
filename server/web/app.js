'use strict';
const $ = (id) => document.getElementById(id);
let token = localStorage.getItem('lp.token');
let me = null, peer = null, all = [];

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  for (const k of kids) e.append(k);
  return e;
}
function alertBox(text) { $('dlgText').textContent = text; $('dlg').showModal(); }

async function api(method, path, body) {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && path !== '/api/login') { logout(); throw new Error('Please log in'); }
  if (!r.ok) throw Object.assign(new Error(j.error || 'Error ' + r.status), { data: j });
  return j;
}

function logout() { token = null; localStorage.removeItem('lp.token'); show(); }

async function show() {
  $('login').hidden = !!token;
  $('app').hidden = !token;
  if (!token) return;
  me = await api('GET', '/api/me');
  $('me').textContent = me.numbers.map((n) => `${n.flag || ''} ${n.display}`).join('  ·  ');
  await loadThreads();
  listen();
}

const mine = () => new Set(me.numbers.map((n) => n.e164));

async function loadThreads() {
  all = (await api('GET', '/api/messages')).messages;
  const seen = new Map();
  for (const m of all) {
    if (m.group_id) continue;
    const other = mine().has(m.from_e164) ? m.to_e164 : m.from_e164;
    if (!seen.has(other)) seen.set(other, m);
  }
  const box = $('threads');
  box.replaceChildren();
  for (const [other, m] of seen) {
    const unread = !m.read_at && !mine().has(m.from_e164);
    box.append(el('div', { className: 'thread' + (other === peer ? ' on' : ''), onclick: () => open(other) },
      el('span', { textContent: (unread ? '● ' : '') + other }), el('small', { textContent: m.deleted_at ? '(deleted)' : (m.body || '📎 Attachment') })));
  }
}

async function open(other) {
  peer = other;
  $('peer').textContent = other;
  for (const id of ['text', 'sendBtn', 'callBtn']) $(id).disabled = false;
  const { messages } = await api('GET', '/api/messages?with=' + encodeURIComponent(other));
  const box = $('msgs');
  box.replaceChildren();
  for (const m of messages) {
    const div = el('div', { className: 'm' + (mine().has(m.from_e164) ? ' out' : '') });
    for (const a of m.media || []) {
      const url = `/api/media/${a.id}?token=${encodeURIComponent(token)}`;
      div.append(a.mime.startsWith('image/') ? el('img', { src: url, alt: a.name }) : el('a', { href: url, textContent: '📎 ' + a.name, target: '_blank', rel: 'noopener' }));
    }
    div.append(document.createTextNode(m.deleted_at ? '(deleted)' : m.body + (m.edited_at ? ' (edited)' : '')));
    if (m.rich && !m.deleted_at) div.append(renderRich(m.rich));
    if (mine().has(m.from_e164)) div.append(el('small', { textContent: ' ' + ({ read: '✓✓ read', delivered: '✓✓', sent: '✓' }[m.status] || '') }));
    box.append(div);
    if (!m.read_at && !mine().has(m.from_e164)) api('POST', `/api/messages/${m.id}/read`).catch(() => {});
  }
  loadThreads();
}

// RCS-style content: cards, quick replies, location, voice notes (all built with textContent, never innerHTML).
const mapUrl = (lat, lng) => `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}`;
function renderRich(r) {
  const box = el('div');
  const quick = (text) => api('POST', '/api/messages', { to: peer, body: text }).then(() => open(peer)).catch((e) => alertBox(e.message));
  if (r.card) {
    const card = el('div', { style: 'border:1px solid #334155;border-radius:10px;padding:.5rem;margin-top:.4rem' }, el('b', { textContent: r.card.title }));
    if (r.card.description) card.append(el('div', { textContent: r.card.description }));
    for (const a of r.card.actions || []) {
      if (a.type === 'url') card.append(el('div', {}, el('a', { href: a.value, textContent: '🔗 ' + a.label, target: '_blank', rel: 'noopener noreferrer' })));
      else if (a.type === 'location') { const [la, lo] = a.value.split(','); card.append(el('div', {}, el('a', { href: mapUrl(la, lo), textContent: '📍 ' + a.label, target: '_blank', rel: 'noopener noreferrer' }))); }
      else if (a.type === 'call') card.append(el('button', { className: 'ghost', textContent: '📞 ' + a.label, onclick: () => api('POST', '/api/calls/click-to-call', { to: a.value }).then((x) => alertBox(x.message)).catch((e) => alertBox(e.message)) }));
      else card.append(el('button', { className: 'ghost', textContent: '↩ ' + a.label, onclick: () => quick(a.value) }));
    }
    box.append(card);
  }
  if (r.location) box.append(el('div', {}, el('a', { href: mapUrl(r.location.lat, r.location.lng), textContent: '📍 ' + (r.location.label || 'Shared location'), target: '_blank', rel: 'noopener noreferrer' })));
  if (r.voiceNote) box.append(el('div', { textContent: `🎤 Voice note (${r.voiceNote.durationS}s)` }));
  if (r.suggestions?.length) {
    const chips = el('div', { style: 'display:flex;gap:.3rem;flex-wrap:wrap;margin-top:.4rem' });
    for (const s of r.suggestions) chips.append(el('button', { className: 'ghost', textContent: s, onclick: () => quick(s) }));
    box.append(chips);
  }
  return box;
}

async function check(number) {
  const r = await api('POST', '/api/dial/check', { input: number });
  if (r.kind === 'emergency') { alertBox('🚨 ' + r.message + ' Use a real phone now.'); return null; }
  if (r.kind === 'invalid') { alertBox(r.message || 'Not in the LocalPhone network.'); return null; }
  return r;
}

$('lbtn').onclick = async () => {
  try {
    const r = await api('POST', '/api/login', { username: $('u').value, password: $('p').value });
    token = r.token; localStorage.setItem('lp.token', token); $('lerr').textContent = ''; show();
  } catch (e) { $('lerr').textContent = e.message; }
};
$('out').onclick = logout;
$('newBtn').onclick = async () => { const r = await check($('newTo').value); if (r) { $('newTo').value = ''; open(r.e164); } };
$('send').onsubmit = async (ev) => {
  ev.preventDefault();
  const body = $('text').value.trim();
  if (!body || !peer) return;
  try { await api('POST', '/api/messages', { to: peer, body }); $('text').value = ''; open(peer); }
  catch (e) { alertBox(e.data?.kind === 'emergency' ? '🚨 ' + e.message : e.message); }
};
$('callBtn').onclick = async () => {
  try { const r = await api('POST', '/api/calls/click-to-call', { to: peer }); alertBox(r.message); }
  catch (e) { alertBox(e.message + ' (Calling from the browser rings your LocalPhone app or desk phone first.)'); }
};
$('vmBtn').onclick = async () => {
  const { voicemails } = await api('GET', '/api/voicemail');
  const box = $('msgs');
  box.replaceChildren();
  peer = null; $('peer').textContent = 'Voicemail';
  for (const v of voicemails) {
    const audio = el('audio', { controls: true, src: `/api/voicemail/${v.id}/audio?token=${encodeURIComponent(token)}`, preload: 'none' });
    audio.onplay = () => api('POST', `/api/voicemail/${v.id}/heard`).catch(() => {});
    box.append(el('div', { className: 'm' }, el('b', { textContent: `${v.fromDisplay} · ${v.duration_s}s` }), el('br'), audio, el('div', { textContent: v.transcript ? `"${v.transcript}"` : '' })));
  }
  if (!voicemails.length) box.append(el('div', { className: 'm', textContent: 'No voicemail.' }));
};

let es;
function listen() {
  es?.close();
  es = new EventSource('/api/events?token=' + encodeURIComponent(token));
  es.addEventListener('message.new', (e) => {
    const d = JSON.parse(e.data).data;
    if (d.from === peer) open(peer); else loadThreads();
    if (Notification.permission === 'granted') new Notification(`💬 ${d.fromName}`, { body: d.body || 'Attachment' });
  });
  for (const t of ['voicemail.new', 'call.missed']) es.addEventListener(t, (e) => {
    const d = JSON.parse(e.data).data;
    if (Notification.permission === 'granted') new Notification(t === 'voicemail.new' ? '📼 Voicemail' : '📵 Missed call', { body: d.fromDisplay });
  });
}
if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
show().catch(() => logout());
