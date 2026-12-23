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
// 快路径：一次 C# 并行枚举（8 线程，遍历时顺带取大小，不逐个 stat），按「根的直接子目录」聚合；
// 每个根扫完就把结果落盘并流式回传。根列表里互相嵌套的根（AppData\Local 在 HOME 里、Users 在 C:\ 里）
// 会被跳过，避免同一棵目录树被扫 3~4 遍。
const DISC_REP_EXT = ['.mp4', '.jpg', '.zip', '.pdf', '.img', '.js']; // C# 侧按 6 大类累计后的代表扩展名

function discoverRoots(drive) {
  return drive === 'C'
    ? [path.join(HOME, 'AppData', 'Local'), path.join(HOME, 'AppData', 'Roaming'),
       'C:\\Program Files', 'C:\\Program Files (x86)', 'C:\\ProgramData', HOME, 'C:\\']
    : [String(drive).replace(/[\\/:]/g, '') + ':\\'];
}
function discoverSpecs(roots) {
  const list = roots.map(r => norm(r).replace(/\\+$/, ''));
  return list.map((root, i) => {
    const skip = new Set();
    list.forEach((other, k) => {
      if (k === i) return;
      if (other.toLowerCase().startsWith(root.toLowerCase() + '\\')) {
        skip.add(other.slice(root.length + 1).split('\\')[0]);
      }
    });
    return { root, skip };
  });
}
function discoverItem(root, name, bytes, files, newest, cat) {
  const ext = {};
  DISC_REP_EXT.forEach((e, i) => { if ((cat[i] || 0) > 0) ext[e] = cat[i]; });
  const h = heuristics(name, ext);
  return {
    path: path.join(root, name), name, parent: root, bytes, files, newest,
    kinds: h.kinds, hints: h.hits, risk: h.risk,
    ext: Object.entries(ext).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([e, x]) => ({ ext: e, bytes: x })),
  };
}
async function discoverWin(specs, minBytes, covered, onFound, onProgress) {
  const tag = process.pid + '-' + Date.now();
  const outPath = path.join(os.tmpdir(), 'cm-disc-' + tag + '.out');
  const rootsPath = path.join(os.tmpdir(), 'cm-disc-' + tag + '.roots');
  const psPath = path.join(os.tmpdir(), 'cm-disc-' + tag + '.ps1');
  try {
    fs.writeFileSync(rootsPath, specs.map(s => s.root + (s.skip.size ? '\t' + [...s.skip].join('|') : '')).join('\r\n'), 'utf8');
    fs.writeFileSync(psPath, psBoot(CM_SCAN_CS,
      '[CmScan]::RunDirs(\'' + psq(rootsPath) + '\', ' + minBytes + ', \'' + psq(outPath) + '\', 0)'), 'utf8');
  } catch { return false; }
  const tail = makeTail(outPath);
  const flush = () => {
    for (const line of tail()) {
      const p = line.split('\t');
      if (p.length < 7 || p[0] !== 'DIR') continue;
      const full = path.join(p[5], p[6]);
      if (covered.has(full.toLowerCase())) continue;
      const item = discoverItem(p[5], p[6], Number(p[1]) || 0, Number(p[2]) || 0,
        Number(p[3]) || 0, String(p[4] || '').split(',').map(Number));
      if (onFound) { try { onFound(item); } catch {} }
    }
  };
  let last = 0;
  const r = await runPs(psPath, 150000, seen => {
    if (onProgress) { try { onProgress({ kind: 'discover', seen }); } catch {} }
    const now = Date.now(); if (now - last > 600) { last = now; flush(); }
  });
  flush();
  try { fs.unlinkSync(psPath); fs.unlinkSync(rootsPath); fs.unlinkSync(outPath); } catch {}
  return !!(r && (r.ok || r.timedOut));
}
// 慢路径（回退）：批量并发 readdir + 内部仍走 walk
async function discoverNode(specs, minBytes, covered, onFound, onProgress) {
  for (const { root, skip } of specs) {
    let dirents = [];
    try { dirents = fs.readdirSync(root, { withFileTypes: true }); } catch { continue; }
    for (const d of dirents) {
      if (!d.isDirectory() || d.isSymbolicLink()) continue;
      if (SKIP_NAMES.has(d.name) || skip.has(d.name)) continue;
      const full = path.join(root, d.name);
      if (covered.has(full.toLowerCase())) continue;
      const w = await walk(full, { timeout: 12000, collectExt: true });
      if (w.bytes < minBytes) continue;
      const h = heuristics(d.name, w.ext);
      if (onFound) onFound({
        path: full, name: d.name, parent: root, bytes: w.bytes, files: w.files,
        newest: w.newest, kinds: h.kinds, hints: h.hits, risk: h.risk,
        ext: Object.entries(w.ext).sort((a, b) => b[1] - a[1]).slice(0, 5).map(([e, x]) => ({ ext: e, bytes: x })),
      });
    }
    if (onProgress) { try { onProgress({ kind: 'discover' }); } catch {} }
  }
}
async function discover(drive, minGB = 0.4, onFound, onProgress) {
  const minBytes = Math.round(minGB * 1024 ** 3);
  const covered = new Set();
  for (const r of rulesFor(drive)) for (const pp of r.paths) covered.add(norm(pp).replace(/\\+$/, '').toLowerCase());
  const specs = discoverSpecs(discoverRoots(drive));
  if (process.platform === 'win32') {
    if (await discoverWin(specs, minBytes, covered, onFound, onProgress)) return;
  }
  await discoverNode(specs, minBytes, covered, onFound, onProgress);
}

// ---------- 单文件智能解释（大文件扫描用）----------
// 返回 { kind, risk, hint }：kind 是类型名，risk 决定风险标，hint 是「删了会怎样」的直白说明
function fileHeuristics(fp, size) {
  const n = norm(fp);
  const base = path.basename(n).toLowerCase();
  const ext = path.extname(base);
  const pick = (kind, risk, hint) => ({ kind, risk, hint });
  if (/^(pagefile|hiberfil|swapfile)\.sys$/.test(base)) {
    return pick('系统文件', 'keep', 'Windows 正在使用的分页/休眠文件，不能直接删；要减小请到「系统属性 → 高级 → 虚拟内存 / 休眠设置」调整');
  }
  if (/^c:\\windows\\/i.test(n)) {
    return pick('系统文件', 'keep', '位于 C:\\Windows 内，属于系统组件，不要手动删；请用系统自带工具处理');
  }
  if (/^c:\\program files( \(x86\))?\\/i.test(n)) {
    return pick('已安装程序', 'caution', '这是已安装程序的主体文件，删了对应软件就打不开；要卸载请用「设置 → 应用」');
  }
  if (/\.(exe|msi)$/.test(ext)) {
    return pick('安装包', 'safe', '安装包：对应软件装好之后就没用了；确认不是还要用的离线安装源即可删');
  }
  if (/\.(zip|rar|7z|tar|gz)$/.test(ext)) {
    return pick('压缩包', 'caution', '压缩包：一般解压过就没用了，但里面可能有只此一份的文件，删前先确认');
  }
  if (/\.(iso|img|vhd|vhdx|vmdk|qcow2)$/.test(ext)) {
    return pick('系统镜像/虚拟机磁盘', 'caution', '系统安装镜像或虚拟机硬盘：删了要重新下载或重建，确认没有虚拟机在用它');
  }
  if (/\.(mp4|mkv|avi|mov|flv|wmv)$/.test(ext)) {
    return pick('视频', 'caution', '视频文件：多半是下载的影片或录屏，删前确认已有备份或已看过');
  }
  if (/\.(jpg|jpeg|png|gif|webp|heic|bmp|psd)$/.test(ext)) {
    return pick('图片', 'caution', '图片文件：确认原图在别处还有备份再删');
  }
  if (/\.(dmp|log|tmp|old|bak)$/.test(ext)) {
    return pick('日志/转储', 'safe', '日志或崩溃转储：排错用的记录，删了不影响功能');
  }
  if (/backup|备份/i.test(n)) {
    return pick('备份文件', 'caution', '备份文件：确认原件还在再删');
  }
  if (/\.(pak|bin|asar|jar|dll|dat|so)$/.test(ext)) {
    return pick('程序资源', 'caution', '程序运行需要的资源/依赖，单独删可能让软件报错；建议从软件内部清理或整体卸载');
  }
  return pick('普通文件', 'caution', '删前先确认这个文件你不再需要，或已有别处备份');
}

// ---------- 大文件扫描（Top N）----------
// 快路径：复用 C# 并行枚举（遍历时顺带取大小），命中即写盘并流式回传，不再逐文件串行 stat。
async function bigFilesWin(root, minBytes, push, onProgress) {
  const tag = process.pid + '-' + Date.now();
  const outPath = path.join(os.tmpdir(), 'cm-big-' + tag + '.out');
  const psPath = path.join(os.tmpdir(), 'cm-big-' + tag + '.ps1');
  try {
    fs.writeFileSync(psPath, psBoot(CM_SCAN_CS,
      '[CmScan]::RunBig(\'' + psq(root) + '\', ' + minBytes + ', \'' + psq(outPath) + '\', 0)'), 'utf8');
  } catch { return false; }
  const tail = makeTail(outPath);
  const flush = () => {
    for (const line of tail()) {
      const a = line.indexOf('\t'); const b = line.indexOf('\t', a + 1);
      if (a < 0 || b < 0) continue;
      push(line.slice(b + 1), Number(line.slice(0, a)) || 0, Number(line.slice(a + 1, b)) || 0);
    }
  };
  let last = 0;
  const r = await runPs(psPath, 150000, seen => {
    if (onProgress) { try { onProgress({ kind: 'big', seen }); } catch {} }
    const now = Date.now(); if (now - last > 500) { last = now; flush(); }
  });
  flush();
  try { fs.unlinkSync(psPath); fs.unlinkSync(outPath); } catch {}
  if (!r) return false;
  return r.ok || r.timedOut; // 超时也保留「已扫到的部分」，不再回退重扫一遍
}
// 慢路径（回退）：批量并发 readdir + 批量 stat（原来是逐文件串行 await，属于主因）
async function bigFilesNode(root, minBytes, push, onProgress) {
  const t0 = Date.now();
  const CONC = 128, BATCH = 2048;
  const rootSkip = ['windows', 'program files', 'program files (x86)', 'programdata', '$recycle.bin', 'system volume information'];
  const queue = [root];
  const filePaths = [];
  while (queue.length) {
    if (Date.now() - t0 > 150000) break;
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
          if (cur === root && rootSkip.includes(d.name.toLowerCase())) continue;
          queue.push(fp);
        } else if (d.isFile()) filePaths.push(fp);
      }
    }
    if (onProgress) { try { onProgress({ kind: 'big', seen: filePaths.length }); } catch {} }
  }
  for (let i = 0; i < filePaths.length; i += BATCH) {
    const batch = filePaths.slice(i, i + BATCH);
    const stats = await Promise.all(batch.map(fp => fsp.stat(fp).catch(() => null)));
    for (let j = 0; j < stats.length; j++) {
      const st = stats[j];
      if (st && st.size >= minBytes) push(batch[j], st.size, st.mtimeMs);
    }
  }
}
async function bigFiles(drive, minMB = 100, onFound, onProgress) {
  const root = String(drive).replace(/[\\/:]/g, '') + ':\\';
  const minBytes = Math.round(minMB * 1024 * 1024);
  const found = [];
  const push = (p, size, mtime) => {
    const h = fileHeuristics(p, size);
    const it = { path: p, size, mtime, kind: h.kind, risk: h.risk, hint: h.hint };
    found.push(it);
    if (onFound) { try { onFound(it); } catch {} }
  };
  let done = false;
  if (process.platform === 'win32') done = await bigFilesWin(root, minBytes, push, onProgress);
  if (!done) await bigFilesNode(root, minBytes, push, onProgress);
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

// 内嵌 C#（仅 ASCII 源码）：一个类两个入口，被「大文件扫描 / 自动发现 / 重复文件」共用
//   RunBig  —— 遍历时筛出 ≥minBytes 的文件（大文件扫描 / 重复文件收集）
//   RunDirs —— 按「根的直接子目录」聚合体积（自动发现），每个根扫完即落盘，前端可流式看到结果
// 关键点：DirectoryInfo.GetFileSystemInfos() 一次枚举同时给出大小/时间，不做逐文件 stat；
// 逐层 frontier 并行（8 线程）；结果即时写文件（AutoFlush），超时被杀也能拿到已扫到的部分。
// flags=1 时额外跳过 node_modules（重复文件扫描不需要它，大文件扫描要）。
const CM_SCAN_CS = [
  'using System;',
  'using System.IO;',
  'using System.Collections.Generic;',
  'using System.Collections.Concurrent;',
  'using System.Diagnostics;',
  'using System.Text;',
  'using System.Threading;',
  'using System.Threading.Tasks;',
  'public static class CmScan {',
  '  static readonly HashSet<string> SYS = new HashSet<string>(StringComparer.OrdinalIgnoreCase) {',
  '    "Windows","Program Files","Program Files (x86)","ProgramData","$Recycle.Bin",',
  '    "System Volume Information","Config.Msi","$WinREAgent","Recovery",',
  '    "_\\u6E05\\u7406\\u6682\\u5B58\\u533A"',
  '  };',
  '  static bool SkipDir(string n, int flags) {',
  '    if (SYS.Contains(n)) return true;',
  '    if (flags >= 1 && n.Equals("node_modules", StringComparison.OrdinalIgnoreCase)) return true;',
  '    return false;',
  '  }',
  '  static long Ms(DateTime t) {',
  '    return (long)(t.ToUniversalTime() - new DateTime(1970, 1, 1, 0, 0, 0, DateTimeKind.Utc)).TotalMilliseconds;',
  '  }',
  '  static int Cat(string e) {',
  '    switch (e.ToLowerInvariant()) {',
  '      case ".mp4": case ".mkv": case ".avi": case ".mov": case ".flv": case ".wmv": return 0;',
  '      case ".jpg": case ".jpeg": case ".png": case ".gif": case ".webp": case ".heic": case ".bmp": return 1;',
  '      case ".zip": case ".rar": case ".7z": case ".iso": case ".msi": case ".exe": case ".tar": case ".gz": return 2;',
  '      case ".pdf": case ".doc": case ".docx": case ".xls": case ".xlsx": case ".ppt": case ".pptx": return 3;',
  '      case ".bin": case ".img": case ".vhdx": case ".vmdk": case ".qcow2": return 4;',
  '      case ".js": case ".ts": case ".py": case ".c": case ".cpp": case ".h": case ".go": case ".rs": case ".json": case ".xml": case ".md": return 5;',
  '    }',
  '    return -1;',
  '  }',
  '  public static string RunBig(string root, long minBytes, string outPath, int flags) {',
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
  '              if (SkipDir(fi.Name, flags)) continue;',
  '              next.Add(fi.FullName);',
  '            } else if (fi is FileInfo) {',
  '              Interlocked.Increment(ref seen);',
  '              var f = (FileInfo)fi;',
  '              if (f.Length >= minBytes) {',
  '                string p = f.FullName.StartsWith(@"\\\\?\\") ? f.FullName.Substring(4) : f.FullName;',
  '                string line = f.Length.ToString() + "\\t" + Ms(f.LastWriteTimeUtc).ToString() + "\\t" + p;',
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
  '  public static string RunDirs(string rootsFile, long minBytes, string outPath, int flags) {',
  '    var sw = Stopwatch.StartNew();',
  '    long seen = 0;',
  '    int lastReport = 0;',
  '    object wlock = new object();',
  '    var agg = new ConcurrentDictionary<string, long[]>(StringComparer.OrdinalIgnoreCase);',
  '    StreamWriter writer = new StreamWriter(outPath, false, new UTF8Encoding(false));',
  '    writer.AutoFlush = true;',
  '    string[] lines = new string[0];',
  '    try { lines = File.ReadAllLines(rootsFile, Encoding.UTF8); } catch { }',
  '    foreach (var line in lines) {',
  '      if (line.Length == 0) continue;',
  '      var parts = line.Split(\'\\t\');',
  '      string root = parts[0];',
  '      var extra = new HashSet<string>(StringComparer.OrdinalIgnoreCase);',
  '      if (parts.Length > 1) {',
  '        foreach (var s in parts[1].Split(\'|\')) if (s.Length > 0) extra.Add(s);',
  '      }',
  '      agg.Clear();',
  '      var frontier = new List<KeyValuePair<string, string>>();',
  '      try {',
  '        foreach (var di in new DirectoryInfo(root).GetDirectories()) {',
  '          try {',
  '            if ((di.Attributes & FileAttributes.ReparsePoint) != 0) continue;',
  '            if (SkipDir(di.Name, flags) || extra.Contains(di.Name)) continue;',
  '            frontier.Add(new KeyValuePair<string, string>(di.FullName, di.Name));',
  '          } catch { }',
  '        }',
  '      } catch { }',
  '      while (frontier.Count > 0) {',
  '        var next = new ConcurrentBag<KeyValuePair<string, string>>();',
  '        Parallel.ForEach(frontier, new ParallelOptions { MaxDegreeOfParallelism = 8 }, kv => {',
  '          FileSystemInfo[] items = null;',
  '          try { items = new DirectoryInfo(kv.Key).GetFileSystemInfos(); } catch { }',
  '          if (items == null) return;',
  '          foreach (var fi in items) {',
  '            try {',
  '              if ((fi.Attributes & FileAttributes.ReparsePoint) != 0) continue;',
  '              var di = fi as DirectoryInfo;',
  '              if (di != null) {',
  '                if (SkipDir(di.Name, flags)) continue;',
  '                next.Add(new KeyValuePair<string, string>(di.FullName, kv.Value));',
  '              } else {',
  '                var f = fi as FileInfo;',
  '                if (f == null) continue;',
  '                var a = agg.GetOrAdd(kv.Value, k => new long[9]);',
  '                Interlocked.Increment(ref seen);',
  '                Interlocked.Add(ref a[0], f.Length);',
  '                Interlocked.Increment(ref a[1]);',
  '                long mt = Ms(f.LastWriteTimeUtc);',
  '                long prev;',
  '                while ((prev = Interlocked.Read(ref a[2])) < mt && Interlocked.CompareExchange(ref a[2], mt, prev) != prev) { }',
  '                int cat = Cat(f.Extension);',
  '                if (cat >= 0) Interlocked.Add(ref a[3 + cat], f.Length);',
  '              }',
  '            } catch { }',
  '          }',
  '        });',
  '        if (lastReport == 0 || sw.ElapsedMilliseconds - lastReport >= 400) {',
  '          lastReport = (int)sw.ElapsedMilliseconds;',
  '          Console.WriteLine("PROGRESS " + Interlocked.Read(ref seen) + " " + sw.ElapsedMilliseconds);',
  '        }',
  '        frontier = new List<KeyValuePair<string, string>>(next);',
  '      }',
  '      foreach (var kv in agg) {',
  '        var a = kv.Value;',
  '        if (a[0] < minBytes) continue;',
  '        lock (wlock) {',
  '          try {',
  '            writer.WriteLine("DIR\\t" + a[0] + "\\t" + a[1] + "\\t" + a[2] + "\\t"',
  '              + a[3] + "," + a[4] + "," + a[5] + "," + a[6] + "," + a[7] + "," + a[8]',
  '              + "\\t" + root + "\\t" + kv.Key);',
  '          } catch { }',
  '        }',
  '      }',
  '      agg.Clear();',
  '    }',
  '    try { writer.Close(); } catch { }',
  '    return "DONE seen=" + seen + " ms=" + sw.ElapsedMilliseconds;',
  '  }',
  '}',
].join('\r\n');

const psq = s => String(s).replace(/'/g, "''");
function psBoot(cs, invoke) {
  return '\uFEFF' + "$ErrorActionPreference='Stop'\r\n$src = @'\r\n" + cs + "\r\n'@\r\n"
    + 'Add-Type -TypeDefinition $src -Language CSharp\r\n' + invoke + '\r\n';
}
// 跑一段 PowerShell：PROGRESS 行进 onProgress，结束时给 { ok, timedOut, summary }
function runPs(psPath, timeout, onProgress) {
  return new Promise(resolve => {
    let finished = false, timedOut = false, buf = '', summary = null, timer = null, proc;
    const done = r => { if (finished) return; finished = true; if (timer) clearTimeout(timer); resolve(r); };
    try {
      proc = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', psPath],
        { windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    } catch { return resolve(null); }
    timer = setTimeout(() => { timedOut = true; try { proc.kill(); } catch {} }, Math.max(5000, timeout));
    proc.on('error', () => done(null));
    proc.stdout.setEncoding('utf8');
    proc.stdout.on('data', chunk => {
      buf += chunk;
      let i;
      while ((i = buf.indexOf('\n')) >= 0) {
        const line = buf.slice(0, i).trim(); buf = buf.slice(i + 1);
        if (line.startsWith('PROGRESS ')) {
          const p = line.split(' ');
          if (onProgress) { try { onProgress(Number(p[1]) || 0); } catch {} }
        } else if (line.startsWith('DONE ')) summary = line;
      }
    });
    proc.stderr.on('data', () => {});
    proc.on('close', code => done({ ok: code === 0, timedOut, summary }));
  });
}
// 增量读结果文件：每次只返回新写入的完整行（末行可能是半个，留到下次）
function makeTail(outPath) {
  const st = { count: 0 };
  return () => {
    let txt;
    try { txt = fs.readFileSync(outPath, 'utf8'); } catch { return []; }
    if (!txt) return [];
    const lines = txt.split('\n').map(s => (s.endsWith('\r') ? s.slice(0, -1) : s));
    if (lines.length) lines.pop();
    const fresh = lines.slice(st.count);
    st.count += fresh.length;
    return fresh;
  };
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
async function collectWinDups(drive, minBytes, emit, timeout) {
  const root = String(drive).replace(/[\\/:]/g, '') + ':\\';
  const tag = process.pid + '-' + Date.now();
  const outPath = path.join(os.tmpdir(), 'cm-dup-' + tag + '.out');
  const psPath = path.join(os.tmpdir(), 'cm-dup-' + tag + '.ps1');
  try {
    fs.writeFileSync(psPath, psBoot(CM_SCAN_CS,
      '[CmScan]::RunBig(\'' + psq(root) + '\', ' + minBytes + ', \'' + psq(outPath) + '\', 1)'), 'utf8');
  } catch { return null; }
  const tail = makeTail(outPath);
  const r = await runPs(psPath, timeout, seen => { try { emit({ phase: 'walk', seen }); } catch {} });
  const files = parseDupOut(tail().join('\n'));
  try { fs.unlinkSync(psPath); fs.unlinkSync(outPath); } catch {}
  if (!r) return null;
  if (r.ok) return { files, truncated: false };
  if (r.timedOut) return { files, truncated: true };
  return null;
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
