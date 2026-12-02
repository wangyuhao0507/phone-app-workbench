// 手势区污染：能不能稳定复现，以及哪条修法真管用。
//
// 上一轮抓到的坏状态（用户 m20121「后台时候还是影响到我手机上的操作」最可能的形态）：
//   GestureNavBottom touchableRegion =
//     [-1536,0][-1396,140] | [-1536,140][-1459,1124] | [-1536,1124][-1396,1264]
//   -1536 = -(2800-1264)：按 2800 宽的横屏算出来的区域，贴到 1264 宽的竖屏上，
//   整块跑到屏幕左边外面 —— 用户左右边缘划返回会失灵。
//
// 本探针要回答三件事：
//   1) 我们的虚拟屏（尺寸≠物理屏）建/关，会不会把它写坏
//   2) 电池/睡眠唤醒之后会不会坏
//   3) 真坏了之后：wm size 抖一下 / 切导航模式 / am crash / 旋转 哪条能修
//
// 判据（都在设备侧取，不信我们自己报的数）：
//   healthy = 有矩形 && 所有矩形 minX>=0 && maxX<=物理宽+40 && bottom==物理高
//
// 用法：node probe-gesture2.js <serial> [adbPort]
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
const W = 1264;
const H = 2800;

// 关键：矩形可能带负号，正则必须认负号（screen.js 里那条不认，是个真 bug）
function g() {
  const t = sh('dumpsys input 2>/dev/null');
  const m = t.match(/name=GestureNavBottom[^\n]*?touchableRegion=(\[[^\]]*\]\[[^\]]*\](?:\|\[[^\]]*\]\[[^\]]*\])*)/);
  if (!m) {
    // <empty> 也算一种状态：手势条没注册输入窗口（三键导航 / 刚唤醒）
    const e = /name=GestureNavBottom[^\n]*?touchableRegion=<empty>/.test(t);
    return { st: e ? 'EMPTY' : 'NONE' };
  }
  const rects = m[1].match(/\[-?\d+,-?\d+\]\[-?\d+,-?\d+\]/g) || [];
  let bottom = 0; let minX = 1e9; let maxX = -1e9;
  for (const r of rects) {
    const n = r.match(/-?\d+/g);
    if (n && n.length === 4) {
      bottom = Math.max(bottom, +n[3]);
      minX = Math.min(minX, +n[0]);
      maxX = Math.max(maxX, +n[2]);
    }
  }
  const healthy = rects.length > 0 && minX >= 0 && maxX <= W + 40 && bottom === H;
  return { st: healthy ? 'OK' : 'BAD', n: rects.length, bottom, minX, maxX, region: m[1] };
}
const show = (tag) => console.log('  ' + tag.padEnd(26) + JSON.stringify(g()));

async function withVd(w, h, tag, fn) {
  const s = new Session({
    adb, pkg: 'com.zhihu.android', label: tag, orientation: 'portrait',
    vdSizeMode: 'custom', width: w, height: h, dpi: 560, captureOrientation: '0',
  });
  await s.start();
  await sleep(4000);
  if (fn) await fn(s);
  await s.stop();
  await sleep(2500);
}

(async () => {
  console.log('== 起始 ==');
  show('before');

  console.log('\n== 1) 各种虚拟屏尺寸建/关 ==');
  for (const [w, h, tag] of [[1264, 2800, '物理同尺寸'], [800, 1800, '比物理小'], [2800, 1264, '横屏'], [2022, 2800, '比物理宽']]) {
    await withVd(w, h, tag, async (s) => show('建屏中 ' + tag));
    show('关窗后 ' + tag);
  }

  console.log('\n== 2) 睡眠唤醒之后 ==');
  sh('input keyevent 224');
  await sleep(1200);
  sh('input keyevent 26');
  await sleep(4000);
  show('刚睡下');
  sh('input keyevent 224');
  await sleep(3000);
  show('唤醒后');

  console.log('\n== 3) 如果坏了，哪条修法管用 ==');
  if (g().st === 'OK') {
    console.log('  当前是好的，跳过（但下面仍把每条修法跑一遍看会不会把它弄坏）');
  }
  const tryFix = async (name, fn) => {
    const before = g().st;
    await fn();
    await sleep(3500);
    const after = g();
    console.log('  ' + name.padEnd(22) + before + ' → ' + after.st + (after.st === 'OK' && before !== 'OK' ? '  ✅修好' : ''));
  };
  await tryFix('wm size 抖一下', async () => { sh('wm size 1200x2800'); await sleep(1800); sh('wm size reset'); });
  await tryFix('切三键再切回', async () => {
    const m = sh('settings get secure navigation_mode').trim();
    sh('settings put secure navigation_mode 0'); await sleep(2600);
    sh('settings put secure navigation_mode ' + m);
  });
  await tryFix('am crash SystemUI', async () => { sh('am crash --user 0 com.android.systemui'); await sleep(9000); });
  await tryFix('关屏再开屏', async () => {
    sh('input keyevent 26'); await sleep(3000); sh('input keyevent 224');
  });

  console.log('\n== 收尾 ==');
  sh('input keyevent 224');
  await sleep(1500);
  show('final');
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
