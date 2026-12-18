'use strict';
const $ = (id) => document.getElementById(id);
let es; // live events
let token = localStorage.getItem('lp.token');
let me = null, peer = null, all = [], names = new Map();
const nameOf = (n) => names.get(n) || n;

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
  if (r.status === 401 && token) { logout(); throw new Error('Please log in'); }
  if (!r.ok) throw Object.assign(new Error(j.error || 'Error ' + r.status), { data: j });
  return j;
}

function logout() { token = null; es?.close(); localStorage.removeItem('lp.token'); show(); }

async function show() {
  $('login').hidden = !!token;
  $('app').hidden = !token;
  if (!token) return;
  me = await api('GET', '/api/me');
  $('me').textContent = me.numbers.map((n) => `${n.flag || ''} ${n.display}`).join('  ·  ');
  names = new Map((await api('GET', '/api/contacts')).contacts.map((c) => [c.e164, c.name]));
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
    const b = el('button', { className: 'thread' + (other === peer ? ' on' : ''), onclick: () => open(other) });
    if (other === peer) b.setAttribute('aria-current', 'true');
    if (unread) b.append(el('span', { className: 'sr', textContent: 'Unread: ' }));
    b.append(el('span', { textContent: (unread ? '● ' : '') + nameOf(other) }), el('small', { textContent: m.deleted_at ? '(deleted)' : (m.body || (m.rich?.card || m.rich?.carousel ? '🃏 Card' : '📎 Attachment')) }));
    box.append(el('li', {}, b));
  }
}

async function open(other) {
  peer = other;
  $('peer').textContent = nameOf(other);
  for (const id of ['text', 'sendBtn', 'callBtn']) $(id).disabled = false;
  const { messages } = await api('GET', '/api/messages?with=' + encodeURIComponent(other));
  if (peer !== other) return; // another conversation was opened meanwhile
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
    if (mine().has(m.from_e164)) div.append(el('small', { textContent: ' ' + ({ read: '✓✓ read', delivered: '✓✓ delivered', sent: '✓ sent' }[m.status] || '') }));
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
  const cardBox = (c) => {
    const card = el('div', { className: 'rc' });
    if (c.mediaId) card.append(el('img', { src: `/api/media/${c.mediaId}?token=${encodeURIComponent(token)}`, alt: '' }));
    card.append(el('b', { textContent: c.title }));
    if (c.description) card.append(el('div', { textContent: c.description }));
    for (const a of c.actions || []) {
      if (a.type === 'url') card.append(el('div', {}, el('a', { href: a.value, textContent: '🔗 ' + a.label, target: '_blank', rel: 'noopener noreferrer' })));
      else if (a.type === 'location') { const [la, lo] = a.value.split(','); card.append(el('div', {}, el('a', { href: mapUrl(la, lo), textContent: '📍 ' + a.label, target: '_blank', rel: 'noopener noreferrer' }))); }
      else if (a.type === 'call') card.append(el('button', { className: 'ghost', textContent: '📞 ' + a.label, onclick: () => api('POST', '/api/calls/click-to-call', { to: a.value }).then((x) => alertBox(x.message)).catch((e) => alertBox(e.message)) }));
      else card.append(el('button', { className: 'ghost', textContent: '↩ ' + a.label, onclick: () => quick(a.value) }));
    }
    return card;
  };
  if (r.card) box.append(cardBox(r.card));
  if (r.carousel) {
    const row = el('div', { className: 'cards', tabIndex: 0 }, ...r.carousel.map(cardBox)); // focusable, so arrow keys scroll it
    row.setAttribute('role', 'group');
    row.setAttribute('aria-label', `${r.carousel.length} cards`);
    box.append(row);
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

let registering = false;
$('regToggle').onclick = async () => {
  registering = !registering;
  $('regOnly').hidden = !registering;
  $('lbtn').textContent = registering ? 'Create account' : 'Log in';
  $('regToggle').textContent = registering ? 'I have an account' : 'Create a new account';
  $('p').autocomplete = registering ? 'new-password' : 'current-password';
  if (registering && !$('country').options.length) {
    try {
      for (const p of (await api('GET', '/api/plans')).plans) $('country').append(el('option', { value: p.country, textContent: `${p.flag || ''} ${p.name || p.country}` }));
    } catch (e) { $('lerr').textContent = e.message; }
  }
};
$('login').onsubmit = async (ev) => {
  ev.preventDefault();
  if ('Notification' in window && Notification.permission === 'default') Notification.requestPermission();
  try {
    const r = await api('POST', registering ? '/api/register' : '/api/login', { username: $('u').value.trim(), password: $('p').value, ...(registering ? { country: $('country').value } : {}) });
    token = r.token; localStorage.setItem('lp.token', token); $('lerr').textContent = ''; $('p').value = '';
    await show();
  } catch (e) { $('lerr').textContent = e.message; }
};
$('out').onclick = logout;
$('newBtn').onclick = async () => {
  try { const r = await check($('newTo').value); if (r?.e164) { $('newTo').value = ''; await open(r.e164); $('text').focus(); } } catch (e) { alertBox(e.message); }
};
$('newTo').onkeydown = (e) => { if (e.key === 'Enter') $('newBtn').click(); };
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
  for (const id of ['text', 'sendBtn', 'callBtn']) $(id).disabled = true;
  $('peer').focus();
  for (const v of voicemails) {
    const audio = el('audio', { controls: true, src: `/api/voicemail/${v.id}/audio?token=${encodeURIComponent(token)}`, preload: 'none' });
    audio.setAttribute('aria-label', `Voicemail from ${v.fromDisplay}`);
    audio.onplay = () => api('POST', `/api/voicemail/${v.id}/heard`).catch(() => {});
    box.append(el('div', { className: 'm' }, el('b', { textContent: `${v.fromDisplay} · ${v.duration_s}s` }), el('br'), audio, el('div', { textContent: v.transcript ? `"${v.transcript}"` : '' })));
  }
  if (!voicemails.length) box.append(el('div', { className: 'm', textContent: 'No voicemail.' }));
};

function listen() {
  es?.close();
  es = new EventSource('/api/events?token=' + encodeURIComponent(token));
  es.addEventListener('message.new', (e) => {
    const d = JSON.parse(e.data).data;
    if (d.from === peer) open(peer); else loadThreads();
    if (window.Notification?.permission === 'granted') new Notification(`💬 ${d.fromName}`, { body: d.body || 'Attachment' });
  });
  for (const t of ['voicemail.new', 'call.missed']) es.addEventListener(t, (e) => {
    const d = JSON.parse(e.data).data;
    if (window.Notification?.permission === 'granted') new Notification(t === 'voicemail.new' ? '📼 Voicemail' : '📵 Missed call', { body: d.fromDisplay });
  });
}
show().catch((e) => { if (token) alertBox(e.message); }); // a wrong login already logs out; a network error must not
