// flex 屏 resize 会不会污染主屏手势区（b98 记录过的老问题）。
//
// 背景：虚拟屏尺寸 ≠ 物理屏尺寸时，SystemUI 会把 displayId=0 的
// GestureNavBottom.touchableRegion 按虚拟屏尺寸重算并写死、关窗也不恢复
// （用户 m07244 报过「连接后手势返回/上滑失效」）。
// follow 模式（不指定宽高）是唯一确认不污染的形态。
//
// flex 必须给显式尺寸，所以这条风险必须重新量：
//   1) flex 建成物理屏尺寸 → 手势区有没有变
//   2) flex resize 到别的尺寸 → 手势区有没有变
//   3) 关窗后 → 手势区恢复没有
// 用法：node probe-gesture-flex.js <serial> [adbPort]
const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');
const Screen = require('../src/main/screen.js').Screen;

const serial = process.argv[2];
const adbPort = Number(process.argv[3] || 5038);
const adb = new Adb({ serial, port: adbPort, vendorDir: path.join(__dirname, '..', 'vendor') });
const sc = new Screen({ adb });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

const show = (tag, g) => console.log(tag.padEnd(22), JSON.stringify(g && g.region ? g.region : g));

(async () => {
  const phys = await sc.physicalSize();
  console.log('physical:', JSON.stringify(phys));

  show('before', await sc.gestureRegion());

  const s = new Session({
    adb, pkg: 'com.zhihu.android', label: '知乎', orientation: 'portrait',
    flexDisplay: true, vdSizeMode: 'custom', width: phys.width, height: phys.height, dpi: phys.dpi,
  });
  s.on('server-log', (l) => { if (process.env.V) process.stdout.write('[srv] ' + l); });
  await s.start();
  await sleep(4000);
  console.log('created flex at physical size', s.width + 'x' + s.height, 'displayId=' + s.displayId);
  show('after create', await sc.gestureRegion());

  console.log('--- resize to half ---');
  s.resizeDisplay(Math.round(phys.width / 2), Math.round(phys.height / 2));
  await sleep(5000);
  show('after resize', await sc.gestureRegion());

  console.log('--- resize back ---');
  s.resizeDisplay(phys.width, phys.height);
  await sleep(5000);
  show('after restore size', await sc.gestureRegion());

  await s.stop();
  await sleep(1500);
  show('after stop', await sc.gestureRegion());
  try { console.log('settle:', JSON.stringify(await sc.settleAfterClose())); } catch (e) { console.log('settle err', e.message); }
  show('after settle', await sc.gestureRegion());

  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
