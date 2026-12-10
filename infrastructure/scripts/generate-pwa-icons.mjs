// Generates the placeholder PWA icons (flat accent square with a light disc) as small PNGs
// with no dependency. Run: node infrastructure/scripts/generate-pwa-icons.mjs
import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const OUT_DIR = fileURLToPath(new URL("../../apps/web/public/icons/", import.meta.url));
const ACCENT = [0x1d, 0x5f, 0xd1];
const LIGHT = [0xff, 0xff, 0xff];

const crcTable = Array.from({ length: 256 }, (_, n) => {
  let c = n;
  for (let k = 0; k < 8; k++) c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
  return c >>> 0;
});
function crc32(buffer) {
  let c = 0xffffffff;
  for (const byte of buffer) c = crcTable[(c ^ byte) & 0xff] ^ (c >>> 8);
  return (c ^ 0xffffffff) >>> 0;
}
function chunk(type, data) {
  const body = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const crc = Buffer.alloc(4);
  crc.writeUInt32BE(crc32(body));
  return Buffer.concat([length, body, crc]);
}

// discRatio keeps the disc inside the maskable safe zone (the inner 80 percent circle).
function png(size, discRatio) {
  const radius = (size * discRatio) / 2;
  const center = size / 2;
  const rows = [];
  for (let y = 0; y < size; y++) {
    const row = Buffer.alloc(1 + size * 3);
    for (let x = 0; x < size; x++) {
      const inside = (x + 0.5 - center) ** 2 + (y + 0.5 - center) ** 2 <= radius ** 2;
      Buffer.from(inside ? LIGHT : ACCENT).copy(row, 1 + x * 3);
    }
    rows.push(row);
  }
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header.set([8, 2, 0, 0, 0], 8);
  return Buffer.concat([
    Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(Buffer.concat(rows), { level: 9 })),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

mkdirSync(OUT_DIR, { recursive: true });
const icons = [
  ["icon-192.png", 192, 0.5],
  ["icon-512.png", 512, 0.5],
  ["icon-maskable-512.png", 512, 0.4],
  ["apple-touch-icon.png", 180, 0.5],
];
for (const [name, size, ratio] of icons) writeFileSync(join(OUT_DIR, name), png(size, ratio));
console.log(`Wrote ${String(icons.length)} icons to ${OUT_DIR}`);
