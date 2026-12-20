// 纯 Node 生成 ICO 图标：蓝绿渐变圆角方块 + 白色对勾（无外部依赖）
// 用法: node assets/gen-icon.js
const fs = require('fs');
const path = require('path');

const S = 256;                      // 256x256（打包要求至少 256）
const R = 56;                       // 圆角半径
const M = 12;                       // 边距
const px = Buffer.alloc(S * S * 4); // BGRA, bottom-up

function inRoundedRect(x, y) {
  const l = M, t = M, r = S - M, b = S - M;
  if (x < l || x > r || y < t || y > b) return false;
  const cx = x < l + R ? l + R : (x > r - R ? r - R : x);
  const cy = y < t + R ? t + R : (y > b - R ? b - R : y);
  return (x - cx) ** 2 + (y - cy) ** 2 <= R * R;
}

// 点到线段距离
function distSeg(px_, py, x1, y1, x2, y2) {
  const dx = x2 - x1, dy = y2 - y1;
  const len2 = dx * dx + dy * dy;
  let t = ((px_ - x1) * dx + (py - y1) * dy) / len2;
  t = Math.max(0, Math.min(1, t));
  const qx = x1 + t * dx, qy = y1 + t * dy;
  return Math.hypot(px_ - qx, py - qy);
}

function inCheck(x, y) {
  const k = S / 64;                 // 按 64 基准等比缩放
  const w = 3.2 * k;
  return distSeg(x, y, 17 * k, 35 * k, 28 * k, 46 * k) < w ||
         distSeg(x, y, 28 * k, 46 * k, 49 * k, 22 * k) < w;
}

for (let y = 0; y < S; y++) {
  for (let x = 0; x < S; x++) {
    // ICO 位图自下而上存储
    const row = S - 1 - y;
    const i = (row * S + x) * 4;
    let b, g, r, a = 0;
    if (inRoundedRect(x, y)) {
      const t = y / S;
      r = Math.round(20 + (10 - 20) * t);
      g = Math.round(128 + (176 - 128) * t);
      b = Math.round(206 + (162 - 206) * t);
      a = 255;
      if (inCheck(x, y)) { r = 255; g = 255; b = 255; }
    }
    px[i] = b; px[i + 1] = g; px[i + 2] = r; px[i + 3] = a;
  }
}

const header = Buffer.alloc(40);
header.writeUInt32LE(40, 0);    // biSize
header.writeInt32LE(S, 4);      // biWidth
header.writeInt32LE(S * 2, 8);  // biHeight (XOR + AND)
header.writeUInt16LE(1, 12);    // biPlanes
header.writeUInt16LE(32, 14);   // biBitCount
header.writeUInt32LE(0, 16);    // biCompression BI_RGB
header.writeUInt32LE(px.length, 20);
const andMask = Buffer.alloc((S / 8) * S, 0); // 全 0 = 不透明
const image = Buffer.concat([header, px, andMask]);

const dir = Buffer.alloc(16);
dir[0] = S; dir[1] = S; dir[2] = 0; dir[3] = 0;
dir.writeUInt16LE(1, 4);        // planes
dir.writeUInt16LE(32, 6);       // bitcount
dir.writeUInt32LE(image.length, 8);
dir.writeUInt32LE(22, 12);      // offset

const filedir = Buffer.alloc(6);
filedir.writeUInt16LE(0, 0);     // reserved
filedir.writeUInt16LE(1, 2);     // type = icon
filedir.writeUInt16LE(1, 4);     // count

const ico = Buffer.concat([filedir, dir, image]);
const out = path.join(__dirname, 'icon.ico');
fs.writeFileSync(out, ico);
console.log('图标已生成:', out, ico.length, 'bytes');
