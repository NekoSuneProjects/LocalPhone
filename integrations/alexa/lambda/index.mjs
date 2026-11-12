// LocalPhone Alexa skill (AWS Lambda, Node 20+, no dependencies).
// Env: LOCALPHONE_URL = https://phone.example.org (your LocalPhone server, must be HTTPS and reachable from AWS).
// Account linking: Implicit grant, Authorization URI = https://phone.example.org/oauth/authorize
// Alexa cannot place real calls from a skill; "call back" rings YOUR LocalPhone devices, then connects.

const BASE = (process.env.LOCALPHONE_URL ?? '').replace(/\/$/, '');

const speak = (text, end = true, reprompt) => ({
  version: '1.0',
  response: {
    outputSpeech: { type: 'PlainText', text },
    ...(reprompt ? { reprompt: { outputSpeech: { type: 'PlainText', text: reprompt } } } : {}),
    shouldEndSession: end,
  },
});
const linkCard = () => ({
  version: '1.0',
  response: { outputSpeech: { type: 'PlainText', text: 'Please link your LocalPhone account in the Alexa app first.' }, card: { type: 'LinkAccount' }, shouldEndSession: true },
});

async function api(token, method, path, body) {
  const res = await fetch(BASE + path, {
    method,
    headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(6000),
  });
  const data = await res.json().catch(() => ({}));
  if (res.status === 401) throw Object.assign(new Error('unlinked'), { unlinked: true });
  if (!res.ok) throw new Error(data.error ?? `HTTP ${res.status}`);
  return data;
}

const plural = (n, w) => `${n} ${w}${n === 1 ? '' : 's'}`;
const sayNumber = (d) => String(d ?? '').replace(/[^\d]/g, '').split('').join(' ');

async function summary(token) {
  const s = await api(token, 'GET', '/api/summary');
  const parts = [];
  if (s.unreadTexts) parts.push(plural(s.unreadTexts, 'unread text'));
  if (s.newVoicemails) parts.push(plural(s.newVoicemails, 'new voicemail'));
  if (s.missedCalls24h) parts.push(plural(s.missedCalls24h, 'missed call'));
  return parts.length ? `You have ${parts.join(', ')}.` : 'You have no new texts, voicemails or missed calls.';
}

async function readMessages(token) {
  const { messages } = await api(token, 'GET', '/api/messages');
  const me = (await api(token, 'GET', '/api/me')).numbers.map((n) => n.e164);
  const unread = messages.filter((m) => !me.includes(m.from_e164) && !m.read_at && !m.deleted_at).slice(0, 3);
  if (!unread.length) return 'You have no unread texts.';
  const { contacts } = await api(token, 'GET', '/api/contacts');
  const name = (e) => contacts.find((c) => c.e164 === e)?.name ?? `number ${sayNumber(e).slice(-7)}`;
  const lines = unread.map((m) => `From ${name(m.from_e164)}: ${m.body || 'an attachment'}.`);
  await Promise.all(unread.map((m) => api(token, 'POST', `/api/messages/${m.id}/read`, {}).catch(() => {})));
  return lines.join(' ');
}

async function readVoicemail(token) {
  const { voicemails } = await api(token, 'GET', '/api/voicemail');
  const fresh = voicemails.filter((v) => !v.heard_at).slice(0, 3);
  if (!fresh.length) return 'You have no new voicemails.';
  await Promise.all(fresh.map((v) => api(token, 'POST', `/api/voicemail/${v.id}/heard`, {}).catch(() => {})));
  return fresh.map((v) => `Voicemail from ${v.fromDisplay}${v.transcript ? `: ${v.transcript}` : `, ${v.duration_s} seconds long`}.`).join(' ');
}

async function sendText(token, contactName, message) {
  if (!contactName || !message) return null;
  const { contacts } = await api(token, 'GET', '/api/contacts');
  const want = contactName.toLowerCase();
  const c = contacts.find((x) => x.name.toLowerCase() === want) ?? contacts.find((x) => x.name.toLowerCase().includes(want));
  if (!c) return `I couldn't find ${contactName} in your LocalPhone contacts.`;
  await api(token, 'POST', '/api/messages', { to: c.e164, body: message });
  return `Sent to ${c.name}.`;
}

async function callBack(token) {
  const { calls } = await api(token, 'GET', '/api/calls');
  const last = calls.find((c) => c.direction === 'in');
  if (!last) return 'There is nobody to call back.';
  await api(token, 'POST', '/api/calls/click-to-call', { to: last.number });
  return `Okay. Your LocalPhone will ring now, then it connects you to ${last.name ?? 'the caller'}.`;
}

export const handler = async (event) => {
  const req = event.request ?? {};
  const token = event.context?.System?.user?.accessToken ?? event.session?.user?.accessToken;
  if (req.type === 'SessionEndedRequest') return { version: '1.0', response: {} };
  if (!token) return linkCard();
  try {
    if (req.type === 'LaunchRequest') return speak(`${await summary(token)} You can say: read my texts, check voicemail, or text someone.`, false, 'What would you like to do?');
    const intent = req.intent?.name;
    const slot = (n) => req.intent?.slots?.[n]?.value;
    switch (intent) {
      case 'SummaryIntent': return speak(await summary(token));
      case 'ReadMessagesIntent': return speak(await readMessages(token));
      case 'CheckVoicemailIntent': return speak(await readVoicemail(token));
      case 'SendTextIntent': {
        const r = await sendText(token, slot('contact'), slot('message'));
        return r ? speak(r) : speak('Who should I text, and what should it say?', false, 'For example: text Sam I am on my way.');
      }
      case 'CallBackIntent': return speak(await callBack(token));
      case 'AMAZON.HelpIntent': return speak('Say: read my texts, check my voicemail, text Sam I am on my way, or call back. LocalPhone cannot call emergency services.', false, 'What would you like to do?');
      case 'AMAZON.StopIntent':
      case 'AMAZON.CancelIntent':
      case 'AMAZON.NavigateHomeIntent': return speak('Bye.');
      default: return speak("Sorry, I can't do that with LocalPhone yet.");
    }
  } catch (e) {
    if (e.unlinked) return linkCard();
    return speak(`LocalPhone had a problem: ${e.message}.`);
  }
};
