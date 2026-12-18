// Node 24+: npm ci --prefix tools && node tools/gen-icons.ts
// Only the artwork generator needs these packages.
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { Resvg } from '@resvg/resvg-js';
import { PNG } from 'pngjs';

const root = join(import.meta.dirname, '..');
function write(path: string, data: Buffer | string) {
  const file = join(root, path);
  mkdirSync(dirname(file), { recursive: true });
  writeFileSync(file, data);
}

function source(name: string) {
  return readFileSync(join(root, 'branding', name + '.svg'), 'utf8');
}
const master = source('icon');
const small = source('icon-small');
const navy = '#0F172A';
const fontFiles = ['600SemiBold', '800ExtraBold'].map(weight =>
  join(import.meta.dirname, 'node_modules/@expo-google-fonts/manrope', weight, 'Manrope_' + weight + '.ttf'));

function render(svg: string, width: number, opaque = false) {
  const image = new Resvg(svg, {
    fitTo: { mode: 'width', value: width },
    font: { loadSystemFonts: false, fontFiles: svg.includes('<text') ? fontFiles : [] },
  }).render();
  if (!opaque) return image.asPng();
  // Write true RGB for marketplace artwork.
  return PNG.sync.write({ width: image.width, height: image.height, data: image.pixels }, { colorType: 2 });
}

function icon(size: number, simplified = size <= 32) {
  return render(simplified ? small : master, size);
}

function place(svg: string, x: number, y: number, width: number) {
  return svg.replace(/<svg [^>]+viewBox=/, `<svg x="${x}" y="${y}" width="${width}" height="${width}" viewBox=`);
}

function square(size: number, inset: number) {
  return render(`<svg xmlns="http://www.w3.org/2000/svg" width="100" height="100">
    <rect width="100" height="100" fill="${navy}"/>
    ${place(master, inset, inset, 100 - inset * 2)}
  </svg>`, size, true);
}

function banner(width: number, play = false) {
  const height = play ? 500 : 480;
  const viewWidth = play ? 1024 : 1360;
  const background = source('network').replace('<svg ', '<svg x="' + (play ? -168 : 0) + '" y="0" ')
    .replace('height="480" viewBox', `height="${height}" preserveAspectRatio="none" viewBox`);
  const title = play ? 'x="512" y="318" text-anchor="middle" font-size="82"' : 'x="518" y="245" font-size="108"';
  const subtitle = play ? 'x="512" y="375" text-anchor="middle" font-size="31"' : 'x="524" y="309" font-size="34"';
  return render(`<svg xmlns="http://www.w3.org/2000/svg" width="${viewWidth}" height="${height}">
    ${background}
    ${play ? place(master, 431, 69, 162) : place(master, 260, 110, 226)}
    <g fill="white" font-family="Manrope">
      <text ${title} font-weight="800" letter-spacing="-3">LocalPhone</text>
      <text ${subtitle} font-weight="600">Free private calls, texts and voicemail</text>
    </g>
  </svg>`, width, true);
}

write('branding/icon-1024.png', icon(1024));
write('branding/discord-icon-1024.png', square(1024, 13));
write('branding/discord-banner.png', banner(1360));
write('branding/discord-banner-680x240.png', banner(680));
write('branding/play-icon-512.png', square(512, 8));
write('branding/play-feature-1024x500.png', banner(1024, true));

/** ICO holding PNGs (supported since Windows Vista). */
function ico(sizes: number[], tray = false) {
  const head = Buffer.alloc(6 + 16 * sizes.length);
  head.writeUInt16LE(1, 2); head.writeUInt16LE(sizes.length, 4);
  const files = sizes.map(size => icon(size, tray || size <= 32));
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


const sizes = [16, 24, 32, 48, 64, 256];
write('app/windows/runner/resources/app_icon.ico', ico(sizes));
write('app/assets/tray.ico', ico(sizes, true));
write('app/assets/tray.png', icon(64, true));
write('app/assets/localphone.png', icon(256));
write('server/web/favicon.ico', ico([16, 32]));
write('server/web/logo.png', icon(64, true));
write('server/web/apple-touch-icon.png', square(180, 8));

const res = 'app/android/app/src/main/res';
for (const [density, size] of [['mdpi', 48], ['hdpi', 72], ['xhdpi', 96], ['xxhdpi', 144], ['xxxhdpi', 192]] as const) {
  write(`${res}/mipmap-${density}/ic_launcher.png`, icon(size));
}

// The master uses absolute, untransformed paths on a 100-unit grid.
function pathData(id: string) {
  const path = master.match(new RegExp(`<path id="${id}"[^>]* d="([^"]+)"`));
  if (!path) throw new Error('Missing master path: ' + id);
  return path[1];
}
const head = pathData('head');
const link = pathData('link');
const phone = pathData('handset');
const stops = [...master.matchAll(/stop-color="(#[a-fA-F0-9]{6})"/g)].map(m => m[1]);
if (stops.length !== 2) throw new Error('Expected a two-stop teal gradient');

// 55 units centered on 108 keep even the ear tips within the 33dp radius.
function vector(paths: string) {
  return `<vector xmlns:android="http://schemas.android.com/apk/res/android"
    xmlns:aapt="http://schemas.android.com/aapt"
    android:width="108dp" android:height="108dp"
    android:viewportWidth="108" android:viewportHeight="108">
    <group android:translateX="26.5" android:translateY="26.5"
        android:scaleX="0.55" android:scaleY="0.55">
        ${paths}
    </group>
</vector>
`;
}
write(`${res}/drawable-v26/launcher_foreground.xml`, vector(`<path android:pathData="${head}">
            <aapt:attr name="android:fillColor">
                <gradient android:startX="4" android:startY="6" android:endX="40.8" android:endY="95"
                    android:startColor="${stops[0]}" android:endColor="${stops[1]}"/>
            </aapt:attr>
        </path>
        <path android:fillColor="${navy}" android:pathData="${link}"/>
        <path android:fillColor="#FFFFFF" android:pathData="${phone}"/>`));
write(`${res}/drawable-v26/launcher_monochrome.xml`, vector(`<path android:fillColor="#FFFFFF" android:fillType="evenOdd"
            android:pathData="${head} ${link} ${phone}"/>`));
// Android only accepts a colour by name here, not as #0F172A.
write(`${res}/values/launcher_colors.xml`, `<resources>
    <color name="launcher_background">${navy}</color>
</resources>
`);
write(`${res}/mipmap-anydpi-v26/ic_launcher.xml`, `<adaptive-icon xmlns:android="http://schemas.android.com/apk/res/android">
    <background android:drawable="@color/launcher_background"/>
    <foreground android:drawable="@drawable/launcher_foreground"/>
    <monochrome android:drawable="@drawable/launcher_monochrome"/>
</adaptive-icon>
`);
