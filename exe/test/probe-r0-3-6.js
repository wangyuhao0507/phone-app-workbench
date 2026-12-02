// R0-6 虚拟屏选项验证（真机，判据改为「按 display 分段看那块屏上挂着谁」）
// 注意：dumpsys activity activities 的 topResumedActivity 只报主屏，
// 不能用来判断虚拟屏 —— 必须解析 `Display #N` 分段。
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');
const DEV = process.env.DEV || 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp';
const PKG = process.env.PKG || 'com.zhihu.android';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const results = [];
function ok(name, pass, detail) {
  results.push({ name, pass, detail });
  console.log((pass ? 'ok   ' : 'FAIL ') + name + (detail !== undefined ? '  ' + JSON.stringify(detail) : ''));
}

// 解析 `dumpsys window displays` 里每块屏挂了哪些 window（形如 Window{... u0 pkg/act}）
// 这是判断「虚拟屏有没有系统装饰（状态栏/导航栏）」的可靠判据 ——
// dumpsys activity activities 的 topResumedActivity 只报主屏，分段又会把
// 后面的主屏窗口算进来，两者都不能用。
function windowsByDisplay(dump) {
  const out = {};
  const parts = dump.split(/Display: mDisplayId=/);
  for (let i = 1; i < parts.length; i++) {
    const id = parseInt(parts[i], 10);
    if (!Number.isFinite(id)) continue;
    const names = [...parts[i].matchAll(/Window\{[^}]*\su0\s+([\w.]+)\/([\w.$]+)/g)].map((m) => m[1] + '/' + m[2]);
    out[id] = [...new Set(names)];
  }
  return out;
}

(async () => {
  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial: DEV });
  const dumpAll = async () => String(await adb.exec(['shell', 'dumpsys activity activities'], { timeout: 10000 }));
  const displays = async () => {
    const out = String(await adb.exec(['shell', 'cmd display get-displays'], { timeout: 10000 }));
    const ids = [];
    for (const blk of out.split('Display id ')) {
      const m = /^(\d+)/.exec(blk);
      if (!m) continue;
      const id = parseInt(m[1], 10);
      if (id === 0) continue;
      ids.push({ id, scrcpy: /scrcpy/.test(blk) });
    }
    return ids;
  };

  await adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 });
  await adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 8000 });
  await sleep(2000);

  const sess = new Session({
    id: 'r06', adb, pkg: PKG, label: '知乎', width: 720, height: 1560, dpi: 320,
    maxFps: 30, videoBitRate: 3000000, keepActive: true, serverJar: JAR,
    vdSizeMode: 'follow', orientation: 'portrait',
  });
  let frames = 0;
  sess.on('packet', (p) => { if (!p.config) frames++; });
  sess.on('server-log', (s) => { if (/ime|decoration|display|destroy|error/i.test(s)) console.log('  [srv] ' + s.trim()); });

  const dumpWin = async () => String(await adb.exec(['shell', 'dumpsys window displays'], { timeout: 15000 }));

  await sess.start();
  await sleep(6000);
  const dId = sess.displayId;
  ok('会话启动并出帧', frames > 0, { frames, displayId: dId });
  ok('虚拟屏已建立', dId != null, { displayId: dId, width: sess.width, height: sess.height });

  let wins = windowsByDisplay(await dumpWin());
  const vdWins = wins[dId] || [];
  ok('虚拟屏前台是本 App', vdWins.some((w) => w.startsWith(PKG + '/')), { displayId: dId, windows: vdWins });

  // 关闭系统装饰（vd_system_decorations=false）时虚拟屏上不该有状态栏/导航栏
  const hasSysDecor = vdWins.some((w) => /systemui|statusbar|navigationbar/i.test(w));
  ok('虚拟屏无系统装饰（无状态栏/导航栏宿主）', !hasSysDecor, { displayId: dId, windows: vdWins });

  // HOME：规格说虚拟屏上没有桌面
  const f0 = frames;
  sess.keycode(0, 3, 0); sess.keycode(1, 3, 0);
  await sleep(3500);
  wins = windowsByDisplay(await dumpWin());
  const afterHome = wins[dId] || [];
  ok('KEYCODE_HOME 后记下虚拟屏状态', true, {
    windows: afterHome,
    launcherAppeared: afterHome.some((w) => /launcher/i.test(w)),
    framesAdded: frames - f0,
  });

  // 最近任务
  sess.keycode(0, 187, 0); sess.keycode(1, 187, 0);
  await sleep(3500);
  wins = windowsByDisplay(await dumpWin());
  const afterSwitch = wins[dId] || [];
  ok('KEYCODE_APP_SWITCH 在这块虚拟屏上可用（窗口有变化）',
    JSON.stringify(afterSwitch) !== JSON.stringify(afterHome), {
      before: afterHome, after: afterSwitch,
    });

  // 回到 App，再关闭
  sess.restartApp();
  await sleep(3000);
  const beforeCloseIds = (await displays()).map((d) => d.id);
  await sess.stop();
  await sleep(4000);
  const afterIds = (await displays()).map((d) => d.id);
  ok('关窗后虚拟屏已销毁', !afterIds.includes(dId), { before: beforeCloseIds, after: afterIds, closed: dId });

  const pass = results.filter((r) => r.pass).length;
  console.log(`\npass=${pass} fail=${results.length - pass}`);
  process.exit(results.length - pass === 0 ? 0 : 2);
})().catch((e) => {
  console.error('ERROR', (e && e.stack) || e);
  process.exit(1);
});
