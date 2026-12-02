// 实测 scrcpy 的 RESIZE_DISPLAY（type 21）到底改的是什么：
//   虚拟屏逻辑尺寸（App 会重排版）  还是  只是编码流尺寸（App 布局不变）
//
// 判据三路一起看：
//   1) cmd display get-displays 里该虚拟屏的 real / app / modes
//   2) dumpsys activity <pkg> | grep mCurrentConfig  —— App 拿到的 dp 宽高
//   3) 会话 meta（stream.js 解析出来的 width/height）
//
// 用法：node probe-resize.js <serial> [adbPort] [pkg]
const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');
const Screen = require('../src/main/screen.js').Screen;

const serial = process.argv[2] || '<phone-serial>';
const adbPort = Number(process.argv[3] || 5038);
const pkg = process.argv[4] || 'com.zhihu.android';

const adb = new Adb({ serial, port: adbPort, vendorDir: path.join(__dirname, '..', 'vendor') });

async function displayInfo(id) {
  const out = await adb.exec(['shell', 'cmd display get-displays'], { timeout: 20000 });
  const chunks = String(out).split(/Display id /).slice(1);
  for (const c of chunks) {
    const m = c.match(/^(\d+):/);
    if (!m || Number(m[1]) !== id) continue;
    const real = (c.match(/real (\d+) x (\d+)/) || c.match(/real (\d+)x(\d+)/) || []);
    const app = (c.match(/app (\d+) x (\d+)/) || []);
    const rot = (c.match(/rotation (\d+)/) || [])[1] || '?';
    return { real: real[1] + 'x' + real[2], app: app[1] + 'x' + app[2], rotation: rot };
  }
  return null;
}

async function appConfig() {
  try {
    const out = await adb.exec(['shell', 'dumpsys activity ' + pkg + ' | grep mCurrentConfig'], { timeout: 20000 });
    const s = String(out).trim();
    if (!s) return null;
    const m = s.match(/sw(\d+)dp w(\d+)dp h(\d+)dp (\d+)dpi/);
    return m ? { sw: m[1] + 'dp', w: m[2] + 'dp', h: m[3] + 'dp', dpi: m[4], raw: s.slice(0, 200) } : { raw: s.slice(0, 200) };
  } catch (e) {
    return { err: e.message };
  }
}

(async () => {
  const s = new Session({
    adb, pkg, label: pkg, orientation: 'portrait',
    flexDisplay: process.env.FLEX === '1',
    log: (m) => { if (process.env.V) console.log('[session]', m); },
  });
  s.on('server-log', (l) => { if (process.env.V) process.stdout.write('[srv] ' + l); });
  s.on('error', (e) => console.log('[session error]', e.message));

  console.log('--- start ---');
  await s.start();
  console.log('meta after start:', s.width + 'x' + s.height, 'displayId=', s.displayId);
  await new Promise((r) => setTimeout(r, 2500));

  console.log('\n=== BEFORE resize ===');
  console.log('display:', JSON.stringify(await displayInfo(s.displayId)));
  console.log('appConfig:', JSON.stringify(await appConfig()));

  // 缩到一半，模拟用户把窗口缩小
  const tw = Math.round(s.width * 0.5);
  const th = Math.round(s.height * 0.5);
  console.log('\n--- resizeDisplay(' + tw + ', ' + th + ') ---');
  const ok = s.resizeDisplay(tw, th);
  console.log('sent:', ok);
  await new Promise((r) => setTimeout(r, 3000));

  console.log('\n=== AFTER resize ===');
  console.log('meta now:', s.width + 'x' + s.height);
  console.log('display:', JSON.stringify(await displayInfo(s.displayId)));
  console.log('appConfig:', JSON.stringify(await appConfig()));

  // 再放大回去
  console.log('\n--- resizeDisplay(original) ---');
  s.resizeDisplay(s.width, s.height); // 注意此时 s.width 已被改
  await new Promise((r) => setTimeout(r, 2000));

  console.log('\n--- stop ---');
  await s.stop();
  const sc = new Screen({ adb });
  try { await sc.settleAfterClose(); } catch (_) {}
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message, e.stack); process.exitCode = 1; });
