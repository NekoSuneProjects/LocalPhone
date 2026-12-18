// Minimal FreeSWITCH Event Socket (inbound) client: voicemail + missed-call notifications.
import { connect } from 'node:net';
import type { Socket } from 'node:net';

export type EslEvent = Record<string, string>;

/** Parses the ESL wire format: header block, blank line, optional body of Content-Length bytes. */
export class EslParser {
  private buf = Buffer.alloc(0);
  onMessage: (headers: EslEvent, body: string) => void;

  constructor(onMessage: (headers: EslEvent, body: string) => void) {
    this.onMessage = onMessage;
  }

  push(chunk: Buffer) {
    this.buf = Buffer.concat([this.buf, chunk]);
    for (;;) {
      const end = this.buf.indexOf('\n\n');
      if (end < 0) return;
      const headers = parseHeaders(this.buf.subarray(0, end).toString('utf8'), false);
      const len = Number(headers['Content-Length'] ?? 0);
      if (this.buf.length < end + 2 + len) return;
      const body = this.buf.subarray(end + 2, end + 2 + len).toString('utf8');
      this.buf = this.buf.subarray(end + 2 + len);
      this.onMessage(headers, body);
    }
  }
}

export function parseHeaders(text: string, urlDecoded: boolean): EslEvent {
  const out: EslEvent = {};
  for (const line of text.split('\n')) {
    const i = line.indexOf(': ');
    if (i <= 0) continue;
    const v = line.slice(i + 2);
    out[line.slice(0, i)] = urlDecoded ? safeDecode(v) : v;
  }
  return out;
}

const safeDecode = (s: string) => {
  try { return decodeURIComponent(s); } catch { return s; }
};

export interface EslOptions {
  host: string;
  port: number;
  password: string;
  onEvent: (ev: EslEvent) => void;
}

export interface EslHandle {
  stop(): void;
  /** Run a FreeSWITCH API command (e.g. "originate ..."). Resolves with the reply text. */
  api(cmd: string): Promise<string>;
}

/** Connects, authenticates, subscribes; reconnects forever. */
export function startEsl(opts: EslOptions): EslHandle {
  let sock: Socket | null = null;
  let stopped = false;
  let ready = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let pending: ((s: string) => void)[] = [];

  const open = () => {
    const s = connect(opts.port, opts.host);
    sock = s;
    const parser = new EslParser((h, body) => {
      const type = h['Content-Type'];
      if (type === 'api/response') pending.shift()?.(body);
      else if (type === 'auth/request') s.write(`auth ${opts.password}\n\n`);
      else if (type === 'command/reply' && h['Reply-Text']?.startsWith('+OK accepted')) {
        s.write('event plain CHANNEL_HANGUP_COMPLETE CHANNEL_BRIDGE CUSTOM vm::maintenance lp::voicemail\n\n');
        ready = true;
        console.log('[esl] connected to FreeSWITCH');
      } else if (type === 'command/reply' && h['Reply-Text']?.startsWith('-ERR')) {
        console.error('[esl] FreeSWITCH said:', h['Reply-Text']);
      } else if (type === 'text/event-plain') {
        try { opts.onEvent(parseHeaders(body, true)); } catch (e) { console.error('[esl] handler error', e); }
      }
    });
    s.on('data', (c) => parser.push(c));
    s.on('error', (e) => console.warn('[esl]', e.message));
    s.on('close', () => {
      ready = false;
      for (const p of pending) p('-ERR connection lost');
      pending = [];
      if (!stopped) timer = setTimeout(open, 5000);
    });
  };
  open();
  return {
    stop() {
      stopped = true;
      clearTimeout(timer);
      sock?.destroy();
    },
    api(cmd: string) {
      if (!ready || !sock) return Promise.resolve('-ERR FreeSWITCH not connected');
      if (/[\r\n]/.test(cmd)) return Promise.resolve('-ERR invalid command');
      return new Promise((resolve) => {
        pending.push(resolve);
        sock!.write(`api ${cmd}\n\n`);
      });
    },
  };
}
