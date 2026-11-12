// Audio helpers: G.711 u-law, 48kHz stereo <-> 8kHz mono conversion, RTP packets.
// Discord = 48kHz stereo 16-bit PCM (20ms = 960 frames = 3840 bytes).
// Phone side = PCMU 8kHz mono (20ms = 160 samples = 160 bytes).

export const DISCORD_FRAME_BYTES = 3840;
export const PCMU_FRAME = 160;
export const PCMU_SILENCE = 0xff;

const BIAS = 0x84;
const CLIP = 32635;

export function linearToUlaw(sample: number): number {
  let s = Math.max(-32768, Math.min(32767, sample | 0));
  const sign = s < 0 ? 0x80 : 0;
  if (sign) s = -s;
  if (s > CLIP) s = CLIP;
  s += BIAS;
  let exponent = 7;
  for (let mask = 0x4000; (s & mask) === 0 && exponent > 0; exponent--, mask >>= 1);
  const mantissa = (s >> (exponent + 3)) & 0x0f;
  return ~(sign | (exponent << 4) | mantissa) & 0xff;
}

export function ulawToLinear(u: number): number {
  const v = ~u & 0xff;
  const sign = v & 0x80;
  const exponent = (v >> 4) & 0x07;
  const mantissa = v & 0x0f;
  const s = (((mantissa << 3) + BIAS) << exponent) - BIAS;
  return sign ? -s : s;
}

const ULAW_DECODE = Int16Array.from({ length: 256 }, (_, i) => ulawToLinear(i));

/** 20ms of 48kHz stereo s16le -> 160 bytes PCMU (downmix + 6:1 averaging low-pass). */
export function discordToPcmu(pcm: Buffer): Buffer {
  const frames = Math.floor(pcm.length / 4);
  const outLen = Math.floor(frames / 6);
  const out = Buffer.alloc(outLen);
  for (let i = 0; i < outLen; i++) {
    let acc = 0;
    for (let k = 0; k < 6; k++) {
      const off = (i * 6 + k) * 4;
      acc += pcm.readInt16LE(off) + pcm.readInt16LE(off + 2);
    }
    out[i] = linearToUlaw(acc / 12);
  }
  return out;
}

/** 160 bytes PCMU -> 20ms of 48kHz stereo s16le (linear interpolation 1:6). */
export function pcmuToDiscord(ulaw: Buffer): Buffer {
  const n = ulaw.length;
  const out = Buffer.alloc(n * 6 * 4);
  for (let i = 0; i < n; i++) {
    const a = ULAW_DECODE[ulaw[i]!]!;
    const b = i + 1 < n ? ULAW_DECODE[ulaw[i + 1]!]! : a;
    for (let k = 0; k < 6; k++) {
      const v = Math.round(a + ((b - a) * k) / 6);
      const off = (i * 6 + k) * 4;
      out.writeInt16LE(v, off);
      out.writeInt16LE(v, off + 2);
    }
  }
  return out;
}

export interface RtpPacket { payloadType: number; seq: number; timestamp: number; ssrc: number; payload: Buffer; marker: boolean }

export function buildRtp(p: RtpPacket): Buffer {
  const h = Buffer.alloc(12);
  h[0] = 0x80;
  h[1] = (p.marker ? 0x80 : 0) | (p.payloadType & 0x7f);
  h.writeUInt16BE(p.seq & 0xffff, 2);
  h.writeUInt32BE(p.timestamp >>> 0, 4);
  h.writeUInt32BE(p.ssrc >>> 0, 8);
  return Buffer.concat([h, p.payload]);
}

export function parseRtp(buf: Buffer): RtpPacket | null {
  if (buf.length < 12 || buf[0]! >> 6 !== 2) return null;
  const cc = buf[0]! & 0x0f;
  const hasExt = (buf[0]! & 0x10) !== 0;
  const hasPad = (buf[0]! & 0x20) !== 0;
  let off = 12 + cc * 4;
  if (hasExt) {
    if (buf.length < off + 4) return null;
    off += 4 + buf.readUInt16BE(off + 2) * 4;
  }
  let end = buf.length;
  if (hasPad) end -= buf[buf.length - 1]!;
  if (off > end) return null;
  return {
    marker: (buf[1]! & 0x80) !== 0,
    payloadType: buf[1]! & 0x7f,
    seq: buf.readUInt16BE(2),
    timestamp: buf.readUInt32BE(4),
    ssrc: buf.readUInt32BE(8),
    payload: buf.subarray(off, end),
  };
}
