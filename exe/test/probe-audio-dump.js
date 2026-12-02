// 端到端音频：用 exe 的 Session 起真会话（带音频），把 audio-config / audio-packet
// 通过 CDP 注入到渲染进程，验证 AudioDecoder 能真的解出 AudioData 并排出时间线。
//
// 结果写进 %TEMP%\wb-audio-e2e.json，供 cdp 脚本读取（两边进程不同）。
const path = require('path');
const fs = require('fs');
const os = require('os');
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

  const dump = { config: null, packets: [] };
  sess.on('audio-config', (c) => {
    dump.config = { codec: c.codec, description: c.description ? c.description.toString('base64') : null, size: c.size };
  });
  sess.on('audio-packet', (p) => {
    if (dump.packets.length < 40 && p.data) {
      dump.packets.push({ pts: String(p.ptsRaw || p.pts || 0), data: Buffer.from(p.data).toString('base64') });
    }
  });

  const out = {};
  try {
    await sess.start();
    out.started = true;
    await new Promise((r) => setTimeout(r, 4000));
    out.config = dump.config;
    out.packetCount = dump.packets.length;
  } catch (e) {
    out.error = e.message;
  } finally {
    try { await sess.stop(); } catch (_) {}
  }
  const file = path.join(os.tmpdir(), 'wb-audio-e2e.json');
  fs.writeFileSync(file, JSON.stringify({ out, dump }));
  console.log('WROTE ' + file);
  console.log('SUM ' + JSON.stringify({ started: out.started, hasDesc: !!(out.config && out.config.description), packets: out.packetCount, error: out.error }));
  process.exitCode = 0;
})();
