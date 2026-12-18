'use strict';
const $ = (id) => document.getElementById(id);
let es; // live events
let token = localStorage.getItem('lp.token');
let me = null, peer = null, names = new Map(), contacts = [];
let view = null; // what the right side shows: null | 'chat' | 'contacts' | 'calls' | 'voicemail'
let numberFormat = 'auto';
/** Numbers of your own country the way people write them there, others with the country code. */
function pretty(e164) {
  const local = (c) => numberFormat === 'local' || (numberFormat === 'auto' && me?.country === c);
  let m = /^\+1(\d{3})(\d{3})(\d{4})$/.exec(e164);
  if (m) return `${local('US') ? '' : '+1 '}(${m[1]}) ${m[2]}-${m[3]}`;
  m = /^\+44(?:(2\d)(\d{4})(\d{4})|(1\d1|11\d|[389]\d\d)(\d{3})(\d{4})|(\d{4})(\d{6}))$/.exec(e164);
  return m ? (local('GB') ? '0' : '+44 ') + m.slice(1).filter(Boolean).join(' ') : e164;
}
const nameOf = (n) => names.get(n) || pretty(n);
const trust = new Map(); // number -> what the server knows: checked business, or a warning from staff
const WARN = { scam: 'Scam warning: LocalPhone staff flagged this number. Never share codes, passwords or money.', fraud: 'Fraud warning: LocalPhone staff flagged this number. Never share codes, passwords or money.', suspected: 'Possible scam: this number behaves like a scammer. Staff have not checked it yet. Never share codes, passwords or money.', abuse: 'Abuse warning: LocalPhone staff flagged this number.' };
const badged = (n) => { const t = trust.get(n); return t?.warning ? `⚠️ ${nameOf(n)} (${t.warning === 'suspected' ? 'possible scam' : t.warning + ' warning'})` : t?.verified ? `✔ ${t.name} (verified business)` : nameOf(n); };
async function lookUp(n) {
  trust.set(n, await api('POST', '/api/dial/check', { input: n }));
  if (peer === n) { $('peer').textContent = badged(n); updateSave(); }
}

function el(tag, props = {}, ...kids) {
  const e = document.createElement(tag);
  Object.assign(e, props);
  for (const k of kids) e.append(k);
  return e;
}
/** Show `items` in `box`, but only touch what changed: no flicker, focus and playing audio stay. */
function render(box, items, key, make) {
  const have = new Map([...box.children].map((n) => [n.dataset.key, n]));
  const nodes = items.map((it) => {
    const k = String(key(it)), sig = JSON.stringify(it), old = have.get(k);
    if (old && old.sig === sig) return old;
    const n = make(it);
    n.dataset.key = k; n.sig = sig;
    if (old?.contains(document.activeElement)) queueMicrotask(() => (n.querySelector('button, a') || n).focus());
    return n;
  });
  for (const n of [...box.children]) if (!nodes.includes(n)) n.remove();
  nodes.forEach((n, i) => { if (box.children[i] !== n) box.insertBefore(n, box.children[i] || null); });
}
function alertBox(text) { $('dlgText').textContent = text; $('dlg').showModal(); }

async function api(method, path, body) {
  const r = await fetch(path, { method, headers: { 'content-type': 'application/json', ...(token ? { authorization: 'Bearer ' + token } : {}) }, body: body ? JSON.stringify(body) : undefined });
  const j = await r.json().catch(() => ({}));
  if (r.status === 401 && token) { logout(); throw new Error('Please log in'); }
  if (!r.ok) throw Object.assign(new Error(j.error || 'Error ' + r.status), { data: j });
  return j;
}

function logout() { Phone.stop(); token = null; es?.close(); clearInterval(poll); peer = view = null; $('msgs').replaceChildren(); $('threads').replaceChildren(); $('ring').replaceChildren(); localStorage.removeItem('lp.token'); if (registering) $('regToggle').click(); show(); }

async function show() {
  $('login').hidden = !!token;
  setPath();
  $('app').hidden = !token;
  if (!token) return;
  me = await api('GET', '/api/me');
  await loadFormat();
  if (!view) setView(null, 'Select a conversation');
  await loadContacts();
  await loadThreads();
  listen();
  Phone.start();
}

const mine = () => new Set(me.numbers.map((n) => n.e164));

async function loadFormat() {
  numberFormat = (await api('GET', '/api/settings')).displayFormat;
  $('me').textContent = me.numbers.map((n) => `${n.flag || ''} ${pretty(n.e164)}`).join('  ·  ');
}

async function loadContacts() {
  contacts = (await api('GET', '/api/contacts')).contacts;
  names = new Map(contacts.map((c) => [c.e164, c.name]));
}

function setView(v, title) {
  if (v !== view || v === 'chat') $('msgs').replaceChildren();
  view = v;
  if (v !== 'chat') peer = null;
  $('peer').textContent = title;
  $('msgs').classList.toggle('list', v !== 'chat');
  $('send').hidden = $('callBtn').hidden = $('vcallBtn').hidden = v !== 'chat';
  $('msgs').setAttribute('role', v === 'chat' ? 'log' : 'region');
  for (const id of ['text', 'sendBtn', 'callBtn', 'vcallBtn']) $(id).disabled = v !== 'chat';
  updateSave();
}
function updateSave() {
  const c = contacts.find((x) => x.e164 === peer);
  $('saveBtn').hidden = view !== 'chat' || !!c?.pinned;
  const user = view === 'chat' && trust.get(peer)?.kind === 'internal';
  $('flagBtn').hidden = !user || !['staff', 'admin'].includes(me?.role);
  $('bizBtn').hidden = !user || me?.role !== 'admin';
  $('saveBtn').textContent = c ? '👤 Edit contact' : '👤 Save contact';
}

async function loadThreads() {
  const all = (await api('GET', '/api/messages')).messages;
  const seen = new Map();
  for (const m of all) {
    if (m.group_id) continue;
    const other = mine().has(m.from_e164) ? m.to_e164 : m.from_e164;
    if (!seen.has(other)) seen.set(other, m);
  }
  const items = [...seen].map(([other, m]) => ({ other, name: nameOf(other), on: other === peer, unread: !m.read_at && !mine().has(m.from_e164),
    text: m.deleted_at ? '(deleted)' : (m.body || (m.rich?.card || m.rich?.carousel ? '🃏 Card' : '📎 Attachment')) }));
  render($('threads'), items, (t) => t.other, (t) => {
    const b = el('button', { className: 'thread' + (t.on ? ' on' : ''), onclick: () => open(t.other).catch((e) => alertBox(e.message)) });
    if (t.on) b.setAttribute('aria-current', 'true');
    if (t.unread) b.append(el('span', { className: 'sr', textContent: 'Unread: ' }));
    b.append(el('span', { textContent: (t.unread ? '● ' : '') + t.name }), el('small', { textContent: t.text }));
    return el('li', {}, b);
  });
}

async function open(other) {
  peer = other;
  setView('chat', badged(other));
  lookUp(other).catch(() => {}); // only extra information
  await loadChat();
  await loadThreads();
}

async function loadChat() {
  const other = peer;
  if (view !== 'chat' || !other) return;
  const { messages } = await api('GET', '/api/messages?with=' + encodeURIComponent(other));
  if (peer !== other) return; // another conversation was opened meanwhile
  $('peer').textContent = badged(other);
  const my = mine();
  render($('msgs'), messages, (m) => m.id, (m) => {
    const div = el('div', { className: 'm' + (my.has(m.from_e164) ? ' out' : '') });
    for (const a of m.media || []) {
      const url = `/api/media/${a.id}?token=${encodeURIComponent(token)}`;
      div.append(a.mime.startsWith('image/') ? el('img', { src: url, alt: a.name }) : el('a', { href: url, textContent: '📎 ' + a.name, target: '_blank', rel: 'noopener' }));
    }
    div.append(document.createTextNode(m.deleted_at ? '(deleted)' : m.body + (m.edited_at ? ' (edited)' : '')));
    if (m.rich && !m.deleted_at) div.append(renderRich(m.rich));
    const reactions = Object.entries(m.reactions || {});
    if (reactions.length) div.append(el('div', { textContent: reactions.map(([e, who]) => e + who.length).join(' ') }));
    if (my.has(m.from_e164)) div.append(el('small', { textContent: ' ' + ({ read: '✓✓ read', delivered: '✓✓ delivered', sent: '✓ sent' }[m.status] || '') }));
    return div;
  });
  if (document.hidden) return; // nobody is looking: keep it unread
  for (const m of messages) if (!m.read_at && !my.has(m.from_e164)) api('POST', `/api/messages/${m.id}/read`).catch(() => {});
}

// RCS-style content: cards, quick replies, location, voice notes (all built with textContent, never innerHTML).
const mapUrl = (lat, lng) => `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}`;
function renderRich(r) {
  const box = el('div');
  const quick = (text) => api('POST', '/api/messages', { to: peer, body: text }).then(() => refresh('messages')).catch((e) => alertBox(e.message));
  const cardBox = (c) => {
    const card = el('div', { className: 'rc' });
    if (c.mediaId) card.append(el('img', { src: `/api/media/${c.mediaId}?token=${encodeURIComponent(token)}`, alt: '' }));
    card.append(el('b', { textContent: c.title }));
    if (c.description) card.append(el('div', { textContent: c.description }));
    for (const a of c.actions || []) {
      if (a.type === 'url') card.append(el('div', {}, el('a', { href: a.value, textContent: '🔗 ' + a.label, target: '_blank', rel: 'noopener noreferrer' })));
      else if (a.type === 'location') { const [la, lo] = a.value.split(','); card.append(el('div', {}, el('a', { href: mapUrl(la, lo), textContent: '📍 ' + a.label, target: '_blank', rel: 'noopener noreferrer' }))); }
      else if (a.type === 'call') card.append(el('button', { className: 'ghost', textContent: '📞 ' + a.label, onclick: () => callNumber(a.value) }));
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
/** The address shows where you are: /login, /signup or /app. */
function setPath() {
  const path = token ? '/app' : registering ? '/signup' : '/login';
  if (location.pathname !== path) history.replaceState(null, '', path);
  document.title = token ? 'LocalPhone Web' : registering ? 'Sign up - LocalPhone' : 'Log in - LocalPhone';
}
$('regToggle').onclick = async () => {
  registering = !registering;
  setPath();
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
    // A new US account chooses its number. Closing the list keeps the random one.
    if (registering && me.canChooseNumber) {
      const pick = await pickNumber('Choose your number', (await api('GET', '/api/numbers/regions')).regions, me.numbers[0].e164);
      if (pick) { await api('POST', '/api/numbers/choose', { e164: pick }); location.reload(); }
    }
  } catch (e) { if (me) alertBox(e.message); else $('lerr').textContent = e.message; }
};
$('out').onclick = logout;
/** Choose a US state, then a free number there. Null = cancelled. */
async function pickNumber(title, regions, keep) {
  const box = el('dialog', { ariaLabel: title }), list = el('div', { className: 'keys', style: 'max-height:55vh;overflow:auto' });
  const choice = new Promise((done) => {
    const option = (text, onclick) => el('button', { className: 'ghost', textContent: text, onclick });
    const choose = (e164) => { done(e164); box.close(); };
    const fail = (e) => alertBox(e.message);
    const states = () => { more.hidden = back.hidden = true; list.replaceChildren(...regions.map((r) => option('📍 ' + r, () => numbersIn(r).catch(fail)))); };
    const numbersIn = async (region) => {
      const { numbers } = await api('GET', '/api/numbers/suggest?region=' + encodeURIComponent(region));
      list.replaceChildren(...(numbers.length ? numbers.map((n) => option(n.display, () => choose(n.e164))) : [el('p', { textContent: 'No free numbers left here. Choose another state.' })]));
      more.hidden = back.hidden = false;
      more.onclick = () => numbersIn(region).catch(fail);
    };
    const more = option('🔄 Show other numbers'), back = option('← Choose another state', states);
    states();
    box.append(el('h2', { textContent: title }), list, more, back,
      el('button', { className: 'ghost', textContent: keep ? `Keep ${pretty(keep)}` : 'Cancel', onclick: () => box.close() }));
    box.onclose = () => { done(null); box.remove(); };
  });
  document.body.append(box);
  box.showModal();
  return choice;
}
$('burnBtn').onclick = async () => {
  const days = Math.ceil((me.newNumberAfter - Date.now()) / 86400_000);
  if (days > 0) return alertBox(`You can get another new number in ${days} day${days === 1 ? '' : 's'}.`);
  if (!confirm(`Burn ${pretty(me.numbers[0]?.e164 || '')} and get a new number?\n\nThe old number stops working for good: you can never use it again, and its texts, calls, groups and voicemail are gone for you. Your contacts stay. You can do this once every 30 days.`)) return;
  try {
    const { regions } = await api('GET', '/api/numbers/regions'); // none = always a random number (UK)
    const pick = regions.length ? await pickNumber('Choose your new number', regions) : null;
    if (regions.length && !pick) return;
    const r = await api('POST', '/api/numbers/burn', pick ? { e164: pick } : {}); alert(`Your new number: ${r.display}`); location.reload(); } catch (e) { alertBox(e.message); }
};
$('flagBtn').onclick = async () => {
  const w = prompt('Warn everyone about this number. Type scam, fraud or abuse. Leave empty to remove the warning.', trust.get(peer)?.warning?.replace('suspected', 'scam') || 'scam');
  if (w === null) return;
  try { await api('POST', '/api/staff/flag', { number: peer, warning: w.trim().toLowerCase() }); await lookUp(peer); } catch (e) { alertBox(e.message); }
};
$('bizBtn').onclick = async () => {
  const t = trust.get(peer), name = prompt('Verified business name (check who they are first). Leave empty to remove it.', t?.verified ? t.name : '');
  if (name === null) return;
  try { await api('POST', '/api/admin/verify', { number: peer, name }); await lookUp(peer); } catch (e) { alertBox(e.message); }
};
$('newBtn').onclick = async () => {
  try { const r = await check($('newTo').value); if (r?.e164) { $('newTo').value = ''; await open(r.e164); $('text').focus(); } } catch (e) { alertBox(e.message); }
};
$('newTo').onkeydown = (e) => { if (e.key === 'Enter') $('newBtn').click(); };
$('send').onsubmit = async (ev) => {
  ev.preventDefault();
  const body = $('text').value.trim();
  if (!body || !peer) return;
  try { await api('POST', '/api/messages', { to: peer, body }); $('text').value = ''; await refresh('messages'); }
  catch (e) { alertBox(e.data?.kind === 'emergency' ? '🚨 ' + e.message : e.message); }
};
/** Call from this page. If calls can't connect here, ring your app or desk phone and connect that one. */
const callNumber = async (to, withVideo = false) => {
  try {
    const r = await check(to); // emergency numbers stop here
    if (!r) return;
    if (r.warning && !confirm(`${WARN[r.warning]}\n\nCall anyway?`)) return;
    const target = r.kind === 'internal' ? r.e164 : to.replace(/[^\d*#+]/g, '');
    const title = r.kind === 'voicemail' ? 'Voicemail' : r.kind === 'echo' ? 'Echo test' : r.kind === 'support' ? 'LocalPhone Support' : names.get(r.e164) || r.name || (r.e164.startsWith('+') ? pretty(r.e164) : r.display);
    if (!(await Phone.dial(target, { withVideo, title, inCall: r.inCall }))) alertBox((await api('POST', '/api/calls/click-to-call', { to: target })).message);
  } catch (e) { alertBox(e.message); }
};
$('callBtn').onclick = () => callNumber(peer);
$('vcallBtn').onclick = () => callNumber(peer, true);

// ---------- dial pad ----------
$('phBtn').onclick = () => {
  setView('phone', 'Phone');
  const num = el('input', { id: 'dialTo', inputMode: 'tel', autocomplete: 'off', onkeydown: (e) => { if (e.key === 'Enter') go(false); } });
  num.setAttribute('aria-label', 'Number to call');
  const go = (v) => { if (num.value.trim()) callNumber(num.value.trim(), v); };
  const service = (name, code) => el('button', { className: 'ghost', textContent: `${name} ${code}`, onclick: () => { num.value = code; go(false); } });
  $('msgs').append(el('div', { className: 'dialer' }, num, Phone.pad((k) => { Phone.key(k); num.value += k; }),
    el('div', { className: 'keys' }, el('button', { textContent: '📞 Call', onclick: () => go(false) }), el('button', { className: 'ghost', textContent: '🎥 Video call', onclick: () => go(true) })),
    el('div', { className: 'keys' }, service('Voicemail', '*86'), service('Support', '611'), service('Echo test', '*43'), service('Conference', '*3100')),
    el('p', { className: 'note', textContent: 'Calls use your microphone in this page. Keep the page open to be called. LocalPhone cannot call emergency services.' })));
  num.focus();
};

// ---------- contacts ----------
let cdone = null; // runs after saving
function editContact(c, after) {
  const known = contacts.find((x) => x.e164 === c?.e164);
  $('cdTitle').textContent = known ? 'Edit contact' : 'New contact';
  $('cnum').value = c?.e164 || '';
  $('cnum').readOnly = !!c?.e164;
  $('cname').value = known?.name || c?.name || '';
  $('cfav').checked = !!known?.favorite;
  $('cerr').textContent = '';
  cdone = { known, after };
  $('cdlg').showModal();
  (c?.e164 ? $('cname') : $('cnum')).focus();
}
$('ccancel').onclick = () => $('cdlg').close();
$('cform').onsubmit = async (ev) => {
  ev.preventDefault();
  const { known, after } = cdone;
  try {
    // keep what this page has no field for
    await api('POST', '/api/contacts', { number: $('cnum').value.trim(), name: $('cname').value.trim(), favorite: $('cfav').checked, speedDial: known?.speedDial ?? null, ringtone: known?.ringtone ?? null });
    $('cdlg').close();
    await refresh('contacts');
    after?.();
  } catch (e) { $('cerr').textContent = e.message; }
};
$('saveBtn').onclick = () => editContact({ e164: peer });

const btn = (text, label, onclick) => { const b = el('button', { className: 'ghost', textContent: text, onclick, title: label }); b.setAttribute('aria-label', label); return b; };
function showContacts() {
  render($('msgs'), [{ add: true }, ...contacts], (c) => c.e164 || 'add', (c) => {
    if (c.add) return el('div', {}, el('button', { textContent: '+ New contact', onclick: () => editContact(null) }));
    const row = el('div', { className: 'row' }, el('div', {}, `${c.pinned ? '✅ ' : c.favorite ? '⭐ ' : ''}${c.name}`, el('small', { textContent: `${c.flag || ''} ${pretty(c.e164)}` })),
      btn('💬', `Text ${c.name}`, () => open(c.e164).catch((e) => alertBox(e.message))), btn('📞', `Call ${c.name}`, () => callNumber(c.e164)));
    if (c.removable) row.append(btn('✏️', `Edit ${c.name}`, () => editContact(c)), btn('🗑️', `Delete ${c.name}`, async () => {
      if (!confirm(`Delete ${c.name} from your contacts?`)) return;
      try { await api('POST', '/api/contacts/remove', { e164: c.e164 }); await refresh('contacts'); } catch (e) { alertBox(e.message); }
    }));
    return row;
  });
}
$('ctBtn').onclick = async () => { setView('contacts', 'Contacts'); $('peer').focus(); showContacts(); refresh('contacts').catch((e) => alertBox(e.message)); };

// ---------- call history ----------
const callText = (c) => {
  if (c.live) return c.live === 'ringing' ? 'Ringing…' : 'In a call now';
  const out = c.direction === 'out', s = c.durationS || 0;
  if (c.result === 'answered') return `${out ? 'Outgoing' : 'Incoming'}, ${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;
  return { voicemail: 'Voicemail', busy: 'Busy', missed: out ? 'No answer' : 'Missed', dnd: out ? 'No answer' : 'Missed', blocked: 'Blocked', blocked_by_user: 'Blocked',
    not_in_service: 'Not in service', invalid: 'Not in service' }[c.result] || (out ? 'Outgoing' : 'Incoming');
};
async function loadCalls() {
  const { calls } = await api('GET', '/api/calls');
  if (view !== 'calls') return;
  const items = calls.map((c) => ({ ...c, saved: names.get(c.number) || null }));
  render($('msgs'), items.length ? items : [{ none: true }], (c) => c.id || 'none', (c) => {
    if (c.none) return el('div', { textContent: 'No calls yet.' });
    const who = c.saved || c.name || pretty(c.number);
    const row = el('div', { className: 'row' }, el('div', {}, `${c.live ? '🟢' : c.direction === 'out' ? '↗' : c.result === 'answered' ? '↙' : '📵'} ${who}`,
      el('small', { textContent: `${callText(c)} · ${c.flag || ''} ${pretty(c.number)} · ${new Date(c.startedAt).toLocaleString()}` })));
    if (c.number.startsWith('+')) {
      row.append(btn('💬', `Text ${who}`, () => open(c.number).catch((e) => alertBox(e.message))), btn('📞', `Call ${who}`, () => callNumber(c.number)));
      if (!c.saved) row.append(btn('👤+', `Save ${who} as a contact`, () => editContact({ e164: c.number, name: c.name })));
    }
    return row;
  });
}
$('clBtn').onclick = () => { setView('calls', 'Calls'); $('peer').focus(); loadCalls().catch((e) => alertBox(e.message)); };

// ---------- voicemail ----------
async function loadVoicemail() {
  const { voicemails } = await api('GET', '/api/voicemail');
  if (view !== 'voicemail') return;
  // heard_at is left out: pressing play must not rebuild the player
  const items = voicemails.map((v) => ({ id: v.id, who: names.get(v.from_e164) || pretty(v.from_e164), duration_s: v.duration_s, transcript: v.transcript }));
  render($('msgs'), items.length ? items : [{ none: true }], (v) => v.id || 'none', (v) => {
    if (v.none) return el('div', { textContent: 'No voicemail.' });
    const audio = el('audio', { controls: true, src: `/api/voicemail/${v.id}/audio?token=${encodeURIComponent(token)}`, preload: 'none' });
    audio.setAttribute('aria-label', `Voicemail from ${v.who}`);
    audio.onplay = () => api('POST', `/api/voicemail/${v.id}/heard`).catch(() => {});
    return el('div', { className: 'm' }, el('b', { textContent: `${v.who} · ${v.duration_s}s` }), el('br'), audio, el('button', { className: 'ghost', textContent: '🗑️ Delete', ariaLabel: `Delete voicemail from ${v.who}`, onclick: async (e) => {
      const button = e.currentTarget;
      if (!confirm(`Delete this voicemail from ${v.who}?`)) return;
      button.disabled = true;
      try { await api('POST', `/api/voicemail/${v.id}/delete`); await loadVoicemail(); } catch (x) { button.disabled = false; alertBox(x.message); }
    } }), el('div', { textContent: v.transcript ? `"${v.transcript}"` : '' }));
  });
}
$('vmBtn').onclick = () => { setView('voicemail', 'Voicemail'); $('peer').focus(); loadVoicemail().catch((e) => alertBox(e.message)); };

// ---------- live updates ----------
async function refresh(what) {
  const all = what === 'all';
  if (what === 'settings') await loadFormat();
  if (all || what === 'contacts' || what === 'settings') {
    await loadContacts();
    updateSave();
    if (view === 'contacts') showContacts();
  }
  if (all || what === 'contacts' || what === 'settings' || what === 'messages') await Promise.all([loadThreads(), loadChat()]);
  if (view === 'calls' && (all || what === 'contacts' || what === 'calls')) await loadCalls();
  if (view === 'voicemail' && (all || what === 'contacts' || what === 'voicemail')) await loadVoicemail();
}
// Several changes at once = one reload.
const waiting = new Set();
let timer = null;
function later(what) {
  waiting.add(what);
  timer ??= setTimeout(async () => {
    const list = waiting.has('all') ? ['all'] : [...waiting];
    waiting.clear(); timer = null;
    for (const w of list) if (token) await refresh(w).catch(() => {}); // offline: the next update tries again
  }, 100);
}

let live = false, poll = null, polled = 0;
const notify = (title, body) => { if (window.Notification?.permission === 'granted') try { new Notification(title, { body }); } catch { /* not supported on this phone */ } };
function ringing(d) {
  const who = d && (names.get(d.from) || d.fromName || pretty(d.from));
  $('ring').textContent = d && !Phone.ready() ? `📞 ${who} is calling. Answer in the LocalPhone app or on your desk phone.` : '';
  clearTimeout(ringing.off);
  if (d) { notify('📞 Incoming call', who); ringing.off = setTimeout(() => ringing(null), 60_000); }
}
function listen() {
  es?.close();
  es = new EventSource('/api/events?token=' + encodeURIComponent(token));
  const on = (type, fn) => es.addEventListener(type, (e) => fn(JSON.parse(e.data).data));
  on('ready', () => { live = true; later('all'); }); // also after a lost connection: load what we missed
  es.onerror = () => { live = false; if (es.readyState === EventSource.CLOSED && token) setTimeout(() => { if (token && es.readyState === EventSource.CLOSED) listen(); }, 5000); };
  on('sync', (d) => (d.what === 'account' ? setTimeout(() => location.reload(), 1500) : later(d.what)));
  on('message.new', (d) => { later('messages'); if (!d.muted && (document.hidden || d.from !== peer)) notify(`💬 ${names.get(d.from) || d.fromName}`, d.body || 'Attachment'); });
  on('message.status', () => later('messages'));
  on('call.media', (d) => Phone.remoteVideo(d.from, d.video !== 'off'));
  on('message.updated', () => later('messages'));
  on('call.incoming', (d) => { ringing(d); later('calls'); });
  on('call.answered', () => { ringing(null); later('calls'); });
  on('call.missed', (d) => { ringing(null); later('calls'); notify('📵 Missed call', nameOf(d.from)); });
  on('voicemail.new', (d) => { later('voicemail'); notify('📼 Voicemail', nameOf(d.from)); });
  // Safety net: if a proxy blocks the live connection, ask every 5 seconds instead.
  clearInterval(poll);
  poll = setInterval(() => {
    if (document.hidden || Date.now() - polled < (live ? 60_000 : 5_000)) return;
    polled = Date.now();
    later('all');
  }, 1000);
}
document.addEventListener('visibilitychange', () => { if (!document.hidden && token) later('all'); });
Phone.init();
if (!token && location.pathname.startsWith('/signup')) $('regToggle').click();
show().catch((e) => { if (token) alertBox(e.message); }); // a wrong login already logs out; a network error must not
