// 安全桥接：渲染进程只能调用白名单方法
const { contextBridge, ipcRenderer } = require('electron');

let seq = 0;
const pending = new Map();

ipcRenderer.on('engine:result', (e, { id, ok, data }) => {
  const p = pending.get(id);
  if (!p) return;
  pending.delete(id);
  ok ? p.resolve(data) : p.reject(new Error(data && data.error ? data.error : '调用失败'));
});

function call(method, params, timeoutMs = 120000) {
  return new Promise((resolve, reject) => {
    const id = 'c' + (++seq);
    pending.set(id, { resolve, reject });
    ipcRenderer.send('engine:call', { id, method, params });
    setTimeout(() => {
      if (pending.has(id)) { pending.delete(id); reject(new Error('调用超时')); }
    }, timeoutMs);
  });
}

contextBridge.exposeInMainWorld('Engine', {
  env: () => call('env'),
  rules: (drive) => call('rules', { drive }),
  scanItem: (p) => call('scanItem', p),
  detail: (path) => call('detail', { path }),
  discover: (drive, min) => call('discover', { drive, min }, 240000),
  bigFiles: (drive, min) => call('bigFiles', { drive, min }, 240000),
  onScanProgress: (cb) => { ipcRenderer.removeAllListeners('scan:progress'); ipcRenderer.on('scan:progress', (e, d) => cb(d)); },
  duplicates: (drive, min) => call('duplicates', { drive, min }, 420000),
  onDupProgress: (cb) => { ipcRenderer.removeAllListeners('dup:progress'); ipcRenderer.on('dup:progress', (e, d) => cb(d)); },
  clearCache: () => call('clearCache'),
  stage: (paths) => call('stage', { paths }),
  staging: () => call('staging'),
  restore: (ids) => call('restore', { ids }),
  purge: (ids, all) => call('purge', { ids, all }),
  recycle: (drive) => call('recycle', { drive }),
  reveal: (path) => call('reveal', { path }),
  pickFolder: () => ipcRenderer.invoke('dialog:folder'),
  aiConfig: () => call('aiConfig'),
  aiSaveConfig: (cfg) => call('aiSaveConfig', cfg),
  aiChat: (payload) => call('aiChat', payload),
  aiAnswer: (payload) => call('aiAnswer', payload),
  syncItems: (payload) => call('syncItems', payload),
});
