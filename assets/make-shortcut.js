// 一次性工具：用 Electron 的 shell.writeShortcutLink 创建桌面快捷方式
// 用法：electron assets/make-shortcut.js -- --exe "<exe路径>" --lnk "<快捷方式路径>"
// 也可用环境变量 CM_EXE / CM_LNK 传入
const { app, shell } = require('electron');
const path = require('path');

const sep = process.argv.indexOf('--');
const args = sep >= 0 ? process.argv.slice(sep + 1) : process.argv.slice(1);
function getArg(name) {
  const i = args.indexOf('--' + name);
  return i >= 0 ? args[i + 1] : null;
}

const exe = getArg('exe') || process.env.CM_EXE;
const lnk = getArg('lnk') || process.env.CM_LNK;

app.whenReady().then(() => {
  if (!exe || !lnk) {
    console.error('缺少参数。用法：electron assets/make-shortcut.js -- --exe "<exe路径>" --lnk "<快捷方式路径>"');
    app.quit();
    return;
  }
  const ok = shell.writeShortcutLink(lnk, {
    target: exe,
    cwd: path.dirname(exe),
    icon: exe,
    iconIndex: 0,
    description: '清理助手 Pro — 看懂每一个文件，安全释放 C/D 盘空间',
    appUserModelId: 'com.cleanmaster.app'
  });
  console.log('writeShortcutLink =>', ok);
  if (ok) {
    const s = shell.readShortcutLink(lnk);
    console.log(JSON.stringify(s, null, 2));
  }
  app.quit();
});
