'use strict';
// 真机验证 Screen 模块：物理屏几何 / 虚拟屏 id / powerMode / 熄屏-亮屏往返
// 用法：node test/probe-screen.js <serial>
const path = require('path');
const { Adb } = require('../src/main/adb');
const { Screen } = require('../src/main/screen');

const ADB = require('path').join(__dirname, '..', 'vendor', 'adb', 'adb.exe');

async function main() {
  const serial = process.argv[2];
  if (!serial) {
    console.error('用法：node test/probe-screen.js <serial>');
    process.exit(1);
  }
  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial });
  const scr = new Screen({ adb });
  let pass = 0;
  let fail = 0;
  const ok = (name, cond, extra) => {
    if (cond) { pass++; console.log('ok   ' + name + (extra ? '  ' + extra : '')); }
    else { fail++; console.log('FAIL ' + name + (extra ? '  ' + extra : '')); }
  };

  // 1. 物理屏几何
  const size = await scr.physicalSize();
  ok('physicalSize 读到正数宽高', size.width > 0 && size.height > 0, JSON.stringify(size));
  ok('physicalSize dpi 合理', size.dpi >= 100 && size.dpi <= 1000, 'dpi=' + size.dpi);

  // 2. powerMode
  const pm0 = await scr.powerMode();
  ok('powerMode 可读', pm0 !== 'unknown', 'powerMode=' + pm0);

  // 3. 虚拟屏 id（当前没开窗应为 null）
  const vd = await scr.virtualDisplayId();
  ok('无虚拟屏时 virtualDisplayId 返回 null', vd === null, 'vd=' + vd);

  // 4. 手势区
  const g0 = await scr.gestureRegion();
  ok('gestureRegion 能读到底边', g0.bottom > 0, JSON.stringify(g0));
  ok('当前手势区健康', g0.ok === true, 'bottom=' + g0.bottom + ' height=' + g0.height);

  // 5. 熄屏往返
  const beforeBright = await scr._get('screen_brightness');
  const beforeMode = await scr._get('screen_brightness_mode');
  // stay_on_while_plugged_in 属于全局设置，熄屏绝对不能碰它
  // （曾用 svc power stayon true 保活，把用户的值改掉了还原不回来）
  const stayOnBefore = await adb.exec(['shell', 'settings get global stay_on_while_plugged_in'], { timeout: 8000 });
  const off = await scr.screenOff();
  ok('screenOff 返回 saved', !!off.saved, JSON.stringify(off.saved));
  const stayOnAfter = await adb.exec(['shell', 'settings get global stay_on_while_plugged_in'], { timeout: 8000 });
  ok('熄屏不改动 stay_on_while_plugged_in', String(stayOnAfter || '').trim() === String(stayOnBefore || '').trim(),
    'now=' + String(stayOnAfter || '').trim() + ' was=' + String(stayOnBefore || '').trim());
  const bOff = await scr._get('screen_brightness');
  ok('熄屏后 screen_brightness=0', bOff === '0', 'brightness=' + bOff);
  const pmOff = await scr.powerMode();
  ok('熄屏后 powerMode 仍为 On（关键！不断流）', pmOff === 'On', 'powerMode=' + pmOff);

  const on = await scr.screenOn();
  ok('screenOn 返回 ok', on.ok === true);
  const bOn = await scr._get('screen_brightness');
  const mOn = await scr._get('screen_brightness_mode');
  ok('亮屏后亮度已还原', bOn === beforeBright.trim(), 'now=' + bOn + ' was=' + beforeBright.trim());
  ok('亮屏后模式已还原', mOn === beforeMode.trim(), 'now=' + mOn + ' was=' + beforeMode.trim());

  // 6. settleAfterClose 不应误判
  const settle = await scr.settleAfterClose();
  ok('settleAfterClose 不误修健康手势区', settle.repaired === false, JSON.stringify(settle.gesture));

  console.log('\npass=' + pass + ' fail=' + fail);
  process.exit(fail === 0 ? 0 : 2);
}

main().catch((e) => {
  console.error('probe 崩了：', e && e.stack || e);
  process.exit(1);
});
