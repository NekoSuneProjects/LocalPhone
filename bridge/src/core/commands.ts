// Platform-agnostic command logic. Every adapter (Discord, Matrix, Stoat, ...) calls these,
// so all platforms behave the same. Safety rules (emergency block, internal only) live on the server.
import { ApiError } from './api.ts';
import type { LinkedAccount, LocalPhoneApi, LpEvent, LpUser } from './api.ts';

export const NOT_REAL_PHONE = 'LocalPhone is not a real phone service and cannot call emergency services.';

export interface Reply { text: string; ok: boolean }
const ok = (text: string): Reply => ({ text, ok: true });
const fail = (text: string): Reply => ({ text, ok: false });

function errText(e: unknown): Reply {
  if (e instanceof ApiError) return fail(e.data?.notLinked ? 'You are not set up yet. Use **register** (get a new number) or **link <code>** (use your app account).' : e.message);
  console.error(e);
  return fail('Something went wrong talking to LocalPhone. Try again later.');
}

const numbersList = (u: LpUser) => u.numbers.map((n) => `${n.primary ? '⭐ ' : ''}${n.display}`).join('\n');

export class Commands {
  api: LocalPhoneApi;
  constructor(api: LocalPhoneApi) {
    this.api = api;
  }

  async register(a: LinkedAccount, displayName: string, country?: string): Promise<Reply> {
    try {
      const r = await this.api.post<{ user: LpUser; created: boolean }>('/api/bridge/register', { ...a, displayName, country });
      return ok(`${r.created ? '🎉 Your new LocalPhone number' : 'You already have a LocalPhone number'}:\n${numbersList(r.user)}\n\n${NOT_REAL_PHONE}`);
    } catch (e) { return errText(e); }
  }

  async link(a: LinkedAccount, code: string): Promise<Reply> {
    try {
      const r = await this.api.post<{ user: LpUser }>('/api/bridge/link', { ...a, code: code.trim() });
      return ok(`🔗 Linked to **${r.user.displayName}**. Calls and texts to these numbers now reach you here:\n${numbersList(r.user)}`);
    } catch (e) { return errText(e); }
  }

  async unlink(a: LinkedAccount): Promise<Reply> {
    try {
      const r = await this.api.post<{ unlinked: boolean }>('/api/bridge/unlink', a);
      return r.unlinked ? ok('Unlinked. You will no longer get LocalPhone calls/texts here.') : fail('This account was not linked.');
    } catch (e) { return errText(e); }
  }

  async me(a: LinkedAccount): Promise<Reply> {
    try {
      const r = await this.api.post<{ user: LpUser }>('/api/bridge/me', a);
      return ok(`📞 Your LocalPhone number(s):\n${numbersList(r.user)}`);
    } catch (e) { return errText(e); }
  }

  async text(a: LinkedAccount, to: string, body: string, media?: string[]): Promise<Reply> {
    try {
      const r = await this.api.post<{ toDisplay: string; support: boolean }>('/api/bridge/messages', { ...a, to, body, media });
      return ok(r.support ? `✅ Sent to LocalPhone Support (${r.toDisplay}). Staff will reply here.` : `✅ ${media?.length ? 'Message + attachment' : 'Text'} sent to ${r.toDisplay}`);
    } catch (e) {
      if (e instanceof ApiError && e.data?.kind === 'emergency') return fail(`🚨 ${e.message}`);
      return errText(e);
    }
  }

  async groupText(a: LinkedAccount, groupId: number, body: string, media?: string[]): Promise<Reply> {
    try {
      const r = await this.api.post<{ groupName: string }>('/api/bridge/messages', { ...a, group: groupId, body, media });
      return ok(`✅ Sent to group **${r.groupName}**`);
    } catch (e) { return errText(e); }
  }

  async groupCreate(a: LinkedAccount, name: string, members: string[]): Promise<Reply> {
    try {
      const g = await this.api.post<{ id: number; name: string; members: { display: string }[] }>('/api/bridge/groups', { ...a, name, members });
      return ok(`👥 Group **${g.name}** created (id **${g.id}**):\n${g.members.map((m) => `• ${m.display}`).join('\n')}`);
    } catch (e) {
      if (e instanceof ApiError && e.data?.kind === 'emergency') return fail(`🚨 ${e.message}`);
      return errText(e);
    }
  }

  async groupList(a: LinkedAccount): Promise<Reply> {
    try {
      const r = await this.api.post<{ groups: { id: number; name: string; members: unknown[] }[] }>('/api/bridge/groups', a);
      if (!r.groups.length) return ok('No groups yet.');
      return ok('👥 Your groups:\n' + r.groups.map((g) => `• **${g.name}** (id ${g.id}, ${g.members.length} members)`).join('\n'));
    } catch (e) { return errText(e); }
  }

  /** Upload a file (from a chat platform) so it can be attached to a message. */
  async upload(a: LinkedAccount, data: Buffer, mime: string, name: string): Promise<string> {
    const q = new URLSearchParams({ platform: a.platform, platformUserId: a.platformUserId, name });
    const res = await fetch(`${this.api.base}/api/media?${q}`, {
      method: 'POST', headers: { 'x-service-key': this.api.key, 'content-type': mime }, body: new Uint8Array(data),
    });
    const j: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new ApiError(res.status, j);
    return j.id;
  }

  async inbox(a: LinkedAccount): Promise<Reply> {
    try {
      const r = await this.api.post<{ messages: any[] }>('/api/bridge/inbox', { ...a, limit: 10 });
      if (!r.messages.length) return ok('📭 No texts yet.');
      return ok('📬 Latest texts:\n' + r.messages.map((m) => `• **${m.from_e164}** (${new Date(m.created_at).toLocaleString()}): ${m.body}`).join('\n'));
    } catch (e) { return errText(e); }
  }

  async voicemail(a: LinkedAccount): Promise<Reply & { latest?: number }> {
    try {
      const r = await this.api.post<{ unheard: number; voicemails: any[] }>('/api/bridge/voicemail', a);
      if (!r.voicemails.length) return ok('📼 No voicemail.');
      return { ...ok(`📼 Voicemail (${r.unheard} new):\n` + r.voicemails.map((v) =>
        `${v.heard_at ? '•' : '🔴'} **${v.fromDisplay}** (${v.duration_s}s, ${new Date(v.created_at).toLocaleString()})${v.transcript ? `: "${v.transcript}"` : ''}`).join('\n')), latest: r.voicemails[0].id };
    } catch (e) { return errText(e); }
  }

  /** Dial check. Voice is handled by the adapter's voice module (if it has one). */
  async checkCall(a: LinkedAccount, input: string): Promise<Reply & { kind?: string; e164?: string }> {
    try {
      const r = await this.api.post<any>('/api/bridge/dial/check', { ...a, input });
      if (r.kind === 'emergency') return { ...fail(`🚨 ${r.message}`), kind: r.kind };
      if (r.kind === 'invalid') return { ...fail('❌ That number is not in the LocalPhone network.'), kind: r.kind };
      return { ...ok(`📞 Calling ${r.display}…`), kind: r.kind, e164: r.e164 };
    } catch (e) { return errText(e); }
  }

  async tickets(action: 'list' | 'close' | 'assign', id?: number, staffName?: string): Promise<Reply> {
    try {
      const r = await this.api.post<any>('/api/bridge/tickets', { action, id, staffName });
      if (action === 'list') {
        if (!r.tickets.length) return ok('🎫 No open tickets.');
        return ok('🎫 Open tickets:\n' + r.tickets.map((t: any) => `• **#${t.id}** ${t.name ?? ''} ${t.display}${t.assigned_to ? ` (assigned: ${t.assigned_to})` : ''}`).join('\n'));
      }
      return ok(action === 'close' ? `✅ Ticket #${id} closed (the user was told).` : `👤 Ticket #${id} assigned to ${staffName}.`);
    } catch (e) { return errText(e); }
  }

  async supportReply(to: string, body: string, staffName: string): Promise<Reply> {
    try {
      await this.api.post('/api/bridge/support/reply', { to, body, staffName });
      return ok(`✅ Reply sent to ${to}`);
    } catch (e) { return errText(e); }
  }
}

export const mapUrl = (lat: number, lng: number) => `https://www.openstreetmap.org/?mlat=${lat}&mlon=${lng}#map=16/${lat}/${lng}`;

/** Text version of RCS-style rich content (cards, quick replies, location, voice notes). */
export function richText(r: any): string {
  if (!r) return '';
  const out: string[] = [];
  for (const c of r.card ? [r.card] : r.carousel ?? []) {
    out.push(`🃏 **${c.title}**${c.description ? `\n${c.description}` : ''}`);
    for (const a of c.actions ?? []) {
      out.push(a.type === 'url' ? `🔗 ${a.label}: ${a.value}` : a.type === 'call' ? `📞 ${a.label}: ${a.value}`
        : a.type === 'location' ? `📍 ${a.label}: ${mapUrl(Number(a.value.split(',')[0]), Number(a.value.split(',')[1]))}` : `↩️ ${a.label}`);
    }
  }
  if (r.location) out.push(`📍 ${r.location.label ?? 'Shared location'}: ${mapUrl(r.location.lat, r.location.lng)}`);
  if (r.voiceNote) out.push(`🎤 Voice note (${r.voiceNote.durationS}s)`);
  if (r.suggestions?.length) out.push(`Quick replies: ${r.suggestions.map((s: string) => `"${s}"`).join(' · ')}`);
  return out.join('\n');
}

/** Plain-text rendering of an incoming event (used by text-only platforms). */
export function renderEvent(ev: LpEvent): string {
  const d = ev.data;
  switch (ev.type) {
    case 'message.new': {
      const files = (d.media ?? []).map((m: any) => `\n📎 ${m.name} (${m.mime}, open in the LocalPhone app)`).join('');
      const rich = richText(d.rich);
      const body = [d.body, rich].filter(Boolean).join('\n');
      return d.groupId
        ? `👥 [${d.groupName}] ${d.fromName} (${d.fromDisplay}):\n${body}${files}`
        : `💬 Text from ${d.fromName} (${d.fromDisplay}):\n${body}${files}`;
    }
    case 'support.message':
      return `🎫 Support ticket from ${d.fromName} (${d.fromDisplay}):\n${d.body}`;
    case 'voicemail.new':
      return `📼 New voicemail from ${d.fromDisplay}${d.transcript ? `:\n"${d.transcript}"` : ''}`;
    case 'call.missed':
      return `📵 Missed call from ${d.fromDisplay}`;
    default:
      return '';
  }
}

export const HELP = `**LocalPhone commands**
register [US|GB]: get a free LocalPhone number
link <code>: connect your app account (get the code in the app: Settings > Link account)
unlink: disconnect this account
mynumber: show your numbers
text <number> <message>: send a text (e.g. text +12025550142 hi!)
inbox: latest texts
voicemail: your voicemail
groups: list your group chats
group create <name> <numbers...>: make a group
group <id> <message>: text a group
call <number>: call a number (Discord: join a voice channel first)
hangup: end the call (Discord)
support <message>: text LocalPhone Support (or text 0)

${NOT_REAL_PHONE}`;
