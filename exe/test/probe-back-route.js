// 探针 2：确认 BACK 到底有没有送达虚拟屏
//
// 探针 1（probe-keys-display.js）里 BACK 之后 vd 从 LauncherActivity 变 MainActivity，
// 但那可能只是知乎的开屏页自己跳过去的。本探针先等 vd 稳定在 MainActivity，
// 再点进一个二级页面（这样 BACK 一定有可退的地方），然后分别用两条通道发 BACK：
//   A. scrcpy 控制通道 sess.back()
//   B. adb shell input -d <vd> keyevent 4
// 看哪条真的让 vd 退了一页。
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

(async () => {
  const adb = new Adb({ adbPath: path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe'), serverPort: PORT });
  adb.serial = SERIAL;
  const sess = new Session({
    id: 'probe-back', pkg: 'com.zhihu.android', label: '探针', adb, serverJar: JAR,
    width: 1264, height: 2800, dpi: 560, vdSizeMode: 'follow', maxFps: 30, videoBitRate: 4000000,
  });
  sess.frames = 0;
  sess.on('packet', () => { sess.frames++; });
  sess.on('error', (e) => console.log('[err]', String(e.message).split('\n')[0]));
  await sess.start();
  const vd = sess.displayId;
  const top = async () => topOf(await adb.exec(['shell', 'dumpsys activity activities'], { timeout: 30000 }), vd);

  // 等 vd 稳定（开屏页会自己跳 MainActivity）
  let prev = '';
  for (let i = 0; i < 12; i++) {
    await sleep(1500);
    const t = await top();
    if (t === prev && t.includes('MainActivity')) break;
    prev = t;
  }
  console.log('[stable] vd' + vd + '=' + (await top()), 'frames=' + sess.frames);

  // 点底部的「推荐」标签附近，进一个有可退层级的页面；点不中也没关系，
  // 只要 top 变了就说明我们需要换目标，重试一次即可。
  const points = [[632, 2500], [200, 2500], [632, 1800], [632, 1200]];
  let entered = false;
  for (const [x, y] of points) {
    sess.tap(x, y);
    await sleep(2500);
    const t = await top();
    if (!t.includes('MainActivity')) { console.log('[entered]', t, 'at', x + ',' + y); entered = true; break; }
  }
  if (!entered) console.log('[warn] 没进到二级页，用当前页面继续测（判据改成「top 是否变化」）');

  const before = await top();
  console.log('--- A. scrcpy 控制通道 back() ---');
  sess.back();
  await sleep(2500);
  const afterA = await top();
  console.log('  before=' + before + '\n  afterA=' + afterA + '\n  changed=' + (before !== afterA));

  console.log('--- B. adb shell input -d <vd> keyevent 4 ---');
  const beforeB = afterA;
  await adb.exec(['shell', 'input -d ' + vd + ' keyevent 4'], { timeout: 15000 });
  await sleep(2500);
  const afterB = await top();
  console.log('  beforeB=' + beforeB + '\n  afterB=' + afterB + '\n  changed=' + (beforeB !== afterB));

  console.log('--- C. adb shell input -d <vd> keyevent 3（桌面）---');
  await adb.exec(['shell', 'input -d ' + vd + ' keyevent 3'], { timeout: 15000 });
  await sleep(3000);
  console.log('  afterC=' + (await top()));

  await sess.stop().catch(() => {});
  console.log('[done]');
  process.exitCode = 0;
})();
