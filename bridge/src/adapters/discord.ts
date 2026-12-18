// Discord adapter (discord.js v14): slash commands, DM delivery, reply buttons, support tickets.
import {
  ActionRowBuilder, AttachmentBuilder, ButtonBuilder, ButtonStyle, ChannelType, Client, EmbedBuilder, GatewayIntentBits,
  MessageFlags, ModalBuilder, Partials, PermissionFlagsBits, SlashCommandBuilder, TextInputBuilder, TextInputStyle,
} from 'discord.js';
import type { ChatInputCommandInteraction, Interaction, GuildMember, TextChannel } from 'discord.js';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Adapter, Bridge } from '../core/bridge.ts';
import type { LpEvent } from '../core/api.ts';
import { HELP, NOT_REAL_PHONE, mapUrl } from '../core/commands.ts';
import type { Reply } from '../core/commands.ts';
import { SipUA } from '../voice/sip.ts';
import type { SipConfig } from '../voice/sip.ts';
import { DiscordCalls } from './discordCalls.ts';

export interface DiscordConfig {
  token: string;
  /** Platform name for linked accounts. 'discord' by default; 'gamevox' for GameVox (Discord-compatible API). */
  platform?: string;
  /** REST API base for Discord-compatible platforms, e.g. https://app-api.gamevox.com/api */
  restApi?: string;
  /** Register commands to one guild (instant) instead of globally (can take up to 1h). */
  guildId?: string;
  supportChannelId?: string;
  supportRoleId?: string;
  /** Only members with this role may /call out (empty = everyone). */
  callRoleId?: string;
  /** JSON file that remembers which Discord thread shows which group chat. */
  threadsFile?: string;
  /** Enables voice calls (bot acts as a SIP phone for FreeSWITCH). */
  sip?: SipConfig;
}

const COLORS = { ok: 0x57f287, fail: 0xed4245, info: 0x5865f2, support: 0xfee75c };

const commands = [
  new SlashCommandBuilder().setName('register').setDescription('Get a free LocalPhone number')
    .addStringOption((o) => o.setName('country').setDescription('Number country').addChoices(
      { name: 'US / Canada (+1)', value: 'US' }, { name: 'United Kingdom (+44)', value: 'GB' })),
  new SlashCommandBuilder().setName('link').setDescription('Link your LocalPhone app account')
    .addStringOption((o) => o.setName('code').setDescription('Code from the app (Settings > Link account)').setRequired(true)),
  new SlashCommandBuilder().setName('unlink').setDescription('Disconnect this Discord account from LocalPhone'),
  new SlashCommandBuilder().setName('mynumber').setDescription('Show your LocalPhone number(s)'),
  new SlashCommandBuilder().setName('text').setDescription('Send a text to a LocalPhone number')
    .addStringOption((o) => o.setName('number').setDescription('e.g. +1 202 555 0142').setRequired(true))
    .addStringOption((o) => o.setName('message').setDescription('Your message').setMaxLength(2000))
    .addAttachmentOption((o) => o.setName('file').setDescription('Photo, video, audio or file (MMS)')),
  new SlashCommandBuilder().setName('group').setDescription('Group texts')
    .addSubcommand((s) => s.setName('create').setDescription('Make a group chat')
      .addStringOption((o) => o.setName('name').setDescription('Group name').setRequired(true).setMaxLength(64))
      .addStringOption((o) => o.setName('members').setDescription('Numbers, separated by commas').setRequired(true)))
    .addSubcommand((s) => s.setName('list').setDescription('Your group chats'))
    .addSubcommand((s) => s.setName('thread').setDescription('Show a group chat in a private Discord thread here (run again in DMs to undo)')
      .addIntegerOption((o) => o.setName('id').setDescription('Group id (see /group list)').setRequired(true)))
    .addSubcommand((s) => s.setName('text').setDescription('Send to a group')
      .addIntegerOption((o) => o.setName('id').setDescription('Group id (see /group list)').setRequired(true))
      .addStringOption((o) => o.setName('message').setDescription('Message').setMaxLength(2000))
      .addAttachmentOption((o) => o.setName('file').setDescription('Photo, video, audio or file'))),
  new SlashCommandBuilder().setName('inbox').setDescription('Show your latest texts'),
  new SlashCommandBuilder().setName('voicemail').setDescription('Your voicemail (with the latest recording)'),
  new SlashCommandBuilder().setName('call').setDescription('Call a LocalPhone number')
    .addStringOption((o) => o.setName('number').setDescription('Number to call').setRequired(true)),
  new SlashCommandBuilder().setName('hangup').setDescription('End the LocalPhone call in this server'),
  new SlashCommandBuilder().setName('mute').setDescription('Mute/unmute this channel on the LocalPhone call'),
  new SlashCommandBuilder().setName('hold').setDescription('Put the LocalPhone call on hold / resume'),
  new SlashCommandBuilder().setName('ticket').setDescription('Support tickets (staff)')
    .addSubcommand((s) => s.setName('list').setDescription('Open tickets'))
    .addSubcommand((s) => s.setName('close').setDescription('Close a ticket').addIntegerOption((o) => o.setName('id').setDescription('Ticket id').setRequired(true)))
    .addSubcommand((s) => s.setName('assign').setDescription('Assign a ticket to yourself').addIntegerOption((o) => o.setName('id').setDescription('Ticket id').setRequired(true)))
    .addSubcommand((s) => s.setName('callback').setDescription('Call a user back from the support line (join a voice channel first)')
      .addStringOption((o) => o.setName('number').setDescription('User number').setRequired(true))),
  new SlashCommandBuilder().setName('serverline').setDescription('Give this server its own LocalPhone number (rings a voice channel)')
    .setDefaultMemberPermissions(PermissionFlagsBits.ManageGuild)
    .addChannelOption((o) => o.setName('lobby').setDescription('Voice channel calls go to').addChannelTypes(ChannelType.GuildVoice, ChannelType.GuildStageVoice).setRequired(true))
    .addStringOption((o) => o.setName('country').setDescription('Number country').addChoices({ name: 'US / Canada (+1)', value: 'US' }, { name: 'United Kingdom (+44)', value: 'GB' })),
  new SlashCommandBuilder().setName('support').setDescription('Message LocalPhone Support')
    .addStringOption((o) => o.setName('message').setDescription('What do you need help with?').setRequired(true).setMaxLength(2000)),
  new SlashCommandBuilder().setName('phonehelp').setDescription('How to use LocalPhone'),
].map((c) => c.toJSON());

const embed = (r: Reply) => new EmbedBuilder().setColor(r.ok ? COLORS.ok : COLORS.fail).setDescription(r.text.slice(0, 4000));

function replyModal(id: string, title: string) {
  return new ModalBuilder().setCustomId(id).setTitle(title).addComponents(
    new ActionRowBuilder<TextInputBuilder>().addComponents(
      new TextInputBuilder().setCustomId('body').setLabel('Message').setStyle(TextInputStyle.Paragraph).setMaxLength(2000).setRequired(true),
    ),
  );
}

export class DiscordAdapter implements Adapter {
  platform: string;
  cfg: DiscordConfig;
  client: Client;
  bridge!: Bridge;
  calls?: DiscordCalls;
  sip?: SipUA;

  constructor(cfg: DiscordConfig) {
    this.cfg = cfg;
    this.platform = cfg.platform ?? 'discord';
    this.client = new Client({
      intents: [GatewayIntentBits.Guilds, GatewayIntentBits.DirectMessages, GatewayIntentBits.GuildVoiceStates],
      partials: [Partials.Channel],
      ...(cfg.restApi ? { rest: { api: cfg.restApi } } : {}),
    });
  }

  async start(bridge: Bridge) {
    this.bridge = bridge;
    if (this.cfg.threadsFile) this.loadThreads();
    this.client.on('interactionCreate', (i) => this.onInteraction(i).catch((e) => console.error('[discord] interaction error', e)));
    const ready = new Promise<void>((r) => this.client.once('clientReady', () => r()));
    await this.client.login(this.cfg.token);
    await ready;
    if (this.cfg.guildId) await this.client.application!.commands.set(commands, this.cfg.guildId);
    else await this.client.application!.commands.set(commands);
    console.log(`[discord] logged in as ${this.client.user!.tag}`);
    if (this.cfg.sip) {
      this.sip = new SipUA(this.cfg.sip);
      await this.sip.start();
      this.calls = new DiscordCalls(this.client, this.sip, bridge.api, bridge.commands);
      this.calls.platform = this.platform;
      this.calls.callRoleId = this.cfg.callRoleId;
      console.log('[discord] voice calling enabled');
    }
  }

  async stop() {
    this.sip?.stop();
    await this.client.destroy();
  }

  private acct(userId: string) {
    return { platform: this.platform, platformUserId: userId };
  }

  /** "<discord user>:<group id>" -> thread id. */
  private threads: Record<string, string> = {};
  private loadThreads() {
    try { this.threads = JSON.parse(readFileSync(this.cfg.threadsFile!, 'utf8')); } catch { /* none yet */ }
  }
  private saveThreads() {
    if (!this.cfg.threadsFile) return;
    mkdirSync(dirname(this.cfg.threadsFile), { recursive: true });
    writeFileSync(this.cfg.threadsFile, JSON.stringify(this.threads));
  }

  /** /group thread: this user's copy of a group chat goes to a private thread instead of DMs. */
  private async bindThread(i: ChatInputCommandInteraction, groupId: number): Promise<Reply> {
    const a = this.acct(i.user.id);
    const { groups } = await this.bridge.api.post<{ groups: { id: number; name: string }[] }>('/api/bridge/groups', a).catch(() => ({ groups: [] }));
    const g = groups.find((x) => x.id === groupId);
    if (!g) return { ok: false, text: 'You are not in that group. See /group list.' };
    const key = `${i.user.id}:${groupId}`;
    if (!i.guild) {
      const had = delete this.threads[key];
      this.saveThreads();
      return { ok: had, text: `**${g.name}** now arrives in your DMs.` };
    }
    if (i.channel?.type !== ChannelType.GuildText) return { ok: false, text: 'Use this in a normal text channel.' };
    try {
      const t = await (i.channel as TextChannel).threads.create({ name: `📱 ${g.name}`.slice(0, 100), type: ChannelType.PrivateThread, invitable: false });
      await t.members.add(i.user.id);
      this.threads[key] = t.id;
      this.saveThreads();
      return { ok: true, text: `**${g.name}** now arrives in <#${t.id}>. Use the **Reply to group** button there. Only you and people you add can see it.` };
    } catch {
      return { ok: false, text: 'I need the "Create Private Threads" and "Send Messages in Threads" permissions in this channel.' };
    }
  }

  private isStaff(i: Interaction) {
    const m = i.member as GuildMember | null;
    if (this.cfg.supportRoleId) return !!m?.roles?.cache?.has(this.cfg.supportRoleId);
    // No staff role set: only managers of the server that has the support channel (never everyone, never other servers).
    const ch = this.cfg.supportChannelId ? this.client.channels.cache.get(this.cfg.supportChannelId) : undefined;
    const supportGuild = ch && 'guildId' in ch ? ch.guildId : this.cfg.guildId;
    return !!supportGuild && i.guildId === supportGuild && !!i.memberPermissions?.has(PermissionFlagsBits.ManageGuild);
  }

  private async onInteraction(i: Interaction) {
    const c = this.bridge.commands;
    if (i.isChatInputCommand()) return this.onCommand(i);

    if (i.isButton()) {
      const [kind, e164] = i.customId.split(':');
      if (kind === 'reply') return i.showModal(replyModal(`replymodal:${e164}`, `Reply to ${e164}`.slice(0, 45)));
      if (kind === 'qr') {
        // Quick reply: send the chip text back (to the person or the group).
        const rest = i.customId.split(':');
        const target = rest[1]!;
        const text = rest.slice(2).join(':');
        await i.deferReply({ flags: MessageFlags.Ephemeral });
        const r = target.startsWith('g') ? await c.groupText(this.acct(i.user.id), Number(target.slice(1)), text) : await c.text(this.acct(i.user.id), target, text);
        return i.editReply({ embeds: [embed(r)] });
      }
      if (kind === 'tclose') {
        if (!this.isStaff(i)) return i.reply({ content: 'Only support staff can close tickets.', flags: MessageFlags.Ephemeral });
        const r = await c.tickets('close', Number(e164), i.user.username);
        return i.reply({ embeds: [embed(r)], flags: MessageFlags.Ephemeral });
      }
      if (kind === 'greply') return i.showModal(replyModal(`greplymodal:${e164}`, 'Reply to group'));
      if (kind === 'sreply') {
        if (!this.isStaff(i)) return i.reply({ content: 'Only support staff can reply to tickets.', flags: MessageFlags.Ephemeral });
        return i.showModal(replyModal(`sreplymodal:${e164}`, `Support reply to ${e164}`.slice(0, 45)));
      }
      if ((kind === 'answer' || kind === 'decline') && this.calls) return this.calls.onButton(i, kind, i.customId.slice(kind.length + 1));
      if (kind === 'callback') {
        const r = await c.checkCall(this.acct(i.user.id), e164!);
        return i.reply({ embeds: [embed(r.ok ? { ok: true, text: `${r.text}\nUse **/call ${e164}** while you're in a voice channel to call back.` } : r)], flags: MessageFlags.Ephemeral });
      }
    }

    if (i.isModalSubmit()) {
      const [kind, e164] = i.customId.split(':');
      const body = i.fields.getTextInputValue('body');
      await i.deferReply({ flags: MessageFlags.Ephemeral });
      const r = kind === 'sreplymodal'
        ? await c.supportReply(e164!, body, i.user.username)
        : kind === 'greplymodal'
          ? await c.groupText(this.acct(i.user.id), Number(e164), body)
          : await c.text(this.acct(i.user.id), e164!, body);
      return i.editReply({ embeds: [embed(r)] });
    }
  }

  private async onCommand(i: ChatInputCommandInteraction) {
    const c = this.bridge.commands;
    const a = this.acct(i.user.id);
    await i.deferReply({ flags: MessageFlags.Ephemeral });
    let r: Reply;
    switch (i.commandName) {
      case 'register': r = await c.register(a, i.user.displayName ?? i.user.username, i.options.getString('country') ?? undefined); break;
      case 'link': r = await c.link(a, i.options.getString('code', true)); break;
      case 'unlink': r = await c.unlink(a); break;
      case 'mynumber': r = await c.me(a); break;
      case 'text': {
        const media = await this.uploadAttachment(i, a);
        if (media === false) { r = { ok: false, text: 'That file type or size is not allowed (images, video, audio, PDF, text; max 20 MB).' }; break; }
        r = await c.text(a, i.options.getString('number', true), i.options.getString('message') ?? '', media ? [media] : undefined);
        break;
      }
      case 'group': {
        const sub = i.options.getSubcommand();
        if (sub === 'create') {
          r = await c.groupCreate(a, i.options.getString('name', true), i.options.getString('members', true).split(/[,\s]+/).filter(Boolean));
        } else if (sub === 'list') {
          r = await c.groupList(a);
        } else if (sub === 'thread') {
          r = await this.bindThread(i, i.options.getInteger('id', true));
        } else {
          const media = await this.uploadAttachment(i, a);
          if (media === false) { r = { ok: false, text: 'That file type or size is not allowed.' }; break; }
          r = await c.groupText(a, i.options.getInteger('id', true), i.options.getString('message') ?? '', media ? [media] : undefined);
        }
        break;
      }
      case 'support': r = await c.text(a, '0', i.options.getString('message', true)); break;
      case 'inbox': r = await c.inbox(a); break;
      case 'voicemail': {
        const vm = await c.voicemail(a);
        const audio = vm.latest ? await this.bridge.api.getFile(`/api/voicemail/${vm.latest}/audio`) : null;
        const files = audio && audio.data.length < 8 * 1024 * 1024 ? [new AttachmentBuilder(audio.data, { name: audio.type.includes('mpeg') ? 'latest.mp3' : 'latest.wav' })] : [];
        await i.editReply({ embeds: [embed(vm)], files });
        return;
      }
      case 'call': {
        if (this.calls) { r = { ok: true, text: await this.calls.outgoing(i, i.options.getString('number', true)) }; break; }
        const res = await c.checkCall(a, i.options.getString('number', true));
        r = res.ok ? { ok: true, text: `${res.text}\nVoice calling is not enabled on this bot. Use the LocalPhone app.` } : res;
        break;
      }
      case 'hangup': r = { ok: true, text: this.calls ? this.calls.hangup(i.guildId) : 'Voice calling is not enabled.' }; break;
      case 'mute': r = { ok: true, text: this.calls ? this.calls.mute(i.guildId) : 'Voice calling is not enabled.' }; break;
      case 'hold': r = { ok: true, text: this.calls ? this.calls.hold(i.guildId) : 'Voice calling is not enabled.' }; break;
      case 'ticket': {
        if (!this.isStaff(i)) { r = { ok: false, text: 'Only support staff can use /ticket.' }; break; }
        const sub = i.options.getSubcommand();
        if (sub === 'callback') {
          if (!this.calls) { r = { ok: false, text: 'Voice calling is not enabled.' }; break; }
          const target = i.options.getString('number', true);
          const plans = await fetch(`${this.bridge.api.base}/api/plans`).then((x) => x.json()).catch(() => null) as any;
          const chk = await c.checkCall(a, target);
          const plan = plans?.plans?.find((p: any) => chk.e164?.startsWith(p.countryCode)) ?? plans?.plans?.[0];
          if (!plan) { r = { ok: false, text: 'Could not load the support line.' }; break; }
          r = { ok: true, text: await this.calls.outgoing(i, target, { e164: plan.supportE164, display: plan.support, name: 'LocalPhone Support' }) };
          break;
        }
        r = sub === 'list' ? await c.tickets('list') : await c.tickets(sub as 'close' | 'assign', i.options.getInteger('id', true), i.user.username);
        break;
      }
      case 'serverline': {
        const lobby = i.options.getChannel('lobby', true);
        try {
          const res = await this.bridge.api.post<{ display: string; created?: boolean }>('/api/bridge/server-line', {
            ...a, guildId: i.guildId, channelId: lobby.id, country: i.options.getString('country') ?? undefined });
          r = { ok: true, text: `☎️ This server's LocalPhone number is **${res.display}**. Calls ring in <#${lobby.id}> (the bot answers automatically).` };
        } catch (e: any) {
          r = { ok: false, text: e?.message?.includes('Not linked') ? 'Run /register first (the server line is tied to your account).' : `❌ ${e?.message ?? e}` };
        }
        break;
      }
      default: r = { ok: true, text: HELP.replaceAll(/^(register|link|unlink|mynumber|text|inbox|voicemail|call|support|groups|group|hangup)/gm, '/$1') };
    }
    await i.editReply({ embeds: [embed(r)] });
  }

  /** Download the optional `file` attachment from Discord and upload it to LocalPhone. null = none, false = refused. */
  private async uploadAttachment(i: ChatInputCommandInteraction, a: { platform: string; platformUserId: string }): Promise<string | null | false> {
    const att = i.options.getAttachment('file');
    if (!att) return null;
    if (att.size > 20 * 1024 * 1024 || !att.contentType) return false;
    const res = await fetch(att.url);
    if (!res.ok) return false;
    try {
      return await this.bridge.commands.upload(a, Buffer.from(await res.arrayBuffer()), att.contentType.split(';')[0]!, att.name);
    } catch {
      return false;
    }
  }

  async deliver(platformUserId: string, ev: LpEvent) {
    const d = ev.data;
    const user = await this.client.users.fetch(platformUserId);
    const e = new EmbedBuilder().setColor(COLORS.info).setFooter({ text: NOT_REAL_PHONE }).setTimestamp(d.createdAt ?? Date.now());
    const row = new ActionRowBuilder<ButtonBuilder>();
    if (ev.type === 'message.new' && d.groupId) {
      e.setAuthor({ name: `👥 ${d.groupName}` }).setTitle(`${d.fromName} (${d.fromDisplay})`).setDescription(String(d.body || ' ').slice(0, 4000));
      row.addComponents(new ButtonBuilder().setCustomId(`greply:${d.groupId}`).setLabel('Reply to group').setStyle(ButtonStyle.Primary));
    } else if (ev.type === 'message.new') {
      e.setAuthor({ name: `💬 ${d.fromName}` }).setTitle(d.fromDisplay).setDescription(String(d.body || ' ').slice(0, 4000));
      row.addComponents(new ButtonBuilder().setCustomId(`reply:${d.from}`).setLabel('Reply').setStyle(ButtonStyle.Primary));
    } else if (ev.type === 'voicemail.new') {
      e.setTitle(`📼 Voicemail from ${d.fromDisplay}`).setDescription(d.transcript ? `"${d.transcript}"` : '(no transcript)');
      row.addComponents(new ButtonBuilder().setCustomId(`callback:${d.from}`).setLabel('Call back').setStyle(ButtonStyle.Success));
    } else if (ev.type === 'call.missed') {
      e.setTitle(`📵 Missed call from ${d.fromDisplay}`);
      row.addComponents(new ButtonBuilder().setCustomId(`callback:${d.from}`).setLabel('Call back').setStyle(ButtonStyle.Success));
    }
    if (d.from && !d.groupId) row.addComponents(new ButtonBuilder().setCustomId(`reply:${d.from}`).setLabel('Text').setStyle(ButtonStyle.Secondary));
    // Discord rejects duplicate custom ids in one row.
    const seen = new Set<string>();
    const comps = row.components.filter((b) => { const id = (b.data as any).custom_id; return seen.has(id) ? false : (seen.add(id), true); });
    const files: AttachmentBuilder[] = [];
    if (ev.type === 'voicemail.new' && d.id) {
      const audio = await this.bridge.api.getFile(`/api/voicemail/${d.id}/audio`);
      if (audio && audio.data.length < 8 * 1024 * 1024) files.push(new AttachmentBuilder(audio.data, { name: `voicemail-${d.id}.${audio.type.includes('mpeg') ? 'mp3' : 'wav'}` }));
    }
    // MMS: attach photos/videos/files (Discord bots can send up to ~10 MB per file without boosts).
    let total = 0;
    for (const m of (d.media ?? []) as { id: string; name: string; size: number }[]) {
      if (m.size > 10 * 1024 * 1024 || total + m.size > 24 * 1024 * 1024) continue;
      const f = await this.bridge.api.getFile(`/api/media/${m.id}`);
      if (f) { files.push(new AttachmentBuilder(f.data, { name: m.name })); total += m.size; }
    }
    if (files.some((f) => /\.(png|jpe?g|gif|webp)$/i.test(f.name ?? ''))) e.setImage(`attachment://${files.find((f) => /\.(png|jpe?g|gif|webp)$/i.test(f.name ?? ''))!.name}`);
    const rows = comps.length ? [new ActionRowBuilder<ButtonBuilder>().addComponents(comps)] : [];
    // RCS-style rich content: card -> embed fields + buttons, quick replies -> one-tap buttons, location -> map link.
    const r = d.rich;
    if (r) {
      const cards = (r.card ? [r.card] : r.carousel ?? []) as any[];
      for (const [n, card] of cards.entries()) {
        e.addFields({ name: `🃏 ${card.title}`.slice(0, 256), value: (card.description || '\u200b').slice(0, 1024) });
        if (card.mediaId && files.length < 9) {
          const img = await this.bridge.api.getFile(`/api/media/${card.mediaId}`);
          if (img?.type.startsWith('image/')) { files.push(new AttachmentBuilder(img.data, { name: `card${n}.png` })); if (n === 0) e.setImage('attachment://card0.png'); }
        }
      }
      if (r.location) e.addFields({ name: `📍 ${r.location.label ?? 'Shared location'}`.slice(0, 256), value: mapUrl(r.location.lat, r.location.lng) });
      if (r.voiceNote) e.addFields({ name: '🎤 Voice note', value: `${r.voiceNote.durationS}s (attached)` });
      const btns: ButtonBuilder[] = [];
      const replyTo = d.groupId ? `g${d.groupId}` : d.from;
      for (const a of cards.flatMap((x) => x.actions ?? []) as { type: string; label: string; value: string }[]) {
        if (a.type === 'url') btns.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(a.label).setURL(a.value));
        else if (a.type === 'location') { const [la, lo] = a.value.split(','); btns.push(new ButtonBuilder().setStyle(ButtonStyle.Link).setLabel(`📍 ${a.label}`.slice(0, 80)).setURL(mapUrl(Number(la), Number(lo)))); }
        else if (a.type === 'call') btns.push(new ButtonBuilder().setStyle(ButtonStyle.Success).setLabel(`📞 ${a.label}`.slice(0, 80)).setCustomId(`callback:${a.value}`.slice(0, 100)));
        else btns.push(new ButtonBuilder().setStyle(ButtonStyle.Primary).setLabel(a.label).setCustomId(`qr:${replyTo}:${a.value}`.slice(0, 100)));
      }
      for (const s of (r.suggestions ?? []) as string[]) btns.push(new ButtonBuilder().setStyle(ButtonStyle.Secondary).setLabel(s).setCustomId(`qr:${replyTo}:${s}`.slice(0, 100)));
      const seenIds = new Set(comps.map((b) => (b.data as any).custom_id));
      const unique = btns.filter((b) => { const id = (b.data as any).custom_id; if (!id) return true; if (seenIds.has(id)) return false; seenIds.add(id); return true; });
      for (let i = 0; i < unique.length && rows.length < 5; i += 5) rows.push(new ActionRowBuilder<ButtonBuilder>().addComponents(unique.slice(i, i + 5)));
    }
    const threadId = d.groupId ? this.threads[`${platformUserId}:${d.groupId}`] : undefined;
    if (threadId) {
      const t = await this.client.channels.fetch(threadId).catch(() => null);
      if (t?.isThread()) {
        const sent = await t.send({ embeds: [e], files, components: rows }).catch(() => null);
        if (sent) return;
      }
    }
    await user.send({ embeds: [e], files, components: rows });
  }

  async postSupport(ev: LpEvent) {
    if (!this.cfg.supportChannelId) return;
    const ch = await this.client.channels.fetch(this.cfg.supportChannelId);
    if (!ch || (ch.type !== ChannelType.GuildText && ch.type !== ChannelType.PublicThread)) return;
    const d = ev.data;
    await ch.send({
      content: this.cfg.supportRoleId ? `<@&${this.cfg.supportRoleId}>` : undefined,
      allowedMentions: { roles: this.cfg.supportRoleId ? [this.cfg.supportRoleId] : [] },
      embeds: [new EmbedBuilder().setColor(COLORS.support).setTitle(`🎫 Support ticket from ${d.fromName}`)
        .setDescription(String(d.body).slice(0, 4000)).addFields({ name: 'Number', value: d.fromDisplay }).setTimestamp(d.createdAt)],
      components: [new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(`sreply:${d.from}`).setLabel('Reply as Support').setStyle(ButtonStyle.Primary),
        ...(d.ticketId ? [new ButtonBuilder().setCustomId(`tclose:${d.ticketId}`).setLabel(`Close #${d.ticketId}`).setStyle(ButtonStyle.Secondary)] : []))],
    });
  }
}
