// 「后台影响手机操作」的因果验证（用户 m20121-2）。
//
// 上一轮现象：没有会话时按电源键手机能正常睡（Dozing）；
// 有会话在跑时按电源键手机**不睡**（power=On/Awake 12 秒不变）。
// 差别就在「我们有没有在投屏」。这里把四种状态分开量：
//
//   A) 完全没有任何会话    → 按电源键，5 秒后应该 Dozing/Off
//   B) 有会话、keep_active=true（默认）  → 按电源键，应该不睡（= 我们的干扰）
//   C) 有会话、keep_active=false        → 按电源键，应该能睡
//   D) 有会话、但我们自己点了「熄屏」    → powerMode 应该 Off
//
// 判据只看 dumpsys：powerMode（SurfaceFlinger）+ mWakefulness（power service）。
//
// 用法：node probe-sleep.js <serial> [adbPort]
const path = require('path');
const { execFileSync } = require('child_process');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');

const serial = process.argv[2];
const adbPort = Number(process.argv[3] || 5038);
const ADB = path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const adb = new Adb({ serial, port: adbPort, vendorDir: path.join(__dirname, '..', 'vendor') });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c) => {
  try { return execFileSync(ADB, ['-P', String(adbPort), '-s', serial, 'shell', c], { encoding: 'utf8', timeout: 30000 }); }
  catch (e) { return String((e.stdout || '') + (e.stderr || '')); }
};
function st() {
  const sf = sh('dumpsys SurfaceFlinger 2>/dev/null | grep -m1 powerMode=').match(/powerMode=(\w+)/);
  const pw = sh('dumpsys power');
  const wake = pw.match(/mWakefulness=(\w+)/);
  const wl = pw.match(/mWakeLockSummary=(0x[0-9a-f]+)/);
  return { pm: sf ? sf[1] : '?', wake: wake ? wake[1] : '?', wl: wl ? wl[1] : '?' };
}
async function pressPowerAndWait(tag) {
  sh('input keyevent 224');     // 先确保亮屏，保证按键是「去睡」而不是「叫醒」
  await sleep(1500);
  sh('input keyevent 26');      // 电源键
  await sleep(5000);            // 等系统真的睡下去
  const a = st();
  console.log('  ' + tag.padEnd(34) + JSON.stringify(a)
    + (a.pm === 'Off' || a.wake === 'Dozing' || a.wake === 'Asleep' ? '  ✅睡了' : '  ❌没睡'));
  // 收尾：叫醒，别把手机留在黑屏
  sh('input keyevent 224');
  await sleep(1500);
  return a;
}

async function withSession(opts, fn) {
  const s = new Session({
    adb, pkg: 'com.zhihu.android', label: 'S', orientation: 'portrait',
    vdSizeMode: 'follow', width: 0, height: 0, dpi: 560, captureOrientation: '0', ...opts,
  });
  let frames = 0;
  s.on('frame', () => { frames++; });
  await s.start();
  await sleep(4500);
  const out = await fn(s, () => frames);
  await s.stop();
  await sleep(2500);
  return out;
}

(async () => {
  console.log('起始 ' + JSON.stringify(st()));

  console.log('\n== A) 没有任何会话 ==');
  await pressPowerAndWait('A 无会话');

  console.log('\n== B) 会话 keep_active=true（我们现在的默认） ==');
  await withSession({ keepActive: true }, async (s, fr) => {
    console.log('  建屏 frames=' + fr() + ' ' + JSON.stringify(st()));
    await pressPowerAndWait('B keep_active=true frames=' + fr());
  });

  console.log('\n== C) 会话 keep_active=false ==');
  await withSession({ keepActive: false }, async (s, fr) => {
    console.log('  建屏 frames=' + fr() + ' ' + JSON.stringify(st()));
    await pressPowerAndWait('C keep_active=false frames=' + fr());
  });

  console.log('\n== D) 会话 + 我们自己点熄屏（cmd display power-off 0） ==');
  await withSession({ keepActive: true }, async (s) => {
    sh('cmd display power-off 0');
    await sleep(3000);
    const a = st();
    console.log('  cmd display power-off 0           ' + JSON.stringify(a));
    sh('cmd display power-reset 0');
    await sleep(2500);
    console.log('  还原                              ' + JSON.stringify(st()));
  });

  console.log('\n最终 ' + JSON.stringify(st()));
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
