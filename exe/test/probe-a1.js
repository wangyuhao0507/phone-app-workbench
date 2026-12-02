/**
 * 验证 A1 的前提：客户端断开 socket 后，scrcpy-server 会不会自己退出？
 *
 * 做法：起两个 Session，等两个都出帧，然后只 destroy 掉其中一个的 socket
 * （不调 stop()，不发任何 pkill），观察：
 *   - 另一个会话的帧数是否继续增长（这是 A1 说「全都断流」的那一面）
 *   - 被断开那个会话的服务端进程是否自己消失（这是「不需要 pkill」的依据）
 */
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');
const { execFileSync } = require('child_process');

const SERIAL = process.argv[2] || 'emulator-5558';
const VENDOR = require('path').join(__dirname, '..', 'vendor');
const adbPath = process.env.ADB_PATH || require('path').join(VENDOR, 'adb', 'adb.exe');

const adb = new Adb({ adbPath, serverPort: 5038, serial: SERIAL });

function sh(cmd) {
  try {
    return execFileSync(adbPath, ['-s', SERIAL, 'shell', cmd], {
      encoding: 'utf8', timeout: 15000, stdio: ['ignore', 'pipe', 'ignore'],
    }).trim();
  } catch (e) {
    return '<err ' + e.message.split('\n')[0] + '>';
  }
}

function serverPids() {
  const out = sh('ps -A -o PID,ARGS 2>/dev/null | grep com.genymobile.scrcpy.Server | grep -v grep');
  return out.split('\n').filter(Boolean).map((l) => {
    const m = /^\s*(\S+)\s+(\S+)/.exec(l);
    return m ? { pid: m[1], args: m[2] } : null;
  }).filter(Boolean);
}

function displayIds() {
  const out = sh('dumpsys display 2>/dev/null | grep -o "scrcpy,[0-9]*" | sort -u');
  return out.split('\n').filter(Boolean);
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function main() {
  console.log('=== 清理 ===');
  sh('pkill -f com.genymobile.scrcpy.Server');
  try { execFileSync(adbPath, ['-s', SERIAL, 'forward', '--remove-all'], { stdio: 'ignore' }); } catch (_) {}
  await sleep(600);

  console.log('\n=== 起两个会话 ===');
  const mk = (pkg, label) => new Session({
    adb, pkg, label, width: 480, height: 1040, dpi: 240,
    maxFps: 30, videoBitRate: 1500000, logLevel: 'info',
    serverJar: require('path').join(VENDOR, 'scrcpy-server'),
  });

  const a = mk('com.workbench.app', 'A');
  const b = mk('com.henry.appmanager', 'B');
  let fa = 0; let fb = 0;
  a.on('packet', (p) => { if (!p.config) fa++; });
  b.on('packet', (p) => { if (!p.config) fb++; });
  a.on('error', (e) => console.log('[A error]', e.message));
  b.on('error', (e) => console.log('[B error]', e.message));
  a.on('video-end', (e) => console.log('[A video-end]', e.message));
  b.on('video-end', (e) => console.log('[B video-end]', e.message));

  await a.start();
  console.log('A ready, scid=' + a.scid + ' ' + a.width + 'x' + a.height);
  await b.start();
  console.log('B ready, scid=' + b.scid + ' ' + b.width + 'x' + b.height);

  await sleep(3000);
  console.log(`\n出帧情况：A=${fa} B=${fb}`);
  console.log('服务端进程数：' + serverPids().length);
  console.log('虚拟屏：' + JSON.stringify(displayIds()));

  console.log('\n=== 只 destroy A 的 socket（不调 stop、不发 pkill）===');
  try { a.videoSock && a.videoSock.destroy(); } catch (_) {}
  try { a.controlSock && a.controlSock.destroy(); } catch (_) {}
  a._closed = true;   // 让 _pumpFrames 别再把结束当异常报出来

  const faBefore = fa; const fbBefore = fb;
  await sleep(5000);

  console.log(`\n5 秒后：A 帧数 ${faBefore} → ${fa}（应停）`);
  console.log(`5 秒后：B 帧数 ${fbBefore} → ${fb}（应该继续增长 ← A1 的关键）`);
  const pids = serverPids();
  console.log('服务端进程数：' + pids.length + (pids.length ? ' → ' + JSON.stringify(pids) : '（全没了）'));
  console.log('虚拟屏：' + JSON.stringify(displayIds()));

  console.log('\n=== 结论 ===');
  console.log('B 是否继续出帧：' + (fb > fbBefore + 5 ? '是 ✅（说明只 destroy socket 不会牵连另一个）' : '否 ❌（说明 pkill 不是唯一问题，还有别的牵连）'));
  console.log('A 的服务端是否自己退出：' + (pids.length < 2 ? '是 ✅（可以删掉 pkill）' : '否 ❌（服务端残留，删 pkill 会泄漏进程）'));

  // 收尾：两个都正常 stop
  await b.stop().catch(() => {});
  sh('pkill -f com.genymobile.scrcpy.Server');
  try { execFileSync(adbPath, ['-s', SERIAL, 'forward', '--remove-all'], { stdio: 'ignore' }); } catch (_) {}
  process.exit(0);
}

main().catch((e) => { console.error('FATAL', e); process.exit(1); });
