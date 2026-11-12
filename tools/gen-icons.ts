// Draws the LocalPhone icon (teal circle + white handset) and writes app/assets/tray.png + tray.ico.
//   node tools/gen-icons.ts
import { deflateSync } from 'node:zlib';
import { writeFileSync, mkdirSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');
const N = 64;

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

// RGBA pixels
const px = Buffer.alloc(N * N * 4);
const set = (x: number, y: number, r: number, g: number, b: number, a: number) => {
  const i = (y * N + x) * 4;
  px[i] = r; px[i + 1] = g; px[i + 2] = b; px[i + 3] = a;
};
const c = N / 2 - 0.5;
for (let y = 0; y < N; y++) {
  for (let x = 0; x < N; x++) {
    const d = Math.hypot(x - c, y - c);
    const edge = Math.max(0, Math.min(1, 31.5 - d)); // anti-aliased circle
    if (edge > 0) set(x, y, 13, 148, 136, Math.round(edge * 255));
    // Handset: a thick arc (rotated) from earpiece to mouthpiece
    const ang = Math.atan2(y - c, x - c);
    const rr = Math.hypot(x - c - 4, y - c + 4);
    const onArc = rr > 13 && rr < 21 && ang > Math.PI * 0.55 && ang < Math.PI * 1.45;
    const ear = Math.hypot(x - 22, y - 16) < 7;
    const mouth = Math.hypot(x - 16, y - 40) < 7;
    if ((onArc || ear || mouth) && d < 30) set(x, y, 255, 255, 255, 255);
  }
}
const raw = Buffer.alloc((N * 4 + 1) * N);
for (let y = 0; y < N; y++) px.copy(raw, y * (N * 4 + 1) + 1, y * N * 4, (y + 1) * N * 4);
const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(N, 0); ihdr.writeUInt32BE(N, 4); ihdr[8] = 8; ihdr[9] = 6;
const png = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), chunk('IHDR', ihdr), chunk('IDAT', deflateSync(raw)), chunk('IEND', Buffer.alloc(0))]);

// ICO containing the PNG (supported since Windows Vista)
const ico = Buffer.alloc(22);
ico.writeUInt16LE(0, 0); ico.writeUInt16LE(1, 2); ico.writeUInt16LE(1, 4);
ico[6] = N; ico[7] = N; ico.writeUInt16LE(1, 10); ico.writeUInt16LE(32, 12);
ico.writeUInt32LE(png.length, 14); ico.writeUInt32LE(22, 18);

const dir = join(root, 'app', 'assets');
mkdirSync(dir, { recursive: true });
writeFileSync(join(dir, 'tray.png'), png);
writeFileSync(join(dir, 'tray.ico'), Buffer.concat([ico, png]));
console.log('Wrote app/assets/tray.png and tray.ico');
