/** 起一个会话，抓设备侧 scrcpy 进程的完整 cmdline，确认能否按 scid 精确杀 */
const path = require('path');
const { execFileSync } = require('child_process');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');

const SERIAL = process.argv[2] || 'emulator-5558';
const VENDOR = path.join(__dirname, '..', 'vendor');
const adbPath = process.env.ADB_PATH || path.join(VENDOR, 'adb', 'adb.exe');
const adb = new Adb({ adbPath, serverPort: 5038, serial: SERIAL });

function sh(cmd) {
  try {
    return execFileSync(adbPath, ['-s', SERIAL, 'shell', cmd], {
      encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (e) { return ''; }
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  sh('pkill -f com.genymobile.scrcpy.Server');
  try { execFileSync(adbPath, ['-s', SERIAL, 'forward', '--remove-all'], { stdio: 'ignore' }); } catch (_) {}
  await sleep(500);

  const s = new Session({
    adb, pkg: 'com.workbench.app', label: 'x',
    width: 480, height: 1040, dpi: 240, maxFps: 30, videoBitRate: 1500000,
    logLevel: 'info', serverJar: path.join(VENDOR, 'scrcpy-server'),
  });
  s.on('packet', () => {});
  s.on('error', (e) => console.log('ERR', e.message));
  await s.start();
  console.log('READY scid=' + s.scid);
  await sleep(1500);

  // 用 /proc/<pid>/cmdline 取完整参数（ps 的 ARGS 会被截断）
  const pids = sh("ps -A | grep 'scrcpy.Server' | grep -v grep | awk '{print $2}'")
    .split('\n').filter((x) => /^\d+$/.test(x.trim())).map((x) => x.trim());
  console.log('设备侧进程数=' + pids.length);
  for (const p of pids) {
    const cmd = sh(`tr '\\0' ' ' < /proc/${p}/cmdline`);
    console.log(`  [${p}] ${cmd.slice(0, 300)}`);
  }

  // 试探：按 scid=1 精确杀，看能否只杀掉这一个
  console.log('\n--- 试 pkill -f "scid=' + s.scid + '" ---');
  console.log('kill 输出：' + JSON.stringify(sh(`pkill -f "scid=${s.scid}" && echo killed || echo notfound`)));
  await sleep(1000);
  const after = sh("ps -A | grep 'scrcpy.Server' | grep -v grep | wc -l");
  console.log('剩余进程数=' + after);

  try { s._closed = true; s.videoSock && s.videoSock.destroy(); } catch (_) {}
  sh('pkill -f com.genymobile.scrcpy.Server');
  try { execFileSync(adbPath, ['-s', SERIAL, 'forward', '--remove-all'], { stdio: 'ignore' }); } catch (_) {}
  process.exit(0);
}
main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
