'use strict';
// 真机端到端：开虚拟屏 → 亮度熄屏 → 触摸仍生效 → 关窗 → 手势区健康 + 无残留虚拟屏
// 用法：node test/probe-e2e-screen.js <serial>
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');
const { Screen } = require('../src/main/screen');

const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = require('path').join(__dirname, '..', 'vendor', 'scrcpy-server');

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const serial = process.argv[2];
  if (!serial) { console.error('用法：node test/probe-e2e-screen.js <serial>'); process.exit(1); }

  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial });
  // 注意：不要 killServer()。无线调试的 tcp 连接挂在 adb server 上，
  // 一杀 server 设备就掉了（"device 'xxx' not found"）。
  await adb.connect(serial).catch(() => { /* 已连上也可能是这句 */ });
  await sleep(800);
  adb.serial = serial;

  const scr = new Screen({ adb });
  let pass = 0; let fail = 0;
  const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('ok   ' + name + (extra ? '  ' + extra : '')); }
    else { fail++; console.log('FAIL ' + name + (extra ? '  ' + extra : '')); }
  };

  // 前置：醒屏
  await adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 }).catch(() => {});
  await adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 8000 }).catch(() => {});
  await sleep(1500);

  const size = await scr.physicalSize();
  console.log('物理屏', JSON.stringify(size));
  const g0 = await scr.gestureRegion();
  console.log('基线手势区', JSON.stringify(g0));
  ok('基线手势区健康', g0.ok === true, 'bottom=' + g0.bottom);

  // 开一个虚拟屏（follow：不指定宽高，跟物理屏走）
  const sess = new Session({
    id: 'e2e', pkg: 'com.android.settings', label: '设置',
    adb, width: size.width, height: size.height, dpi: size.dpi,
    vdSizeMode: 'follow', orientation: 'portrait',
    maxFps: 30, videoBitRate: 2000000, keepActive: true, serverJar: JAR,
  });
  let frames = 0;
  sess.on('packet', (p) => { if (!p.config) frames++; });
  sess.on('server-log', (s) => {
    const t = String(s).trim();
    if (/New display|ERROR|WARN/.test(t)) console.log('  [srv] ' + t);
  });

  try {
    await sess.start();
    ok('会话启动成功', sess.state === 'streaming', 'state=' + sess.state + ' displayId=' + sess.displayId);
    ok('拿到虚拟屏 displayId（从服务端日志解析）', Number.isInteger(sess.displayId), 'displayId=' + sess.displayId);

    await sleep(3000);
    const f1 = frames;
    ok('虚拟屏在出帧', f1 > 0, 'frames=' + f1);

    // 开窗中手势区不该坏（follow 模式）
    const gMid = await scr.gestureRegion();
    ok('开窗中手势区未被污染', gMid.ok === true, 'bottom=' + gMid.bottom + ' height=' + gMid.height);

    // 熄屏（亮度 0）
    const off = await scr.screenOff();
    ok('熄屏返回 saved', !!off.saved, JSON.stringify(off.saved));
    await sleep(1500);
    const pm = await scr.powerMode();
    ok('熄屏后 powerMode 仍为 On（不断流）', pm === 'On', 'powerMode=' + pm);
    const b = await scr._get('screen_brightness');
    // 系统会把 0 钳到 4（约 1.5%）；肉眼已经全黑，不必强行追求 0。
    // 真正的判据是 powerMode 仍是 On（见上一条），以及「肉眼看不见」。
    ok('熄屏后亮度被压到最低（≤4）', parseInt(b, 10) <= 4, 'brightness=' + b);

    // 熄屏期间触摸仍应产生新帧
    const f2 = frames;
    sess.swipe(Math.round(size.width / 2), Math.round(size.height * 0.7),
      Math.round(size.width / 2), Math.round(size.height * 0.3), 14);
    await sleep(2500);
    ok('熄屏期间触摸仍出帧', frames > f2, 'before=' + f2 + ' after=' + frames);

    // 亮屏还原
    await scr.screenOn();
    await sleep(800);
    const b2 = await scr._get('screen_brightness');
    ok('亮屏后亮度已还原', b2 !== '0', 'brightness=' + b2);
  } finally {
    await sess.stop().catch(() => {});
  }

  await sleep(2500);

  // 关窗后：无残留虚拟屏 + 手势区健康
  const out = await adb.exec(['shell', 'cmd display get-displays'], { timeout: 8000 });
  const ids = (String(out).match(/Display id (\d+)/g) || []).map((s) => parseInt(s.replace(/\D+/g, ''), 10));
  ok('关窗后没有残留虚拟屏', ids.filter((i) => i !== 0).length === 0, 'displays=' + ids.join(','));

  const g1 = await scr.gestureRegion();
  ok('关窗后手势区健康', g1.ok === true, 'bottom=' + g1.bottom + ' height=' + g1.height);

  const settle = await scr.settleAfterClose();
  ok('settleAfterClose 不需修复', settle.repaired === false, JSON.stringify(settle.gesture && settle.gesture.region));

  console.log('\npass=' + pass + ' fail=' + fail);
  process.exit(fail === 0 ? 0 : 2);
}

main().catch((e) => { console.error('崩了：', e && e.stack || e); process.exit(1); });
