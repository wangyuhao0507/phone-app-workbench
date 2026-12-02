'use strict';
// 输入法绑定诊断（精确版）：点虚拟屏里的输入框后，IME 客户端状态到底变成什么
//
// 上一次 probe 显示：点之前 mCurDisplayId=虚拟屏 id，点之后变回 0。
// 这不合常理，需要看全部 ClientState 的 sessionRequested / displayId，
// 才能判断是「App 没请求输入法」还是「IME 绑定被抢回主屏」。
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');
const DEV = process.env.DEV || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';
const PKG = process.env.PKG || 'com.android.settings';
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const log = (...a) => console.log('[ime2]', ...a);

async function clients(adb, vd) {
  const out = String(await adb.exec(['shell', 'dumpsys input_method'], { timeout: 15000 }));
  // 每个 ClientState 块
  const blocks = out.split(/ClientState\{/).slice(1);
  const rows = [];
  for (const b of blocks) {
    const id = (b.match(/^([0-9a-f]+)/) || [])[1] || '?';
    const disp = (b.match(/mSelfReportedDisplayId=(-?\d+)/) || [])[1];
    const uid = (b.match(/mUid=(\d+)/) || [])[1];
    const pid = (b.match(/mPid=(\d+)/) || [])[1];
    const req = (b.match(/sessionRequested=(\w+)/) || [])[1];
    if (disp == null) continue;
    if (String(disp) !== String(vd) && !/sessionRequested=true/.test(b)) continue;
    rows.push({ id, displayId: disp, uid, pid, sessionRequested: req, isVd: String(disp) === String(vd) });
  }
  return { rows: rows.slice(0, 20), totalBlocks: blocks.length };
}

async function imeState(adb) {
  const out = String(await adb.exec(['shell', 'dumpsys input_method'], { timeout: 15000 }));
  const i = out.indexOf('mBindingController:');
  const seg = i < 0 ? out : out.slice(Math.max(0, i - 300), i + 4000);
  const pick = (re) => { const m = re.exec(seg); return m ? m[1] : null; };
  return {
    mCurDisplayId: pick(/mCurDisplayId=(-?\d+)/),
    mSelectedDisplayId: pick(/mSelectedDisplayId=(-?\d+)/),
    mCurClientDisp: pick(/mCurClient=ClientState\{[^}]*mSelfReportedDisplayId=(-?\d+)\}/),
    mInputShown: pick(/mInputShown=(\w+)/),
    mImeWindowVis: pick(/mImeWindowVis=(0x[0-9a-fA-F]+|\d+)/),
    mBoundToMethod: pick(/mBoundToMethod=(\w+)/),
  };
}

(async () => {
  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial: DEV });
  await adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 });
  await adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 8000 });
  await sleep(1200);

  const sess = new Session({
    id: 'ime2', adb, pkg: PKG, label: '设置', width: 720, height: 1560, dpi: 320,
    maxFps: 30, videoBitRate: 3000000, keepActive: true, serverJar: JAR,
    vdSizeMode: 'follow', orientation: 'portrait', imePolicy: 'local', logLevel: 'info',
  });
  sess.on('server-log', () => {});
  await sess.start();
  const vd = sess.displayId;
  log('虚拟屏 id =', vd);
  await sleep(5000);

  log('\n[1] 开窗后（未点）ime =', JSON.stringify(await imeState(adb)));
  let c = await clients(adb, vd);
  log('   虚拟屏上的 IME 客户端 =', JSON.stringify(c.rows.filter((r) => r.isVd)));

  // 点搜索框
  sess.tap(Math.round(sess.width * 0.5), Math.round(sess.height * 0.045));
  await sleep(3000);
  log('\n[2] 点搜索框后 ime =', JSON.stringify(await imeState(adb)));
  c = await clients(adb, vd);
  log('   虚拟屏上的 IME 客户端 =', JSON.stringify(c.rows.filter((r) => r.isVd)));
  log('   有请求会话的客户端 =', JSON.stringify(c.rows.filter((r) => r.sessionRequested === 'true')));

  // 再点一次输入框（搜索页里的真实输入框，顶部）
  sess.tap(Math.round(sess.width * 0.5), Math.round(sess.height * 0.035));
  await sleep(3000);
  log('\n[3] 再点输入框后 ime =', JSON.stringify(await imeState(adb)));
  c = await clients(adb, vd);
  log('   虚拟屏上的 IME 客户端 =', JSON.stringify(c.rows.filter((r) => r.isVd)));

  // 打几个字，看能不能进
  sess.typeText('abc');
  await sleep(2000);
  log('\n[4] 注入 abc 后 ime =', JSON.stringify(await imeState(adb)));

  await sess.stop();
  await sleep(2500);
})().catch((e) => { console.error('ERROR', (e && e.stack) || e); process.exit(1); });
