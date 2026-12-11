// Draws the app icon (a vault door on a blue rounded square) into build/icon.png, 512x512.
// electron-builder turns it into the .ico/.icns files. Run: node scripts/make-icon.mjs
import {mkdirSync, writeFileSync} from 'node:fs';
import {deflateSync} from 'node:zlib';

const SIZE = 512;
const SAMPLES = 4; // per axis, for anti-aliasing
const C = SIZE / 2;

const roundedRect = (x, y, half, radius) => {
  const qx = Math.abs(x - C) - (half - radius);
  const qy = Math.abs(y - C) - (half - radius);
  return Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - radius;
};

const segment = (x, y, ax, ay, bx, by) => {
  const px = x - ax, py = y - ay, dx = bx - ax, dy = by - ay;
  const t = Math.max(0, Math.min(1, (px * dx + py * dy) / (dx * dx + dy * dy)));
  return Math.hypot(px - t * dx, py - t * dy);
};

// Signed distances: negative inside.
const background = (x, y) => roundedRect(x, y, 240, 104);
const door = (x, y) => {
  const r = Math.hypot(x - C, y - C);
  const ring = Math.abs(r - 138) - 18;
  const hub = r - 34;
  let spokes = Infinity;
  for (const deg of [45, 135, 225, 315]) {
    const a = (deg * Math.PI) / 180;
    spokes = Math.min(spokes, segment(x, y, C, C, C + Math.cos(a) * 104, C + Math.sin(a) * 104) - 11);
  }
  return Math.min(ring, hub, spokes);
};

// Blue gradient from top to bottom.
const top = [59, 130, 246];
const bottom = [30, 58, 138];

const raw = Buffer.alloc(SIZE * (SIZE * 4 + 1));
for (let y = 0; y < SIZE; y++) {
  const row = y * (SIZE * 4 + 1);
  raw[row] = 0; // no filter
  const t = y / (SIZE - 1);
  const bg = top.map((v, i) => v + (bottom[i] - v) * t);
  for (let x = 0; x < SIZE; x++) {
    let inBg = 0;
    let inDoor = 0;
    for (let sy = 0; sy < SAMPLES; sy++) {
      for (let sx = 0; sx < SAMPLES; sx++) {
        const px = x + (sx + 0.5) / SAMPLES;
        const py = y + (sy + 0.5) / SAMPLES;
        if (background(px, py) < 0) {
          inBg++;
          if (door(px, py) < 0) inDoor++;
        }
      }
    }
    const n = SAMPLES * SAMPLES;
    const white = inBg ? inDoor / inBg : 0;
    const o = row + 1 + x * 4;
    for (let i = 0; i < 3; i++) raw[o + i] = Math.round(bg[i] + (255 - bg[i]) * white);
    raw[o + 3] = Math.round((inBg / n) * 255);
  }
}

const crcTable = Array.from({length: 256}, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
const crc32 = buf => {
  let c = 0xffffffff;
  for (const b of buf) c = crcTable[(c ^ b) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
};
const chunk = (type, data) => {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length);
  const body = Buffer.concat([Buffer.from(type, 'ascii'), data]);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([len, body, crc]);
};

const ihdr = Buffer.alloc(13);
ihdr.writeUInt32BE(SIZE, 0);
ihdr.writeUInt32BE(SIZE, 4);
ihdr[8] = 8; // bit depth
ihdr[9] = 6; // RGBA
const png = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  chunk('IHDR', ihdr),
  chunk('IDAT', deflateSync(raw, {level: 9})),
  chunk('IEND', Buffer.alloc(0)),
]);

mkdirSync('build', {recursive: true});
writeFileSync('build/icon.png', png);
console.log(`build/icon.png: ${SIZE}x${SIZE}, ${png.length} bytes`);
