// 用 exe 自己的 Adb/Session 起一个带音频的会话，验证 socket 连接顺序
// video → audio → control。模拟器没有音频采集栈，预期服务端回 codec=0（disabled），
// 但握手本身成功就证明顺序正确（顺序错的话整个握手会卡死或读错字节）。
const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');

const SERIAL = process.argv[2] || 'emulator-5558';
const PKG = process.argv[3] || 'com.workbench.app';
const PORT = Number(process.argv[4] || 5038);

(async () => {
  const adb = new Adb({
    adbPath: path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe'),
    serverPort: PORT,
    serial: SERIAL,
    log: (lvl, msg) => { if (lvl !== 'debug') console.log('[' + lvl + ']', msg); },
  });
  const sess = new Session({
    id: 'audiotest',
    adb,
    pkg: PKG,
    label: '音频测试',
    width: 720, height: 1560, dpi: 440,
    vdSizeMode: 'custom',
    orientation: 'portrait',
    maxFps: 30,
    videoBitRate: 4000000,
    serverJar: path.join(__dirname, '..', 'vendor', 'scrcpy-server'),
    keepActive: true,
    audio: true,
    audioSource: 'output',
    audioCodec: 'opus',
  });

  const got = { config: 0, packets: 0, bytes: 0 };
  const logs = [];
  sess.on('server-log', (line) => { logs.push(line); console.log('[srv]', line); });
  sess.on('audio-config', (c) => { got.config++; got.codec = c.codec; got.descLen = c.description ? c.description.length : 0; });
  sess.on('audio-packet', (p) => { got.packets++; if (p.data) got.bytes += p.data.length; });
  sess.on('audio-end', (e) => { got.end = e.message; });

  let frames = 0;
  sess.on('packet', () => { frames++; });

  const out = {};
  try {
    const info = await sess.start();
    out.started = true;
    out.video = { width: info.width, height: info.height, codec: info.codec };
    out.audioInfo = sess.audioInfo;
    out.audioSockAlive = !!(sess.audioSock && !sess.audioSock.destroyed);
    await new Promise((r) => setTimeout(r, 6000));
    out.frames = frames;
    out.audio = got;
  } catch (e) {
    out.error = e.message;
  } finally {
    try { await sess.stop(); } catch (_) { /* ignore */ }
  }
  console.log('RESULT ' + JSON.stringify(out));
  process.exitCode = out.started ? 0 : 1;
})();
