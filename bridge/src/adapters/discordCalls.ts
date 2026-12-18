// Discord voice calling: /call and /hangup, plus incoming calls from FreeSWITCH (Answer/Decline in DMs).
// One active call per Discord server (a bot can only be in one voice channel per server).
import { ActionRowBuilder, ButtonBuilder, ButtonStyle, EmbedBuilder, MessageFlags } from 'discord.js';
import type { ButtonInteraction, ChatInputCommandInteraction, Client, Message, VoiceBasedChannel } from 'discord.js';
import type { SipUA, IncomingCall, SipCall } from '../voice/sip.ts';
import { VoiceBridge } from '../voice/discordVoice.ts';
import type { LocalPhoneApi, LpUser } from '../core/api.ts';
import type { Commands } from '../core/commands.ts';

interface Active { bridge: VoiceBridge; call?: SipCall; label: string; startedBy: string }
interface Pending { inc: IncomingCall; discordUserId: string; dm?: Message; timer: ReturnType<typeof setTimeout> }

const RING_SECONDS = 30;
const digits = (e164: string) => e164.replace(/^\+/, '');

export class DiscordCalls {
  client: Client;
  sip: SipUA;
  api: LocalPhoneApi;
  commands: Commands;
  active = new Map<string, Active>();     // guildId -> call
  pending = new Map<string, Pending>();   // SIP Call-ID -> incoming call waiting for Answer

  constructor(client: Client, sip: SipUA, api: LocalPhoneApi, commands: Commands) {
    this.client = client;
    this.sip = sip;
    this.api = api;
    this.commands = commands;
    sip.on('invite', (inc: IncomingCall) => this.onIncoming(inc).catch((e) => {
      console.error('[discord-voice] incoming call error', e);
      inc.reject(500, 'Server Internal Error');
    }));
  }

  private voiceChannelOf(userId: string, preferGuild?: string): VoiceBasedChannel | null {
    const guilds = [...this.client.guilds.cache.values()].sort((a) => (a.id === preferGuild ? -1 : 0));
    for (const g of guilds) {
      const ch = g.voiceStates.cache.get(userId)?.channel;
      if (ch) return ch;
    }
    return null;
  }

  platform = 'discord';
  /** Optional: only members with this role may /call out. */
  callRoleId?: string;

  /** /call <number>. `fromOverride` = call from another line (e.g. the support line for /ticket callback). */
  async outgoing(i: ChatInputCommandInteraction, input: string, fromOverride?: { e164: string; display: string; name: string }): Promise<string> {
    if (!i.guild) return '❌ Use /call inside a server, while you are in a voice channel.';
    if (this.callRoleId && !(i.member as any)?.roles?.cache?.has(this.callRoleId)) return '⛔ You need the caller role to make LocalPhone calls in this server.';
    const channel = this.voiceChannelOf(i.user.id, i.guild.id);
    if (!channel || channel.guild.id !== i.guild.id) return '🔇 Join a voice channel in this server first, then use /call.';
    if (this.active.has(i.guild.id)) return '📞 There is already a call in this server. Use /hangup first.';

    const a = { platform: this.platform, platformUserId: i.user.id };
    const check = await this.commands.checkCall(a, input);
    if (!check.ok) return check.text;
    let me: LpUser;
    try {
      me = fromOverride
        ? { id: 0, displayName: fromOverride.name, country: 'US', numbers: [{ e164: fromOverride.e164, display: fromOverride.display, primary: true }] }
        : (await this.api.post<{ user: LpUser }>('/api/bridge/me', a)).user;
    } catch {
      return '❌ You need a LocalPhone number first: use /register or /link.';
    }
    const from = me.numbers[0]!;
    const target = check.kind === 'internal' ? digits(check.e164!) : check.kind === 'voicemail' ? '*86' : check.kind === 'conference' ? check.e164! : digits(check.e164!);

    const bridge = new VoiceBridge(channel, [i.user.id, ...channel.members.filter((m) => !m.user.bot).map((m) => m.id)]);
    const entry: Active = { bridge, label: check.text.replace('📞 Calling ', '').replace('…', ''), startedBy: i.user.id };
    this.active.set(i.guild.id, entry);
    bridge.onStop = (reason) => {
      this.active.delete(i.guild!.id);
      i.followUp({ content: `📴 Call ended (${reason}).`, flags: MessageFlags.Ephemeral }).catch(() => {});
    };
    try {
      await bridge.join();
    } catch (e: any) {
      bridge.stop('could not join voice');
      return `❌ Could not join your voice channel: ${e?.message ?? e}`;
    }
    this.sip.call(digits(from.e164), target, me.displayName, (call) => {
      entry.call = call;
      bridge.attach(call); // hear ringback / early media
      call.once('ringing', () => bridge.ringback(from.e164.startsWith('+44') ? 'GB' : 'US'));
    }).then(() => {
      i.followUp({ content: `✅ Connected to ${entry.label}. Use /hangup to end.`, flags: MessageFlags.Ephemeral }).catch(() => {});
    }).catch((e: Error) => {
      const msg = /486|600/.test(e.message) ? 'busy' : /480|408/.test(e.message) ? 'no answer' : /404|484|604/.test(e.message) ? 'not in service' : e.message;
      bridge.stop(msg);
    });
    return `📞 Calling ${entry.label} from ${from.display}… (you'll hear it ringing in ${channel.name})`;
  }

  mute(guildId: string | null): string {
    const a = guildId ? this.active.get(guildId) : undefined;
    if (!a) return 'There is no LocalPhone call in this server.';
    a.bridge.muted = !a.bridge.muted;
    return a.bridge.muted ? '🔇 Muted: the other side can not hear this channel.' : '🔊 Unmuted.';
  }

  hold(guildId: string | null): string {
    const a = guildId ? this.active.get(guildId) : undefined;
    if (!a) return 'There is no LocalPhone call in this server.';
    a.bridge.setHold(!a.bridge.held);
    return a.bridge.held ? '⏸️ On hold (they hear a beep). Use /hold again to resume.' : '▶️ Resumed.';
  }

  hangup(guildId: string | null): string {
    const a = guildId ? this.active.get(guildId) : undefined;
    if (!a) return 'There is no LocalPhone call in this server.';
    a.bridge.stop('hung up');
    return '📴 Hung up.';
  }

  /** FreeSWITCH is ringing a number that belongs to a Discord-linked user. */
  private async onIncoming(inc: IncomingCall) {
    const owner = await this.api.post<{ displayName: string; linked: { platform: string; platformUserId: string }[]; serverLine: string | null }>(
      '/api/bridge/number-owner', { e164: '+' + inc.toUser },
    ).catch(() => null);
    if (owner?.serverLine) return this.answerServerLine(inc, owner.serverLine);
    const discordId = owner?.linked.find((l) => l.platform === this.platform)?.platformUserId;
    if (!discordId) return inc.reject(404, 'Not Found');

    const fromDisplay = await this.api.post<{ display: string; name?: string }>('/api/bridge/number-info', { e164: '+' + inc.fromUser })
      .catch(() => ({ display: '+' + inc.fromUser, name: undefined }));
    const caller = `${inc.fromName || fromDisplay.name || 'Unknown'} (${fromDisplay.display})`;
    const callId = inc.call.dialog.callId;
    const timer = setTimeout(() => {
      inc.reject(480, 'Temporarily Unavailable'); // FreeSWITCH then sends it to voicemail
    }, RING_SECONDS * 1000);
    const p: Pending = { inc, discordUserId: discordId, timer };
    this.pending.set(callId, p);
    inc.call.once('ended', () => {
      clearTimeout(timer);
      this.pending.delete(callId);
      if (inc.call.state !== 'active' && p.dm) {
        p.dm.edit({ embeds: [new EmbedBuilder().setColor(0x99aab5).setTitle(`📵 Missed call from ${caller}`)], components: [] }).catch(() => {});
      }
    });

    const user = await this.client.users.fetch(discordId);
    const inVoice = this.voiceChannelOf(discordId);
    p.dm = await user.send({
      embeds: [new EmbedBuilder().setColor(0x57f287).setTitle(`📞 Incoming call from ${caller}`)
        .setDescription(inVoice ? `Answer to connect it to **${inVoice.name}**.` : 'Join a voice channel, then press **Answer**.')],
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`answer:${callId}`).setLabel('Answer').setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(`decline:${callId}`).setLabel('Decline').setStyle(ButtonStyle.Danger),
      )],
    });
  }

  /** A Discord server's own number: auto-answer into the lobby voice channel. */
  private async answerServerLine(inc: IncomingCall, line: string) {
    const [, guildId, channelId] = line.split(':');
    const ch = await this.client.channels.fetch(channelId!).catch(() => null);
    if (!ch || !ch.isVoiceBased() || ch.guild.id !== guildId) return inc.reject(480, 'Temporarily Unavailable');
    if (this.active.has(ch.guild.id)) return inc.reject(486, 'Busy Here');
    const bridge = new VoiceBridge(ch);
    this.active.set(ch.guild.id, { bridge, call: inc.call, label: inc.fromUser, startedBy: 'server-line' });
    bridge.onStop = () => this.active.delete(ch.guild.id);
    try {
      await bridge.join();
    } catch {
      bridge.stop('could not join voice');
      return inc.reject(480, 'Temporarily Unavailable');
    }
    bridge.attach(inc.call);
    inc.accept();
    const info = await this.api.post<{ display: string; name?: string }>('/api/bridge/number-info', { e164: '+' + inc.fromUser }).catch(() => null);
    if ('send' in ch) (ch as any).send(`📞 Incoming LocalPhone call from **${info?.name ?? inc.fromName ?? 'Unknown'}** (${info?.display ?? inc.fromUser}) - connected here. Use /hangup to end.`).catch(() => {});
  }

  async onButton(i: ButtonInteraction, kind: string, callId: string) {
    const p = this.pending.get(callId);
    if (!p || p.discordUserId !== i.user.id) {
      return i.update({ components: [], embeds: [new EmbedBuilder().setTitle('This call has ended.')] });
    }
    if (kind === 'decline') {
      clearTimeout(p.timer);
      p.inc.reject(603, 'Decline');
      return i.update({ components: [], embeds: [new EmbedBuilder().setColor(0xed4245).setTitle('Call declined')] });
    }
    const channel = this.voiceChannelOf(i.user.id);
    if (!channel) return i.reply({ content: '🔇 Join a voice channel first, then press Answer again.', flags: MessageFlags.Ephemeral });
    if (this.active.has(channel.guild.id)) return i.reply({ content: 'The bot is already on a call in that server.', flags: MessageFlags.Ephemeral });
    await i.deferUpdate();
    clearTimeout(p.timer);
    const bridge = new VoiceBridge(channel);
    this.active.set(channel.guild.id, { bridge, call: p.inc.call, label: callId, startedBy: i.user.id });
    bridge.onStop = () => this.active.delete(channel.guild.id);
    try {
      await bridge.join();
    } catch {
      bridge.stop('could not join voice');
      p.inc.reject(480, 'Temporarily Unavailable');
      return;
    }
    bridge.attach(p.inc.call);
    p.inc.accept();
    this.pending.delete(callId);
    await i.editReply({ components: [], embeds: [new EmbedBuilder().setColor(0x57f287).setTitle(`🔊 Connected in ${channel.name}`).setDescription('Use /hangup to end the call.')] });
  }
}
