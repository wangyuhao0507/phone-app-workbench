'use strict';
// R0-6 虚拟屏按键行为（用解码画布判据，而不是窗口列表）
//
// 背景：在虚拟屏上 dumpsys window displays 的窗口列表对 HOME/APP_SWITCH/BACK
// 完全不变，用列表判断会得出「按键无效」的错误结论。规格 :303 已说明
// 「虚拟屏上没有桌面，发 KEYCODE_HOME 只会得到黑屏」，所以要判断的是
// **画面有没有变化 / 有没有变黑**，只能用真实解码帧来比。
//
// 运行：Remove-Item Env:ELECTRON_RUN_AS_NODE; & 'node_modules\.bin\electron.cmd' 'test\r0-6-keys.js'

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const OUT = path.resolve(__dirname, '..', '..', '.tmp-check', 'r0-6');
const PKG = process.env.PKG || 'com.zhihu.android';
const W = Number(process.env.W || 720);
const H = Number(process.env.H || 1560);
const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');
const DEV = process.env.DEV || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';

const log = (...a) => console.log('[r0-6]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function ok(name, pass, detail) {
  results.push({ name, pass });
  log((pass ? 'ok   ' : 'FAIL ') + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : ''));
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial: DEV });
  await adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 });
  await adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 8000 });
  await sleep(1500);

  const win = new BrowserWindow({
    width: 480, height: 900, show: false, backgroundColor: '#0b0f14',
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'renderer', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    },
  });
  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'decode.html'));
  if (!(await win.webContents.executeJavaScript('!!window.__wbStats'))) { log('FAIL 画布没就绪'); return 4; }

  const sess = new Session({
    id: 'r06k', adb, pkg: PKG, label: '知乎', width: W, height: H, dpi: 320,
    maxFps: 30, videoBitRate: 3000000, keepActive: true, serverJar: JAR,
    vdSizeMode: 'follow', orientation: 'portrait', logLevel: 'info',
  });
  sess.on('server-log', () => {});
  let frames = 0;
  sess.on('packet', (p) => {
    frames++;
    if (!win.isDestroyed()) {
      const type = p.config ? 2 : 1;
      const buf = Buffer.allocUnsafe(p.data.length + 1);
      buf[0] = type;
      Buffer.from(p.data).copy(buf, 1);
      win.webContents.send('wb:frame', buf);
    }
  });

  await sess.start();
  win.webContents.send('wb:session', { width: sess.width, height: sess.height, codec: sess.codec });
  const vd = sess.displayId;
  log('虚拟屏 id=' + vd + ' ' + sess.width + 'x' + sess.height);

  const pixels = async () => win.webContents.executeJavaScript('window.__wbPixels ? window.__wbPixels() : null');
  const grab = async (name) => {
    const url = await win.webContents.executeJavaScript('window.__wbGrab ? window.__wbGrab() : null');
    if (!url) return null;
    const f = path.join(OUT, name);
    fs.writeFileSync(f, Buffer.from(url.replace(/^data:image\/png;base64,/, ''), 'base64'));
    return f;
  };
  // 画面指纹：对 canvas 做 32x32 降采样灰度，便于比较「是否变黑 / 是否变化」
  const fingerprint = async () => win.webContents.executeJavaScript(`(() => {
    const c = document.querySelector('canvas');
    if (!c || !c.width) return null;
    const t = document.createElement('canvas');
    t.width = 32; t.height = 32;
    const g = t.getContext('2d');
    g.drawImage(c, 0, 0, 32, 32);
    const d = g.getImageData(0, 0, 32, 32).data;
    let sum = 0; const arr = [];
    for (let i = 0; i < d.length; i += 4) { const v = (d[i] + d[i+1] + d[i+2]) / 3; arr.push(Math.round(v)); sum += v; }
    return { avg: Math.round(sum / (d.length / 4)), arr };
  })()`);
  const diff = (a, b) => {
    if (!a || !b) return -1;
    let s = 0;
    for (let i = 0; i < a.arr.length; i++) s += Math.abs(a.arr[i] - b.arr[i]);
    return Math.round(s / a.arr.length);
  };

  // 基线
  await sleep(5000);
  const base = await fingerprint();
  await grab('06-base.png');
  ok('会话出帧（说明画布有效）', frames > 0 && base && base.avg > 0, { frames, avg: base && base.avg });

  // 1. BACK
  const f1 = frames;
  sess.keycode(0, 4, 0); sess.keycode(1, 4, 0);
  await sleep(3000);
  const afterBack = await fingerprint();
  await grab('06-after-back.png');
  ok('BACK(4) 在虚拟屏上生效（画面变化）', diff(base, afterBack) > 3, {
    diff: diff(base, afterBack), framesAdded: frames - f1, avg: afterBack && afterBack.avg,
  });

  // 回到 App
  sess.restartApp();
  await sleep(4000);
  const beforeHome = await fingerprint();
  await grab('06-before-home.png');

  // 2. HOME：规格预期黑屏
  const f2 = frames;
  sess.keycode(0, 3, 0); sess.keycode(1, 3, 0);
  await sleep(4000);
  const afterHome = await fingerprint();
  await grab('06-after-home.png');
  const homeBlack = afterHome && afterHome.avg <= 6;
  ok('HOME(3) 后画面变黑（与规格 :303 的预期一致）', homeBlack, {
    avg: afterHome && afterHome.avg, diff: diff(beforeHome, afterHome), framesAdded: frames - f2,
  });

  // 3. 最近任务：从黑屏发 APP_SWITCH，看能否救回
  sess.restartApp();
  await sleep(4000);
  const beforeSwitch = await fingerprint();
  const f3 = frames;
  sess.keycode(0, 187, 0); sess.keycode(1, 187, 0);
  await sleep(4000);
  const afterSwitch = await fingerprint();
  await grab('06-after-switch.png');
  ok('APP_SWITCH(187) 在虚拟屏上有可见效果（画面/前台变化）',
    diff(beforeSwitch, afterSwitch) > 3, {
      diff: diff(beforeSwitch, afterSwitch), framesAdded: frames - f3,
      avg: afterSwitch && afterSwitch.avg,
    });

  // 4. 关窗后虚拟屏销毁
  await sess.stop();
  await sleep(4000);
  const out = String(await adb.exec(['shell', 'cmd display get-displays'], { timeout: 10000 }));
  const ids = [...out.matchAll(/Display id (\d+)/g)].map((m) => parseInt(m[1], 10)).filter((n) => n !== 0);
  ok('关窗后虚拟屏已销毁', !ids.includes(vd), { closed: vd, remaining: ids });

  const pass = results.filter((r) => r.pass).length;
  log(`pass=${pass} fail=${results.length - pass}`);
  return results.length - pass === 0 ? 0 : 2;
}

app.whenReady().then(async () => {
  let code = 1;
  try { code = await main(); } catch (e) { console.error('ERROR', (e && e.stack) || e); }
  app.exit(code);
});
