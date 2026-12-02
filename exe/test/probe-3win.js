const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');
const JAR = path.join(__dirname, '..', 'vendor', 'scrcpy-server');
const PKGS = [
  ['com.zhihu.android', '知乎'],
  ['cn.wps.moffice_eng', 'WPS'],
  ['com.alibaba.android.rimet', '钉钉'],
];
(async () => {
  const adb = new Adb({ adbPath: path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe'), serverPort: 5038 });
  adb.serial = '192.168.1.10:5555';
  const sess = PKGS.map(([pkg, label], i) => {
    const s = new Session({ id: 's' + i, pkg, label, adb, serverJar: JAR,
      width: 1264, height: 2800, dpi: 320, vdSizeMode: 'follow', maxFps: 40, videoBitRate: 4000000 });
    s.frames = 0;
    s.on('packet', () => { s.frames++; });
    s.on('error', (e) => console.log('[err]', label, e.message.split('\n')[0]));
    return s;
  });
  for (const s of sess) {
    try { await s.start(); console.log('[start]', s.label, 'displayId=' + s.displayId, 'jar=' + path.basename(s.remoteJar)); }
    catch (e) { console.log('[FAIL start]', s.label, e.message.split('\n')[0]); }
  }
  await new Promise(r => setTimeout(r, 7000));
  for (const s of sess) console.log('[frames]', s.label, s.frames, s.state);
  for (const s of sess) await s.stop().catch(() => {});
  process.exitCode = sess.every(s => s.frames > 0) ? 0 : 1;
})();
