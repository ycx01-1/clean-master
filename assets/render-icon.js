// 2026 图标：用 Electron 无头渲染 SVG → assets/清理助手图标.png（1024，透明）
// 用法（Git Bash）：unset ELECTRON_RUN_AS_NODE && ./node_modules/electron/dist/electron.exe assets/render-icon.js
const { app, BrowserWindow } = require('electron');
const fs = require('fs');
const path = require('path');

const INK = '#101620';     // oklch(0.20 0.022 258) 墨色框架
const PAPER = '#f5f3f0';   // oklch(0.965 0.004 85) 暖纸白
const ACCENT = '#0060c1';  // oklch(0.50 0.17 255) 单一钴蓝强调色

const SVG = `
<svg xmlns="http://www.w3.org/2000/svg" width="512" height="512" viewBox="0 0 1024 1024">
  <rect x="0" y="0" width="1024" height="1024" rx="224" fill="${INK}"/>
  <g transform="translate(512 512) rotate(-38) scale(0.94) translate(-512 -512)">
    <!-- 手柄 -->
    <rect x="478" y="92" width="68" height="480" rx="34" fill="${PAPER}"/>
    <!-- 钴蓝箍 -->
    <rect x="420" y="544" width="184" height="104" rx="30" fill="${ACCENT}"/>
    <!-- 扫头（纸白） -->
    <path d="M452 640 H572 Q604 640 610 674 L658 896 Q664 944 618 944 H406 Q360 944 366 896 L414 674 Q420 640 452 640 Z" fill="${PAPER}"/>
    <!-- 鬃毛分缝 -->
    <rect x="455" y="724" width="22" height="232" rx="11" fill="${INK}"/>
    <rect x="501" y="724" width="22" height="232" rx="11" fill="${INK}"/>
    <rect x="547" y="724" width="22" height="232" rx="11" fill="${INK}"/>
  </g>
</svg>`;

app.whenReady().then(async () => {
  const win = new BrowserWindow({
    width: 512, height: 512, useContentSize: true, enableLargerThanScreen: true, show: false, frame: false, transparent: true,
    webPreferences: { offscreen: true },
  });
  const html = `<!doctype html><html><head><style>html,body{margin:0;background:transparent;overflow:hidden}svg{display:block}</style></head><body>${SVG}</body></html>`;
  await win.loadURL('data:text/html;charset=utf-8,' + encodeURIComponent(html));
  await new Promise(r => setTimeout(r, 400));
  const img = await win.webContents.capturePage({ x: 0, y: 0, width: 512, height: 512 });
  const out = path.join(__dirname, '清理助手图标.png');
  fs.writeFileSync(out, img.toPNG());
  console.log('written', out, img.getSize());
  app.quit();
});
