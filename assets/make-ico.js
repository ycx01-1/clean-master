// 用 Electron 内置 Canvas 把大 PNG 缩放为 256x256，并打包成 ICO
// 用法: electron assets/make-ico.js （需 ELECTRON_RUN_AS_NODE + canvas 支持）
// 由于 Electron 主进程无 canvas，这里改用纯 Node 实现的 PNG 缩放 + ICO 封装。
const fs = require('fs');
const path = require('path');
const zlib = require('zlib');

// --- 极简 PNG 解码（支持 RGBA/RGB, 8bit, 非隔行）---
function readPNG(buf) {
  let pos = 8, w = 0, h = 0, bitDepth = 0, colorType = 0;
  const idat = [];
  while (pos < buf.length) {
    const len = buf.readUInt32BE(pos);
    const type = buf.toString('ascii', pos + 4, pos + 8);
    const data = buf.slice(pos + 8, pos + 8 + len);
    if (type === 'IHDR') {
      w = data.readUInt32BE(0); h = data.readUInt32BE(4);
      bitDepth = data[8]; colorType = data[9];
    } else if (type === 'IDAT') idat.push(data);
    else if (type === 'IEND') break;
    pos += 12 + len;
  }
  const raw = zlib.inflateSync(Buffer.concat(idat));
  const ch = colorType === 6 ? 4 : colorType === 2 ? 3 : colorType === 0 ? 1 : 4;
  const bpp = ch * (bitDepth / 8);
  const stride = w * bpp;
  const px = Buffer.alloc(h * stride);
  let rp = 0;
  for (let y = 0; y < h; y++) {
    const filter = raw[rp++];
    for (let x = 0; x < stride; x++) {
      const val = raw[rp++];
      const a = x >= bpp ? px[y * stride + x - bpp] : 0;
      const b = y > 0 ? px[(y - 1) * stride + x] : 0;
      const c = (x >= bpp && y > 0) ? px[(y - 1) * stride + x - bpp] : 0;
      let v;
      if (filter === 0) v = val;
      else if (filter === 1) v = val + a;
      else if (filter === 2) v = val + b;
      else if (filter === 3) v = val + ((a + b) >> 1);
      else if (filter === 4) {
        const p = a + b - c;
        const pa = Math.abs(p - a), pb = Math.abs(p - b), pc = Math.abs(p - c);
        v = val + (pa <= pb && pa <= pc ? a : (pb <= pc ? b : c));
      } else v = val;
      px[y * stride + x] = v & 0xff;
    }
  }
  return { w, h, bpp, ch, px };
}

// --- 缩放（双线性）到 RGBA ---
function resizeRGBA(img, SW, SH) {
  const out = Buffer.alloc(SW * SH * 4);
  const { w, h, bpp, ch, px } = img;
  function sample(sx, sy, c) {
    sx = Math.max(0, Math.min(w - 1, sx)); sy = Math.max(0, Math.min(h - 1, sy));
    const off = sy * (w * bpp) + sx * bpp;
    if (ch === 4) return px[off + c];
    if (ch === 3) return px[off + c];
    if (ch === 1) return px[off];
    return 255;
  }
  for (let y = 0; y < SH; y++) {
    const sy = (y + 0.5) * h / SH - 0.5;
    const sy0 = Math.floor(sy), sy1 = sy0 + 1, fy = sy - sy0;
    for (let x = 0; x < SW; x++) {
      const sx = (x + 0.5) * w / SW - 0.5;
      const sx0 = Math.floor(sx), sx1 = sx0 + 1, fx = sx - sx0;
      for (let c = 0; c < 4; c++) {
        const v = sample(sx0, sy0, c) * (1 - fx) * (1 - fy) +
                  sample(sx1, sy0, c) * fx * (1 - fy) +
                  sample(sx0, sy1, c) * (1 - fx) * fy +
                  sample(sx1, sy1, c) * fx * fy;
        out[(y * SW + x) * 4 + c] = Math.round(v);
      }
    }
  }
  return out;
}

// --- 编码 PNG（RGBA）---
function crc32(buf) {
  let c = ~0;
  for (let i = 0; i < buf.length; i++) {
    c ^= buf[i];
    for (let k = 0; k < 8; k++) c = (c >>> 1) ^ (0xEDB88320 & -(c & 1));
  }
  return (~c) >>> 0;
}
function chunk(type, data) {
  const len = Buffer.alloc(4); len.writeUInt32BE(data.length, 0);
  const t = Buffer.from(type, 'ascii');
  const crc = Buffer.alloc(4); crc.writeUInt32BE(crc32(Buffer.concat([t, data])), 0);
  return Buffer.concat([len, t, data, crc]);
}
function encodePNG(rgba, w, h) {
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(w, 0); ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; ihdr[9] = 6; ihdr[10] = 0; ihdr[11] = 0; ihdr[12] = 0;
  const raw = Buffer.alloc(h * (1 + w * 4));
  for (let y = 0; y < h; y++) {
    raw[y * (1 + w * 4)] = 0;
    rgba.copy(raw, y * (1 + w * 4) + 1, y * w * 4, (y + 1) * w * 4);
  }
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', zlib.deflateSync(raw, { level: 9 })),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

// --- ICO 封装（PNG 压缩，Vista+ 支持）---
function makeICO(pngBuffers, sizes) {
  const count = sizes.length;
  const dir = Buffer.alloc(6 + count * 16);
  dir.writeUInt16LE(0, 0); dir.writeUInt16LE(1, 2); dir.writeUInt16LE(count, 4);
  let offset = 6 + count * 16;
  const imgs = [];
  sizes.forEach((s, i) => {
    const e = 6 + i * 16;
    dir[e] = s >= 256 ? 0 : s; dir[e + 1] = s >= 256 ? 0 : s;
    dir[e + 2] = 0; dir[e + 3] = 0;
    dir.writeUInt16LE(1, e + 4); dir.writeUInt16LE(32, e + 6);
    dir.writeUInt32LE(pngBuffers[i].length, e + 8);
    dir.writeUInt32LE(offset, e + 12);
    offset += pngBuffers[i].length;
    imgs.push(pngBuffers[i]);
  });
  return Buffer.concat([dir, ...imgs]);
}

// --- 主流程 ---
const src = fs.readFileSync(path.join(__dirname, '清理助手图标.png'));
const img = readPNG(src);
console.log('源图:', img.w + 'x' + img.h, 'ch=' + img.ch);
const sizes = [16, 24, 32, 48, 64, 128, 256];
const pngs = sizes.map(s => encodePNG(resizeRGBA(img, s, s), s, s));
const ico = makeICO(pngs, sizes);
fs.writeFileSync(path.join(__dirname, 'icon.ico'), ico);
console.log('ICO 已生成:', ico.length, 'bytes, 尺寸:', sizes.join('/'));
