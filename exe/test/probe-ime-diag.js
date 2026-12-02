'use strict';
// R0-6 输入法诊断：为什么虚拟屏上点输入框后 IME 没弹出来
// 一次跑完，收集 input_method 全量关键字段 + logcat IME 相关行
const path = require('path');
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');
const DEV = process.env.DEV || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';
const PKG = process.env.PKG || 'com.android.settings';
const IME_POLICY = process.env.IME_POLICY || 'local';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function imeDump(adb) {
  const out = String(await adb.exec(['shell', 'dumpsys input_method'], { timeout: 12000 }));
  const pick = (re) => { const m = re.exec(out); return m ? m[1] : null; };
  return {
    mCurMethodId: pick(/mCurMethodId=(\S+)/),
    mCurId: pick(/mCurId=(\S+)/),
    mCurDisplayId: pick(/mCurDisplayId=(-?\d+)/),
    mInputShown: pick(/mInputShown=(\w+)/),
    mIsInputViewShown: pick(/mIsInputViewShown=(\w+)/),
    mShowRequested: pick(/mShowRequested=(\w+)/),
    mCurClientPid: pick(/mCurClientPid=(\d+)/),
    mCurFocusedWindow: pick(/mCurFocusedWindow=(\S+)/),
  };
}

(async () => {
  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial: DEV });
  await adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 });
  await adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 8000 });
  await sleep(1200);
  await adb.exec(['shell', 'logcat -c'], { timeout: 8000 });

  const sess = new Session({
    id: 'imed', adb, pkg: PKG, label: '设置', width: 720, height: 1560, dpi: 320,
    maxFps: 30, videoBitRate: 3000000, keepActive: true, serverJar: JAR,
    vdSizeMode: 'follow', orientation: 'portrait', imePolicy: IME_POLICY, logLevel: 'info',
  });
  const srv = [];
  sess.on('server-log', (s) => { srv.push(s.trim()); });
  await sess.start();
  const vd = sess.displayId;
  console.log('虚拟屏 id=' + vd + ' imePolicy=' + IME_POLICY);
  console.log('服务端参数里的 ime:', srv.filter((l) => /ime/i.test(l)).join(' | ') || '(无 ime 日志)');
  await sleep(5000);

  console.log('\n--- 点输入框前 ---');
  console.log(JSON.stringify(await imeDump(adb), null, 0));

  sess.tap(Math.round(sess.width * 0.5), Math.round(sess.height * 0.10));
  await sleep(4000);

  console.log('\n--- 点输入框后 ---');
  console.log(JSON.stringify(await imeDump(adb), null, 0));

  // 再试一次：直接命令 IME 显示（绕过 focus 判断）
  await adb.exec(['shell', 'input keyevent KEYCODE_MENU'], { timeout: 8000 }).catch(() => {});
  await sleep(1500);

  const log = String(await adb.exec(['shell', 'logcat -d -v brief'], { timeout: 15000 }));
  const keep = log.split('\n').filter((l) => /InputMethod|ImeTracker|IMM|VRI-|虚拟|virtual/i.test(l));
  console.log('\n--- logcat IME 相关（最多 30 行）---');
  console.log(keep.slice(-30).join('\n') || '(空)');

  console.log('\n--- 当前 display 上挂了哪些 window ---');
  const win = String(await adb.exec(['shell', 'dumpsys window displays'], { timeout: 15000 }));
  for (const part of win.split(/Display: mDisplayId=/).slice(1)) {
    const id = parseInt(part, 10);
    const names = [...new Set([...part.matchAll(/Window\{[^}]*\su0\s+([\w.]+)\/([\w.$]+)/g)].map((m) => m[1] + '/' + m[2]))];
    console.log('  display ' + id + ': ' + JSON.stringify(names.slice(0, 8)));
  }

  await sess.stop();
  await sleep(2500);
})().catch((e) => { console.error('ERROR', (e && e.stack) || e); process.exit(1); });
