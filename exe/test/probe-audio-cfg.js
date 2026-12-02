// 只为了让 _pumpAudio 把 CONFIG 包原样吐出来：给 Session 打补丁，把 audio-config
// 的 description 换成原始字节的十六进制，看看到底是什么。
const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');

const SERIAL = process.argv[2] || 'emulator-5558';
const PKG = process.argv[3] || 'com.workbench.app';

(async () => {
  const adb = new Adb({
    adbPath: path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe'),
    serverPort: 5038,
    serial: SERIAL,
  });
  const sess = new Session({
    id: 'audiocfg',
    adb, pkg: PKG, label: 'x',
    width: 720, height: 1560, dpi: 440,
    vdSizeMode: 'custom', orientation: 'portrait',
    maxFps: 30, videoBitRate: 4000000,
    serverJar: path.join(__dirname, '..', 'vendor', 'scrcpy-server'),
    keepActive: true, audio: true, audioSource: 'output', audioCodec: 'opus',
  });

  // 截住原始配置包
  const origEmit = sess.emit.bind(sess);
  let cfgHex = null;
  sess.emit = (ev, ...args) => {
    if (ev === 'audio-config' && args[0] && args[0].raw) cfgHex = args[0].raw;
    return origEmit(ev, ...args);
  };
  sess.on('warn', (m) => console.log('[warn]', m));
  sess.on('audio-config', (c) => console.log('[cfg] codec=' + c.codec + ' size=' + c.size + ' desc=' + (c.description ? c.description.length : 'null') + ' hex=' + (cfgHex || '')));

  const out = {};
  try {
    await sess.start();
    out.started = true;
    await new Promise((r) => setTimeout(r, 5000));
  } catch (e) {
    out.error = e.message;
  } finally {
    try { await sess.stop(); } catch (_) {}
  }
  console.log('RESULT ' + JSON.stringify(out));
  process.exitCode = 0;
})();
