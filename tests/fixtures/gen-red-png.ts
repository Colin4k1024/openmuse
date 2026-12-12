// Generate a valid 20x20 red PNG and write to tests/fixtures/red-20x20.png
// PNG spec: signature + IHDR + IDAT (red pixels) + IEND

import { mkdirSync, writeFileSync } from "node:fs";
import { deflateSync } from "node:zlib";

const W = 20;
const H = 20;

function crc32(buf: Buffer): Buffer {
  // Simple CRC-32 implementation for PNG
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let j = 0; j < 8; j++) {
      c = (c >>> 1) ^ (c & 1 ? 0xedb88320 : 0);
    }
  }
  c ^= 0xffffffff;
  const result = Buffer.alloc(4);
  result.writeUInt32BE(c >>> 0, 0);
  return result;
}

function chunk(type: string, data: Buffer): Buffer {
  const len = Buffer.alloc(4);
  len.writeUInt32BE(data.length, 0);
  const typeAndData = Buffer.concat([Buffer.from(type, "ascii"), data]);
  const crcVal = crc32(typeAndData);
  return Buffer.concat([len, typeAndData, crcVal]);
}

// IHDR: 20x20, 8-bit RGB
const ihdrData = Buffer.alloc(13);
ihdrData.writeUInt32BE(W, 0); // width
ihdrData.writeUInt32BE(H, 4); // height
ihdrData[8] = 8; // bit depth
ihdrData[9] = 2; // color type: RGB
ihdrData[10] = 0; // compression
ihdrData[11] = 0; // filter
ihdrData[12] = 0; // interlace

// IDAT: raw pixel data with filter byte (0 = None) per row, then RGB triples
const rawRows: Buffer[] = [];
for (let y = 0; y < H; y++) {
  const row = Buffer.alloc(1 + W * 3);
  row[0] = 0; // filter: None
  for (let x = 0; x < W; x++) {
    // Red pixel: R=255, G=0, B=0
    const offset = 1 + x * 3;
    row[offset] = 255; // R
    row[offset + 1] = 0; // G
    row[offset + 2] = 0; // B
  }
  rawRows.push(row);
}
const rawData = Buffer.concat(rawRows);
const compressed = deflateSync(rawData);

// Build PNG
const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
const png = Buffer.concat([
  signature,
  chunk("IHDR", ihdrData),
  chunk("IDAT", compressed),
  chunk("IEND", Buffer.alloc(0)),
]);

mkdirSync("tests/fixtures", { recursive: true });
writeFileSync("tests/fixtures/red-20x20.png", png);
console.log(`Generated ${W}x${H} red PNG: ${png.length} bytes`);
console.log("Base64:", png.toString("base64").substring(0, 40) + "...");
