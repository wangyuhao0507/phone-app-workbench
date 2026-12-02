// 分辨「横屏失败」到底是哪一层的问题（用户 m20194：知乎没有横屏选项）。
//
// 三组对照，同一台真机、同一时刻：
//   WPS（有横屏布局）  请求横尺寸 → 虚拟屏是否真的建成横的、会话 meta 是否横的
//   知乎（竖屏 App）   请求横尺寸 → 同上，并量「App 在横屏里占多宽」
//
// 判据全部取自设备侧，不看我们自己报的数字：
//   cmd display get-displays 的 real / rotation
//   dumpsys activity 的 mCurrentConfig 宽高（App 实际拿到的像素）
//
// 用法：node probe-orient.js <serial> [adbPort]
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
    return { id: did, real: r[1] + 'x' + r[2], rot: Number((c.match(/rotation (\d)/) || [])[1]) };
  }
  return null;
}
function appCfg(pkg) {
  const t = sh('dumpsys activity ' + pkg);
  const m = t.match(/mCurrentConfig=\{[^}]*?sw(\d+)dp w(\d+)dp h(\d+)dp[^}]*?(\d+)dpi/);
  const b = t.match(/mBounds=Rect\((-?\d+), (-?\d+) - (-?\d+), (-?\d+)\)/);
  return {
    cfg: m ? { sw: +m[1], w: +m[2], h: +m[3], dpi: +m[4] } : null,
    bounds: b ? { l: +b[1], t: +b[2], r: +b[3], b: +b[4], w: +b[3] - +b[1], h: +b[4] - +b[2] } : null,
  };
}

async function run(pkg, label, w, h) {
  const s = new Session({
    adb, pkg, label, orientation: 'landscape',
    vdSizeMode: 'custom', width: w, height: h, dpi: 560, captureOrientation: '0',
  });
  await s.start();
  await sleep(5000);
  const meta = s.width + 'x' + s.height;
  const id = s.displayId;
  const d = vd(id);
  const a = appCfg(pkg);
  console.log(label.padEnd(8) + ' 请求 ' + (w + 'x' + h) + ' → 会话meta ' + meta.padEnd(10)
    + ' 虚拟屏 ' + JSON.stringify(d) + ' App ' + JSON.stringify(a));
  await s.stop();
  await sleep(2000);
  return { label, meta, d, a };
}

(async () => {
  const phys = sh('wm size').match(/(\d+)x(\d+)/);
  console.log('物理', phys[0]);
  console.log('\n== 请求横尺寸 ' + Math.max(+phys[1], +phys[2]) + 'x' + Math.min(+phys[1], +phys[2]) + ' ==');
  await run('cn.wps.moffice_eng', 'WPS', Math.max(+phys[1], +phys[2]), Math.min(+phys[1], +phys[2]));
  await run('com.zhihu.android', '知乎', Math.max(+phys[1], +phys[2]), Math.min(+phys[1], +phys[2]));
  console.log('\n== 请求竖尺寸 ' + Math.min(+phys[1], +phys[2]) + 'x' + Math.max(+phys[1], +phys[2]) + '（对照） ==');
  await run('cn.wps.moffice_eng', 'WPS竖', Math.min(+phys[1], +phys[2]), Math.max(+phys[1], +phys[2]));
  console.log('\n收尾 vd=' + JSON.stringify(sh('cmd display get-displays').match(/Display id/g) ? 'clean' : '?'));
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
