// 探针：确认 scrcpy 控制通道注入的按键到底落在哪块屏
//
// 背景（用户 m15030 / m15474）：测试时「上滑把手机弄到后台」。要分清是
//   ① 我的测试脚本 `adb shell input swipe ...` 漏了 `-d`（input 用法原文：
//      "-d: specify the display ID. (Default: -1 for key event, 0 for motion
//      event if not specified.)" → motion 默认打 display 0），还是
//   ② 产品注入自身打错屏。
//
// 本探针同时记录 display 0 与虚拟屏的 topResumedActivity，发一次键就对比一次。
// 用法：node test/probe-keys-display.js [serial] [adbPort] [pkg]
const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');

const SERIAL = process.argv[2] || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';
const PORT = Number(process.argv[3] || 5038);
const PKG = process.argv[4] || 'com.zhihu.android';
const JAR = path.join(__dirname, '..', 'vendor', 'scrcpy-server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 只认 topResumedActivity= 那一行：dumpsys activity activities 的 Display 段里
// mLastPausedActivity 排在前面，老脚本抓到的是「上一个暂停的 Activity」。
function topOf(dump, displayId) {
  const lines = String(dump || '').split('\n');
  const head = 'Display #' + displayId + ' ';
  let on = false;
  for (const ln of lines) {
    if (ln.startsWith('Display #')) on = ln.startsWith(head);
    if (!on) continue;
    const m = ln.match(/topResumedActivity=ActivityRecord\{\S+ u(\d+) ([^/\s]+)\/(\S+?) t/);
    if (m) return m[2] + '/' + m[3];
  }
  return '(none)';
}

(async () => {
  const adb = new Adb({ adbPath: path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe'), serverPort: PORT });
  adb.serial = SERIAL;
  const devs = await adb.devices();
  console.log('[devices]', devs.map((d) => d.serial + '|' + d.state).join('  '));
  if (!devs.some((d) => d.serial === SERIAL && d.state === 'device')) {
    console.log('[ABORT] serial 不在线：', SERIAL);
    return;
  }

  const sess = new Session({
    id: 'probe-keys', pkg: PKG, label: '探针', adb, serverJar: JAR,
    width: 1264, height: 2800, dpi: 560, vdSizeMode: 'follow', maxFps: 30, videoBitRate: 4000000,
  });
  sess.frames = 0;
  sess.on('packet', () => { sess.frames++; });
  sess.on('error', (e) => console.log('[err]', String(e.message).split('\n')[0]));
  await sess.start();
  await sleep(6000);
  const vd = sess.displayId;
  console.log('[session] displayId=' + vd, 'frames=' + sess.frames, 'state=' + sess.state);

  const snap = async (tag) => {
    const dump = await adb.exec(['shell', 'dumpsys activity activities'], { timeout: 30000 });
    console.log('  ' + tag.padEnd(22) + ' d0=' + topOf(dump, 0) + '  vd' + vd + '=' + topOf(dump, vd));
  };
  const key = async (action, keycode) => {
    sess.keycode(action, keycode);
    await sleep(2200);
  };

  await snap('基线');
  console.log('--- BACK(4) ---');
  await key(0, 4); await key(1, 4);
  await snap('BACK 之后');
  console.log('--- HOME(3) ---');
  await key(0, 3); await key(1, 3);
  await snap('HOME 之后');
  console.log('--- APP_SWITCH(187) ---');
  await key(0, 187); await key(1, 187);
  await snap('APP_SWITCH 之后');
  console.log('--- 用 am 切虚拟屏桌面 ---');
  await sess.home(vd);
  await sleep(2500);
  await snap('am home 之后');

  await sess.stop().catch(() => {});
  console.log('[done]');
  process.exitCode = 0;
})();
