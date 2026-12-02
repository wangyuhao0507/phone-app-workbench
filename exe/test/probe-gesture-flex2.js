// flex 屏「一建出来就不是物理屏尺寸」时会不会污染手势区。
// 上一条 probe-gesture-flex 验的是「先建物理尺寸、再 resize」，没污染。
// 这条补验创建时就不等于物理屏的情况 —— 老结论（b98）说这种形态会污染。
// 用法：node probe-gesture-flex2.js <serial> [adbPort] [w] [h]
const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');
const Screen = require('../src/main/screen.js').Screen;

const serial = process.argv[2];
const adbPort = Number(process.argv[3] || 5038);
const adb = new Adb({ serial, port: adbPort, vendorDir: path.join(__dirname, '..', 'vendor') });
const sc = new Screen({ adb });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const show = (tag, g) => console.log(tag.padEnd(24), g && g.region ? g.region : JSON.stringify(g));

(async () => {
  const phys = await sc.physicalSize();
  const w = Number(process.argv[4] || Math.round(phys.width * 0.6));
  const h = Number(process.argv[5] || Math.round(phys.height * 0.6));
  console.log('physical:', JSON.stringify(phys), ' flex create at', w + 'x' + h);
  show('before', await sc.gestureRegion());

  const s = new Session({
    adb, pkg: 'com.zhihu.android', label: '知乎', orientation: 'portrait',
    flexDisplay: true, vdSizeMode: 'custom', width: w, height: h, dpi: phys.dpi,
  });
  s.on('server-log', (l) => { if (process.env.V) process.stdout.write('[srv] ' + l); });
  await s.start();
  await sleep(4500);
  console.log('created', s.width + 'x' + s.height, 'displayId=' + s.displayId);
  show('after create (non-phys)', await sc.gestureRegion());

  await s.stop();
  await sleep(1500);
  show('after stop', await sc.gestureRegion());
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
