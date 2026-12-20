// 一次性工具：用 Electron 的 shell.writeShortcutLink 创建桌面快捷方式
const { app, shell } = require('electron');
const path = require('path');

app.whenReady().then(() => {
  const exe = 'D:\\CleanMaster\\dist-v11\\win-unpacked\\清理助手.exe';
  const lnk = 'D:\\桌面\\清理助手 Pro.lnk';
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
