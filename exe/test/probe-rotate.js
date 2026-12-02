// 查「后台还影响手机操作」最像的那个机制：主屏旋转后手势区被写坏。
//
// 起因：本轮开头实测到主屏处于横屏态时，GestureNavBottom 的 touchableRegion 是
//   [-1536,0][-1396,140] | [-1536,140][-1459,1124] | [-1536,1124][-1396,1264]
// 全是负坐标 —— 那意味着主屏的「左/右边缘返回手势」整个落在屏幕外面，
// 用户在自己手机上划返回会失灵。这就是「影响我手机操作」最直接的形态。
//
// 现在要分清：这是我们造成的，还是手机自己旋转就会这样。
//   1) 完全没有我们的会话，把手机转成横屏 → 手势区怎么样
//   2) 有我们的会话，同样转横屏 → 手势区怎么样
//   3) 转回竖屏，各自恢不恢复
//
// 用法：node probe-rotate.js <serial> [adbPort]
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
  let bottom = 0, minX = 1e9, maxX = -1e9, maxY = -1e9;
  for (const r of rects) {
    const n = r.match(/-?\d+/g);
    if (n && n.length === 4) {
      bottom = Math.max(bottom, +n[3]);
      minX = Math.min(minX, +n[0]);
      maxX = Math.max(maxX, +n[2]);
      maxY = Math.max(maxY, +n[3]);
    }
  }
  const bad = minX < 0 || maxX <= 0 || maxY <= 0;
  return { st: bad ? 'BAD(负坐标/在屏外)' : 'ok', bottom, minX, maxX, region: m[1] };
}
const rot = {
  portrait: () => { sh('settings put system accelerometer_rotation 0; settings put system user_rotation 0'); },
  landscape: () => { sh('settings put system accelerometer_rotation 0; settings put system user_rotation 1'); },
  auto: () => { sh('settings put system accelerometer_rotation 1'); },
};

async function round(tag, withSession) {
  let s = null;
  if (withSession) {
    s = new Session({ adb, pkg: 'com.zhihu.android', label: tag, orientation: 'portrait', vdSizeMode: 'follow', width: 0, height: 0, dpi: 560, captureOrientation: '0' });
    await s.start();
    await sleep(4000);
  }
  rot.portrait(); await sleep(3500);
  console.log('\n[' + tag + '] 竖屏  d0=' + JSON.stringify(d0()) + ' 手势 ' + JSON.stringify(g()));
  rot.landscape(); await sleep(4500);
  console.log('[' + tag + '] 横屏  d0=' + JSON.stringify(d0()) + ' 手势 ' + JSON.stringify(g()));
  rot.portrait(); await sleep(4500);
  console.log('[' + tag + '] 转回  d0=' + JSON.stringify(d0()) + ' 手势 ' + JSON.stringify(g()));
  if (s) { await s.stop(); await sleep(2500); console.log('[' + tag + '] 关窗  d0=' + JSON.stringify(d0()) + ' 手势 ' + JSON.stringify(g())); }
}

(async () => {
  rot.auto();
  await sleep(2000);
  console.log('起始 d0=' + JSON.stringify(d0()) + ' 手势 ' + JSON.stringify(g()));

  await round('A 无我们的会话', false);
  await round('B 有我们的会话', true);

  console.log('\n== 收尾 ==');
  rot.auto();
  await sleep(2500);
  console.log('d0=' + JSON.stringify(d0()) + ' 手势 ' + JSON.stringify(g()));
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
