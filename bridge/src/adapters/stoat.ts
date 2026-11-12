// Stoat (formerly Revolt) adapter: bot token + REST + WebSocket events.
// API/WS URLs are configurable because Stoat is self-hostable and its URLs changed after the rebrand.
// UNTESTED against a live Stoat instance: check the URLs in your instance's /api root (it lists "ws").
import type { Adapter, Bridge } from '../core/bridge.ts';
import type { LpEvent } from '../core/api.ts';
import { renderEvent } from '../core/commands.ts';
import { handleTextCommand } from '../core/textCommands.ts';

export interface StoatConfig {
  apiUrl: string;           // e.g. https://stoat.chat/api  (old: https://api.revolt.chat)
  wsUrl?: string;           // auto-discovered from GET {apiUrl}/ if empty
  botToken: string;
  supportChannelId?: string;
}

export class StoatAdapter implements Adapter {
  platform = 'stoat';
  cfg: StoatConfig;
  bridge!: Bridge;
  me = '';
  private ws?: WebSocket;
  private ping?: ReturnType<typeof setInterval>;
  private running = false;
  private dms = new Map<string, string>();

  constructor(cfg: StoatConfig) {
    this.cfg = { ...cfg, apiUrl: cfg.apiUrl.replace(/\/$/, '') };
  }

  private async rest(method: string, path: string, body?: unknown) {
    const res = await fetch(this.cfg.apiUrl + path, {
      method,
      headers: { 'x-bot-token': this.cfg.botToken, 'content-type': 'application/json' },
      body: body ? JSON.stringify(body) : undefined,
    });
    const data: any = await res.json().catch(() => ({}));
    if (!res.ok) throw new Error(`Stoat ${method} ${path}: ${res.status} ${data.type ?? ''}`);
    return data;
  }

  async send(channelId: string, text: string) {
    await this.rest('POST', `/channels/${channelId}/messages`, { content: text.slice(0, 2000) });
  }

  async start(bridge: Bridge) {
    this.bridge = bridge;
    if (!this.cfg.wsUrl) this.cfg.wsUrl = (await this.rest('GET', '/')).ws;
    this.me = (await this.rest('GET', '/users/@me'))._id;
    this.running = true;
    this.connect();
  }

  async stop() {
    this.running = false;
    clearInterval(this.ping);
    this.ws?.close();
  }

  private connect() {
    const url = `${this.cfg.wsUrl}?version=1&format=json&token=${encodeURIComponent(this.cfg.botToken)}`;
    const ws = new WebSocket(url);
    this.ws = ws;
    ws.onopen = () => {
      console.log('[stoat] connected');
      this.ping = setInterval(() => ws.send(JSON.stringify({ type: 'Ping', data: Date.now() })), 20_000);
    };
    ws.onmessage = (m) => {
      let ev: any;
      try { ev = JSON.parse(String(m.data)); } catch { return; }
      if (ev.type === 'Message' && ev.author !== this.me && typeof ev.content === 'string') {
        this.onMessage(ev.channel, ev.author, ev.content.trim()).catch((e) => console.error('[stoat] handler error', e));
      }
    };
    ws.onclose = () => {
      clearInterval(this.ping);
      if (this.running) setTimeout(() => this.connect(), 5000);
    };
    ws.onerror = () => ws.close();
  }

  private async onMessage(channelId: string, authorId: string, body: string) {
    const reply = await handleTextCommand(this.bridge.commands, body, {
      account: { platform: this.platform, platformUserId: authorId },
      displayName: authorId,
      inSupportRoom: channelId === this.cfg.supportChannelId,
    });
    if (reply) await this.send(channelId, reply.text);
  }

  async deliver(platformUserId: string, ev: LpEvent) {
    let ch = this.dms.get(platformUserId);
    if (!ch) {
      ch = (await this.rest('GET', `/users/${platformUserId}/dm`))._id as string;
      this.dms.set(platformUserId, ch);
    }
    await this.send(ch, renderEvent(ev) + (ev.data.from ? `\n↩️ Reply: !text ${ev.data.from} <message>` : ''));
  }

  async postSupport(ev: LpEvent) {
    if (!this.cfg.supportChannelId) return;
    await this.send(this.cfg.supportChannelId, `${renderEvent(ev)}\n↩️ Reply: !reply ${ev.data.from} <message>`);
  }
}
