// flex 虚拟屏的 resize 实测（第二轮）：
//   - flex 屏必须给显式尺寸（不给就退化成 1280x960 默认值）
//   - resize 后等够时间，再看 App 的 mCurrentConfig 是否真的重排版
// 用法：FLEX=1 node probe-resize2.js <serial> [adbPort] [pkg] [w] [h]
const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');
const Screen = require('../src/main/screen.js').Screen;

const serial = process.argv[2];
const adbPort = Number(process.argv[3] || 5038);
const pkg = process.argv[4] || 'com.zhihu.android';
const wantW = Number(process.argv[5] || 0);
const wantH = Number(process.argv[6] || 0);

const adb = new Adb({ serial, port: adbPort, vendorDir: path.join(__dirname, '..', 'vendor') });

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function displayInfo(id) {
  const out = await adb.exec(['shell', 'cmd display get-displays'], { timeout: 20000 });
  for (const c of String(out).split(/Display id /).slice(1)) {
    const m = c.match(/^(\d+):/);
    if (!m || Number(m[1]) !== id) continue;
    const real = c.match(/real (\d+) x (\d+)/) || [];
    const app = c.match(/app (\d+) x (\d+)/) || [];
    const rot = (c.match(/rotation (\d+)/) || [])[1] || '?';
    return { real: real[1] + 'x' + real[2], app: app[1] + 'x' + app[2], rotation: rot };
  }
  return null;
}

async function appConfig() {
  const out = await adb.exec(['shell', 'dumpsys activity ' + pkg], { timeout: 25000 }).catch(() => '');
  const m = String(out).match(/mCurrentConfig=\{[^\n]*?sw(\d+)dp w(\d+)dp h(\d+)dp (\d+)dpi/);
  if (!m) return null;
  const b = String(out).match(new RegExp('mBounds=Rect\\(([^)]*)\\)'));
  return { sw: m[1] + 'dp', w: m[2] + 'dp', h: m[3] + 'dp', dpi: m[4], bounds: b ? b[1] : '?' };
}

(async () => {
  const s = new Session({
    adb, pkg, label: pkg, orientation: 'portrait',
    flexDisplay: true,
    vdSizeMode: wantW ? 'custom' : 'follow',
    width: wantW || undefined,
    height: wantH || undefined,
  });
  s.on('server-log', (l) => { if (process.env.V) process.stdout.write('[srv] ' + l); });
  s.on('error', (e) => console.log('[session error]', e.message));

  await s.start();
  console.log('started meta=' + s.width + 'x' + s.height + ' displayId=' + s.displayId);
  await sleep(4000);

  console.log('\n=== BEFORE ===');
  console.log('meta   :', s.width + 'x' + s.height);
  console.log('display:', JSON.stringify(await displayInfo(s.displayId)));
  console.log('appCfg :', JSON.stringify(await appConfig()));

  const tw = Math.round(s.width / 2);
  const th = Math.round(s.height / 2);
  console.log('\n--- resize to ' + tw + 'x' + th + ' ---');
  console.log('sent:', s.resizeDisplay(tw, th));
  await sleep(5000);

  console.log('\n=== AFTER ===');
  console.log('meta   :', s.width + 'x' + s.height);
  console.log('display:', JSON.stringify(await displayInfo(s.displayId)));
  console.log('appCfg :', JSON.stringify(await appConfig()));

  await s.stop();
  try { await new Screen({ adb }).settleAfterClose(); } catch (_) {}
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
