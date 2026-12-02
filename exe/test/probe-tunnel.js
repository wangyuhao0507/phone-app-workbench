// 裸探针：只验证「adb forward → 手机 abstract socket → 读到哑字节」这一条链路。
// 不经过 Session/ByteSource，用最原始的 net + child_process，方便看每一步的真实结果。
const { spawn, execFileSync } = require('child_process');
const net = require('net');
const path = require('path');

const SERIAL = process.argv[2] || 'emulator-5558';
const PKG = process.argv[3] || 'com.workbench.app';
const ADB = path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const JAR = path.join(__dirname, '..', 'vendor', 'scrcpy-server');
const REMOTE = '/data/local/tmp/scrcpy-server.jar';
const SCID = 1;
const SOCK = 'scrcpy_' + SCID.toString(16).padStart(8, '0');
const PORT = 41555; // 固定端口，方便复用

const log = (...a) => console.log('[' + new Date().toISOString().slice(11, 23) + ']', ...a);

function adb(args, opts = {}) {
  return execFileSync(ADB, ['-s', SERIAL, ...args], {
    encoding: 'utf8', maxBuffer: 64 << 20, ...opts,
  });
}

(async () => {
  log('server jar 推送到', REMOTE);
  adb(['push', JAR, REMOTE]);
  try { adb(['forward', '--remove', 'tcp:' + PORT]); } catch (_) {}
  adb(['forward', 'tcp:' + PORT, 'localabstract:' + SOCK]);
  log('forward ok → tcp:' + PORT, 'localabstract:' + SOCK);
  log('forward list:', adb(['forward', '--list']).trim());

  const args = ['5.0.1', 'scid=' + SCID, 'log_level=debug', 'tunnel_forward=true',
    'video=true', 'audio=false', 'control=true', 'video_codec=h264',
    'video_bit_rate=2000000', 'max_fps=30', 'max_size=1560',
    'new_display=720x1560/320', 'vd_system_decorations=false',
    'vd_destroy_content=true', 'display_ime_policy=local',
    'keep_active=true', 'power_on=true', 'send_device_meta=true',
    'send_frame_meta=true', 'send_dummy_byte=true', 'send_stream_meta=true'];

  const cmd = 'CLASSPATH=' + REMOTE + ' app_process / com.genymobile.scrcpy.Server ' + args.join(' ');
  log('起 server:', cmd.slice(0, 120) + '…');
  const srv = spawn(ADB, ['-s', SERIAL, 'shell', cmd], { stdio: ['ignore', 'pipe', 'pipe'] });
  srv.stdout.on('data', (d) => log('[srv.out]', d.toString().trim()));
  srv.stderr.on('data', (d) => log('[srv.err]', d.toString().trim()));
  srv.on('exit', (c, s) => log('[srv.exit]', c, s));

  // 每 300ms 试一次连接，1.2 秒内读不到字节就作废、重连
  const deadline = Date.now() + 20000;
  let attempt = 0;
  let ok = null;
  while (Date.now() < deadline && !ok) {
    attempt++;
    const result = await new Promise((resolve) => {
      const s = net.connect(PORT, '127.0.0.1');
      let done = false;
      const finish = (v) => { if (!done) { done = true; try { s.destroy(); } catch (_) {} resolve(v); } };
      const to = setTimeout(() => finish({ ok: false, why: 'timeout' }), 1200);
      s.on('connect', () => log('  #' + attempt, 'tcp connected'));
      s.on('data', (d) => {
        clearTimeout(to);
        log('  #' + attempt, 'recv', d.length, 'bytes, first=0x' + d[0].toString(16));
        finish({ ok: true, data: d });
      });
      s.on('error', (e) => { clearTimeout(to); finish({ ok: false, why: e.message }); });
      s.on('close', () => { clearTimeout(to); finish({ ok: false, why: 'closed' }); });
    });
    if (result.ok) ok = result;
    else log('  #' + attempt, 'fail:', result.why);
    if (!ok) await new Promise((r) => setTimeout(r, 300));
  }

  if (ok) {
    log('✅ 拿到哑字节，链路通');
  } else {
    log('❌ 20 秒内没拿到哑字节');
    log('unix sockets:');
    try { log(adb(['shell', 'cat /proc/net/unix | grep -i scrcpy'])); } catch (e) { log('  (none)', e.message); }
    log('server 进程:');
    try { log(adb(['shell', 'ps -A | grep -i scrcpy'])); } catch (e) { log('  (none)', e.message); }
  }

  try { srv.kill(); } catch (_) {}
  try { adb(['shell', 'pkill -f com.genymobile.scrcpy.Server']); } catch (_) {}
  try { adb(['forward', '--remove', 'tcp:' + PORT]); } catch (_) {}
  process.exit(ok ? 0 : 1);
})().catch((e) => { log('异常', e); process.exit(2); });
