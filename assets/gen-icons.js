// 生成 renderer/icons.js：从 @phosphor-icons/core（regular，currentColor）提取 path 数据
// 用法：node assets/gen-icons.js
const fs = require('fs');
const path = require('path');

const SRC = path.join(__dirname, '..', 'node_modules', '@phosphor-icons', 'core', 'assets', 'regular');
const OUT = path.join(__dirname, '..', 'renderer', 'icons.js');
const NAMES = [
  'broom', 'files', 'binoculars', 'copy', 'archive',
  'robot', 'lightning', 'arrows-clockwise', 'magnifying-glass',
  'folder-open', 'trash', 'warning', 'check-circle', 'question',
  'trend-up', 'arrow-u-up-left', 'puzzle-piece', 'wrench',
  'x', 'caret-right', 'sparkle', 'file', 'prohibit', 'paper-plane-right',
  'arrow-right', 'info', 'shield-check',
  'key', 'cpu', 'plug', 'globe', 'brain', 'terminal', 'code', 'swap', 'chat',
];

function inner(svg) {
  // 提取 <svg ...>...</svg> 之间的内容，并把 fill="currentColor" 保留在外层
  const m = svg.match(/<svg[^>]*>([\s\S]*)<\/svg>/i);
  return m ? m[1].trim() : '';
}

const map = {};
for (const n of NAMES) {
  const fp = path.join(SRC, n + '.svg');
  if (!fs.existsSync(fp)) { console.error('缺少图标:', n); continue; }
  map[n] = inner(fs.readFileSync(fp, 'utf8'));
}

const out = `// 自动生成 · 源自 @phosphor-icons/core（regular，currentColor）——由 assets/gen-icons.js 生成，勿手改
window.ICONS = ${JSON.stringify(map, null, 0)};
window.icon = (name, size = 16, cls = '') => {
  const s = window.ICONS[name];
  if (!s) return '';
  return '<svg class="ico ' + cls + '" width="' + size + '" height="' + size + '" viewBox="0 0 256 256" fill="currentColor" aria-hidden="true">' + s + '</svg>';
};
// 把页面里静态的 [data-ico] 占位替换成 SVG
(function hydrateIcons() {
  const run = () => document.querySelectorAll('[data-ico]').forEach(el => {
    if (el.dataset.icoDone) return;
    const size = Number(el.getAttribute('data-ico-size') || 16);
    el.innerHTML = window.icon(el.getAttribute('data-ico'), size);
    el.dataset.icoDone = '1';
  });
  if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', run);
  else run();
  window.hydrateIcons = run;
})();
`;
fs.writeFileSync(OUT, out, 'utf8');
console.log('icons.js 已生成，图标数:', Object.keys(map).length, '大小:', (out.length / 1024).toFixed(1) + 'KB');
