/**
 * A4 取证：会话包（PACKET_FLAG_SESSION）到底长什么样？
 *   - 包头的 size 字段是多少？
 *   - payload 是不是 4B flags + 4B width + 4B height（共 12 字节）？
 *
 * 做法：正常起一个会话，出帧后主动发一次 RESIZE_DISPLAY，
 * 服务端改完虚拟屏尺寸会回一个会话包，把它的包头与 payload 全部打出来。
 */
const path = require('path');
const { execFileSync } = require('child_process');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');
const control = require('../src/main/scrcpy/control.js');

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

  const sessionPkts = [];
  let video = 0;
  s.on('packet', (p) => {
    if (p.session) {
      sessionPkts.push(p);
      console.log(`\n>>> 会话包 #${sessionPkts.length}`);
      console.log('    size 字段 = ' + p.size);
      console.log('    payload 长度 = ' + p.data.length);
      if (p.data.length >= 4) {
        const flags = p.data.readUInt32BE(0);
        console.log('    flags = 0x' + flags.toString(16) + ' (bit0 客户端可改尺寸=' + ((flags & 1) !== 0) + ')');
      }
      if (p.data.length >= 12) {
        console.log('    width  = ' + p.data.readUInt32BE(4));
        console.log('    height = ' + p.data.readUInt32BE(8));
      }
      console.log('    raw = ' + p.data.toString('hex'));
    } else if (!p.config) { video++; }
  });
  s.on('error', (e) => console.log('[err]', e.message));

  await s.start();
  console.log('ready ' + s.width + 'x' + s.height + ' scid=' + s.scid);
  await sleep(2500);
  console.log('视频帧=' + video);

  console.log('\n=== 发 RESIZE_DISPLAY 800x600，等会话包 ===');
  s.sendControl(control.resizeDisplay(800, 600));
  await sleep(4000);
  console.log('\n会话包数量=' + sessionPkts.length);
  if (sessionPkts.length === 0) {
    console.log('（没收到会话包；可能本机 clone 尺寸对齐或服务端不回声）');
    console.log('改试：重启 App 触发尺寸变化');
    s.sendControl(control.startApp('com.workbench.app'));
    await sleep(4000);
    console.log('会话包数量=' + sessionPkts.length);
  }

  await s.stop().catch(() => {});
  sh('pkill -f com.genymobile.scrcpy.Server');
  try { execFileSync(adbPath, ['-s', SERIAL, 'forward', '--remove-all'], { stdio: 'ignore' }); } catch (_) {}
  process.exit(0);
}
main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
