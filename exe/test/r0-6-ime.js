'use strict';
// R0-6 补充：输入法是否出现在虚拟屏内（规格 §6.2「输入法出现在悬浮窗内」）
//
// 做法：在虚拟屏里打开一个带输入框的 App，点一下输入框，然后看
//   1) dumpsys input_method 的 mInputShown / mCurDisplayId
//   2) 虚拟屏画面是否出现键盘（画面指纹变化 + 截图存档）
//   3) 拉一下键盘高度区域是否有大块浅色（软键盘特征）
//
// 运行：Remove-Item Env:ELECTRON_RUN_AS_NODE; & 'node_modules\.bin\electron.cmd' 'test\r0-6-ime.js'

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const OUT = path.resolve(__dirname, '..', '..', '.tmp-check', 'r0-6');
const PKG = process.env.PKG || 'com.android.settings';
const W = Number(process.env.W || 720);
const H = Number(process.env.H || 1560);
const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');
const DEV = process.env.DEV || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';

const log = (...a) => console.log('[r0-6-ime]', ...a);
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
    id: 'ime', adb, pkg: PKG, label: '设置', width: W, height: H, dpi: 320,
    maxFps: 30, videoBitRate: 3000000, keepActive: true, serverJar: JAR,
    vdSizeMode: 'follow', orientation: 'portrait', logLevel: 'info',
  });
  sess.on('server-log', (s) => { if (/ime|IME|input/i.test(s)) log('  [srv] ' + s.trim()); });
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
  await sleep(5000);

  const grab = async (name) => {
    const url = await win.webContents.executeJavaScript('window.__wbGrab ? window.__wbGrab() : null');
    if (!url) return null;
    const f = path.join(OUT, name);
    fs.writeFileSync(f, Buffer.from(url.replace(/^data:image\/png;base64,/, ''), 'base64'));
    return f;
  };
  // 键盘特征：画面最下方 35% 区域的平均亮度（浅色键盘会让它明显高于上方）
  const bottomLightness = async () => win.webContents.executeJavaScript(`(() => {
    const c = document.querySelector('canvas');
    if (!c || !c.width) return null;
    const t = document.createElement('canvas'); t.width = 32; t.height = 32;
    const g = t.getContext('2d'); g.drawImage(c, 0, 0, 32, 32);
    const d = g.getImageData(0, 0, 32, 32).data;
    let top = 0, bot = 0, nTop = 0, nBot = 0;
    for (let y = 0; y < 32; y++) for (let x = 0; x < 32; x++) {
      const i = (y * 32 + x) * 4; const v = (d[i] + d[i+1] + d[i+2]) / 3;
      if (y < 21) { top += v; nTop++; } else { bot += v; nBot++; }
    }
    return { top: Math.round(top / nTop), bottom: Math.round(bot / nBot) };
  })()`);
  const imeState = async () => {
    const out = String(await adb.exec(['shell', 'dumpsys input_method'], { timeout: 10000 }));
    const pick = (re) => { const m = re.exec(out); return m ? m[1] : null; };
    return {
      mInputShown: pick(/mInputShown=(\w+)/),
      mIsInputViewShown: pick(/mIsInputViewShown=(\w+)/),
      mCurDisplayId: pick(/mCurDisplayId=(-?\d+)/),
      mImeWindowVis: pick(/mImeWindowVis=(0x[0-9a-fA-F]+|\d+)/),
    };
  };

  await grab('ime-before.png');
  const l0 = await bottomLightness();
  const s0 = await imeState();
  log('点输入框前 亮度=' + JSON.stringify(l0) + ' ime=' + JSON.stringify(s0));

  // 设置首页顶部有搜索框；点它把输入法拉起来
  sess.tap(Math.round(sess.width * 0.5), Math.round(sess.height * 0.10));
  await sleep(3500);
  await grab('ime-after-tap.png');
  const l1 = await bottomLightness();
  const s1 = await imeState();
  log('点输入框后 亮度=' + JSON.stringify(l1) + ' ime=' + JSON.stringify(s1));

  ok('输入法已弹出（mInputShown 或 mIsInputViewShown 为 true）',
    s1.mInputShown === 'true' || s1.mIsInputViewShown === 'true', s1);
  ok('输入法落在虚拟屏（mCurDisplayId 等于虚拟屏 id）',
    String(s1.mCurDisplayId) === String(vd), { expected: vd, got: s1.mCurDisplayId });
  ok('虚拟屏画面里看得到键盘（下 1/3 变亮）',
    l1 && l0 && (l1.bottom - l0.bottom) > 20, { before: l0, after: l1 });

  await sess.stop();
  await sleep(3000);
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
