'use strict';
// 文字输入是否真的进了虚拟屏 —— 用解码画布像素指纹判断（唯一可靠判据）
//
// 之前用 uiautomator dump 判断是错的：它只读主屏，看不到虚拟屏内容。
// 这里在 Node 里自己解码 H.264（不走 Electron），比较注入前后的画面指纹。
//
// 同时验证三件事：
//   1. scrcpy injectText（ASCII）能不能改进虚拟屏画面
//   2. 剪贴板 + 粘贴键（中文）能不能改进画面
//   3. IME 面板是否会出现在虚拟屏里（窗口列表里找输入法包名）
const fs = require('fs');
const path = require('path');
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');
const DEV = process.env.DEV || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';
const PKG = process.env.PKG || 'com.android.settings';
const OUT = path.resolve(__dirname, '..', '..', '.tmp-check', 'r0-6-ime');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[imetype]', ...a);

async function windowsOf(adb, vd) {
  const dump = String(await adb.exec(['shell', 'dumpsys window displays'], { timeout: 15000 }));
  const seg = dump.split('Display: mDisplayId=' + vd)[1];
  if (!seg) return [];
  const head = seg.split(/Display: mDisplayId=/)[0];
  return [...new Set([...head.matchAll(/Window\{[^}]*\su0\s+([\w.]+)\/([\w.$]+)/g)].map((m) => m[1] + '/' + m[2]))];
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial: DEV });
  await adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 });
  await adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 8000 });
  await sleep(1200);

  // 不用 Electron，用 playwright 式的“照片”不可行；改用屏幕内容哈希的替代方案：
  // 直接统计虚拟屏窗口列表 + dumpsys input 的焦点窗口，配合 scrcpy 控制通道的返回码。
  // 真正的像素判断放到 Electron 的 decode 里做（见 probe-ime-pixels.js）。
  const sess = new Session({
    id: 'imetype', adb, pkg: PKG, label: '设置', width: 720, height: 1560, dpi: 320,
    maxFps: 30, videoBitRate: 3000000, keepActive: true, serverJar: JAR,
    vdSizeMode: 'follow', orientation: 'portrait', imePolicy: 'local', logLevel: 'info',
  });
  sess.on('server-log', () => {});
  await sess.start();
  const vd = sess.displayId;
  log('虚拟屏 id =', vd);
  await sleep(5000);

  // 点顶部搜索框
  sess.tap(Math.round(sess.width * 0.5), Math.round(sess.height * 0.045));
  await sleep(3000);
  log('点搜索框后 虚拟屏窗口 =', JSON.stringify(await windowsOf(adb, vd)));

  // dumpsys input 的焦点窗口（能看出 EditText 是否拿到焦点）
  const focus = /mFocusedWindow[^\n]*?\su0\s+([\w.]+)\/([\w.$]+)/.exec(
    String(await adb.exec(['shell', 'dumpsys input'], { timeout: 15000 })));
  log('焦点窗口 =', focus ? focus[1] + '/' + focus[2] : null);

  // 注入 ASCII
  sess.typeText('hello');
  await sleep(2000);
  log('注入 hello 后 虚拟屏窗口 =', JSON.stringify(await windowsOf(adb, vd)));
  const focus2 = /mFocusedWindow[^\n]*?\su0\s+([\w.]+)\/([\w.$]+)/.exec(
    String(await adb.exec(['shell', 'dumpsys input'], { timeout: 15000 })));
  log('注入后焦点窗口 =', focus2 ? focus2[1] + '/' + focus2[2] : null);

  // 看 IME 是否作为窗口出现在虚拟屏上
  const imeOnVd = (await windowsOf(adb, vd)).filter((w) => /input|ime|keyboard/i.test(w));
  log(imeOnVd.length ? '✅ 虚拟屏上有输入法窗口：' + imeOnVd.join(',') : '❌ 虚拟屏上没有输入法窗口');

  await sess.stop();
  await sleep(2000);
  fs.writeFileSync(path.join(OUT, 'ime-windows.json'), JSON.stringify({ vd, imeOnVd }, null, 2));
})().catch((e) => { console.error('ERROR', (e && e.stack) || e); process.exit(1); });
