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
const handlers = {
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
