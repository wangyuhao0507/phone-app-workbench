// 用 exe 自己的 Adb / Session 类复现「push scrcpy-server」这条路径
// 目的：搞清楚为什么 _ensureServerPushed 之后 jar 还是不在
const path = require('path');
const { Adb, SCRCPY_SERVER_REMOTE } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');

const SERIAL = process.argv[2] || '192.168.1.10:5555';
const PORT = Number(process.argv[3] || 5038);
const JAR = path.join(__dirname, '..', 'vendor', 'scrcpy-server');

(async () => {
  const adb = new Adb({ adbPath: path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe'), serverPort: PORT });
  adb.serial = SERIAL;

  const exists = async () => {
    try {
      const out = await adb.exec(['shell', 'ls -l ' + SCRCPY_SERVER_REMOTE + ' 2>&1']);
      return String(out).trim();
    } catch (e) {
      return 'ERR ' + e.message.split('\n')[0];
    }
  };

  console.log('[1] push 前:', await exists());

  try {
    const r = await adb.push(JAR, SCRCPY_SERVER_REMOTE);
    console.log('[2] push 返回:', JSON.stringify(String(r).trim()));
  } catch (e) {
    console.log('[2] push 抛错:', e.message.split('\n').slice(0, 3).join(' | '));
  }

  console.log('[3] push 后立刻:', await exists());

  await new Promise((r) => setTimeout(r, 1500));
  console.log('[4] 等 1.5s 后:', await exists());

  // 再走一遍 Session 的完整启动
  const sess = new Session({
    id: 'probe1',
    pkg: 'com.zhihu.android',
    label: '知乎',
    adb,
    serverJar: JAR,
    width: 1264, height: 2800, dpi: 320,
    vdSizeMode: 'follow',
    maxFps: 40, videoBitRate: 4000000,
  });
  let frames = 0;
  sess.on('packet', () => { frames++; });
  sess.on('server-log', (s) => console.log('    [server]', String(s).trim().slice(0, 120)));
  sess.on('error', (e) => console.log('[5] session error:', e.message.split('\n')[0]));

  try {
    await sess.start();
    console.log('[5] start ok, displayId =', sess.displayId);
  } catch (e) {
    console.log('[5] start 抛错:', e.message.split('\n')[0]);
  }

  await new Promise((r) => setTimeout(r, 6000));
  console.log('[6] 6 秒内帧数 =', frames, ' state =', sess.state);
  console.log('[7] jar 现在:', await exists());
  await sess.stop().catch(() => {});
  await new Promise((r) => setTimeout(r, 600));
  console.log('[8] stop 后 jar:', await exists());
  process.exitCode = frames > 0 ? 0 : 1;
})();
