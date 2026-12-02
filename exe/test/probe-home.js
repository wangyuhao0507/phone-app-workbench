'use strict';
// 探针：真的走一遍 Session.home() 的回退链，看它在这台机器上最终选中哪一档。
//
// 用法：node test\probe-home.js [serial] [adbServerPort] [displayId]
//
// 为什么要它：「回桌面」按钮在真机上只有一条判据 —— 虚拟屏的
// topResumedActivity 变成了桌面。回退链每一档失败的样子都不一样（组件不存在 /
// category 没有 / am 报 Error），只看代码看不出这台机器到底走的是哪一档。
const path = require('path');
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const serial = process.argv[2] || 'emulator-5558';
const port = Number(process.argv[3] || 5038);
const displayId = Number(process.argv[4] || 0);
const ROOT = path.join(__dirname, '..');

(async () => {
  const adb = new Adb({ serial, serverPort: port, adbPath: path.join(ROOT, 'vendor', 'adb', 'adb.exe') });
  const s = new Session({
    id: 'probe', scid: 0x7ab1, pkg: 'com.workbench.app', adb,
    serverJar: path.join(ROOT, 'vendor', 'scrcpy-server'),
  });
  s.displayId = displayId;
  const before = await adb.exec(['shell', 'dumpsys activity activities | grep -m1 topResumedActivity'], { timeout: 15000 });
  console.log('before: ' + String(before || '').trim());
  const r = await s.home(displayId);
  console.log('result: ' + JSON.stringify(r, null, 1));
  const after = await adb.exec(['shell', 'dumpsys activity activities | grep -m1 topResumedActivity'], { timeout: 15000 });
  console.log('after:  ' + String(after || '').trim());
  // 第二次走缓存，应该不再查 query-activities
  const r2 = await s.home(displayId);
  console.log('second: ' + JSON.stringify(r2.tried || r2));
  process.exit(0);
})().catch((e) => { console.error('ERR ' + e.message); process.exit(1); });
