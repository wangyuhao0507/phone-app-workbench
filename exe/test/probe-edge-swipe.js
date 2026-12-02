// 探针 3：虚拟屏上「左右边缘滑动 = 返回」到底通不通
//
// 用户 m15474 问：手机上左右滑动返回，投屏里能不能也这么用？
// 关键在触摸事件注入时 scrcpy 是否带上了虚拟屏的 display id（带上了，
// 系统的手势导航就会在虚拟屏上正常工作）。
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
    id: 'probe-swipe', pkg: 'com.zhihu.android', label: '探针', adb, serverJar: JAR,
    width: 1264, height: 2800, dpi: 560, vdSizeMode: 'follow', maxFps: 30, videoBitRate: 4000000,
  });
  sess.frames = 0;
  sess.on('packet', () => { sess.frames++; });
  sess.on('error', (e) => console.log('[err]', String(e.message).split('\n')[0]));
  await sess.start();
  const vd = sess.displayId;
  const top = async () => topOf(await adb.exec(['shell', 'dumpsys activity activities'], { timeout: 30000 }), vd);
  const d0 = async () => topOf(await adb.exec(['shell', 'dumpsys activity activities'], { timeout: 30000 }), 0);

  let prev = '';
  for (let i = 0; i < 12; i++) {
    await sleep(1500);
    const t = await top();
    if (t === prev && t.includes('MainActivity')) break;
    prev = t;
  }
  // 进二级页
  for (const [x, y] of [[632, 2500], [200, 2500], [632, 1800]]) {
    sess.tap(x, y);
    await sleep(2500);
    if (!(await top()).includes('MainActivity')) break;
  }
  const before = await top();
  const beforeD0 = await d0();
  console.log('[vd' + vd + ']', before, ' frames=' + sess.frames);
  console.log('[d0]', beforeD0);

  // 左边缘往右滑（手机上就是「返回」）：x 从 4 到 500，落在屏幕中间高度
  console.log('--- 左边缘右滑（虚拟屏）---');
  sess.swipe(4, 1400, 500, 1400, 20);
  await sleep(3000);
  const afterSwipe = await top();
  console.log('  after=' + afterSwipe + '\n  changed=' + (before !== afterSwipe));
  console.log('  d0 仍然是 ' + (await d0()));

  console.log('--- 右边缘左滑（虚拟屏）---');
  sess.swipe(1260, 1400, 760, 1400, 20);
  await sleep(3000);
  console.log('  after=' + (await top()));

  console.log('--- 底部上滑（虚拟屏，试最近任务）---');
  sess.swipe(632, 2790, 632, 1500, 20);
  await sleep(3000);
  console.log('  after=' + (await top()) + '  d0=' + (await d0()));

  await sess.stop().catch(() => {});
  console.log('[done]');
  process.exitCode = 0;
})();
