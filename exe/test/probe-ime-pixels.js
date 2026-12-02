'use strict';
// 文字输入到底进没进虚拟屏 —— 用解码画布像素指纹判断（唯一可靠判据）
//
// 为什么必须这么做：
//   - uiautomator dump 只读主屏，看不到虚拟屏内容（实测抓到的是主屏相册）；
//   - dumpsys activity 的 topResumedActivity 也只报主屏；
//   - dumpsys window displays 按 mDisplayId 切段能看窗口列表，但打字不改变窗口列表。
// 所以只能在客户端把 H.264 解出来，比注入前后的画面指纹。
//
// 一次跑完，不反复开关窗口（用户明确不满过「反复打开关闭」）：
//   0) 基线（设置 App 首页）
//   1) 点顶部搜索框 → 看 IME 是否作为窗口出现在虚拟屏
//   2) sess.typeText('hello')   → 画面变没变
//   3) sess.pasteText('中文测试') → 画面变没变
//   4) 再点一次输入框后提起键盘（KEYCODE_MENU 无用，改点输入框本身）→ 再试一次粘贴
//
// 运行：Remove-Item Env:ELECTRON_RUN_AS_NODE; & 'node_modules\.bin\electron.cmd' 'test\probe-ime-pixels.js'

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const OUT = path.resolve(__dirname, '..', '..', '.tmp-check', 'ime-pixels');
const PKG = process.env.PKG || 'com.android.settings';
const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');
const DEV = process.env.DEV || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';

const log = (...a) => console.log('[imepix]', ...a);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function ok(name, pass, detail) {
  results.push({ name, pass });
  log((pass ? 'ok   ' : 'FAIL ') + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : ''));
}

async function windowsOf(adb, vd) {
  const dump = String(await adb.exec(['shell', 'dumpsys window displays'], { timeout: 15000 }));
  const idx = dump.indexOf('Display: mDisplayId=' + vd);
  if (idx < 0) return [];
  const seg = dump.slice(idx + 1).split(/Display: mDisplayId=/)[0];
  return [...new Set([...seg.matchAll(/Window\{[^}]*\su0\s+([\w.]+)\/([\w.$]+)/g)].map((m) => m[1] + '/' + m[2]))];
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
    id: 'imepix', adb, pkg: PKG, label: '设置', width: 720, height: 1560, dpi: 320,
    maxFps: 30, videoBitRate: 3000000, keepActive: true, serverJar: JAR,
    vdSizeMode: 'follow', orientation: 'portrait', imePolicy: 'local', logLevel: 'info',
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

  const grab = async (name) => {
    const url = await win.webContents.executeJavaScript('window.__wbGrab ? window.__wbGrab() : null');
    if (!url) return null;
    const f = path.join(OUT, name);
    fs.writeFileSync(f, Buffer.from(url.replace(/^data:image\/png;base64,/, ''), 'base64'));
    return f;
  };
  const fingerprint = async () => win.webContents.executeJavaScript(`(() => {
    const c = document.querySelector('canvas');
    if (!c || !c.width) return null;
    const t = document.createElement('canvas');
    t.width = 48; t.height = 48;
    const g = t.getContext('2d');
    g.drawImage(c, 0, 0, 48, 48);
    const d = g.getImageData(0, 0, 48, 48).data;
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
  await grab('00-base.png');
  ok('会话出帧（画布有效）', frames > 0 && base && base.avg > 0, { frames, avg: base && base.avg });

  // 点顶部搜索框
  // 坐标依据实际画面：1264x2800 的截图里「搜索设置项」输入框在 y≈271~333，
  // 取中心 y≈297 ≈ 0.106*H。之前用 0.045*H（y=126）点到了「设置」大标题上，
  // 所以画面毫无变化、也没唤起输入法 —— 那是坐标错，不是功能缺失。
  const tx = Math.round(sess.width * 0.5);
  const ty = Math.round(sess.height * 0.106);
  sess.tap(tx, ty);
  await sleep(3500);
  const afterTap = await fingerprint();
  await grab('01-after-tap.png');
  // 键盘是否画在虚拟屏上 —— 只能用像素判断
  // 原因：dumpsys window displays 的窗口列表里看不到 IME 窗口（实测只有 App 自己），
  // dumpsys input_method 的 mInputShown 也报 false，但截图里键盘明明画在虚拟屏上。
  // 判据：画面最下面 28% 区域的平均亮度。键盘是深色(#2a2a2a, ~42)，
  // 设置页背景是浅色(#f2f2f2, ~242)，两者差距极大，不会误判。
  const keyboardVisible = async () => win.webContents.executeJavaScript(`(() => {
    const c = document.querySelector('canvas');
    if (!c || !c.width) return null;
    const w = 64, h = 64;
    const t = document.createElement('canvas');
    t.width = w; t.height = h;
    const g = t.getContext('2d');
    g.drawImage(c, 0, 0, w, h);
    const d = g.getImageData(0, Math.round(h * 0.72), w, Math.round(h * 0.28)).data;
    let sum = 0, n = 0;
    for (let i = 0; i < d.length; i += 4) { sum += (d[i] + d[i+1] + d[i+2]) / 3; n++; }
    const avg = Math.round(sum / n);
    return { avg, dark: avg < 110 };
  })()`);
  const w1 = await windowsOf(adb, vd);
  const kb1 = await keyboardVisible();
  const imeWins = w1.filter((w) => /input|ime|keyboard/i.test(w));
  ok('点搜索框后画面有反应（进去了搜索页）', diff(base, afterTap) > 3, { diff: diff(base, afterTap), avg: afterTap && afterTap.avg });
  ok('输入法键盘画在虚拟屏上（display_ime_policy=local 生效）', !!(kb1 && kb1.dark), {
    bottomAvg: kb1 && kb1.avg, imeWins, windows: w1,
  });

  // 注入 ASCII
  const f1 = frames;
  sess.typeText('hello');
  await sleep(3500);
  const afterAscii = await fingerprint();
  await grab('02-after-ascii.png');
  ok('scrcpy 注入 ASCII（hello）在虚拟屏可见', diff(afterTap, afterAscii) > 1, {
    diff: diff(afterTap, afterAscii), framesAdded: frames - f1, avg: afterAscii && afterAscii.avg,
  });

  // 中文走剪贴板粘贴
  const f2 = frames;
  sess.pasteText('中文测试');
  await sleep(3500);
  const afterPaste = await fingerprint();
  await grab('03-after-paste.png');
  ok('中文（剪贴板+粘贴键）在虚拟屏可见', diff(afterAscii, afterPaste) > 1, {
    diff: diff(afterAscii, afterPaste), framesAdded: frames - f2, avg: afterPaste && afterPaste.avg,
  });

  // 再点一次输入框，然后粘贴，排除「焦点不在输入框」
  // 注意：上一次粘贴后光标已在输入框里，再点一次搜索框的同一位置可能点到了
  // 键盘上方的候选词/结果列表，反而把焦点弄走。这里直接再粘贴一次。
  //
  // 判据必须只看顶部输入框那条带：整屏 48x48 降采样时，「重试」两个字只占
  // 不到一个像素行，平均差会被舍成 0（实测 diff=0 但截图里字确实追加了）。
  // 所以这里改比 topband（顶部 12% 区域，96x96 采样）。
  const topband = async () => win.webContents.executeJavaScript(`(() => {
    const c = document.querySelector('canvas');
    if (!c || !c.width) return null;
    const w = 96, h = 96;
    const t = document.createElement('canvas');
    t.width = w; t.height = h;
    const g = t.getContext('2d');
    g.drawImage(c, 0, 0, c.width, Math.round(c.height * 0.12), 0, 0, w, h);
    const d = g.getImageData(0, 0, w, h).data;
    let changed = 0; const arr = [];
    const prev = window.__wbPrevBand || null;
    for (let i = 0; i < d.length; i += 4) {
      const v = Math.round((d[i] + d[i+1] + d[i+2]) / 3);
      arr.push(v);
      if (prev && Math.abs(prev[i / 4] - v) > 6) changed++;
    }
    window.__wbPrevBand = arr;
    return { arr, changed };
  })()`);
  const beforeRetry = await topband();
  sess.pasteText('重试');
  await sleep(3000);
  const afterRetry = await topband();
  await grab('04-after-retry.png');
  // afterRetry 里 changed 是相对 beforeRetry 的变化像素数（96x96=9216 个采样点）
  ok('连续第二次粘贴仍有可见变化（输入通道稳定）', !!(afterRetry && afterRetry.changed > 3), {
    changedPixels: afterRetry && afterRetry.changed,
  });

  const w2 = await windowsOf(adb, vd);
  log('收尾时虚拟屏窗口 =', JSON.stringify(w2));

  await sess.stop();
  await sleep(3000);

  const pass = results.filter((r) => r.pass).length;
  log(`pass=${pass} fail=${results.length - pass}`);
  fs.writeFileSync(path.join(OUT, 'result.json'),
    JSON.stringify({ vd, results, windows1: w1, windows2: w2 }, null, 2));
  return results.length - pass === 0 ? 0 : 2;
}

app.whenReady().then(async () => {
  let code = 1;
  try { code = await main(); } catch (e) { console.error('ERROR', (e && e.stack) || e); }
  app.exit(code);
});
