/** 找出设备侧 scrcpy 服务端进程的真实命令行（toybox ps 会截断，所以读 /proc） */
const path = require('path');
const { execFileSync } = require('child_process');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');

const SERIAL = process.argv[2] || 'emulator-5558';
const VENDOR = path.join(__dirname, '..', 'vendor');
const adbPath = process.env.ADB_PATH || path.join(VENDOR, 'adb', 'adb.exe');
const adb = new Adb({ adbPath, serverPort: 5038, serial: SERIAL });
const sh = (cmd) => {
  try {
    return execFileSync(adbPath, ['-s', SERIAL, 'shell', cmd], {
      encoding: 'utf8', timeout: 20000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (e) { return ''; }
};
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

  console.log('\n=== 所有 app_process 进程（读 /proc/pid/cmdline）===');
  const allPids = sh("ps -A -o PID | tail -n +2").split('\n').map((x) => x.trim()).filter(Boolean);
  let found = 0;
  for (const p of allPids) {
    const cmd = sh(`tr '\\0' ' ' < /proc/${p}/cmdline 2>/dev/null`);
    if (cmd && cmd.includes('scrcpy')) {
      found++;
      console.log(`[${p}] ${cmd}`);
      console.log(`     parent: ${sh(`cat /proc/${p}/status 2>/dev/null | grep ^PPid`)}`);
    }
  }
  console.log('匹配数=' + found);

  console.log('\n=== pkill 精确匹配测试 ===');
  for (const pat of [`scid=${s.scid}`, `com.genymobile.scrcpy.Server`, `scrcpy`]) {
    const r = sh(`pkill -f "${pat}" && echo killed || echo notfound`);
    console.log(`pkill -f "${pat}" → ${r}`);
    await sleep(400);
  }

  try { s._closed = true; s.videoSock && s.videoSock.destroy(); } catch (_) {}
  sh('pkill -f com.genymobile.scrcpy.Server');
  try { execFileSync(adbPath, ['-s', SERIAL, 'forward', '--remove-all'], { stdio: 'ignore' }); } catch (_) {}
  process.exit(0);
}
main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
