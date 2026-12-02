// 查清按键注入的目标屏：scrcpy 控制消息 vs adb `input -d <id> keyevent`
// 目的：决定 §6.3 的「最近任务」按钮是否保留（规格 :304 说不可用就隐藏）。
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');
const DEV = process.env.DEV || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';
const PKG = process.env.PKG || 'com.zhihu.android';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function windowsByDisplay(dump) {
  const out = {};
  const parts = dump.split(/Display: mDisplayId=/);
  for (let i = 1; i < parts.length; i++) {
    const id = parseInt(parts[i], 10);
    if (!Number.isFinite(id)) continue;
    const names = [...parts[i].matchAll(/Window\{[^}]*\su0\s+([\w.]+)\/([\w.$]+)/g)].map((m) => m[1] + '/' + m[2]);
    out[id] = [...new Set(names)];
  }
  return out;
}

(async () => {
  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial: DEV });
  const dumpWin = async () => windowsByDisplay(String(await adb.exec(['shell', 'dumpsys window displays'], { timeout: 15000 })));

  await adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 });
  await adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 8000 });
  await sleep(1500);

  const sess = new Session({
    id: 'ink', adb, pkg: PKG, label: '知乎', width: 720, height: 1560, dpi: 320,
    maxFps: 30, videoBitRate: 3000000, keepActive: true, serverJar: JAR,
    vdSizeMode: 'follow', orientation: 'portrait',
  });
  sess.on('server-log', () => {});
  await sess.start();
  await sleep(6000);
  const vd = sess.displayId;
  console.log('虚拟屏 id =', vd);

  const snap = async (tag) => {
    const w = await dumpWin();
    console.log(`  [${tag}] vd(${vd}) = ${JSON.stringify(w[vd] || [])}`);
    console.log(`  [${tag}] d0      = ${JSON.stringify((w[0] || []).slice(0, 3))}`);
    return w;
  };

  console.log('\n=== 1. scrcpy 控制消息注入 BACK(4) ===');
  const before = await snap('before');
  sess.keycode(0, 4, 0); sess.keycode(1, 4, 0);
  await sleep(2500);
  const afterBack = await snap('scrcpy-BACK');

  console.log('\n=== 2. adb input -d <vd> keyevent HOME(3) ===');
  await adb.exec(['shell', `input -d ${vd} keyevent 3`], { timeout: 8000 });
  await sleep(2500);
  await snap('adb-HOME@vd');

  console.log('\n=== 3. adb input -d <vd> keyevent APP_SWITCH(187) ===');
  await adb.exec(['shell', `input -d ${vd} keyevent 187`], { timeout: 8000 });
  await sleep(2500);
  await snap('adb-SWITCH@vd');

  console.log('\n=== 4. adb 不带 -d 注入 HOME(3)（打主屏） ===');
  await adb.exec(['shell', 'input keyevent 3'], { timeout: 8000 });
  await sleep(2500);
  const afterPlain = await snap('adb-HOME@main');

  console.log('\n=== 5. 前台是否还在虚拟屏 ===');
  const top = /topResumedActivity[^\n]*?u0\s+([^\s/]+)\/([^\s}]+)/.exec(
    String(await adb.exec(['shell', 'dumpsys activity activities'], { timeout: 10000 })));
  console.log('  topResumedActivity =', top ? top[1] + '/' + top[2] : null);

  // 结论摘要
  const vdChangedByScrcpyBack = JSON.stringify(before[vd]) !== JSON.stringify(afterBack[vd]);
  const mainChangedByPlainHome = JSON.stringify(afterBack[0]) !== JSON.stringify(afterPlain[0]);
  console.log('\n=== 结论 ===');
  console.log('scrcpy BACK 改变了虚拟屏:', vdChangedByScrcpyBack);
  console.log('adb 无 -d 的 HOME 改变了主屏:', mainChangedByPlainHome);

  await sess.stop();
  await sleep(3000);
})().catch((e) => { console.error('ERROR', (e && e.stack) || e); process.exit(1); });
