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
}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (win) { if (win.isMinimized()) win.restore(); win.focus(); }
  });
  app.whenReady().then(() => {
    createWindow();
    app.on('activate', () => { if (BrowserWindow.getAllWindows().length === 0) createWindow(); });
  });
  app.on('window-all-closed', () => { if (process.platform !== 'darwin') app.quit(); });
}

// ---------- IPC：把引擎能力暴露给渲染进程 ----------
function reply(event, id, ok, data) {
  event.reply('engine:result', { id, ok, data });
}
// ---------- AI：可选接入 OpenAI 兼容大模型（DeepSeek / Kimi / 通义 等） ----------
const AI_FILE = path.join(engine.dataDir, 'ai-config.json');
function aiLoad() {
  let c = {};
  try { c = JSON.parse(fs.readFileSync(AI_FILE, 'utf8')); } catch {}
  const envKey = process.env.DEEPSEEK_API_KEY || process.env.OPENAI_API_KEY || '';
  return {
    baseUrl: c.baseUrl || process.env.AI_BASE_URL || 'https://api.deepseek.com/v1',
    model: c.model || process.env.AI_MODEL || 'deepseek-chat',
    apiKey: c.apiKey || envKey || '',
    enabled: c.enabled !== false,
  };
}
function aiPublic() {
  const c = aiLoad();
  return { baseUrl: c.baseUrl, model: c.model, enabled: c.enabled, hasKey: !!c.apiKey, keyTail: c.apiKey ? c.apiKey.slice(-4) : '' };
}
function aiSave(p) {
  let raw = {};
  try { raw = JSON.parse(fs.readFileSync(AI_FILE, 'utf8')); } catch {}
  const cur = aiLoad();
  const next = {
    baseUrl: String(p.baseUrl || cur.baseUrl || '').trim(),
    model: String(p.model || cur.model || '').trim(),
    enabled: p.enabled !== false,
  };
  const key = p.clearKey ? '' : ((p.apiKey && String(p.apiKey).trim()) || raw.apiKey || '');
  if (key) next.apiKey = key;
  fs.mkdirSync(engine.dataDir, { recursive: true });
  fs.writeFileSync(AI_FILE, JSON.stringify(next, null, 2));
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

const handlers = {
  'aiConfig': async () => aiPublic(),
  'aiSaveConfig': async (p) => aiSave(p || {}),
  'aiChat': async (p) => aiChat(p || {}),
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
    await engine.discover(p.drive, p.min || 0.4, item => out.push(item));
    return { items: out };
  },
  'bigFiles': async (p) => {
    const found = await engine.bigFiles(p.drive, p.min || 100);
    return { items: found };
  },
  'duplicates': async (p) => {
    const groups = [];
    const r = await engine.findDuplicates(p.drive, { minMB: p.min || 20 }, g => groups.push(g));
    return { groups: r.groups.length ? r.groups : groups, scanned: r.scanned, elapsed: r.elapsed };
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
