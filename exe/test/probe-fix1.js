// 一次测清三件事（用户 m20121 报的两条）：
//  A) 横屏失败的机制：虚拟屏传进去的宽高，和最终 real（逻辑）尺寸是什么关系，
//     以及它跟「手机主屏当前 rotation」有没有关系。
//  B) 保活（keepAliveTick 那条真实路径）会不会把你按电源键锁掉的屏又点亮。
//  C) 主屏手势区被写成负数坐标之后，有哪条路能把它修回来。
//
// 用法：node probe-fix1.js <serial> [adbPort]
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
  try {
    return execFileSync(ADB, ['-P', String(adbPort), '-s', serial, 'shell', c], { encoding: 'utf8', timeout: 30000 });
  } catch (e) { return String((e.stdout || '') + (e.stderr || '')); }
};

function display0() {
  const d = sh('dumpsys display');
  const base = d.match(/mBaseDisplayInfo=DisplayInfo\{[^}]*?real (\d+) x (\d+)[^}]*?rotation (\d)/);
  const over = d.match(/mOverrideDisplayInfo=DisplayInfo\{[^}]*?real (\d+) x (\d+)[^}]*?rotation (\d)/);
  return {
    base: base ? base[1] + 'x' + base[2] + '@r' + base[3] : null,
    override: over ? over[1] + 'x' + over[2] + '@r' + over[3] : null,
  };
}
function vds() {
  const out = [];
  for (const c of sh('cmd display get-displays').split(/Display id /).slice(1)) {
    const id = (c.match(/^(\d+):/) || [])[1];
    const real = c.match(/real (\d+)[ x]+(\d+)/) || [];
    const rot = (c.match(/rotation (\d)/) || [])[1];
    const dens = (c.match(/density (\d+)/) || [])[1];
    if (/scrcpy/.test(c)) out.push({ id: Number(id), real: real[1] + 'x' + real[2], rot, dens });
  }
  return out;
}
function gesture() {
  const t = sh('dumpsys input 2>/dev/null');
  const m = t.match(/name=GestureNavBottom[^\n]*?touchableRegion=(\[[^\]]*\]\[[^\]]*\](?:\|\[[^\]]*\]\[[^\]]*\])*)/);
  if (!m) return 'not-found';
  const rects = m[1].match(/\[-?\d+,-?\d+\]\[-?\d+,-?\d+\]/g) || [];
  let bottom = 0; let minX = 1e9;
  for (const r of rects) {
    const n = r.match(/-?\d+/g);
    if (n && n.length === 4) {
      const b = parseInt(n[3], 10); if (b > bottom) bottom = b;
      const x = parseInt(n[0], 10); if (x < minX) minX = x;
    }
  }
  return { region: m[1], bottom, minX, healthy: bottom === 2800 && minX >= 0 };
}
function power() {
  const t = sh('dumpsys SurfaceFlinger 2>/dev/null | grep -m1 powerMode=');
  const m = t.match(/powerMode=(\w+)/);
  const w = sh('dumpsys power | grep -m1 mWakefulness=');
  const wm = w.match(/mWakefulness=(\w+)/);
  return (m ? m[1] : '?') + '/' + (wm ? wm[1] : '?');
}

async function createVd(width, height, label) {
  const s = new Session({
    adb, pkg: 'com.zhihu.android', label, orientation: 'portrait',
    vdSizeMode: 'custom', width, height, dpi: 560, captureOrientation: '0',
  });
  await s.start();
  await sleep(3500);
  const r = { req: width + 'x' + height, meta: s.width + 'x' + s.height, id: s.displayId, vds: vds(), d0: display0() };
  await s.stop();
  await sleep(2500);
  return r;
}

(async () => {
  console.log('== 起始 ==');
  console.log('display0       ', JSON.stringify(display0()));
  console.log('vds            ', JSON.stringify(vds()));
  console.log('gesture        ', JSON.stringify(gesture()));
  console.log('power          ', power());

  console.log('\n== A) 虚拟屏宽高 → real 的映射（当前主屏 rotation 见上） ==');
  for (const [w, h] of [[2800, 1264], [1264, 2800]]) {
    const r = await createVd(w, h, 'A' + w);
    console.log(JSON.stringify(r));
  }

  console.log('\n== C) 修手势区：几条候选路 ==');
  console.log('before         ', JSON.stringify(gesture()));
  const navMode = sh('settings get secure navigation_mode').trim();
  console.log('navigation_mode', navMode);
  // C1: 切三键再切回手势
  sh('settings put secure navigation_mode 0');
  await sleep(3000);
  console.log('C1 三键        ', JSON.stringify(gesture()));
  sh('settings put secure navigation_mode ' + navMode);
  await sleep(4000);
  console.log('C1 切回手势    ', JSON.stringify(gesture()));
  // C2: 旋转主屏（0 → 1 → 0）
  sh('settings put system accelerometer_rotation 1; settings put system user_rotation 1');
  await sleep(2500);
  console.log('C2 转到横屏    ', JSON.stringify(gesture()), JSON.stringify(display0()));
  sh('settings put system user_rotation 0');
  await sleep(3000);
  console.log('C2 转回竖屏    ', JSON.stringify(gesture()), JSON.stringify(display0()));
  // C3: wm size 抖一下
  sh('wm size 1200x2800');
  await sleep(2000);
  sh('wm size reset');
  await sleep(3000);
  console.log('C3 wm size     ', JSON.stringify(gesture()), JSON.stringify(display0()));

  console.log('\n== B) 保活会不会点亮你按电源键锁的屏 ==');
  console.log('power now      ', power());
  sh('input keyevent 26');
  await sleep(2000);
  console.log('刚按电源       ', power());
  // 模拟真实 keepAliveTick：只看「powerMode 不是 On 且最近没有帧」
  // （这里直接把 scrcpy 会话建起来，让帧真的在流，然后按电源键看保活会不会点）
  const s2 = new Session({
    adb, pkg: 'com.zhihu.android', label: 'B', orientation: 'portrait',
    vdSizeMode: 'follow', width: 0, height: 0, dpi: 560, captureOrientation: '0',
  });
  let frames = 0;
  s2.on('frame', () => { frames++; });
  await s2.start();
  await sleep(4000);
  const f1 = frames;
  sh('input keyevent 26');
  await sleep(12000);   // 跨过两轮 5 秒保活窗口
  const f2 = frames;
  console.log('锁屏后 12 秒   power=' + power() + ' frames ' + f1 + '->' + f2);
  await s2.stop();
  await sleep(1500);

  console.log('\n== 收尾 ==');
  sh('input keyevent 224');
  await sleep(1200);
  console.log('display0       ', JSON.stringify(display0()));
  console.log('vds            ', JSON.stringify(vds()));
  console.log('gesture        ', JSON.stringify(gesture()));
  console.log('power          ', power());
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
