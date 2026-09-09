const fs = require("fs");
const path = require("path");

const output = path.resolve(__dirname, "..", "assets", "megabot.ico");
const sizes = [16, 24, 32, 48, 64, 128, 256];

function setPixel(buffer, size, x, y, r, g, b, a = 255) {
  if (x < 0 || y < 0 || x >= size || y >= size) return;
  const row = size - 1 - y;
  const offset = (row * size + x) * 4;
  buffer[offset] = b;
  buffer[offset + 1] = g;
  buffer[offset + 2] = r;
  buffer[offset + 3] = a;
}

function fillRect(buffer, size, left, top, width, height, color) {
  for (let y = top; y < top + height; y += 1) {
    for (let x = left; x < left + width; x += 1) {
      setPixel(buffer, size, x, y, ...color);
    }
  }
}

function drawIcon(size) {
  const pixels = Buffer.alloc(size * size * 4);
  const radius = size * 0.45;
  const center = (size - 1) / 2;

  for (let y = 0; y < size; y += 1) {
    for (let x = 0; x < size; x += 1) {
      const dx = x - center;
      const dy = y - center;
      const dist = Math.sqrt(dx * dx + dy * dy);
      if (dist > radius) continue;

      const shade = y / Math.max(1, size - 1);
      const edge = Math.max(0, Math.min(1, (radius - dist) / Math.max(1, size * 0.08)));
      const r = Math.round(24 + 14 * shade);
      const g = Math.round(88 + 68 * shade);
      const b = Math.round(112 + 80 * shade);
      setPixel(pixels, size, x, y, r, g, b, Math.round(255 * edge));
    }
  }

  const stroke = Math.max(2, Math.round(size * 0.11));
  const top = Math.round(size * 0.27);
  const bottom = Math.round(size * 0.73);
  const left = Math.round(size * 0.25);
  const right = Math.round(size * 0.75);
  const mid = Math.round(size * 0.5);
  const color = [236, 246, 240, 255];

  fillRect(pixels, size, left, top, stroke, bottom - top, color);
  fillRect(pixels, size, right - stroke, top, stroke, bottom - top, color);

  for (let i = 0; i < bottom - top; i += 1) {
    const y = top + i;
    const leftX = Math.round(left + stroke + (mid - left - stroke) * (i / (bottom - top)));
    const rightX = Math.round(right - stroke - (right - stroke - mid) * (i / (bottom - top)));
    fillRect(pixels, size, leftX, y, stroke, Math.max(1, Math.round(stroke * 0.65)), color);
    fillRect(pixels, size, rightX - stroke, y, stroke, Math.max(1, Math.round(stroke * 0.65)), color);
  }

  const maskStride = Math.ceil(size / 32) * 4;
  const header = Buffer.alloc(40);
  header.writeUInt32LE(40, 0);
  header.writeInt32LE(size, 4);
  header.writeInt32LE(size * 2, 8);
  header.writeUInt16LE(1, 12);
  header.writeUInt16LE(32, 14);
  header.writeUInt32LE(0, 16);
  header.writeUInt32LE(pixels.length, 20);
  header.writeInt32LE(0, 24);
  header.writeInt32LE(0, 28);
  header.writeUInt32LE(0, 32);
  header.writeUInt32LE(0, 36);

  return Buffer.concat([header, pixels, Buffer.alloc(maskStride * size)]);
}

function buildIco() {
  const images = sizes.map((size) => ({ size, data: drawIcon(size) }));
  const header = Buffer.alloc(6);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(images.length, 4);

  const entries = [];
  let offset = header.length + images.length * 16;
  for (const image of images) {
    const entry = Buffer.alloc(16);
    entry.writeUInt8(image.size === 256 ? 0 : image.size, 0);
    entry.writeUInt8(image.size === 256 ? 0 : image.size, 1);
    entry.writeUInt8(0, 2);
    entry.writeUInt8(0, 3);
    entry.writeUInt16LE(1, 4);
    entry.writeUInt16LE(32, 6);
    entry.writeUInt32LE(image.data.length, 8);
    entry.writeUInt32LE(offset, 12);
    entries.push(entry);
    offset += image.data.length;
  }

  return Buffer.concat([header, ...entries, ...images.map((image) => image.data)]);
}

fs.mkdirSync(path.dirname(output), { recursive: true });
fs.writeFileSync(output, buildIco());
console.log("[Icon] Generated owned release-candidate icon", {
  path: path.relative(path.resolve(__dirname, ".."), output).replace(/\\/g, "/"),
  sizes,
});
