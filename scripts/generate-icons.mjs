import fs from 'node:fs';
import path from 'node:path';
import zlib from 'node:zlib';

const crcTable = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = c & 1 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function pngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const lenBuf = Buffer.alloc(4);
  lenBuf.writeUInt32BE(data.length, 0);
  const crcInput = Buffer.concat([typeBuf, data]);
  const crcBuf = Buffer.alloc(4);
  crcBuf.writeUInt32BE(crc32(crcInput), 0);
  return Buffer.concat([lenBuf, typeBuf, data, crcBuf]);
}

function encodePng(width, height, rgba) {
  const signature = Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]);
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const stride = width * 4 + 1;
  const raw = Buffer.alloc(stride * height);
  for (let y = 0; y < height; y++) {
    raw[y * stride] = 0;
    rgba.copy(raw, y * stride + 1, y * width * 4, (y + 1) * width * 4);
  }

  const compressed = zlib.deflateSync(raw, { level: 9 });
  return Buffer.concat([
    signature,
    pngChunk('IHDR', ihdr),
    pngChunk('IDAT', compressed),
    pngChunk('IEND', Buffer.alloc(0)),
  ]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  let t = lenSq === 0 ? 0 : ((px - x1) * dx + (py - y1) * dy) / lenSq;
  t = Math.max(0, Math.min(1, t));
  const projX = x1 + t * dx;
  const projY = y1 + t * dy;
  return Math.hypot(px - projX, py - projY);
}

function renderIcon(size) {
  const rgba = Buffer.alloc(size * size * 4);
  const r = size * 0.22;

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      const idx = (y * size + x) * 4;
      const cx = x + 0.5;
      const cy = y + 0.5;

      // Rounded rect SDF
      const qx = Math.abs(cx - size / 2) - (size / 2 - r);
      const qy = Math.abs(cy - size / 2) - (size / 2 - r);
      const sdf = Math.hypot(Math.max(qx, 0), Math.max(qy, 0)) + Math.min(Math.max(qx, qy), 0) - r;

      if (sdf > 0.75) {
        rgba[idx + 3] = 0;
        continue;
      }

      const bgAlpha = Math.max(0, Math.min(1, 0.75 - sdf));
      const t = (cx + cy) / (2 * size);
      // Deep indigo to cyan-blue gradient
      let red = Math.round(28 + t * 18);
      let green = Math.round(92 + t * 90);
      let blue = Math.round(220 + t * 30);

      // Folder/arrow glyph in white
      const nx = cx / size;
      const ny = cy / size;

      // Vertical stem + arrow head pointing into a folder tray
      const stemDist = distToSegment(nx, ny, 0.5, 0.22, 0.5, 0.62);
      const leftHeadDist = distToSegment(nx, ny, 0.34, 0.47, 0.5, 0.63);
      const rightHeadDist = distToSegment(nx, ny, 0.66, 0.47, 0.5, 0.63);
      const trayBottom = distToSegment(nx, ny, 0.25, 0.76, 0.75, 0.76);
      const trayLeft = distToSegment(nx, ny, 0.25, 0.64, 0.25, 0.76);
      const trayRight = distToSegment(nx, ny, 0.75, 0.64, 0.75, 0.76);

      const stroke = Math.max(0.055, 1.1 / size);
      const glyphDist = Math.min(stemDist, leftHeadDist, rightHeadDist, trayBottom, trayLeft, trayRight) - stroke;

      if (glyphDist < 0.03) {
        const fgAlpha = Math.max(0, Math.min(1, (0.03 - glyphDist) / 0.04));
        red = Math.round(red * (1 - fgAlpha) + 255 * fgAlpha);
        green = Math.round(green * (1 - fgAlpha) + 255 * fgAlpha);
        blue = Math.round(blue * (1 - fgAlpha) + 255 * fgAlpha);
      }

      rgba[idx] = red;
      rgba[idx + 1] = green;
      rgba[idx + 2] = blue;
      rgba[idx + 3] = Math.round(255 * bgAlpha);
    }
  }

  return encodePng(size, size, rgba);
}

export function ensureIcons(outDir) {
  fs.mkdirSync(outDir, { recursive: true });
  for (const size of [16, 32, 48, 128]) {
    const filePath = path.join(outDir, `icon-${size}.png`);
    fs.writeFileSync(filePath, renderIcon(size));
  }
}

if (import.meta.url === `file://${process.argv[1].replace(/\\/g, '/')}`) {
  ensureIcons(path.resolve('public/icons'));
}
