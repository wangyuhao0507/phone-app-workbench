// 探针 5：给虚拟屏带上系统装饰（状态栏 + 导航栏）后，导航栏的返回按钮能不能点
//
// 我方默认 vd_system_decorations=false（不带装饰）。用户 m15474 想「像手机上那样
// 左右滑动返回」，那就得先弄清虚拟屏上到底有没有手势导航/导航栏可用：
//   · 无装饰 → 画面里没有导航栏，手势导航是 displayId=0 的 SystemUI 浮层，够不到
//   · 有装饰 → 虚拟屏底部会出现 NavigationBar0，三个按钮（返回/桌面/最近）可点
// 本探针把它们两种都跑一遍，只看 topResumedActivity 变没变。
const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');

const SERIAL = process.argv[2] || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';
const PORT = Number(process.argv[3] || 5038);
const JAR = path.join(__dirname, '..', 'vendor', 'scrcpy-server');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function topOf(dump, displayId) {
  const head = 'Display #' + displayId + ' ';
  let on = false;
  for (const ln of String(dump || '').split('\n')) {
    if (ln.startsWith('Display #')) on = ln.startsWith(head);
    if (!on) continue;
    const m = ln.match(/topResumedActivity=ActivityRecord\{\S+ u(\d+) ([^/\s]+)\/(\S+?) t/);
    if (m) return m[2] + '/' + m[3];
  }
  return '(none)';
}

async function run(decorations) {
  const adb = new Adb({ adbPath: path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe'), serverPort: PORT });
  adb.serial = SERIAL;
  const sess = new Session({
    id: 'probe-deco-' + decorations, pkg: 'com.android.settings', label: '探针', adb, serverJar: JAR,
    width: 1264, height: 2800, dpi: 560, vdSizeMode: 'follow', maxFps: 30, videoBitRate: 4000000,
    vdSystemDecorations: decorations,
  });
  sess.frames = 0;
  sess.on('packet', () => { sess.frames++; });
  sess.on('error', (e) => console.log('[err]', String(e.message).split('\n')[0]));
  await sess.start();
  const vd = sess.displayId;
  const top = async () => topOf(await adb.exec(['shell', 'dumpsys activity activities'], { timeout: 30000 }), vd);
  await sleep(6000);
  // 设置里点进一级（WLAN），这样返回一定有可退的地方
  sess.tap(632, 700);
  await sleep(2500);
  const before = await top();
  console.log('=== decorations=' + decorations + ' vd' + vd + ' frames=' + sess.frames + ' ===');
  console.log('  进到：' + before);

  // 虚拟屏自己的窗口表（找 NavigationBar / StatusBar）
  const wd = await adb.exec(['shell', 'dumpsys window displays'], { timeout: 30000 });
  const nav = String(wd || '').split('\n').filter((l) => /NavigationBar|StatusBar|mDisplayId=/.test(l)).slice(0, 8);
  console.log('  windows:', nav.map((s) => s.trim()).join(' | ') || '(none)');

  // 底部导航栏三个位置都点一下（假设它就在最底部 ~78px）
  const hits = [];
  for (const [tag, x] of [['左', 120], ['中', 632], ['右', 1140]]) {
    sess.tap(x, 2762);
    await sleep(2000);
    const t = await top();
    hits.push(tag + ':' + (t === before ? 'same' : 'CHANGED→' + t));
  }
  console.log('  点底部导航栏 → ' + hits.join('  '));

  // 底部上滑手势
  sess.swipe(632, 2790, 632, 1500, 24);
  await sleep(2500);
  console.log('  底部上滑 → ' + (await top()));

  await sess.stop().catch(() => {});
  await sleep(1500);
}

(async () => {
  await run(false);
  await run(true);
  console.log('[done]');
  process.exitCode = 0;
})();
