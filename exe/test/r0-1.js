'use strict';
// R0-1 自研客户端打通（规格 §5 R0-1，限时两天）
//
// 通过标准：不启 scrcpy.exe 窗口，自己收第一帧并解出（解码画面截图），
// 再发一次点击生效（点击前后两张对比截图）。
//
// 运行（必须清掉 ELECTRON_RUN_AS_NODE，否则 electron 当纯 node 跑）：
//   Remove-Item Env:ELECTRON_RUN_AS_NODE
//   & 'node_modules\.bin\electron.cmd' 'test\r0-1.js'
//
// 可选环境变量：
//   R01_SERIAL   指定设备序列号，默认按 model 去重取第一台真机
//   R01_PKG      要打开的 App，默认 com.zhihu.android
//   R01_W/H      虚拟屏尺寸，默认 720x1560
//   R01_SECONDS  观察时长，默认 12
//   R01_OUT      产物目录，默认 .tmp-check\r0-1

const path = require('path');
const fs = require('fs');
const { app, BrowserWindow } = require('electron');

const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const OUT = process.env.R01_OUT
  ? path.resolve(process.env.R01_OUT)
  : path.resolve(__dirname, '..', '..', '.tmp-check', 'r0-1');
const PKG = process.env.R01_PKG || 'com.zhihu.android';
const W = Number(process.env.R01_W || 720);
const H = Number(process.env.R01_H || 1560);
const SECONDS = Number(process.env.R01_SECONDS || 12);

function log(...a) { console.log('[r0-1]', ...a); }
function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function savePng(win, name) {
  const dataUrl = await win.webContents.executeJavaScript('window.__wbGrab ? window.__wbGrab() : null');
  if (!dataUrl) { log('grab failed', name); return null; }
  const b64 = dataUrl.replace(/^data:image\/png;base64,/, '');
  const file = path.join(OUT, name);
  fs.writeFileSync(file, Buffer.from(b64, 'base64'));
  log('saved', file, fs.statSync(file).size, 'B');
  return file;
}

async function stats(win) {
  return win.webContents.executeJavaScript('window.__wbStats ? window.__wbStats() : null');
}
async function pixels(win) {
  return win.webContents.executeJavaScript('window.__wbPixels ? window.__wbPixels() : null');
}

async function main() {
  fs.mkdirSync(OUT, { recursive: true });
  const adb = new Adb({});
  if (!adb.exists()) {
    log('FAIL adb 不存在：' + adb.adbPath);
    return 2;
  }
  const all = adb.devices();
  const phones = adb.pickPhone(all).filter((d) => !d.isEmulator);
  log('设备：' + all.map((d) => d.serial + '(' + d.state + (d.isEmulator ? ',emu' : '') + ')').join(', '));
  if (!phones.length) {
    log('FAIL 没有在线真机。R0-1 必须在真机跑：先插线或无线连接。');
    return 3;
  }
  const dev = process.env.R01_SERIAL
    ? (phones.find((p) => p.serial === process.env.R01_SERIAL) || { serial: process.env.R01_SERIAL, model: '?' })
    : phones[0];
  log('选中：' + dev.serial + ' model=' + dev.model);
  adb.serial = dev.serial;

  const win = new BrowserWindow({
    width: 480, height: 900, show: false, backgroundColor: '#0b0f14',
    webPreferences: {
      preload: path.join(__dirname, '..', 'src', 'renderer', 'preload.js'),
      contextIsolation: true, nodeIntegration: false, backgroundThrottling: false,
    },
  });
  await win.loadFile(path.join(__dirname, '..', 'src', 'renderer', 'decode.html'));
  const canvasReady = await win.webContents.executeJavaScript('!!window.__wbStats');
  log('画布就绪：' + canvasReady + ' isSecureContext=' +
    await win.webContents.executeJavaScript('window.isSecureContext'));
  if (!canvasReady) { log('FAIL 解码画布没加载'); return 4; }

  const sess = new Session({
    adb, pkg: PKG, width: W, height: H, dpi: 320, maxFps: 30, videoBitRate: 4000000,
    logLevel: 'info',
  });
  sess.on('server-log', (s) => { if (/ERROR|WARN/.test(s)) log('server: ' + s.trim()); });
  sess.on('error', (e) => log('session error: ' + e.message));

  let frames = 0;
  let firstPkt = null;
  sess.on('packet', (p) => {
    frames++;
    if (!firstPkt) firstPkt = { size: p.size, config: p.config, keyFrame: p.keyFrame, pts: String(p.ptsRaw) };
    // decode.html 的 feed() 期望 [1 字节类型][载荷]：type 2 = SPS/PPS，type 1 = 视频帧。
    // 主进程 app.js 走的是 pkt.type 那条路；这里早期直接发裸 payload，参数集
    // 就永远到不了解码器，IDR 一来就报
    // "A key frame is required after configure() ... must fill out the description field"。
    if (!win.isDestroyed()) {
      const type = p.config ? 2 : 1;
      const buf = Buffer.allocUnsafe(p.data.length + 1);
      buf[0] = type;
      Buffer.from(p.data).copy(buf, 1);
      win.webContents.send('wb:frame', buf);
    }
  });

  log('启动会话…');
  const t0 = Date.now();
  await sess.start();
  log('会话就绪 ' + (Date.now() - t0) + 'ms  codec=' + sess.codec +
    ' ' + sess.width + 'x' + sess.height + ' device=' + sess.device.name);
  win.webContents.send('wb:session', { width: sess.width, height: sess.height, codec: sess.codec });

  // 等首帧
  for (let i = 0; i < 60 && frames === 0; i++) await sleep(100);
  log('首帧：' + (frames > 0 ? JSON.stringify(firstPkt) : 'NONE'));
  if (frames === 0) {
    log('FAIL 没有收到视频帧。server log 尾部：');
    log((sess.serverLog || []).slice(-20).join(''));
    await sess.stop();
    return 5;
  }

  await sleep(SECONDS * 1000);
  const s1 = await stats(win);
  const px1 = await pixels(win);
  log('解码统计：' + JSON.stringify(s1));
  log('像素：' + JSON.stringify(px1));
  const shot1 = await savePng(win, 'r0-1-01-first-frame.png');

  if (!px1 || px1.nonZero < px1.total * 0.05) {
    log('FAIL 画面几乎全黑（nonZero=' + (px1 && px1.nonZero) + '/' + (px1 && px1.total) + '）');
  }

  // 发一次点击：知乎首页点「推荐」标签附近；先记下点击前像素
  const tapX = Math.round(sess.width * 0.5);
  const tapY = Math.round(sess.height * 0.08);
  log('发送点击 ' + tapX + ',' + tapY);
  sess.tap(tapX, tapY);
  await sleep(2500);
  const s2 = await stats(win);
  const px2 = await pixels(win);
  const shot2 = await savePng(win, 'r0-1-02-after-tap.png');
  log('点击后统计：' + JSON.stringify(s2));
  log('点击后像素：' + JSON.stringify(px2));

  await sess.stop();
  win.destroy();

  const verdict = {
    ok: !!shot1 && !!shot2 && frames > 0 && px1 && px1.nonZero > px1.total * 0.05,
    frames, firstPkt, codec: sess.codec, size: sess.width + 'x' + sess.height,
    beforeTap: px1, afterTap: px2,
    shots: [shot1, shot2],
  };
  fs.writeFileSync(path.join(OUT, 'verdict.json'), JSON.stringify(verdict, null, 2), 'utf8');
  log('VERDICT ' + (verdict.ok ? 'PASS' : 'FAIL') + ' → ' + path.join(OUT, 'verdict.json'));
  return verdict.ok ? 0 : 6;
}

app.whenReady().then(async () => {
  let code = 1;
  try { code = await main(); }
  catch (e) { log('EXCEPTION ' + (e && e.stack || e)); code = 9; }
  finally { setTimeout(() => app.exit(code), 200); }
});
