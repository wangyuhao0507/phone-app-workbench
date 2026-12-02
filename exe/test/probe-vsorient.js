// 「横屏对某些 App 无效」的取证（用户 m20194：知乎没有横屏选项）。
//
// 现象：同一个请求 2800x1264，WPS 得到 real 2800x1264 rot 0（真横屏），
//       知乎得到 real 1264x2800 rot 3（被它自己掰回竖屏）。
// 要分清这是「App 声明了竖屏」还是「我们参数/时序的问题」。
//
// 查三样设备侧事实，都不依赖我们自己的代码：
//   1) dumpsys package 里该 App 的 screenOrientation（ActivityInfo 声明值）
//   2) dumpsys window 里该 App 窗口的 mRequestedOrientation / requestedWidth/Height
//   3) 建屏瞬间虚拟屏 DisplayInfo 的 real/rotation 变化（是谁把它转回来的）
//
// 用法：node probe-vsorient.js <serial> [adbPort]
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

function vd(id) {
  for (const c of sh('cmd display get-displays').split(/Display id /).slice(1)) {
    const did = Number((c.match(/^(\d+):/) || [])[1]);
    if (did !== id) continue;
    const r = c.match(/real (\d+)[ x]+(\d+)/) || [];
    return { real: r[1] + 'x' + r[2], rot: Number((c.match(/rotation (\d)/) || [])[1]) };
  }
  return null;
}

// mdpi 常量：ActivityInfo.screenOrientation 的数值 → 名字
const SO = {
  0: 'UNSPECIFIED', 1: 'LANDSCAPE', 2: 'PORTRAIT', 3: 'USER', 4: 'BEHIND',
  5: 'SENSOR', 6: 'NOSENSOR', 7: 'SENSOR_LANDSCAPE', 8: 'SENSOR_PORTRAIT',
  9: 'REVERSE_LANDSCAPE', 10: 'REVERSE_PORTRAIT', 11: 'FULL_SENSOR',
  12: 'USER_LANDSCAPE', 13: 'USER_PORTRAIT', 14: 'FULL_USER', 15: 'LOCKED',
  16: 'UNSPECIFIED_NO_SENSOR',
};

function appInfo(pkg) {
  const t = sh('dumpsys package ' + pkg);
  const so = t.match(/screenOrientation=(\d+)/);
  const resize = t.match(/resizeMode=(\d+)/);
  const act = t.match(/Activity Resolver Table:[\s\S]{0,4000}?' + pkg + '/);
  // 主 Activity 声明
  const mainAct = t.match(/android\.intent\.action\.MAIN[\s\S]{0,200}?([a-z0-9_.]+\/[A-Za-z0-9_.$]+)/i);
  return {
    screenOrientation: so ? Number(so[1]) + '(' + (SO[so[1]] || '?') + ')' : null,
    resizeMode: resize ? resize[1] : null,
    mainActivity: mainAct ? mainAct[1] : null,
  };
}
function winInfo(pkg) {
  const t = sh('dumpsys window windows');
  const idx = t.indexOf(pkg);
  if (idx < 0) return null;
  const seg = t.slice(Math.max(0, idx - 600), idx + 400);
  const req = seg.match(/mRequestedOrientation=(\d+)/);
  const wh = seg.match(/Requested w=(\d+) h=(\d+)/);
  const disp = seg.match(/mDisplayId=(\d+)/);
  return {
    requestedOrientation: req ? req[1] : null,
    requested: wh ? wh[1] + 'x' + wh[2] : null,
    displayId: disp ? disp[1] : null,
  };
}

async function run(pkg) {
  console.log('\n===== ' + pkg + ' =====');
  console.log('  package ', JSON.stringify(appInfo(pkg)));
  const s = new Session({
    adb, pkg, label: pkg, orientation: 'landscape',
    vdSizeMode: 'custom', width: 2800, height: 1264, dpi: 560, captureOrientation: '0',
  });
  const logs = [];
  s.on('server-log', (l) => logs.push(l));
  const t0 = Date.now();
  await s.start();
  const startupMs = Date.now() - t0;
  console.log('  建屏后(立即) vd=' + JSON.stringify(vd(s.displayId)) + ' meta=' + s.width + 'x' + s.height);
  for (const ms of [1000, 2000, 4000, 6000]) {
    await sleep(ms === 1000 ? 1000 : 1500);
    console.log('  +' + ms + 'ms      vd=' + JSON.stringify(vd(s.displayId)) + ' meta=' + s.width + 'x' + s.height
      + ' win=' + JSON.stringify(winInfo(pkg)));
  }
  console.log('  启动耗时 ' + startupMs + 'ms');
  console.log('  服务端相关日志：');
  for (const l of logs) {
    if (/New display|display|rotate|orient|resize/i.test(l)) console.log('    ' + l.trim().slice(0, 160));
  }
  await s.stop();
  await sleep(2000);
}

(async () => {
  console.log('物理 ' + sh('wm size').trim().replace(/\n/g, ' / '));
  await run('cn.wps.moffice_eng');   // 有横屏布局
  await run('com.zhihu.android');    // 用户说没有横屏选项
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
