'use strict';
// Calls in the browser: no app needed. Talks SIP to our own FreeSWITCH (jssip.js) and uses the same login as the apps,
// so a call rings everywhere and can be answered here. Loaded before app.js and uses its helpers ($, el, api, nameOf...).
//
// Like in the apps, every call has a video line from the start. Camera and screen are switched on and off with
// replaceTrack, so the server never has to renegotiate. Who sends a picture is told through /api/calls/media.
const Phone = (() => {
  let ua = null, creds = null, retry = null, run = 0;
  let call = null; // { session, number, title, incoming, mic, pc, videoSender, sending, remoteVideo, at, held, muted }
  const box = (id) => document.getElementById(id);
  const ready = () => !!ua?.isRegistered();
  const free = (stream) => stream?.getTracks().forEach((t) => t.stop());

  function status(text) {
    const on = ready();
    box('phState').textContent = on ? '🟢 Ready for calls' : `⚪ ${text || 'Connecting calls…'}`;
  }

  // ---------- login ----------
  async function start() {
    const mine = ++run;
    stop(true);
    run = mine;
    status();
    if (!window.RTCPeerConnection || !navigator.mediaDevices) return status('Calls need a current browser and an https address');
    try {
      creds = await api('POST', '/api/sip/credentials', {});
    } catch (e) {
      if (mine !== run || !token) return;
      status('Calls are not available, trying again…');
      retry = setTimeout(start, 20_000);
      return;
    }
    if (mine !== run || !token) return;
    const me_ = me;
    let socket;
    try { socket = new JsSIP.WebSocketInterface(creds.wssUrl); } catch { return status('Calls are not set up on this server'); }
    ua = new JsSIP.UA({ sockets: [socket], uri: creds.uri, authorization_user: creds.username, password: creds.password,
      display_name: me_.displayName, user_agent: 'LocalPhone Web', register_expires: 300, session_timers: false });
    const made = ua;
    const show = () => { if (ua === made) status(); };
    for (const ev of ['registered', 'unregistered', 'connected', 'disconnected']) ua.on(ev, show);
    ua.on('registrationFailed', () => { if (ua === made) status('Calls could not connect, trying again…'); });
    ua.on('newRTCSession', ({ originator, session, request }) => { if (originator === 'remote') incoming(session, request); });
    ua.start();
    // The relay (TURN) login is valid for one day.
    retry = setTimeout(function renew() { call ? (retry = setTimeout(renew, 60_000)) : start(); }, 20 * 3600_000);
  }
  function stop(keepCall) {
    run++;
    clearTimeout(retry);
    if (!keepCall) call?.session.terminate();
    const old = ua;
    ua = null;
    try { old?.stop(); } catch { /* was not connected */ }
  }

  // ---------- tones ----------
  let audio = null, beat = null;
  function context() {
    audio ??= new (window.AudioContext || window.webkitAudioContext)();
    if (audio.state === 'suspended') audio.resume().catch(() => {});
    return audio;
  }
  function beep(freqs, seconds, volume = 0.08) {
    try {
      const c = context(), g = c.createGain();
      g.gain.value = volume;
      g.connect(c.destination);
      for (const f of freqs) { const o = c.createOscillator(); o.frequency.value = f; o.connect(g); o.start(); o.stop(c.currentTime + seconds); }
    } catch { /* sound is blocked until the first click */ }
  }
  function ring(kind) {
    clearInterval(beat);
    beat = null;
    if (!kind) return;
    const go = kind === 'in' ? () => { beep([660, 880], 0.35, 0.15); setTimeout(() => { if (beat) beep([660, 880], 0.35, 0.15); }, 500); } : () => beep([400, 450], 0.9, 0.05);
    go();
    beat = setInterval(go, 3000);
  }
  const KEYS = { 1: [697, 1209], 2: [697, 1336], 3: [697, 1477], 4: [770, 1209], 5: [770, 1336], 6: [770, 1477], 7: [852, 1209], 8: [852, 1336], 9: [852, 1477], '*': [941, 1209], 0: [941, 1336], '#': [941, 1477] };

  // ---------- a call ----------
  async function microphone() {
    try {
      return await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch {
      throw new Error('LocalPhone needs a microphone. Connect one, and allow it for this website in your browser.');
    }
  }

  /** Prepare the connection of a call: keep a two-way video line, and play what comes in. */
  function wire(c, pc) {
    if (c.pc === pc) return; // both JsSIP events announced it
    c.pc = pc;
    const videoLine = (add) => {
      let line = pc.getTransceivers().find((t) => t.receiver.track?.kind === 'video' && !t.stopped);
      if (!line && add) line = pc.addTransceiver('video', { direction: 'sendrecv', streams: [c.mic] });
      if (!line) return; // the other side has no video (e.g. a desk phone)
      line.direction = 'sendrecv';
      try { line.sender.setStreams?.(c.mic); } catch { /* only groups sound and picture */ }
      c.videoSender = line.sender;
    };
    const offer = pc.createOffer.bind(pc), answer = pc.createAnswer.bind(pc), remote = pc.setRemoteDescription.bind(pc);
    pc.createOffer = (o) => { if (!c.videoSender) videoLine(!c.incoming); return offer(o); };
    pc.createAnswer = (o) => { if (!c.videoSender) videoLine(false); return answer(o); };
    // FreeSWITCH leaves out the names of the sound and video lines (a=mid). Browsers need them to match the lines.
    pc.setRemoteDescription = (d) => {
      let sdp = d.sdp || '';
      if (!/^a=mid:/m.test(sdp)) {
        const own = [...(pc.localDescription?.sdp || '').matchAll(/^a=mid:(\S+)/gm)].map((m) => m[1]);
        sdp = sdp.split(/^(?=m=)/m).map((p, i) => (i ? p.replace(/\r?\n/, `\r\na=mid:${own[i - 1] ?? i - 1}\r\n`) : p)).join('');
      }
      return remote({ type: d.type, sdp });
    };
    pc.addEventListener('track', ({ track }) => {
      const out = box(track.kind === 'video' ? 'rvideo' : 'raudio');
      out.srcObject = new MediaStream([track]);
      out.play?.().catch(() => {});
      track.onmute = track.onunmute = draw;
      draw();
    });
  }

  function watch(c) {
    const s = c.session;
    s.on('peerconnection', ({ peerconnection }) => wire(c, peerconnection));
    if (s.connection) wire(c, s.connection);
    // Don't wait for slow network routes: send the call as soon as our internet address is known for every line (sound and
    // video each need their own, FreeSWITCH doesn't bundle them), or after a second.
    let go = null;
    const reachable = new Set();
    s.on('icecandidate', ({ candidate, ready: send }) => {
      go ??= setTimeout(send, 1000);
      if (!/ typ (srflx|relay)/.test(candidate?.candidate || '')) return;
      reachable.add(candidate.sdpMLineIndex);
      if (reachable.size >= s.connection.getTransceivers().filter((t) => !t.stopped).length) setTimeout(send, 60);
    });
    s.on('progress', ({ originator, response }) => { if (originator === 'remote' && !c.at) { c.ringing = true; if (!response?.body) ring('out'); draw(); } });
    const connected = () => {
      if (c.at) return;
      c.at = Date.now();
      ring(null);
      if (c.wantVideo) video('camera').catch((e) => note(e.message));
      draw();
    };
    s.on('accepted', connected);
    s.on('confirmed', connected);
    const over = (e) => {
      if (call !== c) return;
      ring(null);
      free(c.mic); free(c.stream);
      call = null;
      for (const id of ['raudio', 'rvideo', 'lvideo']) box(id).srcObject = null;
      const code = e?.message?.status_code;
      if (!c.at && !c.incoming && e?.originator !== 'local') {
        note(code === 486 ? `${c.title} is busy.` : code === 603 || code === 403 ? `${c.title} is not accepting your call.` : code === 404 || code === 604 ? 'That number is not in service.' : 'The call could not be connected.');
      }
      if (document.fullscreenElement) document.exitFullscreen().catch(() => {});
      draw();
    };
    s.on('ended', over);
    s.on('failed', over);
  }

  async function dial(target, { withVideo = false, title, inCall = false } = {}) {
    if (call) throw new Error('You are already in a call.');
    if (!ready()) return false; // the page then asks your other phones to call
    context(); // we are inside a click: allow tones
    call = { starting: true, number: target.replace('+', ''), title: title || target, incoming: false, wantVideo: withVideo, sending: 'off', remoteVideo: null };
    const c = call;
    draw();
    try {
      c.mic = await microphone();
      if (call !== c) { free(c.mic); return true; } // hung up meanwhile
      c.session = ua.call(`sip:${encodeURIComponent(target.replace('+', ''))}@${creds.domain}`, { mediaStream: c.mic, pcConfig: { iceServers: creds.iceServers }, extraHeaders: withVideo ? ['X-LP-Video: 1'] : [],
        eventHandlers: { peerconnection: ({ peerconnection }) => wire(c, peerconnection) } });
      watch(c);
      c.starting = false;
      draw();
      if (inCall) note(`${c.title} is already in another call. Wait, or leave a message.`);
    } catch (e) {
      free(c.mic);
      if (call === c) call = null;
      draw();
      throw e;
    }
    return true;
  }

  function incoming(session, request) {
    if (call) return session.terminate({ status_code: 486 }); // busy here; your other phones keep ringing
    const number = (session.remote_identity?.uri?.user || '').replace('+', '');
    const known = /^\d{7,}$/.test(number) ? names.get('+' + number) : null;
    call = { session, number, incoming: true, sending: 'off', remoteVideo: null, title: known || session.remote_identity?.display_name || (number ? pretty('+' + number) : 'Unknown'),
      video: request.getHeader('X-LP-Video') === '1' };
    const c = call;
    if (/^\d{7,}$/.test(number)) api('POST', '/api/dial/check', { input: '+' + number }).then((r) => { c.warning = r.warning; c.verified = r.verified && r.name; draw(); }).catch(() => {});
    watch(call);
    ring('in');
    draw();
    box('cAnswer').focus();
  }
  async function answer(withVideo) {
    const c = call;
    if (!c?.incoming || c.at || c.answering) return;
    c.answering = true;
    ring(null);
    context();
    draw();
    try {
      c.mic = await microphone();
      if (call !== c) return free(c.mic); // the caller gave up meanwhile
      c.wantVideo = withVideo;
      c.session.answer({ mediaStream: c.mic, pcConfig: { iceServers: creds.iceServers } });
    } catch (e) {
      c.answering = false;
      draw();
      note(e.message); // still ringing: allow the microphone and try again
    }
  }
  function hangup() {
    const c = call;
    if (!c) return;
    if (c.session) return c.session.terminate(c.incoming && !c.at ? { status_code: 486 } : undefined);
    call = null; // still waiting for the microphone
    draw();
  }

  // ---------- in a call ----------
  const tell = (c) => { if (c.at && /^\d{7,}$/.test(c.number)) api('POST', '/api/calls/media', { to: '+' + c.number, video: c.held ? 'off' : c.sending }).catch(() => {}); };
  async function video(what) {
    const c = call;
    if (!c || c.switching) return;
    if (!c.videoSender) throw new Error('The other phone does not support video.');
    c.switching = true;
    let next = null;
    try {
      if (what === 'camera') {
        next = await navigator.mediaDevices.getUserMedia({ video: { width: { ideal: 1280 }, height: { ideal: 720 } } }).catch(() => { throw new Error('The camera could not start. Check that it is connected, and allow it for this website.'); });
      } else if (what === 'screen') {
        next = await navigator.mediaDevices.getDisplayMedia({ video: { frameRate: 15 } }).catch(() => null);
        if (!next) return; // cancelled
      }
      if (call !== c) return free(next);
      const track = next?.getVideoTracks()[0] ?? null;
      await c.videoSender.replaceTrack(track);
      free(c.stream);
      c.stream = next;
      c.sending = what;
      // "Stop sharing" in the browser's own bar
      if (track) track.onended = () => { if (call === c && c.stream === next) video('off').catch(() => {}); };
      box('lvideo').srcObject = next;
      tell(c);
    } catch (e) {
      free(next);
      throw e;
    } finally {
      c.switching = false;
      draw();
    }
  }
  function mute() {
    if (!call?.at) return;
    call.muted = !call.muted;
    call.muted ? call.session.mute({ audio: true }) : call.session.unmute({ audio: true });
    draw();
  }
  function hold() {
    const c = call;
    if (!c?.at) return;
    const ok = c.held ? c.session.unhold() : c.session.hold();
    if (!ok) return note('Please wait a moment and try again.');
    c.held = !c.held;
    c.stream?.getVideoTracks().forEach((t) => { t.enabled = !c.held; });
    tell(c);
    draw();
  }
  function key(k) {
    beep(KEYS[k], 0.15);
    if (call?.at) call.session.sendDTMF(k, { transportType: 'RFC2833' });
  }

  // ---------- screen ----------
  let noteOff = null;
  function note(text) {
    box('cNote').textContent = text;
    clearTimeout(noteOff);
    noteOff = setTimeout(() => { box('cNote').textContent = ''; draw(); }, 6000);
    draw();
  }
  const clock = (ms) => { const s = Math.max(0, Math.floor(ms / 1000)), p = (n) => String(n).padStart(2, '0'); return s >= 3600 ? `${Math.floor(s / 3600)}:${p(Math.floor(s / 60) % 60)}:${p(s % 60)}` : `${Math.floor(s / 60)}:${p(s % 60)}`; };
  setInterval(() => { if (call?.at) box('cTime').textContent = clock(Date.now() - call.at); }, 1000);

  function draw() {
    const c = call, on = !!c?.at, rings = !!c?.incoming && !on;
    box('call').hidden = !c && !box('cNote').textContent;
    box('cMain').hidden = !c;
    if (!c) { box('cKeys').hidden = true; return; }
    box('cName').textContent = c.warning ? `⚠️ ${c.warning === 'suspected' ? 'POSSIBLE SCAM' : c.warning.toUpperCase() + ' WARNING'}: ${c.title}` : c.verified ? `✔ ${c.verified} (verified business)` : c.title;
    box('cState').textContent = on ? (c.held ? 'On hold' : 'In a call') : c.answering ? 'Connecting…' : rings ? (c.video ? 'Incoming video call' : 'Incoming call') : c.ringing ? 'Ringing…' : 'Calling…';
    box('cTime').textContent = on ? clock(Date.now() - c.at) : '';
    box('cAnswer').hidden = !rings || c.answering;
    box('cAnswerV').hidden = !rings || c.answering || !c.video;
    box('cEnd').textContent = rings && !c.answering ? '✕ Decline' : '📵 Hang up';
    for (const id of ['cMute', 'cHold', 'cPad', 'cCam', 'cShare', 'cFull']) box(id).hidden = !on;
    const press = (id, yes, a, b) => { box(id).setAttribute('aria-pressed', String(!!yes)); box(id).textContent = yes ? b : a; };
    press('cMute', c.muted, '🎤 Mute', '🔇 Unmute');
    press('cHold', c.held, '⏸ Hold', '▶ Resume');
    press('cCam', c.sending === 'camera', '📷 Camera', '📷 Camera off');
    press('cShare', c.sending === 'screen', '🖥 Share screen', '🖥 Stop sharing');
    box('cPad').setAttribute('aria-expanded', String(!box('cKeys').hidden));
    box('cCam').disabled = box('cShare').disabled = !c.videoSender || c.held;
    if (on && !navigator.mediaDevices.getDisplayMedia) box('cShare').hidden = true; // phones' browsers
    if (!on) box('cKeys').hidden = true;
    const track = box('rvideo').srcObject?.getVideoTracks()[0];
    const picture = on && !!track && (c.remoteVideo ?? !track.muted); // their app tells us; otherwise see if a picture arrives
    box('rvideo').hidden = !picture;
    if (!picture) box('cFull').hidden = true;
    box('lvideo').hidden = c.sending === 'off';
    box('lvideo').classList.toggle('mirror', c.sending === 'camera');
    box('cVideo').hidden = !picture && c.sending === 'off';
  }

  function pad(press) {
    return el('div', { className: 'pad' }, ...['1', '2', '3', '4', '5', '6', '7', '8', '9', '*', '0', '#'].map((k) => {
      const b = el('button', { type: 'button', className: 'ghost', textContent: k, onclick: () => press(k) });
      if (k === '*' || k === '#') b.setAttribute('aria-label', k === '*' ? 'star' : 'pound');
      return b;
    }));
  }

  const safe = (fn) => () => Promise.resolve().then(fn).catch((e) => note(e.message));
  function init() {
    box('cAnswer').onclick = () => answer(false);
    box('cAnswerV').onclick = () => answer(true);
    box('cEnd').onclick = hangup;
    box('cMute').onclick = mute;
    box('cHold').onclick = hold;
    box('cCam').onclick = safe(() => video(call?.sending === 'camera' ? 'off' : 'camera'));
    box('cShare').onclick = safe(() => video(call?.sending === 'screen' ? 'off' : 'screen'));
    box('cFull').onclick = () => box('rvideo').requestFullscreen?.().catch(() => {});
    box('cPad').onclick = () => { box('cKeys').hidden = !box('cKeys').hidden; draw(); };
    box('cKeys').append(pad(key));
    addEventListener('beforeunload', (e) => { if (call?.at) e.preventDefault(); }); // "Leave this page?"
    addEventListener('pagehide', () => stop());
    addEventListener('pageshow', (e) => { if (e.persisted && token) start(); });
    addEventListener('online', () => { if (token && !ready()) start(); });
  }

  return {
    init, start, stop, dial, ready, pad, key: (k) => beep(KEYS[k], 0.15),
    busy: () => !!call,
    /** Their app says the camera or screen went on or off. */
    remoteVideo: (from, on) => { if (call && call.number === from.replace('+', '')) { call.remoteVideo = on; draw(); } },
  };
})();
