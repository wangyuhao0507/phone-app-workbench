// 两个真 bug 的机制追查（用户 m20121「横屏没成功」+「后台影响我手机操作」）：
//  A) 怎么才能拿到 real 是横的虚拟屏（请求宽高 vs 主屏 rotation vs flex resize）
//  B) 虚拟屏到底会不会污染主屏手势区（上一轮 probe-gesture-flex 的判据有问题：
//     它只比字符串「变没变」，如果建屏前就已经是坏的，那"没变"反而被判成"没污染"）
//
// 用法：node probe-fix2.js <serial> [adbPort]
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
function d0() {
  const d = sh('dumpsys display');
  const b = d.match(/mBaseDisplayInfo=DisplayInfo\{[\s\S]{0,3000}?real (\d+) x (\d+)[\s\S]{0,3000}?rotation (\d)/);
  const o = d.match(/mOverrideDisplayInfo=DisplayInfo\{[\s\S]{0,3000}?real (\d+) x (\d+)[\s\S]{0,3000}?rotation (\d)/);
  return { base: b ? b[1] + 'x' + b[2] + '@r' + b[3] : '?', over: o ? o[1] + 'x' + o[2] + '@r' + o[3] : '?' };
}
function vds() {
  const out = [];
  for (const c of sh('cmd display get-displays').split(/Display id /).slice(1)) {
    if (!/scrcpy/.test(c)) continue;
    const id = (c.match(/^(\d+):/) || [])[1];
    const r = c.match(/real (\d+)[ x]+(\d+)/) || [];
    out.push({ id: Number(id), real: r[1] + 'x' + r[2], rot: (c.match(/rotation (\d)/) || [])[1] });
  }
  return out;
}
function g() {
  const t = sh('dumpsys input 2>/dev/null');
  const m = t.match(/name=GestureNavBottom[^\n]*?touchableRegion=(\[[^\]]*\]\[[^\]]*\](?:\|\[[^\]]*\]\[[^\]]*\])*)/);
  if (!m) return { st: 'not-found' };
  const rects = m[1].match(/\[-?\d+,-?\d+\]\[-?\d+,-?\d+\]/g) || [];
  let bottom = 0; let minX = 1e9; let maxX = -1e9;
  for (const r of rects) {
    const n = r.match(/-?\d+/g);
    if (n && n.length === 4) {
      bottom = Math.max(bottom, parseInt(n[3], 10));
      minX = Math.min(minX, parseInt(n[0], 10));
      maxX = Math.max(maxX, parseInt(n[2], 10));
    }
  }
  const phys = { w: 1264, h: 2800 };
  // 健康 = 底边落在物理屏底部、x 落在 [0, 物理宽]
  const healthy = bottom === phys.h && minX >= 0 && maxX <= phys.w + 40;
  return { st: healthy ? 'OK' : 'BAD', bottom, minX, maxX, region: m[1] };
}
function repairByWmSize() {
  sh('wm size 1200x2800');
  sh2();
  sh('wm size reset');
  sh2(2500);
}
function sh2(ms) {
  const t = Date.now();
  while (Date.now() - t < (ms || 1200)) { /* busy wait，探针里图省事 */ }
}

async function mk(opts, tag) {
  const s = new Session({ adb, pkg: 'com.zhihu.android', label: tag, orientation: 'portrait', captureOrientation: '0', dpi: 560, ...opts });
  await s.start();
  await sleep(3500);
  const r = { tag, req: opts.width + 'x' + opts.height, flex: !!opts.flexDisplay, meta: s.width + 'x' + s.height, vd: vds(), d0: d0(), g: g(), id: s.displayId };
  return { s, r };
}

(async () => {
  console.log('== 起始 ==');
  console.log('display0', JSON.stringify(d0()), 'vd', JSON.stringify(vds()));
  console.log('gesture ', JSON.stringify(g()));

  console.log('\n== A1) 主屏当前方向下，请求 2800x1264（横） ==');
  {
    const { s, r } = await mk({ vdSizeMode: 'custom', width: 2800, height: 1264 }, 'A1');
    console.log(JSON.stringify(r));
    console.log('--- 建屏期间手势 ---', JSON.stringify(g()));
    await s.stop(); await sleep(2500);
    console.log('--- 关窗后手势 ---', JSON.stringify(g()));
  }

  console.log('\n== A2) flex + 先竖后 resize 到横 ==');
  {
    const { s, r } = await mk({ vdSizeMode: 'custom', width: 1264, height: 2800, flexDisplay: true }, 'A2');
    console.log('建屏', JSON.stringify(r));
    s.resizeDisplay(2800, 1264);
    await sleep(5000);
    console.log('resize后', JSON.stringify({ vd: vds(), d0: d0(), g: g(), meta: s.width + 'x' + s.height }));
    await s.stop(); await sleep(2500);
    console.log('关窗后手势', JSON.stringify(g()));
  }

  console.log('\n== A3) 先把主屏转成竖（user_rotation 0），再请求 2800x1264 ==');
  sh('settings put system accelermeter_rotation 0 2>/dev/null; settings put system accelerometer_rotation 0; settings put system user_rotation 0');
  await sleep(3000);
  console.log('主屏', JSON.stringify(d0()));
  {
    const { s, r } = await mk({ vdSizeMode: 'custom', width: 2800, height: 1264 }, 'A3');
    console.log(JSON.stringify(r));
    await s.stop(); await sleep(2500);
    console.log('关窗后手势', JSON.stringify(g()));
  }

  console.log('\n== B) 手势区修复手段（wm size 抖动）连做两次 ==');
  for (let i = 1; i <= 2; i++) {
    repairByWmSize();
    console.log('第' + i + '次后', JSON.stringify(g()), JSON.stringify(d0()));
  }

  console.log('\n== 收尾 ==');
  sh('settings put system accelerometer_rotation 1');
  await sleep(1500);
  console.log('display0', JSON.stringify(d0()), 'vd', JSON.stringify(vds()));
  console.log('gesture ', JSON.stringify(g()));
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
