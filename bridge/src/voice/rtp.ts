// One RTP media session (PCMU, 20ms). Sends on a steady 20ms clock (silence when nothing queued)
// and hands received audio to a callback.
import { createSocket } from 'node:dgram';
import type { Socket } from 'node:dgram';
import { randomInt } from 'node:crypto';
import { buildRtp, parseRtp, PCMU_FRAME, PCMU_SILENCE } from './audio.ts';

export class RtpSession {
  sock: Socket;
  port = 0;
  remote?: { host: string; port: number };
  private seq = randomInt(0, 0xffff);
  private ts = randomInt(0, 0x7fffffff);
  private ssrc = randomInt(1, 0x7fffffff);
  private queue: Buffer[] = [];
  private timer?: ReturnType<typeof setInterval>;
  private first = true;
  onAudio?: (pcmu: Buffer) => void;
  /** RFC 4733 telephone-event payload type, if the far end offered one. */
  dtmfPt = 101;

  constructor() {
    this.sock = createSocket('udp4');
    this.sock.on('message', (msg, rinfo) => {
      // Symmetric RTP: if we haven't got a remote yet (or NAT moved it), learn it from incoming packets.
      if (!this.remote) this.remote = { host: rinfo.address, port: rinfo.port };
      const p = parseRtp(msg);
      if (p && p.payloadType === 0 && p.payload.length) this.onAudio?.(p.payload);
    });
  }

  async bind(host = '0.0.0.0', port = 0): Promise<number> {
    await new Promise<void>((res, rej) => {
      this.sock.once('error', rej);
      this.sock.bind(port, host, () => res());
    });
    this.port = this.sock.address().port;
    return this.port;
  }

  /** Queue PCMU audio (any length; split into 20ms frames). Keeps at most ~200ms to limit delay. */
  push(pcmu: Buffer) {
    for (let i = 0; i + PCMU_FRAME <= pcmu.length; i += PCMU_FRAME) this.queue.push(pcmu.subarray(i, i + PCMU_FRAME));
    if (this.queue.length > 10) this.queue.splice(0, this.queue.length - 10);
  }

  start() {
    if (this.timer) return;
    const silence = Buffer.alloc(PCMU_FRAME, PCMU_SILENCE);
    let next = Date.now();
    const tick = () => {
      // Catch up if the event loop was late, so the far end gets a steady stream.
      const now = Date.now();
      while (next <= now) {
        next += 20;
        if (!this.remote) continue;
        const payload = this.queue.shift() ?? silence;
        this.sock.send(buildRtp({ payloadType: 0, seq: this.seq++, timestamp: this.ts, ssrc: this.ssrc, payload, marker: this.first }), this.remote.port, this.remote.host);
        this.ts += PCMU_FRAME;
        this.first = false;
      }
    };
    this.timer = setInterval(tick, 10);
  }

  close() {
    clearInterval(this.timer);
    try { this.sock.close(); } catch { /* already closed */ }
  }
}
