// 知乎到底什么时候是横屏？（承接 probe-vsorient 与 orient-ui 两次结果矛盾）
//
// probe-vsorient 里知乎建屏瞬间就是 1264x2800 rot3（竖）；
// orient-ui 走产品路径这次却是 2800x1264（横）。
// 差异不能靠猜，每 2 秒同时采三样：
//   1) 会话 meta（服务端认的尺寸）
//   2) 手机侧虚拟屏 real/rotation
//   3) App 拿到的 mCurrentConfig（sw/w/h/dpi）
// 并对比「一个 Session 就开 App」vs「先开屏、等一会再 start-app」。
//
// 用法：node probe-zhihu-orient.js <serial> [adbPort]
const path = require('path');
const { execFileSync } = require('child_process');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');

const serial = process.argv[2];
const adbPort = Number(process.argv[3] || 5038);
const ADB = path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c) => {
  try { return execFileSync(ADB, ['-P', String(adbPort), '-s', serial, 'shell', c], { encoding: 'utf8', timeout: 30000 }); }
  catch (e) { return String((e.stdout || '') + (e.stderr || '')); }
};

function vd(id) {
  for (const c of sh('cmd display get-displays').split(/Display id /).slice(1)) {
    if (Number((c.match(/^(\d+):/) || [])[1]) !== id) continue;
    const r = c.match(/real (\d+)[ x]+(\d+)/) || [];
    return { real: r[1] + 'x' + r[2], rot: Number((c.match(/rotation (\d)/) || [])[1]) };
  }
  return null;
}
function appCfg(pkg) {
  const t = sh('dumpsys activity ' + pkg);
  const m = t.match(/mCurrentConfig=\{[^}]*\}/);
  if (!m) return null;
  const cf = m[0];
  const g = (k) => (cf.match(new RegExp(k + '=(\\d+)')) || [])[1];
  return { sw: g('sw'), w: g('w'), h: g('h'), dpi: g('dpi') };
}

async function watch(label, pkg, opts) {
  console.log('\n===== ' + label + ' =====');
  const adb = new Adb({ serial, port: adbPort, vendorDir: path.join(__dirname, '..', 'vendor') });
  const s = new Session(Object.assign({ adb, pkg, label: pkg }, opts));
  const logs = [];
  s.on('server-log', (l) => logs.push(l));
  const t0 = Date.now();
  await s.start();
  console.log('  start 用时 ' + (Date.now() - t0) + 'ms, meta=' + s.width + 'x' + s.height
    + ' rejected=' + (s.orientationRejected === true) + ' vdBase=' + JSON.stringify(s.vdBase));
  for (let i = 1; i <= 6; i++) {
    await sleep(2000);
    console.log('  +' + (i * 2) + 's  meta=' + s.width + 'x' + s.height
      + '  vd=' + JSON.stringify(vd(s.displayId))
      + '  cfg=' + JSON.stringify(appCfg(pkg)));
  }
  console.log('  rejected=' + (s.orientationRejected === true));
  console.log('  日志：');
  for (const l of logs) if (/New display|Starting app|display/i.test(l)) console.log('    ' + l.trim().slice(0, 150));
  await s.stop();
  await sleep(2500);
}

(async () => {
  console.log('物理 ' + sh('wm size').trim().replace(/\n/g, ' / ') + '  密度 ' + sh('wm density').trim().replace(/\n/g, ' / '));
  // 同一组参数，两次：A 直接开（和产品一致）；B 用 follow（不给尺寸，让服务端跟随）
  await watch('A 知乎 custom 2800x1264（产品横屏参数）', 'com.zhihu.android',
    { orientation: 'landscape', vdSizeMode: 'custom', width: 2800, height: 1264, dpi: 560 });
  await watch('B 知乎 follow + landscape', 'com.zhihu.android', { orientation: 'landscape', vdSizeMode: 'follow' });
  await watch('C WPS custom 2800x1264（对照）', 'cn.wps.moffice_eng',
    { orientation: 'landscape', vdSizeMode: 'custom', width: 2800, height: 1264, dpi: 560 });
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL ' + e.message); process.exitCode = 1; });
