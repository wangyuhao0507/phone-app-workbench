/**
 * A1 复核 v2：
 *  - 两个会话都用 com.workbench.app（输入框有光标闪烁，是稳定出帧的）
 *  - 关掉 A 之后，对 B 发一次按键（强制重绘），看 B 还能不能收到新帧
 *  - 同时检查 B 的 socket 是否还活着
 */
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
const pids = () => sh('ps -A -o PID,ARGS 2>/dev/null | grep com.genymobile.scrcpy.Server | grep app_process | grep -v grep')
  .split('\n').filter(Boolean).length;
const displays = () => sh('dumpsys display 2>/dev/null | grep -o "scrcpy,[0-9]*" | sort -u').split('\n').filter(Boolean);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  sh('pkill -f com.genymobile.scrcpy.Server');
  try { execFileSync(adbPath, ['-s', SERIAL, 'forward', '--remove-all'], { stdio: 'ignore' }); } catch (_) {}
  await sleep(500);

  const mk = (label) => new Session({
    adb, pkg: 'com.workbench.app', label,
    width: 480, height: 1040, dpi: 240, maxFps: 30, videoBitRate: 1500000,
    logLevel: 'info', serverJar: path.join(VENDOR, 'scrcpy-server'),
  });

  const a = mk('A'); const b = mk('B');
  let fa = 0; let fb = 0;
  a.on('packet', (p) => { if (!p.config) fa++; });
  b.on('packet', (p) => { if (!p.config) fb++; });
  b.on('video-end', (e) => console.log('[B video-end]', e.message));
  b.on('error', (e) => console.log('[B error]', e.message));

  await a.start(); await b.start();
  console.log('A scid=' + a.scid + ' / B scid=' + b.scid);
  await sleep(3500);
  console.log(`基线：A=${fa} B=${fb} 服务端=${pids()} 虚拟屏=${JSON.stringify(displays())}`);

  console.log('\n--- 关 A（只 destroy socket + 移除自己的 forward，不 pkill）---');
  try { a.videoSock.destroy(); } catch (_) {}
  try { a.controlSock.destroy(); } catch (_) {}
  a._closed = true;
  try { await adb.forwardRemoveLocal(a.localPort); } catch (_) {}
  await sleep(2500);
  const fbAfterClose = fb;
  console.log(`A 关闭后：A=${fa} B=${fb} 服务端=${pids()} 虚拟屏=${JSON.stringify(displays())}`);

  console.log('\n--- 给 B 发一次按键，强制它重绘 ---');
  try { b.sendControl(require('../src/main/scrcpy/control').injectKeycode(0, 4, 0, 0)); } catch (e) { console.log('sendKey err', e.message); }
  await sleep(3000);
  console.log(`B 收到新帧：${fbAfterClose} → ${fb}`);
  console.log('B.videoSock.destroyed = ' + (b.videoSock ? b.videoSock.destroyed : 'null'));
  console.log('B._closed = ' + b._closed);

  console.log('\n=== 结论 ===');
  console.log('A 关掉后 B 还能出新帧：' + (fb > fbAfterClose + 2 ? '是 ✅ A1 的连带断流确实来自 pkill' : '否 ❌ 还有别的机制'));
  console.log('A 的服务端自己退出了：' + (pids() <= 1 ? '是 ✅ 删 pkill 安全' : '否 ❌ 删了会泄漏 ' + pids() + ' 个进程'));
  console.log('A 的虚拟屏消失了：' + (displays().length <= 1 ? '是 ✅' : '否：' + JSON.stringify(displays())));

  await b.stop().catch(() => {});
  sh('pkill -f com.genymobile.scrcpy.Server');
  try { execFileSync(adbPath, ['-s', SERIAL, 'forward', '--remove-all'], { stdio: 'ignore' }); } catch (_) {}
  process.exit(0);
}
main().catch((e) => { console.error('FATAL', e); process.exit(1); });
