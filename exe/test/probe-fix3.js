// 机制追查（用户 m20121 两条报障）。三组对照，每组都把「主屏当前方向」和「手势区」
// 一起记下来 —— 上一轮 probe-gesture-flex 的判据有缺陷：它只比字符串变没变，
// 而主屏本身在横屏时 GestureNavBottom 的坐标就是另一套，会被误判成「污染」或「没污染」。
//
//  A) 主屏竖 / 横 两种状态下，请求 2800x1264（横）与 1264x2800（竖）分别得到什么
//  B) 虚拟屏尺寸 ≠ 主屏尺寸时，主屏手势区到底有没有被写坏（关窗后恢不恢复）
//  C) 修手势区唯一有效手段验证（wm size 抖一下）
//
// 用法：node probe-fix3.js <serial> [adbPort]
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

// display 0 的真实尺寸与旋转：从 cmd display get-displays 里取（比 dumpsys 的嵌套 JSON 好解析）
function d0() {
  for (const c of sh('cmd display get-displays').split(/Display id /).slice(1)) {
    const id = (c.match(/^(\d+):/) || [])[1];
    if (id !== '0') continue;
    const r = c.match(/real (\d+)[ x]+(\d+)/) || [];
    return { real: r[1] + 'x' + r[2], rot: Number((c.match(/rotation (\d)/) || [])[1]) };
  }
  return { real: null, rot: null };
}
function vds() {
  const out = [];
  for (const c of sh('cmd display get-displays').split(/Display id /).slice(1)) {
    if (!/scrcpy/.test(c)) continue;
    const id = (c.match(/^(\d+):/) || [])[1];
    const r = c.match(/real (\d+)[ x]+(\d+)/) || [];
    const modes = (c.match(/modes \[([^\]]*)\]/) || [])[1] || '';
    const mw = (modes.match(/width=(\d+), height=(\d+)/) || []);
    out.push({ id: Number(id), real: r[1] + 'x' + r[2], rot: Number((c.match(/rotation (\d)/) || [])[1]), mode: mw[1] ? mw[1] + 'x' + mw[2] : null });
  }
  return out;
}
function g() {
  const t = sh('dumpsys input 2>/dev/null');
  const m = t.match(/name=GestureNavBottom[^\n]*?touchableRegion=(\[[^\]]*\]\[[^\]]*\](?:\|\[[^\]]*\]\[[^\]]*\])*)/);
  if (!m) return { st: 'none' };
  const rects = m[1].match(/\[-?\d+,-?\d+\]\[-?\d+,-?\d+\]/g) || [];
  let bottom = 0; let minX = 1e9; let maxX = -1e9; let minY = 1e9;
  for (const r of rects) {
    const n = r.match(/-?\d+/g);
    if (n && n.length === 4) {
      bottom = Math.max(bottom, +n[3]);
      minX = Math.min(minX, +n[0]); maxX = Math.max(maxX, +n[2]); minY = Math.min(minY, +n[1]);
    }
  }
  return { st: 'ok', bottom, minX, maxX, minY };
}
const setPortrait = () => { sh('settings put system accelerometer_rotation 0; settings put system user_rotation 0'); };
const setLandscape = () => { sh('settings put system accelerometer_rotation 0; settings put system user_rotation 1'); };

async function tryVd(w, h, tag) {
  const s = new Session({ adb, pkg: 'com.zhihu.android', label: tag, orientation: 'portrait', captureOrientation: '0', vdSizeMode: 'custom', width: w, height: h, dpi: 560 });
  await s.start();
  await sleep(3500);
  const r = { tag, req: w + 'x' + h, meta: s.width + 'x' + s.height, vd: vds(), d0: d0(), gDuring: g() };
  await s.stop();
  await sleep(2500);
  r.gAfter = g();
  return r;
}

(async () => {
  console.log('===== A) 主屏方向 × 请求 =====');
  for (const [orient, fn] of [['竖', setPortrait], ['横', setLandscape]]) {
    fn();
    await sleep(3000);
    console.log('\n-- 主屏' + orient + ' 时 d0=' + JSON.stringify(d0()));
    console.log('   空闲手势 ' + JSON.stringify(g()));
    for (const [w, h] of [[2800, 1264], [1264, 2800]]) {
      const r = await tryVd(w, h, orient + w);
      console.log('   请求 ' + (w + 'x' + h).padEnd(10) + ' → ' + JSON.stringify(r.vd));
      console.log('      meta=' + r.meta + '  建屏中手势 ' + JSON.stringify(r.gDuring) + '  关窗后 ' + JSON.stringify(r.gAfter));
    }
  }

  console.log('\n===== B) 主屏竖屏下，虚拟屏小于主屏（最可能污染）=====');
  setPortrait();
  await sleep(3000);
  console.log('空闲 d0=' + JSON.stringify(d0()) + ' 手势 ' + JSON.stringify(g()));
  {
    const r = await tryVd(800, 1800, 'B-small');
    console.log('请求 800x1800 → ' + JSON.stringify(r.vd));
    console.log('  建屏中手势 ' + JSON.stringify(r.gDuring));
    console.log('  关窗后   ' + JSON.stringify(r.gAfter) + '  d0=' + JSON.stringify(d0()));
  }

  console.log('\n===== C) 修复手段：wm size 抖一下 =====');
  console.log('before   ' + JSON.stringify(g()));
  sh('wm size 1200x2800');
  await sleep(2000);
  console.log('抖一下   ' + JSON.stringify(g()));
  sh('wm size reset');
  await sleep(3000);
  console.log('reset后  ' + JSON.stringify(g()) + ' d0=' + JSON.stringify(d0()));

  console.log('\n===== 收尾 =====');
  sh('settings put system accelerometer_rotation 1');
  await sleep(2000);
  console.log('d0=' + JSON.stringify(d0()) + ' vd=' + JSON.stringify(vds()) + ' 手势 ' + JSON.stringify(g()));
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
