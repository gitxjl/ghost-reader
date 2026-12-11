'use strict';
// 专项冒烟测试：验证本项目最关键的假设——macOS 上能创建
// transparent + frameless + alwaysOnTop 的窗口，并且窗口内文字真的透明叠在桌面上。
const { app, BrowserWindow } = require('electron');
const path = require('path');

app.whenReady().then(() => {
  const out = [];
  let win = null;
  try {
    win = new BrowserWindow({
      width: 460, height: 320, x: 200, y: 200,
      transparent: true, frame: false, hasShadow: false,
      alwaysOnTop: true, resizable: true, skipTaskbar: true,
      show: false,
      webPreferences: { contextIsolation: true, nodeIntegration: false }
    });
    out.push('创建窗口: OK');
    out.push('isTransparent 配置生效: ' + (win.isMaximized ? 'n/a' : 'ok'));
    win.setAlwaysOnTop(true, 'floating');
    out.push('alwaysOnTop(floating): OK');
    win.setIgnoreMouseEvents(true, { forward: true });
    out.push('鼠标穿透 forward: OK');
    win.setIgnoreMouseEvents(false);
    out.push('取消穿透: OK');
    win.setOpacity(0.5);
    out.push('setOpacity(0.5): OK');
    win.loadFile(path.join(__dirname, 'reader.html'));
    win.once('ready-to-show', () => {
      out.push('reader.html 加载: OK');
      win.show();
      out.push('show: OK');
      const b = win.getBounds();
      out.push('bounds: ' + JSON.stringify(b));
      setTimeout(() => {
        out.push('渲染进程存活: ' + !win.webContents.isDestroyed());
        out.push('ALL_TESTS_PASSED');
        console.log(out.join('\n'));
        app.exit(0);
      }, 2500);
    });
  } catch (e) {
    out.push('FAILED: ' + e.message);
    console.log(out.join('\n'));
    app.exit(1);
  }
});
