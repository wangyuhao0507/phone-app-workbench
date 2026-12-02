/**
 * 回归 A1：关掉一个窗口（走真实的 Session.stop()）不能影响另一个窗口。
 *
 * 旧实现 stop() 里 `pkill -f com.genymobile.scrcpy.Server` 会把同设备上所有
 * 会话的服务端全部杀掉 —— 关一个窗口其余全断流。现在改成读 /proc/<pid>/
 * cmdline 精确比对 scid 再 kill。
 *
 * 本探针起两路会话，调用 A.stop()，然后断言：
 *   1) A 的服务端进程确实没了（否则留垃圾）
 *   2) B 的服务端进程还在
 *   3) B 还能继续出帧（触发重绘，排除「画面本来就是静态」的假阴性）
 */
const path = require('path');
const { execFileSync } = require('child_process');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');
const { injectKeycode } = require('../src/main/scrcpy/control.js');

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

function aliveScids() {
  const out = [];
  const pids = sh('ps -A -o PID | tail -n +2')
    .split('\n').map((x) => x.trim()).filter((x) => /^\d+$/.test(x));
  for (const p of pids) {
    const c = sh(`tr '\\0' ' ' < /proc/${p}/cmdline 2>/dev/null`);
    // 服务端命令行里的 scid 是十六进制（Integer.toHexString），转回十进制再比
    const m = /com\.genymobile\.scrcpy\.Server .*?scid=([0-9a-f]+)/.exec(c);
    if (m) out.push(String(parseInt(m[1], 16)));
  }
  return out.sort();
}

function clean() {
  sh('pkill -9 -f com.genymobile.scrcpy');
  try { execFileSync(adbPath, ['-s', SERIAL, 'forward', '--remove-all'], { stdio: 'ignore' }); } catch (_) {}
}

async function main() {
  clean();
  await sleep(700);
  const base = aliveScids();
  console.log('清理后存活 scid: ' + JSON.stringify(base));
  if (base.length) { console.log('⚠ 清理不干净，先停下'); process.exit(1); }

  const mk = (label) => new Session({
    adb, pkg: 'com.workbench.app', label,
    width: 480, height: 1040, dpi: 240, maxFps: 30, videoBitRate: 1500000,
    logLevel: 'info', serverJar: path.join(VENDOR, 'scrcpy-server'),
  });
  const a = mk('A');
  const b = mk('B');
  let fa = 0; let fb = 0;
  a.on('packet', (p) => { if (!p.config) fa++; });
  b.on('packet', (p) => { if (!p.config) fb++; });
  a.on('error', (e) => console.log('[A err]', e.message));
  b.on('error', (e) => console.log('[B err]', e.message));

  await a.start();
  await b.start();
  console.log(`A scid=${a.scid} / B scid=${b.scid}`);
  await sleep(3500);
  const scidsBefore = aliveScids();
  console.log(`基线：A 帧=${fa} B 帧=${fb} 服务端 scid=${JSON.stringify(scidsBefore)}`);

  // 关键：走真实 stop() 路径（被测代码）
  console.log('\n=== 调用 A.stop()（真实停止路径）===');
  const t0 = Date.now();
  await a.stop();
  console.log(`A.stop() 耗时 ${Date.now() - t0}ms`);

  await sleep(2500);
  const scidsAfter = aliveScids();
  console.log('停止后服务端 scid: ' + JSON.stringify(scidsAfter));

  // 给 B 发一次返回键，强制它重绘，才能证明「还在出帧」
  const fbBefore = fb;
  try {
    b.sendControl(injectKeycode(0, 4, 0, 0)); // KEYCODE_BACK down
    b.sendControl(injectKeycode(1, 4, 0, 0));
  } catch (e) { console.log('[B 注入失败]', e.message); }
  await sleep(2500);
  console.log(`注入后：B 帧 ${fbBefore} → ${fb}`);
  // 再拉回前台，供后续人工查看
  try { await b.restartApp(); } catch (_) {}

  const aGone = !scidsAfter.includes(String(a.scid));
  const bAlive = scidsAfter.includes(String(b.scid));
  const bFrames = fb > fbBefore;

  console.log('\n=== 结论 ===');
  console.log(`A 的服务端已清除：${aGone ? '是 ✅' : '否 ❌（残留 scid=' + a.scid + '）'}`);
  console.log(`B 的服务端仍存活：${bAlive ? '是 ✅' : '否 ❌'}`);
  console.log(`B 仍在出帧：      ${bFrames ? '是 ✅（' + fbBefore + '→' + fb + '）' : '否 ❌（画面可能静态，需人工确认）'}`);

  await b.stop().catch(() => {});
  clean();
  await sleep(500);
  console.log('收尾清理后存活 scid: ' + JSON.stringify(aliveScids()));
  const pass = aGone && bAlive && bFrames;
  console.log(pass ? '\n>>> A1 PASS' : '\n>>> A1 FAIL');
  process.exit(pass ? 0 : 2);
}
main().catch((e) => { console.error('FATAL', e.message); process.exit(1); });
