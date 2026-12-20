// 清理助手 Pro · 核心引擎（零依赖，Electron / Node 通用）
// 职责：算体积、解析规则、智能解释、暂存区、还原、彻底删除
const fs = require('fs');
const fsp = fs.promises;
const path = require('path');
const os = require('os');
const crypto = require('crypto');
const { spawn } = require('child_process');
const { RULES } = require('./rules');

const HOME = os.homedir();
const TOKENS = {
  '{HOME}': HOME,
  '{LOCAL}': path.join(HOME, 'AppData', 'Local'),
  '{ROAMING}': path.join(HOME, 'AppData', 'Roaming'),
  '{PROGRAMDATA}': process.env.ProgramData || 'C:\\ProgramData',
  '{PF}': process.env.ProgramFiles || 'C:\\Program Files',
  '{PF86}': process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)',
};
const WIN = path.win32;
const norm = p => WIN.normalize(String(p || '').replace(/\//g, '\\'));
const tokenize = s => s.replace(/\{[A-Z]+\}/g, m => TOKENS[m] || m);

// 数据目录（暂存区索引、扫描缓存）：打包后 __dirname 在只读的 app.asar 内，自动换到可写位置
const ROOT = __dirname;
function resolveDataDir() {
  const cands = [];
  if (process.env.CM_DATA_DIR) cands.push(process.env.CM_DATA_DIR);
  cands.push(path.join(ROOT, 'data')); // 开发态 / 解包版：程序目录 data 下（D 盘）
  cands.push(path.join(process.env.APPDATA || path.join(os.homedir(), 'AppData', 'Roaming'), 'CleanMaster', 'data'));
  for (const d of cands) {
    try {
      fs.mkdirSync(d, { recursive: true });
      fs.accessSync(d, fs.constants.W_OK);
      return d;
    } catch {}
  }
  return path.join(os.tmpdir(), 'CleanMaster-data');
}
const DATA = resolveDataDir();
const INDEX_FILE = path.join(DATA, 'staging.json');

// ---------- 安全边界 ----------
const HARD_PROTECT = [
  'C:\\', 'D:\\', 'C:\\Windows', 'C:\\Windows\\System32', 'C:\\Windows\\WinSxS',
  'C:\\Windows\\Installer', 'C:\\Windows\\assembly', 'C:\\Windows\\SysWOW64',
  'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData', 'C:\\Users',
  'C:\\Users\\Public', 'C:\\Recovery', 'C:\\System Volume Information', 'C:\\$Recycle.Bin',
  HOME, path.join(HOME, 'Desktop'), path.join(HOME, 'Documents'), path.join(HOME, 'Downloads'),
  path.join(HOME, 'AppData'), path.join(HOME, 'AppData', 'Local'), path.join(HOME, 'AppData', 'Roaming'),
  ROOT, // 程序自身目录也保护，防止把自己清了
];
const WIN_ALLOW = ['C:\\Windows\\Temp', 'C:\\Windows\\SoftwareDistribution\\Download', 'C:\\Windows\\Prefetch'];
function isProtected(p) {
  const n = norm(p).replace(/\\+$/, '');
  if (HARD_PROTECT.some(x => norm(x).replace(/\\+$/, '').toLowerCase() === n.toLowerCase())) return '这是受保护的根目录，不能整体清理';
  const inWin = /^c:\\windows\\/i.test(n + '\\');
  if (inWin && !WIN_ALLOW.some(a => n.toLowerCase() === a.toLowerCase() || n.toLowerCase().startsWith(a.toLowerCase() + '\\'))) {
    return 'C:\\Windows 下只允许清理 Temp / 更新缓存 / Prefetch';
  }
  if (n.length < 12) return '路径太短，疑似根目录';
  return null;
}

const SKIP_NAMES = new Set(['$Recycle.Bin', 'System Volume Information', 'Config.Msi']);

// ---------- 目录体积统计 ----------
// 两层缓存：内存 + 持久化（10 分钟 TTL，重启后依然有效，目录 mtime 变了就失效）
const WALK_CACHE = new Map(); // key: target|collectExt -> { t, res }
const CACHE_TTL = 10 * 60 * 1000;
const CACHE_FILE = path.join(DATA, 'scan-cache.json');
let pcache = null; // { [normPathLower]: { bytes, files, dirs, newest, mtime, ts } }
let pcacheTimer = null;

function loadPersistentCache() {
  if (pcache) return pcache;
  try {
    const raw = JSON.parse(fs.readFileSync(CACHE_FILE, 'utf8'));
    pcache = raw && typeof raw === 'object' ? raw : {};
  } catch { pcache = {}; }
  return pcache;
}
function flushPersistentCache() {
  pcacheTimer = null;
  if (!pcache) return;
  try {
    if (!fs.existsSync(DATA)) fs.mkdirSync(DATA, { recursive: true });
    fs.writeFileSync(CACHE_FILE, JSON.stringify(pcache));
  } catch {}
}
function savePersistentCache(key, target, res, mtime) {
  let top = -1;
  try { top = fs.readdirSync(target).length; } catch {}
  const pc = loadPersistentCache();
  pc[key] = { bytes: res.bytes, files: res.files, dirs: res.dirs, newest: res.newest, mtime, top, ts: Date.now() };
  if (!pcacheTimer) { pcacheTimer = setTimeout(flushPersistentCache, 400); if (pcacheTimer.unref) pcacheTimer.unref(); }
}
function readPersistentCache(key, target) {
  const rec = loadPersistentCache()[key];
  if (!rec) return null;
  if (Date.now() - rec.ts > CACHE_TTL) return null;
  try {
    if (Math.round(fs.statSync(target).mtimeMs) !== rec.mtime) return null; // 目录有变动 → 失效重扫
    // Windows 的目录 mtime 更新有延迟，再用顶层条目数兜底校验一次
    if (typeof rec.top === 'number' && rec.top >= 0 && fs.readdirSync(target).length !== rec.top) return null;
  } catch { return null; }
  return rec;
}
function clearScanCache() {
  WALK_CACHE.clear();
  pcache = {};
  if (pcacheTimer) { clearTimeout(pcacheTimer); pcacheTimer = null; }
  try { fs.writeFileSync(CACHE_FILE, '{}'); } catch {}
}

async function walk(target, { timeout = 25000, collectExt = false, noCache = false } = {}) {
  const key = norm(target).toLowerCase();
  const ck = key + '|' + (collectExt ? '1' : '0');
  if (!noCache) {
    const hit = WALK_CACHE.get(ck);
    if (hit && Date.now() - hit.t < CACHE_TTL) return { ...hit.res, cached: true, cacheTs: hit.t };
    if (!collectExt) {
      const rec = readPersistentCache(key, target);
      if (rec) {
        const r = { bytes: rec.bytes, files: rec.files, dirs: rec.dirs || 0, truncated: false, ext: {}, bigFiles: [], newest: rec.newest || 0 };
        WALK_CACHE.set(ck, { t: rec.ts, res: r });
        return { ...r, cached: true, cacheTs: rec.ts };
      }
    }
  }
  let mtime = 0;
  try { mtime = Math.round(fs.statSync(target).mtimeMs); } catch {}
  const t0 = Date.now();
  const res = { bytes: 0, files: 0, dirs: 0, truncated: false, ext: {}, bigFiles: [], newest: 0 };
  const filePaths = [];
  // 阶段1：异步批量 readdir（并发 256）—— 多目录并行读，实测比同步 readdir 快约 3 倍
  const CONC = 256;
  const queue = [target];
  while (queue.length) {
    if (Date.now() - t0 > timeout) { res.truncated = true; break; }
    const batch = queue.splice(0, CONC);
    const lists = await Promise.all(batch.map(async cur => {
      try { return { cur, ds: await fsp.readdir(cur, { withFileTypes: true }) }; }
      catch { return { cur, ds: null }; }
    }));
    for (const { cur, ds } of lists) {
      if (!ds) continue;
      for (const d of ds) {
        if (d.isSymbolicLink()) continue;
        const fp = path.join(cur, d.name);
        if (d.isDirectory()) {
          if (SKIP_NAMES.has(d.name)) continue;
          res.dirs++;
          queue.push(fp);
        } else if (d.isFile()) {
          filePaths.push(fp);
        }
      }
    }
  }
  // 阶段2：批量并发 stat（每批 2048）
  const BATCH = 2048;
  for (let i = 0; i < filePaths.length; i += BATCH) {
    if (Date.now() - t0 > timeout) { res.truncated = true; break; }
    const batch = filePaths.slice(i, i + BATCH);
    const stats = await Promise.all(batch.map(fp => fsp.stat(fp).catch(() => null)));
    for (let j = 0; j < stats.length; j++) {
      const st = stats[j];
      if (!st) continue;
      res.bytes += st.size; res.files++;
      if (st.mtimeMs > res.newest) res.newest = st.mtimeMs;
      if (collectExt) {
        const e = path.extname(batch[j]).toLowerCase() || '(无扩展名)';
        res.ext[e] = (res.ext[e] || 0) + st.size;
      }
      if (st.size > 30 * 1024 * 1024) res.bigFiles.push({ path: batch[j], size: st.size });
    }
  }
  if (res.bigFiles.length > 12) res.bigFiles = res.bigFiles.sort((a, b) => b.size - a.size).slice(0, 12);
  if (!res.truncated) {
    WALK_CACHE.set(ck, { t: Date.now(), res: { ...res } });
    if (!collectExt) savePersistentCache(key, target, res, mtime);
  }
  return res;
}

async function walkChildren(target, { timeout = 30000 } = {}) {
  const t0 = Date.now();
  const children = new Map();
  const ext = {};
  let total = 0, files = 0, truncated = false, newest = 0;
  const cut = norm(target).replace(/\\+$/, '') + '\\';
  const filesToStat = []; // { fp, name, child }
  const CONC = 256;
  const queue = [target];
  // 阶段1：异步批量 readdir 遍历
  while (queue.length) {
    if (Date.now() - t0 > timeout) { truncated = true; break; }
    const batch = queue.splice(0, CONC);
    const lists = await Promise.all(batch.map(async cur => {
      try { return { cur, ds: await fsp.readdir(cur, { withFileTypes: true }) }; }
      catch { return { cur, ds: null }; }
    }));
    for (const { cur, ds } of lists) {
      if (!ds) continue;
      for (const d of ds) {
        if (d.isSymbolicLink()) continue;
        const fp = path.join(cur, d.name);
        const rel = fp.slice(cut.length).split('\\')[0];
        const key = path.join(target, rel);
        if (!children.has(key)) children.set(key, { path: key, name: rel, isDir: d.isDirectory(), bytes: 0, files: 0, newest: 0 });
        const c = children.get(key);
        if (d.isDirectory()) {
          if (SKIP_NAMES.has(d.name)) continue;
          queue.push(fp);
        } else if (d.isFile()) {
          filesToStat.push({ fp, name: d.name, child: c });
        }
      }
    }
  }
  // 阶段2：批量并发 stat（每批 2048）
  const BATCH = 2048;
  for (let i = 0; i < filesToStat.length; i += BATCH) {
    if (Date.now() - t0 > timeout) { truncated = true; break; }
    const batch = filesToStat.slice(i, i + BATCH);
    const stats = await Promise.all(batch.map(x => fsp.stat(x.fp).catch(() => null)));
    for (let j = 0; j < stats.length; j++) {
      const st = stats[j];
      if (!st) continue;
      const x = batch[j];
      x.child.bytes += st.size; x.child.files++;
      total += st.size; files++;
      if (st.mtimeMs > x.child.newest) x.child.newest = st.mtimeMs;
      if (st.mtimeMs > newest) newest = st.mtimeMs;
      const e = path.extname(x.name).toLowerCase() || '(无扩展名)';
      ext[e] = (ext[e] || 0) + st.size;
    }
  }
  const list = [...children.values()].sort((a, b) => b.bytes - a.bytes);
  return { children: list, total, files, truncated, newest, ext };
}

// ---------- 规则解析 ----------
function expandGlob(pattern) {
  const n = norm(pattern);
  const segs = n.split('\\');
  const idx = segs.findIndex(s => s.includes('*'));
  if (idx < 0) return [n];
  const parent = segs.slice(0, idx).join('\\') || '\\';
  const re = new RegExp('^' + segs[idx].replace(/[.+^${}()|[\]\\]/g, '\\$&').replace(/\*/g, '.*') + '$', 'i');
  const out = [];
  try {
    for (const d of fs.readdirSync(parent, { withFileTypes: true })) {
      if (!d.isDirectory() || d.isSymbolicLink()) continue;
      if (!re.test(d.name)) continue;
      out.push(path.join(parent, d.name) + (idx < segs.length - 1 ? '\\' + segs.slice(idx + 1).join('\\') : ''));
    }
  } catch {}
  return out;
}

function rulesFor(drive) {
  const out = [];
  for (const r of RULES) {
    if (r.drive !== drive) continue;
    if (r.glob) {
      const matches = expandGlob(tokenize(r.glob));
      matches.forEach((m, i) => out.push({ ...r, id: matches.length > 1 ? `${r.id}-${i + 1}` : r.id,
        name: matches.length > 1 ? `${r.name} · ${path.basename(m)}` : r.name, paths: [m] }));
      if (!matches.length) out.push({ ...r, paths: [tokenize(r.glob)], missing: true });
      continue;
    }
    const paths = [tokenize(r.path), ...(r.extraPaths || []).map(tokenize)];
    out.push({ ...r, paths });
  }
  return out;
}

// ---------- 智能解释（自动发现的大目录）----------
function heuristics(name, ext) {
  const n = String(name).toLowerCase();
  const top = Object.entries(ext || {}).sort((a, b) => b[1] - a[1]).slice(0, 3);
  const kinds = [];
  for (const [e] of top) {
    if (/\.(mp4|mkv|avi|mov|flv|wmv)$/.test(e)) kinds.push('视频');
    else if (/\.(jpg|jpeg|png|gif|webp|heic|bmp)$/.test(e)) kinds.push('图片');
    else if (/\.(zip|rar|7z|iso|msi|exe|tar|gz)$/.test(e)) kinds.push('压缩包/安装包');
    else if (/\.(pdf|docx?|xlsx?|pptx?)$/.test(e)) kinds.push('文档');
    else if (/\.(bin|img|vhdx|vmdk|qcow2)$/.test(e)) kinds.push('磁盘镜像');
    else if (/\.(js|ts|py|c|cpp|h|go|rs|json|xml|md)$/.test(e)) kinds.push('代码/文本');
  }
  const rules = [
    [/cache|cachedata|缓存|gpucache|code cache|shadercache/i, '缓存目录：软件自动生成，删掉会自动重建，不会丢你的数据', 'safe'],
    [/temp|tmp|临时/i, '临时文件：程序运行中间产物，基本可以放心删', 'safe'],
    [/log|logs|日志/i, '日志：排错记录，删了不影响功能，但以后出问题会少线索', 'safe'],
    [/backup|bak|备份/i, '备份：某次操作前的副本，确认原件还在再删', 'caution'],
    [/download|下载/i, '下载内容：你自己存下来的文件，删前逐个看一眼', 'caution'],
    [/update|updater|patch/i, '更新包：升级用的安装文件，装完就没用了', 'safe'],
    [/crash|dump|dmp/i, '崩溃转储：崩溃现场快照，除非在排查问题否则可删', 'safe'],
    [/model|weights|ckpt|safetensors|gguf/i, 'AI 模型权重：删了要重新下载几个 GB', 'caution'],
    [/node_modules/i, 'Node 依赖：删了项目要重新 npm install', 'caution'],
    [/(\.venv|venv|site-packages)/i, 'Python 虚拟环境：删了要重建环境装依赖', 'caution'],
    [/\.git$/i, 'Git 仓库历史：删了版本记录就没了', 'caution'],
  ];
  const hits = rules.filter(([re]) => re.test(n));
  let risk = 'caution';
  if (hits.length && hits.every(h => h[2] === 'safe')) risk = 'safe';
  return { kinds: [...new Set(kinds)], hits: hits.map(h => h[1]), risk };
}

// ---------- 暂存区 ----------
let index = [];
try { index = JSON.parse(fs.readFileSync(INDEX_FILE, 'utf8')).entries || []; } catch { index = []; }
function saveIndex() {
  fs.mkdirSync(DATA, { recursive: true });
  fs.writeFileSync(INDEX_FILE, JSON.stringify({ entries: index }, null, 2), 'utf8');
}
const stageRoot = drive => path.join(drive + ':\\', '_清理暂存区');
async function moveTo(from, to) {
  await fsp.mkdir(path.dirname(to), { recursive: true });
  try { await fsp.rename(from, to); }
  catch (e) {
    if (e.code !== 'EXDEV') throw e;
    await fsp.cp(from, to, { recursive: true, force: true });
    await fsp.rm(from, { recursive: true, force: true });
  }
}

async function stage(paths) {
  const targets = [...new Set(paths.map(norm))];
  const sorted = targets.sort((a, b) => a.length - b.length);
  const final = [];
  for (const t of sorted) {
    if (final.some(f => t.toLowerCase().startsWith(f.toLowerCase() + '\\'))) continue;
    final.push(t);
  }
  const results = [];
  for (const t of final) {
    const bad = isProtected(t);
    if (bad) { results.push({ path: t, ok: false, error: bad }); continue; }
    if (!fs.existsSync(t)) { results.push({ path: t, ok: false, error: '不存在' }); continue; }
    try {
      const st = await fsp.stat(t);
      const before = st.isDirectory() ? (await walk(t, { timeout: 20000 })).bytes : st.size;
      const letter = t.slice(0, 1).toUpperCase();
      const stamp = new Date().toISOString().replace(/[-:T]/g, '').slice(0, 14);
      const rel = t.replace(/^[A-Za-z]:\\/, '');
      const dest = path.join(stageRoot(letter), stamp + '__' + (index.length + 1), rel);
      await moveTo(t, dest);
      const rec = { id: 'S' + (index.length + 1) + '-' + Date.now().toString(36), orig: t, staged: dest, bytes: before, time: Date.now(), drive: letter };
      index.push(rec);
      results.push({ path: t, ok: true, id: rec.id, bytes: before });
    } catch (e) { results.push({ path: t, ok: false, error: e.message }); }
  }
  saveIndex();
  return { results, freed: results.filter(r => r.ok).reduce((a, b) => a + b.bytes, 0) };
}

async function restore(ids) {
  const idset = new Set(ids);
  const results = [];
  for (const rec of index.filter(r => idset.has(r.id))) {
    try {
      if (!fs.existsSync(rec.staged)) { results.push({ id: rec.id, ok: false, error: '暂存文件已不存在' }); continue; }
      await moveTo(rec.staged, rec.orig);
      results.push({ id: rec.id, ok: true });
      index = index.filter(x => x.id !== rec.id);
    } catch (e) { results.push({ id: rec.id, ok: false, error: e.message }); }
  }
  saveIndex();
  return { results };
}

async function purge(ids, all) {
  const idset = all ? null : new Set(ids);
  let freed = 0;
  const results = [];
  for (const rec of index.slice()) {
    if (idset && !idset.has(rec.id)) continue;
    try {
      if (fs.existsSync(rec.staged)) await fsp.rm(rec.staged, { recursive: true, force: true, maxRetries: 2 });
      freed += rec.bytes;
      index = index.filter(x => x.id !== rec.id);
      results.push({ id: rec.id, ok: true });
    } catch (e) { results.push({ id: rec.id, ok: false, error: e.message }); }
  }
  saveIndex();
  return { results, freed };
}

function listStaging() { return index.slice().sort((a, b) => b.time - a.time); }

// ---------- 磁盘 / 环境 ----------
function env() {
  const drives = [];
  for (const letter of ['C', 'D', 'E', 'F']) {
    try {
      if (!fs.existsSync(letter + ':\\')) continue;
      const s = fs.statfsSync(letter + ':\\');
      const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
      // 过滤 EFI/恢复分区、空读卡器等「有盘符但只有几 MB」的伪磁盘（曾导致默认选中 E:、一条规则都没有）
      if (total < 1024 ** 3) continue;
      drives.push({ letter, total, free });
    } catch {}
  }
  return { drives, home: HOME, stageDirs: { C: stageRoot('C'), D: stageRoot('D') } };
}

// ---------- 自动发现大目录 ----------
async function discover(drive, minGB = 0.4, onFound) {
  const roots = drive === 'C'
    ? [path.join(HOME, 'AppData', 'Local'), path.join(HOME, 'AppData', 'Roaming'), 'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData', HOME, 'C:\\']
    : ['D:\\'];
  const covered = new Set();
  for (const r of rulesFor(drive)) for (const pp of r.paths) covered.add(norm(pp).toLowerCase());
  for (const root of roots) {
    let dirents = [];
    try { dirents = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const d of dirents) {
      if (!d.isDirectory() || d.isSymbolicLink()) continue;
      const full = path.join(root, d.name);
      if (covered.has(full.toLowerCase())) continue;
      if (SKIP_NAMES.has(d.name)) continue;
      const w = await walk(full, { timeout: 12000, collectExt: true });
      if (w.bytes < minGB * 1024 ** 3) continue;
      const h = heuristics(d.name, w.ext);
      if (onFound) onFound({
        path: full, name: d.name, parent: root, bytes: w.bytes, files: w.files,
        newest: w.newest, kinds: h.kinds, hints: h.hits, risk: h.risk,
        ext: Object.entries(w.ext).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([e, x]) => ({ ext: e, bytes: x })),
      });
    }
  }
}

// ---------- 大文件扫描（Top N）----------
async function bigFiles(drive, minMB = 100, onFound) {
  const root = drive + ':\\';
  const stack = [root];
  const t0 = Date.now();
  const found = [];
  while (stack.length) {
    if (Date.now() - t0 > 90000) break; // 最多扫 90 秒
    const cur = stack.pop();
    let dh;
    try { dh = await fsp.opendir(cur); } catch { continue; }
    try {
      for await (const d of dh) {
        if (d.isSymbolicLink()) continue;
        const fp = path.join(cur, d.name);
        if (d.isDirectory()) {
          if (SKIP_NAMES.has(d.name)) continue;
          if (cur === root && ['Windows', 'Program Files', 'Program Files (x86)', 'ProgramData', '$Recycle.Bin', 'System Volume Information'].includes(d.name)) continue;
          stack.push(fp);
        } else if (d.isFile()) {
          try {
            const st = await fsp.stat(fp);
            if (st.size >= minMB * 1024 * 1024) {
              found.push({ path: fp, size: st.size, mtime: st.mtimeMs });
              if (onFound) onFound({ path: fp, size: st.size, mtime: st.mtimeMs });
            }
          } catch {}
        }
      }
    } catch {}
  }
  return found.sort((a, b) => b.size - a.size).slice(0, 100);
}

// ---------- 重复文件识别 ----------
// 三级策略：快速收集 ≥minMB 的文件（大小+扩展名分组）→ 采样哈希快筛 → 全量 SHA256 确认
// Windows 下优先走 PowerShell + 内嵌 C# 并行枚举：目录遍历时顺带拿到文件大小（不逐个 open 文件），
// C 盘 90 万文件实测 ~14s；直接 fs.stat 逐个查要 150s+（Electron 下 CreateFile 开销极高）。
const DUP_SKIP_DIRS = new Set([
  'Windows', 'Program Files', 'Program Files (x86)', 'ProgramData',
  '$Recycle.Bin', 'System Volume Information', 'Config.Msi',
  '_清理暂存区', 'node_modules', '$WinREAgent', 'Recovery',
]);

// 内嵌 C#（仅 ASCII 源码）：DirectoryInfo.GetFileSystemInfos() 一次枚举同时给出文件大小/时间；
// 逐层 frontier 并行（8 线程）；命中 ≥minBytes 的行即时写入 outPath，超时被杀也能拿到已扫到的部分。
const DUP_SCAN_CS = [
  'using System;',
  'using System.IO;',
  'using System.Collections.Generic;',
  'using System.Collections.Concurrent;',
  'using System.Diagnostics;',
  'using System.Text;',
  'using System.Threading;',
  'using System.Threading.Tasks;',
  'public static class DupScan {',
  '  static readonly HashSet<string> SKIP = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {',
  '    "Windows","Program Files","Program Files (x86)","ProgramData","$Recycle.Bin",',
  '    "System Volume Information","Config.Msi","node_modules","$WinREAgent","Recovery",',
  '    "_\\u6E05\\u7406\\u6682\\u5B58\\u533A"',
  '  };',
  '  public static string Run(string root, long minBytes, string outPath) {',
  '    var sw = Stopwatch.StartNew();',
  '    long seen = 0, matched = 0;',
  '    object wlock = new object();',
  '    StreamWriter writer = new StreamWriter(outPath, false, new UTF8Encoding(false));',
  '    writer.AutoFlush = true;',
  '    string rp = root.StartsWith(@"\\\\?\\") ? root : @"\\\\?\\" + root;',
  '    var frontier = new List<string> { rp };',
  '    int lastReport = 0;',
  '    while (frontier.Count > 0) {',
  '      var next = new ConcurrentBag<string>();',
  '      Parallel.ForEach(frontier, new ParallelOptions { MaxDegreeOfParallelism = 8 }, cur => {',
  '        FileSystemInfo[] items = null;',
  '        try { items = new DirectoryInfo(cur).GetFileSystemInfos(); } catch { }',
  '        if (items == null) return;',
  '        foreach (var fi in items) {',
  '          try {',
  '            if ((fi.Attributes & FileAttributes.ReparsePoint) != 0) continue;',
  '            if (fi is DirectoryInfo) {',
  '              if (SKIP.Contains(fi.Name)) continue;',
  '              next.Add(fi.FullName);',
  '            } else if (fi is FileInfo) {',
  '              Interlocked.Increment(ref seen);',
  '              var f = (FileInfo)fi;',
  '              if (f.Length >= minBytes) {',
  '                string p = f.FullName.StartsWith(@"\\\\?\\") ? f.FullName.Substring(4) : f.FullName;',
  '                long mt = (long)(f.LastWriteTimeUtc - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;',
  '                string line = f.Length.ToString() + "\\t" + mt.ToString() + "\\t" + p;',
  '                lock (wlock) { try { writer.WriteLine(line); } catch { } }',
  '                Interlocked.Increment(ref matched);',
  '              }',
  '            }',
  '          } catch { }',
  '        }',
  '      });',
  '      if (lastReport == 0 || sw.ElapsedMilliseconds - lastReport >= 400) {',
  '        lastReport = (int)sw.ElapsedMilliseconds;',
  '        Console.WriteLine("PROGRESS " + Interlocked.Read(ref seen) + " " + sw.ElapsedMilliseconds);',
  '      }',
  '      frontier = new List<string>(next);',
  '    }',
  '    try { writer.Close(); } catch { }',
  '    return "DONE seen=" + seen + " matched=" + matched + " ms=" + sw.ElapsedMilliseconds;',
  '  }',
  '}',
].join('\r\n');

function buildDupScanPs(root, minBytes, outPath) {
  const q = s => String(s).replace(/'/g, "''");
  return '\uFEFF' + "$ErrorActionPreference='Stop'\r\n$src = @'\r\n" + DUP_SCAN_CS + "\r\n'@\r\n"
    + 'Add-Type -TypeDefinition $src -Language CSharp\r\n'
    + "[DupScan]::Run('" + q(root) + "', " + minBytes + ", '" + q(outPath) + "')\r\n";
}

function parseDupOut(text) {
  const out = [];
  for (const line of String(text || '').split(/\r?\n/)) {
    if (!line) continue;
    const a = line.indexOf('\t'); if (a < 0) continue;
    const b = line.indexOf('\t', a + 1); if (b < 0) continue;
    const p = line.slice(b + 1);
    const size = Number(line.slice(0, a)) || 0;
    out.push({ path: p, size, mtime: Number(line.slice(a + 1, b)) || 0, ext: (path.extname(p) || '(无)').toLowerCase() });
  }
  return out;
}

// 快路径：返回 { files, truncated }；环境不支持或失败返回 null（调用方回退到纯 Node 遍历）
function collectWinDups(drive, minBytes, emit, timeout) {
  return new Promise(resolve => {
    const { spawn } = require('child_process');
    const root = String(drive).replace(/[\\/:]/g, '') + ':\\';
    const tag = process.pid + '-' + Date.now();
    const outPath = path.join(os.tmpdir(), 'cm-dup-' + tag + '.txt');
    const psPath = path.join(os.tmpdir(), 'cm-dup-' + tag + '.ps1');
    let finished = false, timedOut = false, buf = '', summary = null;
    try { fs.writeFileSync(psPath, buildDupScanPs(root, minBytes, outPath), 'utf8'); }
    catch { return resolve(null); }

    const cleanup = () => { try { fs.unlinkSync(psPath); } catch {} };
    const collectPartial = () => {
      try { if (fs.existsSync(outPath)) return parseDupOut(fs.readFileSync(outPath, 'utf8')); } catch {}
      return null;
    };
    let proc;
    try {
      proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psPath],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { cleanup(); return resolve(null); }

    const timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, Math.max(5000, timeout));
    const done = result => {
      if (finished) return; finished = true;
      clearTimeout(timer);
      cleanup();
      try { fs.unlinkSync(outPath); } catch {}
      resolve(result);
    };
    proc.on('error', () => done(null));
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (line.startsWith('PROGRESS ')) {
          const p = line.split(' ');
          try { emit({ phase: 'walk', seen: Number(p[1]) || 0 }); } catch {}
        } else if (line.startsWith('DONE ')) summary = line;
      }
    });
    proc.stderr.on('data', () => {});
    proc.on('close', code => {
      if (finished) return;
      const files = collectPartial();
      if (files && summary && code === 0) return done({ files, truncated: false });
      if (files && timedOut) return done({ files, truncated: true });
      done(null);
    });
  });
}

// 慢路径（回退）：纯 Node 异步批量 readdir + 批量 stat
async function collectNodeDups(root, minBytes, emit, t0, timeout) {
  const CONC = 128, BATCH = 2048;
  const queue = [root];
  const filePaths = [];
  let truncated = false, dirsDone = 0;
  while (queue.length) {
    if (Date.now() - t0 > timeout) { truncated = true; break; }
    const batch = queue.splice(0, CONC);
    const lists = await Promise.all(batch.map(async cur => {
      try { return { cur, ds: await fsp.readdir(cur, { withFileTypes: true }) }; }
      catch { return { cur, ds: null }; }
    }));
    dirsDone += batch.length;
    try { emit({ phase: 'walk', dirs: dirsDone, seen: filePaths.length }); } catch {}
    for (const { cur, ds } of lists) {
      if (!ds) continue;
      for (const d of ds) {
        if (d.isSymbolicLink()) continue;
        const fp = path.join(cur, d.name);
        if (d.isDirectory()) {
          if (DUP_SKIP_DIRS.has(d.name)) continue;
          // 只读识别，不能套用「整项删除」的受保护路径判断，否则 Downloads/Desktop 等会被跳过
          if (norm(fp).toLowerCase() === norm(ROOT).toLowerCase()) continue;
          queue.push(fp);
        } else if (d.isFile()) filePaths.push(fp);
      }
    }
  }
  const files = [];
  for (let i = 0; i < filePaths.length; i += BATCH) {
    if (Date.now() - t0 > timeout) { truncated = true; break; }
    const batch = filePaths.slice(i, i + BATCH);
    const stats = await Promise.all(batch.map(fp => fsp.stat(fp).catch(() => null)));
    for (let j = 0; j < stats.length; j++) {
      const st = stats[j];
      if (!st || st.size < minBytes) continue;
      const fp = batch[j];
      files.push({ path: fp, size: st.size, mtime: st.mtimeMs, ext: (path.extname(fp) || '(无)').toLowerCase() });
    }
    try { emit({ phase: 'collect', scanned: files.length, seen: i + batch.length, total: filePaths.length }); } catch {}
  }
  return { files, truncated };
}

async function hashFile(fp, full) {
  return new Promise(resolve => {
    try {
      const SIZE = 1024 * 1024; // 每片 1MB
      const st = fs.statSync(fp);
      const h = crypto.createHash('sha256');
      let done = 0;
      const parts = full
        ? Math.max(1, Math.ceil(st.size / SIZE))
        : Math.min(3, Math.max(1, Math.ceil(st.size / SIZE))); // 采样最多 3 片
      if (!full && st.size > SIZE * 3) {
        const step = Math.floor((st.size - SIZE) / Math.max(1, parts - 1));
        const positions = [];
        for (let i = 0; i < parts; i++) positions.push(Math.min(st.size - SIZE, i * step));
        let idx = 0;
        const next = () => {
          if (idx >= positions.length) { h.update(String(st.size)); return resolve(h.digest('hex')); }
          const pos = positions[idx++];
          const fd = fs.openSync(fp, 'r');
          const buf = Buffer.alloc(SIZE);
          try { fs.readSync(fd, buf, 0, SIZE, pos); } catch {}
          fs.closeSync(fd);
          h.update(buf);
          setImmediate(next);
        };
        next();
      } else {
        const stream = fs.createReadStream(fp, { highWaterMark: SIZE });
        stream.on('data', c => { h.update(c); done++; });
        stream.on('end', () => { h.update(String(st.size)); resolve(h.digest('hex')); });
        stream.on('error', () => resolve(''));
      }
    } catch { resolve(''); }
  });
}

async function mapLimit(list, limit, fn) {
  const out = new Array(list.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, list.length) }, async () => {
    while (i < list.length) { const k = i++; out[k] = await fn(list[k], k); }
  });
  await Promise.all(workers);
  return out;
}

async function findDuplicates(drive, { minMB = 20, onProgress, timeout = 150000 } = {}, onFound) {
  const t0 = Date.now();
  const root = String(drive).replace(/[\\/:]/g, '') + ':\\';
  const minBytes = minMB * 1024 * 1024;
  let lastEmit = 0;
  const emit = d => {
    if (!onProgress) return;
    const now = Date.now(); if (now - lastEmit < 200) return; lastEmit = now;
    try { onProgress(d); } catch {}
  };

  // 阶段 1：收集 ≥minBytes 的文件（Windows 快路径 → 失败回退纯 Node）
  let collected = null;
  if (process.platform === 'win32') {
    collected = await collectWinDups(drive, minBytes, emit, timeout);
  }
  if (!collected) collected = await collectNodeDups(root, minBytes, emit, t0, timeout);
  const { files: allFiles, truncated } = collected;
  emit({ phase: 'collect', scanned: allFiles.length, seen: allFiles.length, total: allFiles.length });

  // 阶段 2：按 大小+扩展名 分组，只对 ≥2 的组做哈希
  const byKey = new Map();
  for (const f of allFiles) {
    const key = f.size + '|' + f.ext;
    let arr = byKey.get(key);
    if (!arr) { arr = []; byKey.set(key, arr); }
    arr.push(f);
  }
  // 同一大小同扩展名文件过多时只取最近修改的 60 个（避免 installer 等撞大小导致哈希爆炸）
  const candidates = [...byKey.values()]
    .filter(g => g.length >= 2)
    .map(g => {
      if (g.length <= 60) return g;
      return g.sort((a, b) => b.mtime - a.mtime).slice(0, 60);
    });

  const groups = [];
  const HCONC = 4;
  let hashed = 0;
  for (const g of candidates) {
    if (Date.now() - t0 > timeout * 2) { truncated = true; break; }
    const quickHashes = await mapLimit(g, HCONC, f => hashFile(f.path, false));
    const withHash = g.map((f, k) => ({ ...f, quick: quickHashes[k] })).filter(f => f.quick);
    hashed += g.length;
    emit({ phase: 'hash', hashed, groups: groups.length });
    // 采样哈希相同的再全量确认
    const byQuick = new Map();
    for (const f of withHash) {
      if (!byQuick.has(f.quick)) byQuick.set(f.quick, []);
      byQuick.get(f.quick).push(f);
    }
    for (const [q, arr] of byQuick) {
      if (arr.length < 2) continue;
      const fullHashes = await mapLimit(arr, HCONC, f => hashFile(f.path, true));
      const withFull = arr.map((f, k) => ({ ...f, full: fullHashes[k] })).filter(f => f.full);
      const byFull = new Map();
      for (const f of withFull) {
        if (!byFull.has(f.full)) byFull.set(f.full, []);
        byFull.get(f.full).push(f);
      }
      for (const [fh, files] of byFull) {
        if (files.length < 2) continue;
        // 保留一份原件：优先路径最短、其次修改时间最早
        files.sort((a, b) => a.path.length - b.path.length || a.mtime - b.mtime);
        const keep = files[0];
        const dups = files.slice(1);
        const wasted = dups.reduce((s, f) => s + f.size, 0);
        const item = {
          id: 'D' + groups.length + '-' + fh.slice(0, 8),
          hash: fh, keep: keep.path, ext: keep.ext,
          copies: files.map(f => ({ path: f.path, size: f.size, mtime: f.mtime, isKeep: f.path === keep.path })),
          copyCount: files.length, eachSize: keep.size, wasted,
        };
        groups.push(item);
        if (onFound) onFound(item);
      }
    }
    emit({ phase: 'hash', hashed, groups: groups.length });
  }
  groups.sort((a, b) => b.wasted - a.wasted);
  return { groups, scanned: allFiles.length, elapsed: Math.round((Date.now() - t0) / 100) / 10, truncated };
}

module.exports = {
  RULES, HOME, ROOT, norm, tokenize, rulesFor, walk, walkChildren, heuristics,
  isProtected, env, stage, restore, purge, listStaging, discover, bigFiles,
  findDuplicates, hashFile, clearScanCache,
  stageRoot, getIndex: () => index, dataDir: DATA,
};
