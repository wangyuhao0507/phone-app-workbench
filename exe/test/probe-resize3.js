// flex 屏 resize 的「放大」方向 + 反复调整实测。
// probe-resize2 已验「缩小」：1264x2800 → 632x1400，dpi 不变、sw 632dp → 316dp。
// 这里验两件事：
//   1) 能不能放大回 1264x2800（CarPlus 的「全屏」要往上走）
//   2) 连续多次 resize 稳不稳（会不会被 debouncer 吞）
// 用法：node probe-resize3.js <serial> [adbPort] [pkg]
const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');
const Screen = require('../src/main/screen.js').Screen;

const serial = process.argv[2];
const adbPort = Number(process.argv[3] || 5038);
const pkg = process.argv[4] || 'com.zhihu.android';

const adb = new Adb({ serial, port: adbPort, vendorDir: path.join(__dirname, '..', 'vendor') });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function appConfig() {
  const out = await adb.exec(['shell', 'dumpsys activity ' + pkg], { timeout: 25000 }).catch(() => '');
  const m = String(out).match(/mCurrentConfig=\{[^\n]*?sw(\d+)dp w(\d+)dp h(\d+)dp (\d+)dpi/);
  if (!m) return null;
  const b = String(out).match(new RegExp('mBounds=Rect\\(([^)]*)\\)'));
  return { sw: m[1], w: m[2], h: m[3], dpi: m[4], bounds: b ? b[1] : '?' };
}

(async () => {
  const s = new Session({
    adb, pkg, label: pkg, orientation: 'portrait',
    flexDisplay: true, vdSizeMode: 'custom', width: 1264, height: 2800,
  });
  s.on('server-log', (l) => { if (process.env.V) process.stdout.write('[srv] ' + l); });
  await s.start();
  await sleep(4000);

  const steps = [
    [1264, 2800],   // 原始
    [800, 2800 / 2 * 2], // 同高、窄
    [1264, 1400],   // 半高（缩小）
    [1264, 2800],   // 放大回原尺寸 ← 关键
    [1100, 2400],
  ];
  for (const [w, h] of steps) {
    console.log('\n--- resize ' + w + 'x' + h + ' ---');
    const sent = s.resizeDisplay(w, h);
    await sleep(3500);
    console.log('sent=' + sent + '  meta=' + s.width + 'x' + s.height + '  cfg=' + JSON.stringify(await appConfig()));
  }

  await s.stop();
  try { await new Screen({ adb }).settleAfterClose(); } catch (_) {}
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
