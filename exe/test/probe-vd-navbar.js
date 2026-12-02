// 探针 4：虚拟屏底部的导航栏按钮能不能点（这决定「返回」到底是按钮还是手势）
//
// 背景：`dumpsys input` 显示 GestureNavBottom/GestureNavLeft 只在 displayId=0，
// 虚拟屏上只有 NavigationBar0（frame 覆盖底部 ~78px）。也就是说虚拟屏走的是
// 三键导航，返回应该靠「点导航栏那个返回三角」，而不是左右边缘滑动。
// 但虚拟屏的导航栏可能是 `vd_system_decorations=false` 后被系统隐藏的装饰，
// 所以要先确认它到底画出来没有、点了有没有反应。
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
    id: 'probe-navbar', pkg: 'com.zhihu.android', label: '探针', adb, serverJar: JAR,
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
  for (const [x, y] of [[632, 2500], [200, 2500], [632, 1800]]) {
    sess.tap(x, y);
    await sleep(2500);
    if (!(await top()).includes('MainActivity')) break;
  }
  const before = await top();
  console.log('[vd' + vd + ']', before, 'frames=' + sess.frames);

  // 虚拟屏的窗口列表：看 NavigationBar0 在不在、frame 多少
  const wdump = await adb.exec(['shell', 'dumpsys window displays'], { timeout: 30000 });
  const navLines = String(wdump || '').split('\n').filter((l) => /NavigationBar|StatusBar/.test(l));
  console.log('[nav windows]', navLines.length ? navLines.map((l) => l.trim()).slice(0, 6).join(' | ') : '(none)');

  const tryTap = async (tag, x, y) => {
    sess.tap(x, y);
    await sleep(2200);
    const t = await top();
    console.log('  tap ' + tag + ' (' + x + ',' + y + ') → ' + t + '  changed=' + (t !== before));
    return t;
  };

  console.log('--- 点虚拟屏底部导航栏各处（找返回三角）---');
  await tryTap('左下', 100, 2760);
  await tryTap('右下', 1160, 2760);
  await tryTap('左中', 60, 2760);
  await tryTap('右中', 1200, 2760);
  await tryTap('正中', 632, 2760);

  console.log('--- 左边缘极贴着边滑（x=0）---');
  sess.swipe(0, 1400, 600, 1400, 30);
  await sleep(2600);
  console.log('  after=' + (await top()));
  console.log('  d0=' + (await d0()));

  await sess.stop().catch(() => {});
  console.log('[done]');
  process.exitCode = 0;
})();
