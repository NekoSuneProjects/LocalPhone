// Generic HTTP relay adapter: lets ANY chat platform's bot (Root, Fluxer, a custom app...) use LocalPhone
// with a few lines of code in its own SDK:
//   POST /relay/<platform>/command   {userId, displayName, text, supportRoom?}  -> {reply}
//   GET  /relay/<platform>/events    (Server-Sent Events) -> {platformUserId, text, event} for DMs + {support: true, text}
// Auth: header x-relay-key: RELAY_KEY.
import { createServer } from 'node:http';
import type { IncomingMessage, Server, ServerResponse } from 'node:http';
import { timingSafeEqual } from 'node:crypto';
import type { Adapter, Bridge } from '../core/bridge.ts';
import type { LpEvent } from '../core/api.ts';
import { renderEvent } from '../core/commands.ts';
import { handleTextCommand } from '../core/textCommands.ts';

type Push = (payload: unknown) => void;

export class RelayHub {
  key: Buffer;
  port: number;
  host: string;
  server?: Server;
  bridge?: Bridge;
  adapters = new Map<string, RelayAdapter>();

  constructor(key: string, port: number, host = '0.0.0.0') {
    if (key.length < 16) throw new Error('RELAY_KEY must be at least 16 characters');
    this.key = Buffer.from(key);
    this.port = port;
    this.host = host;
  }

  adapter(platform: string): RelayAdapter {
    const a = new RelayAdapter(platform, this);
    this.adapters.set(platform, a);
    return a;
  }

  private authed(req: IncomingMessage) {
    const k = Buffer.from(String(req.headers['x-relay-key'] ?? ''));
    return k.length === this.key.length && timingSafeEqual(k, this.key);
  }

  async listen(bridge: Bridge) {
    if (this.server) return;
    this.bridge = bridge;
    this.server = createServer((req, res) => this.handle(req, res).catch((e) => {
      console.error('[relay]', e);
      if (!res.headersSent) { res.writeHead(500); res.end('{"error":"relay error"}'); }
    }));
    await new Promise<void>((r) => this.server!.listen(this.port, this.host, () => r()));
    this.port = (this.server.address() as any).port;
    console.log(`[relay] listening on http://${this.host}:${this.port}`);
  }

  private async handle(req: IncomingMessage, res: ServerResponse) {
    const m = /^\/relay\/([a-z0-9_-]{2,20})\/(command|events)$/.exec(new URL(req.url ?? '/', 'http://x').pathname);
    const adapter = m ? this.adapters.get(m[1]!) : undefined;
    if (!m || !adapter) { res.writeHead(404); return res.end('{"error":"unknown platform"}'); }
    if (!this.authed(req)) { res.writeHead(401); return res.end('{"error":"bad relay key"}'); }

    if (m[2] === 'events' && req.method === 'GET') {
      res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
      res.write(': connected\n\n');
      const push: Push = (p) => res.write(`data: ${JSON.stringify(p)}\n\n`);
      adapter.listeners.add(push);
      const ping = setInterval(() => res.write(': ping\n\n'), 25_000);
      req.on('close', () => { clearInterval(ping); adapter.listeners.delete(push); });
      return;
    }
    if (m[2] === 'command' && req.method === 'POST') {
      let raw = '';
      for await (const c of req) { raw += c; if (raw.length > 16_384) { res.writeHead(413); return res.end(); } }
      let b: any;
      try { b = JSON.parse(raw); } catch { res.writeHead(400); return res.end('{"error":"bad json"}'); }
      if (typeof b.userId !== 'string' || typeof b.text !== 'string') { res.writeHead(400); return res.end('{"error":"userId and text required"}'); }
      const text = b.text.startsWith('!') ? b.text : `!${b.text}`;
      const reply = await handleTextCommand(this.bridge!.commands, text, {
        account: { platform: adapter.platform, platformUserId: b.userId },
        displayName: String(b.displayName ?? b.userId).slice(0, 64),
        inSupportRoom: b.supportRoom === true,
      });
      res.writeHead(200, { 'content-type': 'application/json' });
      return res.end(JSON.stringify({ reply: reply?.text ?? null, ok: reply?.ok ?? false }));
    }
    res.writeHead(405);
    res.end();
  }

  async close() {
    this.server?.closeAllConnections();
    await new Promise<void>((r) => (this.server ? this.server.close(() => r()) : r()));
  }
}

export class RelayAdapter implements Adapter {
  platform: string;
  hub: RelayHub;
  listeners = new Set<Push>();

  constructor(platform: string, hub: RelayHub) {
    this.platform = platform;
    this.hub = hub;
  }

  async start(bridge: Bridge) {
    await this.hub.listen(bridge);
  }

  async stop() {
    await this.hub.close();
  }

  async deliver(platformUserId: string, ev: LpEvent) {
    const hint = ev.data.groupId ? `\n↩️ Reply: group ${ev.data.groupId} <message>` : ev.data.from ? `\n↩️ Reply: text ${ev.data.from} <message>` : '';
    const payload = { platformUserId, text: renderEvent(ev) + hint, event: ev.type, data: ev.data };
    if (!this.listeners.size) throw new Error(`no ${this.platform} bot connected to the relay`);
    for (const l of this.listeners) l(payload);
  }

  async postSupport(ev: LpEvent) {
    const payload = { support: true, text: `${renderEvent(ev)}\n↩️ Reply: reply ${ev.data.from} <message>`, data: ev.data };
    for (const l of this.listeners) l(payload);
  }
}
