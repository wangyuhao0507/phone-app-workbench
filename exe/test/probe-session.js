// 探针：直接在 Node 里跑一个 Session，把 server-log 全打出来，定位真正的失败点
const path = require('path');
const { Adb } = require('../src/main/adb');
const { Session } = require('../src/main/session');

const ADB = path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe');

(async () => {
  const adb = new Adb({ adbPath: ADB, serverPort: 5038, serial: process.argv[2] || 'emulator-5558' });
  const sess = new Session({
    adb,
    pkg: process.argv[3] || 'com.workbench.app',
    label: 'probe',
    width: 720,
    height: 1560,
    dpi: 320,
    maxFps: 30,
    videoBitRate: 2000000,
    logLevel: 'debug',
  });

  sess.on('server-log', (s) => process.stdout.write('[server] ' + s));
  sess.on('forward', (f) => console.log('[forward]', JSON.stringify(f)));
  sess.on('warn', (m) => console.log('[warn]', m));
  sess.on('video-end', (e) => console.log('[video-end]', e.message));
  sess.on('error', (e) => console.log('[error]', e.message));
  sess.on('packet', (p) => {
    if (sess._pktSeq === 1) {
      // 注意 pts/ptsRaw 是 BigInt，绝不能用 JSON.stringify 直接序列化
      console.log('[packet#1]', JSON.stringify({
        config: p.config, keyFrame: p.keyFrame, session: p.session,
        size: p.size, dataLen: p.data ? p.data.length : -1,
        pts: typeof p.pts === 'bigint' ? p.pts.toString() : String(p.pts),
      }));
    }
  });

  try {
    await sess.start();
    console.log('[ready]', JSON.stringify({
      scid: sess.scid, port: sess.localPort, device: sess.device,
      codec: sess.codec, width: sess.width, height: sess.height,
    }));
    await new Promise((r) => setTimeout(r, 4000));
    console.log('[packets]', sess._pktSeq);
  } catch (e) {
    console.log('[START-FAIL]', e.message);
    console.log('--- serverLog ---');
    console.log((sess.serverLog || []).join(''));
  } finally {
    await sess.stop().catch(() => {});
    process.exit(0);
  }
})();
