// Draws the LocalPhone icon (teal circle + white handset): tray icons, Windows app icon, Android launcher icons.
//   node tools/gen-icons.ts
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

function crc32(buf: Buffer) {
  let c = ~0;
  for (const b of buf) {
    c ^= b;
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xedb88320 & -(c & 1));
  }
  return ~c >>> 0;
}
const chunk = (type: string, data: Buffer) => {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length);
  const td = Buffer.concat([Buffer.from(type), data]);
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(td));
  return Buffer.concat([len, td, crc]);
};

/** One PNG of N x N pixels. The shape is defined on a 64 x 64 grid; 4 x 4 samples per pixel smooth the edges. */
function png(N: number) {
  const S = 4;
  const raw = Buffer.alloc((N * 4 + 1) * N);
  for (let y = 0; y < N; y++) {
    for (let x = 0; x < N; x++) {
      let circle = 0, phone = 0;
      for (let k = 0; k < S * S; k++) {
        const u = ((x + ((k % S) + 0.5) / S) * 64) / N - 32;
        const v = ((y + (Math.floor(k / S) + 0.5) / S) * 64) / N - 32;
        const d = Math.hypot(u, v);
        if (d > 31.5) continue;
        circle++;
        // Handset lying on a diagonal: a = along it, b = towards the upper right (ear and mouth side)
        const a = Math.abs((u + v) / Math.SQRT2), b = (u - v) / Math.SQRT2 + 1;
        const handle = a < 17 && Math.abs(b + 6 - (a * a) / 90) < 4;
        const qa = Math.max(Math.abs(a - 14) - 3, 0), qb = Math.max(Math.abs(b - 1) - 5, 0);
        if (handle || Math.hypot(qa, qb) < 3) phone++;
      }
      if (!circle) continue;
      const w = phone / circle;
      const mix = (c: number) => Math.round(c + (255 - c) * w);
      raw.set([mix(13), mix(148), mix(136), Math.round((circle / (S * S)) * 255)], y * (N * 4 + 1) + 1 + x * 4);
    }
  }
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6;
  return Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);
}

/** ICO holding PNGs (supported since Windows Vista). */
function ico(sizes: number[]) {
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
  const files = sizes.map(png);
  let at = head.length;
  files.forEach((f, i) => {
    const o = 6 + 16 * i;
    head[o] = sizes[i] % 256; head[o + 1] = sizes[i] % 256; // 0 means 256
    head.writeUInt16LE(1, o + 4); head.writeUInt16LE(32, o + 6);
    head.writeUInt32LE(f.length, o + 8); head.writeUInt32LE(at, o + 12);
    at += f.length;
  });
  return Buffer.concat([head, ...files]);
}

const write = (path: string, data: Buffer) => {
  const file = join(root, 'app', path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
  console.log('Wrote app/' + path);
};
write('assets/tray.png', png(64));
write('assets/tray.ico', ico([16, 24, 32, 48, 64, 256]));
write('windows/runner/resources/app_icon.ico', ico([16, 24, 32, 48, 64, 256]));
for (const [d, n] of [['mdpi', 48], ['hdpi', 72], ['xhdpi', 96], ['xxhdpi', 144], ['xxxhdpi', 192]] as const)
  write(`android/app/src/main/res/mipmap-${d}/ic_launcher.png`, png(n));
