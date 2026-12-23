// 清理助手 Pro · Electron 主进程
// 双击 = 一个独立桌面窗口，没有浏览器地址栏/标签页
// 提高文件 I/O 线程池，加快目录扫描（须在首次 fs 调用前设置）
process.env.UV_THREADPOOL_SIZE = '64';
const { app, BrowserWindow, ipcMain, shell, dialog } = require('electron');
const path = require('path');
const fs = require('fs');
const engine = require('./engine');

let win = null;

function createWindow() {
  win = new BrowserWindow({
    width: 1240,
    height: 820,
    minWidth: 940,
    minHeight: 620,
    title: '清理助手 Pro',
    icon: path.join(__dirname, 'assets', 'icon.ico'),
    backgroundColor: '#f4f6fa',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.js'),
      contextIsolation: true,
      nodeIntegration: false,
    },
  });
  win.setMenuBarVisibility(false);
  win.loadFile(path.join(__dirname, 'renderer', 'index.html'));
  win.once('ready-to-show', () => { win.show(); win.focus(); });
  win.on('closed', () => { win = null; });
  // 外链用系统浏览器打开
  win.webContents.setWindowOpenHandler(({ url }) => { shell.openExternal(url); return { action: 'deny' }; });
  // 渲染进程报错打到主进程日志，便于排查
  win.webContents.on('console-message', (e, level, message) => { if (level >= 2) console.log('[renderer]', message); });
  // 临时截图钩子（仅开发验证用，环境变量 CM_SHOT 触发，打包前移除）
  if (process.env.CM_SHOT) {
    win.webContents.once('did-finish-load', () => {
      setTimeout(async () => {
        try {
          if (process.env.CM_SHOT_SCRIPT) {
            const r = await win.webContents.executeJavaScript(process.env.CM_SHOT_SCRIPT);
            console.log('SHOT_SCRIPT_RESULT', JSON.stringify(r));
          }
          await new Promise(r => setTimeout(r, Number(process.env.CM_SHOT_WAIT || 800)));
          const img = await win.webContents.capturePage();
          fs.writeFileSync(process.env.CM_SHOT, img.toPNG());
          console.log('SHOT', process.env.CM_SHOT);
        } catch (e) { console.log('SHOT_ERR', e.message); }
        app.quit();
      }, Number(process.env.CM_SHOT_DELAY || 12000));
    });
  }
}

const gotLock = process.env.CM_SHOT ? true : app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(async () => {
    createWindow();
    try { await applyAiServer(); } catch (e) { console.log('[ai-server]', e && e.message); }
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
  app.on('before-quit', () => { try { aiServer.stop(); } catch {} });
}

// ---------- IPC：把引擎能力暴露给渲染进程 ----------
function reply(event, id, ok, data) {
  event.reply('engine:result', { id, ok, data });
}
// 扫描进度/边扫边出的结果，实时推给界面（自动发现、大文件扫描）
function sendScan(payload) {
  try { if (win && !win.isDestroyed()) win.webContents.send('scan:progress', payload); } catch {}
}
// ---------- AI：本地规则引擎 + 可选大模型 + 本地开放接口 ----------
const crypto = require('crypto');
const localAI = require('./renderer/ai.js'); // 同一套规则引擎，主进程也能用（UMD）
const aiServer = require('./ai-server');
const AI_FILE = path.join(engine.dataDir, 'ai-config.json');
const AI_MODES = ['local', 'hybrid', 'remote'];
let scanState = { drive: '', time: 0, items: [] };

function aiReadFile() {
  try { return JSON.parse(fs.readFileSync(AI_FILE, 'utf8')) || {}; } catch { return {}; }
}
function aiWriteFile(obj) {
  fs.mkdirSync(engine.dataDir, { recursive: true });
  fs.writeFileSync(AI_FILE, JSON.stringify(obj, null, 2));
}
function genLocalKey() { return 'cm-' + crypto.randomBytes(20).toString('hex'); }
function aiLoad() {
  const c = aiReadFile();
  const envKey = process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || '';
  const port = Number(c.serverPort);
  return {
    baseUrl: c.baseUrl || process.env.AI_BASE_URL || 'https://api.deepseek.com/v1',
    model: c.model || process.env.AI_MODEL || 'deepseek-chat',
    apiKey: c.apiKey || envKey || '',
    mode: AI_MODES.includes(c.mode) ? c.mode : (c.enabled === false ? 'local' : 'hybrid'),
    serverEnabled: c.serverEnabled !== false,
    serverPort: Number.isInteger(port) && port >= 1024 && port <= 65535 ? port : 17890,
    localKey: String(c.localKey || ''),
  };
}
function aiPublic() {
  const c = aiLoad();
  const st = aiServer.status();
  return {
    baseUrl: c.baseUrl, model: c.model, hasKey: !!c.apiKey, keyTail: c.apiKey ? c.apiKey.slice(-4) : '',
    mode: c.mode,
    server: {
      enabled: c.serverEnabled,
      port: c.serverPort,
      running: !!st.running,
      actualPort: st.running ? st.port : 0,
      url: st.running ? st.url : `http://127.0.0.1:${c.serverPort}`,
      error: st.error || '',
      key: c.localKey,
      keyTail: c.localKey ? c.localKey.slice(-4) : '',
    },
  };
}
async function aiSave(p) {
  const raw = aiReadFile();
  const cur = aiLoad();
  const next = {
    baseUrl: p.baseUrl != null ? String(p.baseUrl).trim() : cur.baseUrl,
    model: p.model != null ? String(p.model).trim() : cur.model,
    mode: p.mode && AI_MODES.includes(p.mode) ? p.mode : cur.mode,
    serverEnabled: p.serverEnabled != null ? !!p.serverEnabled : cur.serverEnabled,
    serverPort: cur.serverPort,
  };
  if (p.serverPort != null && p.serverPort !== '') {
    const pt = Number(p.serverPort);
    if (!(Number.isInteger(pt) && pt >= 1024 && pt <= 65535)) throw new Error('端口需为 1024–65535 之间的整数');
    next.serverPort = pt;
  }
  if (p.clearKey) { /* 不写入 apiKey */ }
  else if (p.apiKey && String(p.apiKey).trim()) next.apiKey = String(p.apiKey).trim();
  else if (raw.apiKey) next.apiKey = raw.apiKey;
  next.localKey = (p.regenerateKey || !cur.localKey) ? genLocalKey() : cur.localKey;
  aiWriteFile(next);
  await applyAiServer();
  return aiPublic();
}
async function aiChat(p) {
  const c = aiLoad();
  if (!c.apiKey) throw new Error('还没有配置大模型 API Key，请点底部「模型设置」填写');
  const base = String(c.baseUrl || '').replace(/\/+$/, '');
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 60000);
  try {
    const res = await fetch(base + '/chat/completions', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', Authorization: 'Bearer ' + c.apiKey },
      body: JSON.stringify({
        model: c.model, temperature: 0.2, stream: false,
        messages: [
          { role: 'system', content: p.system || '你是一个 Windows 磁盘清理助手，用中文简洁准确地回答。' },
          { role: 'user', content: p.question || '' },
        ],
      }),
      signal: ctrl.signal,
    });
    const txt = await res.text();
    let j = null; try { j = JSON.parse(txt); } catch {}
    if (!res.ok) throw new Error((j && j.error && (j.error.message || j.error)) || `接口返回 HTTP ${res.status}：${txt.slice(0, 160)}`);
    const msg = j && j.choices && j.choices[0] && j.choices[0].message;
    const content = (msg && (msg.content || msg.reasoning_content)) || '';
    if (!content) throw new Error('模型返回为空');
    return { ok: true, text: String(content).trim(), model: c.model };
  } catch (e) {
    if (e && e.name === 'AbortError') throw new Error('模型响应超时（60 秒），请检查网络或接口地址');
    throw e;
  } finally { clearTimeout(timer); }
}

/* ---------- 扫描结果快照（渲染进程同步过来，供本地接口与协同问答使用） ---------- */
function findScanItem(p) {
  const items = scanState.items || [];
  if (!p) return null;
  if (p.id) return items.find(i => i && i.id === p.id) || null;
  const np = s => String(s || '').replace(/\//g, '\\').replace(/\\+$/, '').toLowerCase();
  if (p.path) { const k = np(p.path); return items.find(i => i && (i.paths || []).some(x => np(x) === k)) || null; }
  if (p.name) {
    const k = String(p.name).toLowerCase();
    return items.find(i => i && String(i.name || '').toLowerCase() === k)
      || items.find(i => i && String(i.name || '').toLowerCase().includes(k)) || null;
  }
  return null;
}
function matchItemByText(text, items) {
  const t = String(text || '').toLowerCase();
  let best = null, bestLen = 0;
  for (const it of (items || [])) {
    if (!it || it.missing) continue;
    const name = String(it.name || '').toLowerCase();
    if (name.length >= 2 && t.includes(name) && name.length > bestLen) { best = it; bestLen = name.length; }
    for (const pp of (it.paths || [])) {
      const base = path.basename(String(pp || '')).toLowerCase();
      if (base.length >= 3 && t.includes(base) && base.length > bestLen) { best = it; bestLen = base.length; }
    }
  }
  return best;
}
function listScanItems() {
  const items = (scanState.items || []).filter(i => i && !i.missing);
  const label = { safe: '放心删', caution: '看清楚再删', keep: '别直接删' };
  return {
    drive: scanState.drive, scannedAt: scanState.time, count: items.length,
    totalBytes: items.reduce((a, i) => a + (i.bytes || 0), 0),
    items: items.map(i => ({
      id: i.id, name: i.name, cat: i.cat, risk: i.risk, riskLabel: label[i.risk] || '',
      bytes: i.bytes || 0, files: i.files || 0, paths: i.paths || [], cmd: i.cmd || null,
    })),
  };
}

/* ---------- 统一问答入口：本地规则先出「本地判定」，再按模式决定是否交给大模型 ----------
 * mode: local = 只用本地规则；hybrid = 本地判定 + 模型在结论框架内解读；remote = 纯大模型
 * 没有配置模型 Key 时，任何模式都自动落到 local。模型失败时也会回退 local 并带上 fallback 原因。
 */
async function aiAnswer(p) {
  const q = String((p && p.question) || '').trim();
  if (!q) throw new Error('question 不能为空');
  const c = aiLoad();
  const drive = p.drive || scanState.drive || '';
  const items = scanState.items || [];
  const item = p.item || null;
  const local = item ? localAI.answer(q, item, p.detail || null) : localAI.answerGlobal(q, items, drive);
  const wantMode = AI_MODES.includes(p.mode) ? p.mode : c.mode;
  const effMode = (wantMode === 'local' || !c.apiKey) ? 'local' : wantMode;
  if (effMode === 'local') return { engine: 'local', answer: local, local };
  const sys = effMode === 'hybrid'
    ? (item ? localAI.context(item, p.detail || null, local) : localAI.contextGlobal(items, local, drive))
    : (item ? localAI.context(item, p.detail || null) : localAI.contextGlobal(items, null, drive));
  try {
    const r = await aiChat({ question: q, system: sys });
    return { engine: effMode, answer: r.text, local, model: r.model || c.model };
  } catch (e) {
    return { engine: 'local', answer: local, local, fallback: (e && e.message) || String(e) };
  }
}

// 本地开放接口的问答回调：/v1/ask 与 /v1/chat/completions 共用同一条流水线
async function apiAsk(body) {
  const b = body || {};
  const q = String(b.question || '').trim();
  if (!q) throw new Error('question 不能为空');
  let item = null;
  if (b.item) item = b.item.name ? b.item : findScanItem(b.item);
  if (!item) item = findScanItem(b);
  if (!item && b.autoMatch !== false) item = matchItemByText(q, scanState.items || []);
  const r = await aiAnswer({ question: q, item, mode: b.mode, drive: b.drive });
  const meta = item ? { id: item.id, name: item.name, risk: item.risk, bytes: item.bytes || 0, path: (item.paths || [])[0] || '' } : null;
  return { engine: r.engine, answer: r.answer, local: r.local, model: r.model || null, fallback: r.fallback || null, item: meta };
}

async function applyAiServer() {
  let c = aiLoad();
  if (!c.localKey) {
    const raw = aiReadFile(); raw.localKey = genLocalKey(); aiWriteFile(raw);
    c = aiLoad();
  }
  if (!c.serverEnabled) { await aiServer.stop(); return; }
  try {
    await aiServer.start({
      port: c.serverPort, key: c.localKey, version: app.getVersion(),
      api: {
        health: () => ({ mode: c.mode, model: c.model, hasModelKey: !!c.apiKey, drive: scanState.drive, items: (scanState.items || []).filter(i => i && !i.missing).length }),
        items: listScanItems,
        ask: apiAsk,
      },
    });
  } catch (e) {
    console.log('[ai-server] 启动失败:', e.message);
  }
}

const handlers = {
  'aiConfig': async () => aiPublic(),
  'aiSaveConfig': async (p) => aiSave(p || {}),
  'aiChat': async (p) => aiChat(p || {}),
  'aiAnswer': async (p) => aiAnswer(p || {}),
  'syncItems': async (p) => {
    scanState = { drive: String((p && p.drive) || ''), time: Date.now(), items: Array.isArray(p && p.items) ? p.items : [] };
    return { ok: true, count: scanState.items.length };
  },
  'env': async () => engine.env(),
  'rules': async (p) => {
    const list = engine.rulesFor(p.drive);
    return list.map(r => ({
      id: r.id, drive: r.drive, cat: r.cat, name: r.name, paths: r.paths,
      risk: r.risk, action: r.action || null, cmd: r.cmd || null, cmdNote: r.cmdNote || null,
      noScan: !!r.noScan, defaultOn: !!r.defaultOn, granular: !!r.granular,
      text: { what: r.what, why: r.why, del: r.del, after: r.after, restore: r.restore },
    }));
  },
  'clearCache': async () => { engine.clearScanCache(); return { ok: true }; },
  'scanItem': async (p) => {
    let bytes = 0, files = 0, truncated = false, exists = false, cached = false, cacheTs = 0;
    if (p.noScan) exists = true;
    else {
      for (const pp of p.paths) {
        try { await fspAccess(pp); } catch { continue; }
        exists = true;
        const w = await engine.walk(pp, { timeout: 45000, noCache: !!p.force });
        bytes += w.bytes; files += w.files; truncated = truncated || w.truncated;
        if (w.cached) { cached = true; cacheTs = Math.max(cacheTs, w.cacheTs || 0); }
      }
    }
    return { bytes, files, exists, missing: !exists, truncated, cached, cacheTs };
  },
  'detail': async (p) => {
    const target = engine.norm(p.path || '');
    if (!fs.existsSync(target)) return { error: '路径不存在' };
    const d = await engine.walkChildren(target, { timeout: 45000 });
    return {
      path: target, total: d.total, files: d.files, truncated: d.truncated, newest: d.newest,
      ext: Object.entries(d.ext).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([e, s]) => ({ ext: e, bytes: s })),
      children: d.children.slice(0, 80),
    };
  },
  'discover': async (p) => {
    const out = [];
    await engine.discover(p.drive, p.min || 0.4,
      item => { out.push(item); sendScan({ kind: 'discover', item }); },
      d => sendScan(d));
    return { items: out };
  },
  'bigFiles': async (p) => {
    const items = await engine.bigFiles(p.drive, p.min || 100,
      item => sendScan({ kind: 'big', item }),
      d => sendScan(d));
    return { items };
  },
  'duplicates': async (p) => {
    const groups = [];
    const onProgress = d => { try { if (win && !win.isDestroyed()) win.webContents.send('dup:progress', d); } catch {} };
    const r = await engine.findDuplicates(p.drive, { minMB: p.min || 20, onProgress }, g => groups.push(g));
    return { groups: r.groups.length ? r.groups : groups, scanned: r.scanned, elapsed: r.elapsed, truncated: !!r.truncated };
  },
  'stage': async (p) => engine.stage(p.paths),
  'staging': async () => ({ entries: engine.listStaging() }),
  'restore': async (p) => engine.restore(p.ids),
  'purge': async (p) => engine.purge(p.ids, p.all),
  'recycle': async (p) => {
    const { spawn } = require('child_process');
    const letter = String(p.drive || 'C').toUpperCase();
    const out = await new Promise(r => {
      const cp = spawn('powershell', ['-NoProfile', '-Command',
        `try { Clear-RecycleBin -DriveLetter ${letter} -Force -ErrorAction Stop; 'ok' } catch { $_.Exception.Message }`], { windowsHide: true });
      let s = '';
      cp.stdout.on('data', d => s += d); cp.stderr.on('data', d => s += d);
      cp.on('close', () => r(s.trim())); cp.on('error', e => r('ERROR ' + e.message));
    });
    return { ok: out === 'ok', message: out };
  },
  'reveal': async (p) => {
    const t = engine.norm(p.path || '');
    const st = fs.existsSync(t) ? fs.statSync(t) : null;
    shell.showItemInFolder(st && st.isDirectory() ? t : (st ? t : t));
    return { ok: true };
  },
};

async function fspAccess(p) { await fs.promises.access(p); }

ipcMain.on('engine:call', async (event, payload) => {
  const { id, method, params } = payload || {};
  try {
    const fn = handlers[method];
    if (!fn) return reply(event, id, false, { error: '未知方法: ' + method });
    const data = await fn(params || {});
    reply(event, id, true, data);
  } catch (e) {
    reply(event, id, false, { error: e && e.message ? e.message : String(e), stack: e && e.stack });
  }
});

// 选择文件夹
ipcMain.handle('dialog:folder', async () => {
  if (!win) return null;
  const r = await dialog.showOpenDialog(win, { properties: ['openDirectory'] });
  return r.canceled ? null : r.filePaths[0];
});
