// Matrix adapter using the plain Client-Server API (no SDK needed).
// Users talk to the bot with !commands in a DM or any room the bot is in.
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import type { Adapter, Bridge } from '../core/bridge.ts';
import type { LpEvent } from '../core/api.ts';
import { renderEvent } from '../core/commands.ts';
import { handleTextCommand } from '../core/textCommands.ts';

export interface MatrixConfig {
  homeserver: string;     // https://matrix.example.org
  accessToken: string;
  supportRoomId?: string; // staff room for tickets (!reply <number> <msg>)
  stateFile?: string;     // remembers DM rooms + sync token
}

interface State { since?: string; dms: Record<string, string> }

export class MatrixAdapter implements Adapter {
  platform = 'matrix';
  cfg: MatrixConfig;
  bridge!: Bridge;
  me = '';
  state: State = { dms: {} };
  private running = false;
  private txn = Date.now();

  constructor(cfg: MatrixConfig) {
    this.cfg = { stateFile: 'data/matrix-state.json', ...cfg, homeserver: cfg.homeserver.replace(/\/$/, '') };
    try { this.state = JSON.parse(readFileSync(this.cfg.stateFile!, 'utf8')); } catch { /* first run */ }
  }

  private save() {
    mkdirSync(dirname(this.cfg.stateFile!), { recursive: true });
    writeFileSync(this.cfg.stateFile!, JSON.stringify(this.state));
  }

  private async mx(method: string, path: string, body?: unknown, signal?: AbortSignal) {
    const res = await fetch(`${this.cfg.homeserver}/_matrix/client/v3${path}`, {
      method,
      headers: { authorization: `Bearer ${this.cfg.accessToken}`, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
      signal,
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Matrix ${method} ${path}: ${res.status} ${data.errcode ?? ''} ${data.error ?? ''}`);
    return data;
  }

  async send(roomId: string, text: string) {
    const html = text.replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/\*\*(.+?)\*\*/g, '<b>$1</b>').replace(/\n/g, '<br>');
    await this.mx('PUT', `/rooms/${encodeURIComponent(roomId)}/send/m.room.message/lp${this.txn++}`, {
      msgtype: 'm.text', body: text.replace(/\*\*/g, ''), format: 'org.matrix.custom.html', formatted_body: html,
    });
  }

  private async dmRoom(userId: string): Promise<string> {
    if (this.state.dms[userId]) return this.state.dms[userId];
    const r = await this.mx('POST', '/createRoom', { is_direct: true, invite: [userId], preset: 'trusted_private_chat', name: 'LocalPhone' });
    this.state.dms[userId] = r.room_id;
    this.save();
    return r.room_id;
  }

  async start(bridge: Bridge) {
    this.bridge = bridge;
    this.me = (await this.mx('GET', '/account/whoami')).user_id;
    console.log(`[matrix] logged in as ${this.me}`);
    this.running = true;
    void this.loop();
  }

  async stop() {
    this.running = false;
  }

  private async loop() {
    // First sync without a token: skip old history, just get a starting point.
    if (!this.state.since) {
      const r = await this.mx('GET', '/sync?timeout=0&filter=' + encodeURIComponent('{"room":{"timeline":{"limit":1}}}'));
      this.state.since = r.next_batch;
      this.save();
    }
    while (this.running) {
      try {
        const r = await this.mx('GET', `/sync?timeout=30000&since=${encodeURIComponent(this.state.since!)}`);
        for (const roomId of Object.keys(r.rooms?.invite ?? {})) {
          await this.mx('POST', `/join/${encodeURIComponent(roomId)}`, {}).catch((e) => console.warn('[matrix] join failed', e.message));
        }
        for (const [roomId, room] of Object.entries<any>(r.rooms?.join ?? {})) {
          for (const ev of room.timeline?.events ?? []) {
            if (ev.type !== 'm.room.message' || ev.sender === this.me || typeof ev.content?.body !== 'string') continue;
            await this.onMessage(roomId, ev.sender, ev.content.body.trim());
          }
        }
        this.state.since = r.next_batch;
        this.save();
      } catch (e: any) {
        console.warn('[matrix] sync error:', e.message);
        await new Promise((res) => setTimeout(res, 5000));
      }
    }
  }

  private async onMessage(roomId: string, sender: string, body: string) {
    const reply = await handleTextCommand(this.bridge.commands, body, {
      account: { platform: this.platform, platformUserId: sender },
      displayName: sender.replace(/^@/, '').split(':')[0]!,
      inSupportRoom: roomId === this.cfg.supportRoomId,
    });
    if (reply) await this.send(roomId, reply.text);
  }

  async deliver(platformUserId: string, ev: LpEvent) {
    const room = await this.dmRoom(platformUserId);
    const hint = ev.data.from ? `\n↩️ Reply: !text ${ev.data.from} <message>` : '';
    await this.send(room, renderEvent(ev) + hint);
  }

  async postSupport(ev: LpEvent) {
    if (!this.cfg.supportRoomId) return;
    await this.send(this.cfg.supportRoomId, `${renderEvent(ev)}\n↩️ Reply: !reply ${ev.data.from} <message>`);
  }
}
