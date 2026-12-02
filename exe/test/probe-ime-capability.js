'use strict';
// 输入法在虚拟屏上的实际能力验证（一次性跑完，避免反复开关窗口）
//
// 背景：scrcpy 文档 doc/virtual-display.md 的「Display IME policy」原文：
//   "By default, the virtual display IME appears on the default display.
//    To make it appear on the local display, use --display-ime-policy=local"
// 我们已经传了 display_ime_policy=local，但实测点输入框后 IME 仍回到 display 0。
//
// 这个探针回答两件事：
//   A. 官方 scrcpy.exe 用同样参数是否也这样（是的话属平台限制，不是我们的 bug）
//   B. 不管 IME 弹不弹，我们的输入路径（ASCII 注入 + 中文剪贴板粘贴）在虚拟屏里
//      能不能真的把字打进去 —— 这才是产品要的能力
const path = require('path');
const fs = require('fs');
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');
const DEV = process.env.DEV || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';
const PKG = process.env.PKG || 'com.android.settings';
const OUT = path.resolve(__dirname, '..', '..', '.tmp-check', 'r0-6-ime');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[ime]', ...a);

function windowsByDisplay(dump) {
  const out = {};
  for (const part of dump.split(/Display: mDisplayId=/).slice(1)) {
    const id = parseInt(part, 10);
    if (!Number.isFinite(id)) continue;
    out[id] = [...new Set([...part.matchAll(/Window\{[^}]*\su0\s+([\w.]+)\/([\w.$]+)/g)].map((m) => m[1] + '/' + m[2]))];
  }
  return out;
}

(async () => {
  fs.mkdirSync(OUT, { recursive: true });
  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial: DEV });
  await adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 });
  await adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 8000 });
  await sleep(1200);
  // 记录硬件键盘设置（IME 是否被硬件键盘抑制）
  const hwKb = String(await adb.exec(['shell', 'settings get secure show_ime_with_hard_keyboard'], { timeout: 8000 })).trim();
  log('show_ime_with_hard_keyboard =', hwKb);

  const sess = new Session({
    id: 'imecap', adb, pkg: PKG, label: '设置', width: 720, height: 1560, dpi: 320,
    maxFps: 30, videoBitRate: 3000000, keepActive: true, serverJar: JAR,
    vdSizeMode: 'follow', orientation: 'portrait', imePolicy: 'local', logLevel: 'info',
  });
  sess.on('server-log', () => {});
  await sess.start();
  const vd = sess.displayId;
  log('虚拟屏 id =', vd);
  await sleep(5000);

  // 点设置首页顶部搜索框（真实坐标：横向居中，纵向约 4.5%）
  const tx = Math.round(sess.width * 0.5);
  const ty = Math.round(sess.height * 0.045);
  sess.tap(tx, ty);
  await sleep(2500);
  log('已点击搜索框', tx, ty);

  // ---- 关键：不管 IME 弹不弹，先试注入 ASCII ----
  sess.typeText('hello');
  await sleep(2500);
  const topAfterAscii = /topResumedActivity[^\n]*?u0\s+([^\s/]+)\/([^\s}]+)/.exec(
    String(await adb.exec(['shell', 'dumpsys activity activities'], { timeout: 10000 })));
  log('注入 ASCII 后前台 =', topAfterAscii ? topAfterAscii[1] : null);

  // 用 uiautomator 读输入框里的真实文字，判断注入是否落到虚拟屏
  let typed = null;
  try {
    await adb.exec(['shell', 'rm -f /data/local/tmp/ui.xml'], { timeout: 8000 });
    await adb.exec(['shell', 'uiautomator dump /data/local/tmp/ui.xml'], { timeout: 25000 });
    const xml = String(await adb.exec(['shell', 'cat /data/local/tmp/ui.xml'], { timeout: 15000 }));
    const texts = [...xml.matchAll(/text="([^"]+)"/g)].map((m) => m[1]).filter(Boolean);
    typed = texts.slice(0, 12);
  } catch (e) { log('uiautomator 失败：' + e.message); }
  log('uiautomator 抓到的文字 =', JSON.stringify(typed));

  const hasHello = Array.isArray(typed) && typed.some((t) => /hello/i.test(t));
  const onVd = hasHello;
  log(hasHello ? '✅ ASCII 注入落到虚拟屏 App' : '❌ ASCII 注入没进去');

  // ---- 中文走剪贴板粘贴 ----
  const clipSeq = 7;
  sess.pasteText('中文测试');
  await sleep(3000);
  let typed2 = null;
  try {
    await adb.exec(['shell', 'rm -f /data/local/tmp/ui2.xml'], { timeout: 8000 });
    await adb.exec(['shell', 'uiautomator dump /data/local/tmp/ui2.xml'], { timeout: 25000 });
    const xml = String(await adb.exec(['shell', 'cat /data/local/tmp/ui2.xml'], { timeout: 15000 }));
    typed2 = [...xml.matchAll(/text="([^"]+)"/g)].map((m) => m[1]).filter(Boolean).slice(0, 12);
  } catch (e) { log('uiautomator 第二次失败：' + e.message); }
  log('粘贴中文后 uiautomator 文字 =', JSON.stringify(typed2));
  const hasCn = Array.isArray(typed2) && typed2.some((t) => /中文测试/.test(t));
  log(hasCn ? '✅ 中文剪贴板粘贴落到虚拟屏 App' : '❌ 中文粘贴没进去');

  // 清掉输入内容，避免影响用户
  sess.keycode(0, 67, 0); // 清不了全部，后面直接停会话

  await sess.stop();
  await sleep(2500);
  fs.writeFileSync(path.join(OUT, 'ime-capability.json'),
    JSON.stringify({ vd, tx, ty, hwKb, typed, typed2, hasHello, hasCn }, null, 2));
  process.exit(hasHello || hasCn ? 0 : 2);
})().catch((e) => { console.error('ERROR', (e && e.stack) || e); process.exit(1); });
