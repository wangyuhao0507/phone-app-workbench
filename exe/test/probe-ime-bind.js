'use strict';
// 决定性判定：虚拟屏里点输入框后，输入法到底绑到哪块屏
// 判据（都是服务端权威状态）：
//   1) dumpsys input_method 的 UserId=0 → mBindingController → mCurDisplayId / mSelectedDisplayId
//   2) dumpsys window displays 里虚拟屏分段是否出现 IME 窗口（InputMethod / .ImeService）
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');
const DEV = process.env.DEV || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';
const PKG = process.env.PKG || 'com.android.settings';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function imeBinding(adb) {
  const out = String(await adb.exec(['shell', 'dumpsys input_method'], { timeout: 15000 }));
  // 注意：dump 里有多处 userId/displayId，靠 `UserId=0` 定位并不可靠
  // （真正那段以 `mBindingController:` 开头）。用这个 marker 取准。
  const i = out.indexOf('mBindingController:');
  const seg = i < 0 ? out : out.slice(Math.max(0, i - 400), i + 6000);
  const pick = (re) => { const m = re.exec(seg); return m ? m[1] : null; };
  return {
    mSelectedImeId: pick(/mSelectedImeId=(\S+)/),
    mCurDisplayId: pick(/mCurDisplayId=(-?\d+)/),
    mSelectedDisplayId: pick(/mSelectedDisplayId=(-?\d+)/),
    mCurClient: pick(/mCurClient=ClientState\{[^}]*mSelfReportedDisplayId=(-?\d+)\}/),
    mInputShown: pick(/mInputShown=(\w+)/),
    mImeWindowVis: pick(/mImeWindowVis=(0x[0-9a-fA-F]+|\d+)/),
  };
}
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
  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial: DEV });
  await adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 });
  await adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 8000 });
  await sleep(1200);
  const winDump = async () => windowsByDisplay(String(await adb.exec(['shell', 'dumpsys window displays'], { timeout: 15000 })));

  const sess = new Session({
    id: 'imeb', adb, pkg: PKG, label: '设置', width: 720, height: 1560, dpi: 320,
    maxFps: 30, videoBitRate: 3000000, keepActive: true, serverJar: JAR,
    vdSizeMode: 'follow', orientation: 'portrait', imePolicy: 'local', logLevel: 'info',
  });
  sess.on('server-log', () => {});
  await sess.start();
  const vd = sess.displayId;
  console.log('虚拟屏 id =', vd);
  await sleep(5000);

  console.log('\n[点输入框前] ime=', JSON.stringify(await imeBinding(adb)));
  let w = await winDump();
  console.log('[点输入框前] vd 窗口 =', JSON.stringify(w[vd] || []));

  // 点搜索框（设置首页顶部）
  sess.tap(Math.round(sess.width * 0.5), Math.round(sess.height * 0.045));
  await sleep(4000);
  console.log('\n[点输入框后] ime=', JSON.stringify(await imeBinding(adb)));
  w = await winDump();
  console.log('[点输入框后] vd 窗口 =', JSON.stringify(w[vd] || []));
  console.log('[点输入框后] display 0 窗口 =', JSON.stringify((w[0] || []).slice(0, 6)));

  const imeOnVd = (w[vd] || []).some((n) => /ImeService|InputMethod/i.test(n));
  const bind = await imeBinding(adb);
  console.log('\n=== 结论 ===');
  console.log('IME 窗口出现在虚拟屏:', imeOnVd);
  console.log('IME 绑定屏 (mCurDisplayId):', bind.mCurDisplayId, ' 虚拟屏 id:', vd);
  console.log('IME 已弹出门 (mInputShown):', bind.mInputShown, ' vis:', bind.mImeWindowVis);

  await sess.stop();
  await sleep(2500);
})().catch((e) => { console.error('ERROR', (e && e.stack) || e); process.exit(1); });
