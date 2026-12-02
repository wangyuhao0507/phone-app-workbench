// 查「后台还在影响我手机上的操作」（用户 m20121-2）。
//
// 三个嫌疑，逐个量：
//  1) 保活会不会把你按电源键锁的屏点亮（keepAliveTick 的 ensureAwake 路径）
//  2) 主屏方向变化 + 虚拟屏并存时，主屏手势区（GestureNavBottom）会不会被写坏
//  3) 写坏之后有哪条路能修回（wm size 抖一下 vs 切导航模式 vs 旋转）
//
// 全部用设备侧数字判定，不用我们自己报的值：
//   手势健康 = GestureNavBottom 底边落在物理屏底部、x 落在 [0, 物理宽]
//
// 用法：node probe-background.js <serial> [adbPort]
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

const PHYS_W = 1264;
const PHYS_H = 2800;

function d0() {
  for (const c of sh('cmd display get-displays').split(/Display id /).slice(1)) {
    const id = (c.match(/^(\d+):/) || [])[1];
    if (id !== '0') continue;
    const r = c.match(/real (\d+)[ x]+(\d+)/) || [];
    return { real: r[1] + 'x' + r[2], rot: Number((c.match(/rotation (\d)/) || [])[1]) };
  }
  return { real: null, rot: null };
}
function g() {
  const t = sh('dumpsys input 2>/dev/null');
  const m = t.match(/name=GestureNavBottom[^\n]*?touchableRegion=(\[[^\]]*\]\[[^\]]*\](?:\|\[[^\]]*\]\[[^\]]*\])*)/);
  if (!m) return { st: 'none' };
  const rects = m[1].match(/\[-?\d+,-?\d+\]\[-?\d+,-?\d+\]/g) || [];
  let bottom = 0; let minX = 1e9; let maxX = -1e9;
  for (const r of rects) {
    const n = r.match(/-?\d+/g);
    if (n && n.length === 4) {
      bottom = Math.max(bottom, +n[3]);
      minX = Math.min(minX, +n[0]); maxX = Math.max(maxX, +n[2]);
    }
  }
  // 主屏横屏时手势区底边应该贴 2800 还是 1264？看主屏 real 哪边是长边。
  const d = d0();
  const okBottom = d.rot === 1 || d.rot === 3 ? (bottom === PHYS_W || bottom === PHYS_H) : bottom === PHYS_H;
  const healthy = okBottom && minX >= 0 && maxX <= PHYS_W + 40;
  return { st: healthy ? 'OK' : 'BAD', bottom, minX, maxX, region: m[1] };
}
function power() {
  const sf = sh('dumpsys SurfaceFlinger 2>/dev/null | grep -m1 powerMode=').match(/powerMode=(\w+)/);
  const pw = sh('dumpsys power');
  const wake = pw.match(/mWakefulness=(\w+)/);
  const reason = pw.match(/mLastSleepReason=(\w+)/) || pw.match(/mLastSleepReason=([^\n]+)/);
  const why = pw.match(/mWakeLockSummary=[^\n]*/);
  return {
    powerMode: sf ? sf[1] : '?',
    wakefulness: wake ? wake[1] : '?',
    sleepReason: reason ? reason[1].trim() : null,
    wakeLock: why ? why[0].trim() : null,
  };
}

async function withSession(pkg, w, h, fn) {
  const s = new Session({
    adb, pkg, label: 'BG', orientation: 'portrait',
    vdSizeMode: 'custom', width: w, height: h, dpi: 560, captureOrientation: '0',
  });
  let frames = 0;
  s.on('frame', () => { frames++; });
  await s.start();
  await sleep(4000);
  const out = await fn(s, () => frames);
  await s.stop();
  await sleep(2000);
  return out;
}

(async () => {
  console.log('== 起始 ==');
  console.log('d0      ', JSON.stringify(d0()));
  console.log('gesture ', JSON.stringify(g()));
  console.log('power   ', JSON.stringify(power()));

  console.log('\n== 1) 保活会不会点亮你按电源键锁的屏 ==');
  await withSession('com.zhihu.android', 1264, 2800, async (s, fr) => {
    console.log('  建屏后 frames=' + fr() + ' power=' + JSON.stringify(power()));
    sh('input keyevent 26');            // 按电源键 = 用户主动锁屏
    await sleep(3000);
    const p1 = power();
    const f1 = fr();
    console.log('  锁屏后 power=' + JSON.stringify(p1) + ' frames=' + f1);
    // 再等 12 秒（跨两轮 5 秒保活窗口），看它有没有自己去点亮
    await sleep(12000);
    const p2 = power();
    console.log('  等 12 秒 power=' + JSON.stringify(p2) + ' frames=' + fr()
      + '  → ' + (p2.powerMode === 'On' && p1.powerMode !== 'On' ? '【被我们点亮了】' : '没被动'));
  });

  console.log('\n== 2) 主屏旋转 + 虚拟屏并存 → 手势区 ==');
  console.log('  旋转前 d0=' + JSON.stringify(d0()) + ' gesture=' + JSON.stringify(g()));
  await withSession('cn.wps.moffice_eng', 1264, 2800, async (s) => {
    console.log('  建屏后 gesture=' + JSON.stringify(g()));
    sh('settings put system accelerometer_rotation 1; settings put system user_rotation 1');
    await sleep(4000);
    console.log('  主屏转横后 d0=' + JSON.stringify(d0()) + ' gesture=' + JSON.stringify(g()));
    sh('settings put system user_rotation 0');
    await sleep(4000);
    console.log('  主屏转回竖 d0=' + JSON.stringify(d0()) + ' gesture=' + JSON.stringify(g()));
  });
  console.log('  关窗后 gesture=' + JSON.stringify(g()));

  console.log('\n== 3) 修手势区的候选路 ==');
  console.log('  before    ' + JSON.stringify(g()));
  sh('wm size 1200x2800');
  await sleep(1800);
  sh('wm size reset');
  await sleep(3000);
  console.log('  wm size   ' + JSON.stringify(g()));

  console.log('\n== 收尾 ==');
  sh('input keyevent 224');
  sh('settings put system accelerometer_rotation 1');
  await sleep(2000);
  console.log('d0      ', JSON.stringify(d0()));
  console.log('gesture ', JSON.stringify(g()));
  console.log('power   ', JSON.stringify(power()));
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
