// 验新写的 screen.gestureRegion / repairGesture / mainDisplay（用户 m20121 那条）。
//
// 老实现的两个错必须都被这个探针证明修掉了：
//   1) 横屏时底边是 1264，不该被判成「污染」（老判据写死 bottom==2800）
//   2) 负坐标要能被解析出来并判成「越界」（老正则不认负号，反而报 found:false）
//
// 用法：node probe-gesture3.js <serial> [adbPort]
const path = require('path');
const { execFileSync } = require('child_process');
const { Adb } = require('../src/main/adb.js');
const Screen = require('../src/main/screen.js').Screen;

const serial = process.argv[2];
const adbPort = Number(process.argv[3] || 5038);
const ADB = path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const adb = new Adb({ serial, port: adbPort, vendorDir: path.join(__dirname, '..', 'vendor') });
const sc = new Screen({ adb });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c) => {
  try { return execFileSync(ADB, ['-P', String(adbPort), '-s', serial, 'shell', c], { encoding: 'utf8', timeout: 30000 }); }
  catch (e) { return String((e.stdout || '') + (e.stderr || '')); }
};

(async () => {
  sh('input keyevent 224');
  await sleep(1500);

  console.log('== mainDisplay ==');
  console.log('  ', JSON.stringify(await sc.mainDisplay()));
  const p = await sc.physicalSize();
  console.log('   physicalSize（自然方向）', JSON.stringify(p));

  console.log('\n== gestureRegion（竖屏） ==');
  const g1 = await sc.gestureRegion();
  console.log('  ', JSON.stringify({ ok: g1.ok, found: g1.found, main: g1.mainWidth + 'x' + g1.mainHeight, reason: g1.reason, rects: g1.rects }));

  console.log('\n== 转成横屏，再看 ==');
  sh('settings put system accelerometer_rotation 0; settings put system user_rotation 1');
  await sleep(4500);
  console.log('   mainDisplay', JSON.stringify(await sc.mainDisplay()));
  const g2 = await sc.gestureRegion();
  console.log('  ', JSON.stringify({ ok: g2.ok, found: g2.found, main: g2.mainWidth + 'x' + g2.mainHeight, reason: g2.reason, rects: g2.rects }));
  console.log('   → 横屏下如果 ok:true，说明老判据「写死 2800」的误报已经修掉');

  console.log('\n== 转回竖屏 ==');
  sh('settings put system user_rotation 0');
  await sleep(4500);
  const g3 = await sc.gestureRegion();
  console.log('  ', JSON.stringify({ ok: g3.ok, found: g3.found, main: g3.mainWidth + 'x' + g3.mainHeight, reason: g3.reason }));

  console.log('\n== settleAfterClose 在没有会话时不该动 SystemUI ==');
  const pid1 = await sc.systemUiPid();
  const r = await sc.settleAfterClose();
  const pid2 = await sc.systemUiPid();
  console.log('   settle', JSON.stringify({ ok: r.ok, repaired: r.repaired, pidBefore: pid1, pidAfter: pid2, same: pid1 === pid2 }));

  console.log('\n== repairGesture 在健康状态下应直接跳过（method:none） ==');
  const r2 = await sc.repairGesture();
  console.log('   ', JSON.stringify({ ok: r2.ok, method: r2.method, restarted: r2.restarted }));

  sh('settings put system accelerometer_rotation 1');
  await sleep(1500);
  console.log('\n收尾', JSON.stringify(await sc.gestureRegion().then((x) => ({ ok: x.ok, main: x.mainWidth + 'x' + x.mainHeight }))));
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
