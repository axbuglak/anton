import { crc32, deflateSync } from "node:zlib";

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const BIT_DEPTH = 8;
const COLOR_TYPE_RGB = 2;
const BYTES_PER_PIXEL = 3;

function chunk(type, data) {
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const length = Buffer.alloc(4);
  length.writeUInt32BE(data.length);
  const checksum = Buffer.alloc(4);
  checksum.writeUInt32BE(crc32(typeAndData));
  return Buffer.concat([length, typeAndData, checksum]);
}

/**
 * A small solid-color PNG, built here so the probe needs no image file and the answer to "what
 * color is this" is known in advance.
 */
export function solidColorPng({ size, red, green, blue }) {
  const header = Buffer.alloc(13);
  header.writeUInt32BE(size, 0);
  header.writeUInt32BE(size, 4);
  header[8] = BIT_DEPTH;
  header[9] = COLOR_TYPE_RGB;

  // Each scanline starts with a filter byte (0 = none).
  const scanline = Buffer.alloc(1 + size * BYTES_PER_PIXEL);
  for (let column = 0; column < size; column += 1) {
    scanline.set([red, green, blue], 1 + column * BYTES_PER_PIXEL);
  }
  const pixels = Buffer.concat(Array.from({ length: size }, () => scanline));

  return Buffer.concat([
    PNG_SIGNATURE,
    chunk("IHDR", header),
    chunk("IDAT", deflateSync(pixels)),
    chunk("IEND", Buffer.alloc(0)),
  ]);
}

export function solidRedPngBase64() {
  return solidColorPng({ size: 16, red: 255, green: 0, blue: 0 }).toString("base64");
}
