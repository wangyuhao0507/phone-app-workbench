// 查两件事（用户 m20121 报的）：
//  1) 横屏到底成不成 —— 产品路径切横屏后，虚拟屏/画布/物理屏各是什么尺寸，画布画面是横的还是竖的
//  2) 后台（窗口都不在前台）时，我们会不会动用户的手机 ——
//     重点看 keepAliveTick 会不会把用户自己按电源键锁的屏点亮
//
// 用法：node probe-userreport.js <serial> [adbPort]
const path = require('path');
const { execFileSync } = require('child_process');
const { Adb } = require('../src/main/adb.js');
const { Session } = require('../src/main/session.js');
const Screen = require('../src/main/screen.js').Screen;

const serial = process.argv[2];
const adbPort = Number(process.argv[3] || 5038);
const ANDROID_HOME = process.env.ANDROID_HOME || '';
const adb = new Adb({ serial, port: adbPort, vendorDir: path.join(__dirname, '..', 'vendor') });
const sc = new Screen({ adb });
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const sh = (c) => execFileSync(adb.binPath ? adb.binPath : path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe'),
  ['-P', String(adbPort), '-s', serial, 'shell', c], { encoding: 'utf8', timeout: 30000 });

function displays() {
  const out = [];
  for (const c of sh('cmd display get-displays').split(/Display id /).slice(1)) {
    const id = (c.match(/^(\d+):/) || [])[1];
    const real = (c.match(/real (\d+)[ x]+(\d+)/) || []);
    const rot = (c.match(/rotation (\d+)/) || [])[1];
    out.push({ id: Number(id), real: real[1] ? real[1] + 'x' + real[2] : null, rot, scrcpy: /scrcpy/.test(c) });
  }
  return out;
}
function overrideInfo() {
  const d = sh('dumpsys display');
  const m = d.match(/mOverrideDisplayInfo=DisplayInfo\{[^}]*?real (\d+) x (\d+)[^}]*?rotation (\d)/);
  return m ? { real: m[1] + 'x' + m[2], rotation: Number(m[3]) } : null;
}
function gesture() {
  const t = sh('dumpsys input 2>/dev/null');
  const m = t.match(/name=GestureNavBottom[^\n]*?touchableRegion=(\[[^\]]*\]\[[^\]]*\](?:\|\[[^\]]*\]\[[^\]]*\])*)/);
  if (!m) return { found: false };
  const rects = m[1].match(/\[\d+,\d+\]\[\d+,\d+\]/g) || [];
  let bottom = 0; let minX = 1e9;
  for (const r of rects) {
    const n = r.match(/-?\d+/g);
    if (n && n.length === 4) {
      const b = parseInt(n[3], 10); if (b > bottom) bottom = b;
      const x = parseInt(n[0], 10); if (x < minX) minX = x;
    }
  }
  return { found: true, region: m[1], bottom, minX };
}
function powerMode() {
  const t = sh('dumpsys SurfaceFlinger | grep powerMode=');
  const m = t.match(/powerMode=(\w+)/);
  return m ? m[1] : 'unknown';
}
function wakefulness() {
  const t = sh('dumpsys power | grep -m1 mWakefulness=');
  const m = t.match(/mWakefulness=(\w+)/);
  return m ? m[1] : 'unknown';
}
function shot(name) {
  const tmp = '/data/local/tmp/pr-' + name + '.png';
  sh('screencap -p ' + tmp);
  const local = path.join(__dirname, '..', '..', '.tmp-check', 'pr-' + name + '.png');
  try {
    execFileSync(path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe'),
      ['-P', String(adbPort), '-s', serial, 'pull', tmp, local], { stdio: 'ignore', timeout: 30000 });
  } catch (_) { /* ignore */ }
  sh('rm -f ' + tmp);
  return local;
}

(async () => {
  const phys = await sc.physicalSize();
  console.log('physical      ', JSON.stringify(phys));
  console.log('--- 起始状态 ---');
  console.log('override      ', JSON.stringify(overrideInfo()));
  console.log('displays      ', JSON.stringify(displays()));
  console.log('gesture       ', JSON.stringify(gesture()));
  console.log('power         ', powerMode(), wakefulness());

  console.log('\n=== 1) 横屏产品路径 ===');
  const s = new Session({
    adb, pkg: 'com.zhihu.android', label: '知乎', orientation: 'landscape',
    vdSizeMode: 'custom', width: Math.max(phys.width, phys.height), height: Math.min(phys.width, phys.height),
    dpi: phys.dpi, captureOrientation: '0',
  });
  s.on('server-log', (l) => { if (process.env.V) process.stdout.write('[srv] ' + l); });
  await s.start();
  await sleep(5000);
  console.log('session meta  ', s.width + 'x' + s.height, 'displayId=' + s.displayId);
  console.log('displays      ', JSON.stringify(displays()));
  console.log('override      ', JSON.stringify(overrideInfo()));
  console.log('gesture(建屏) ', JSON.stringify(gesture()));
  console.log('phone shot    ', shot('land-session'));
  await s.stop();
  await sleep(2500);
  console.log('--- 关窗后 ---');
  console.log('displays      ', JSON.stringify(displays()));
  console.log('override      ', JSON.stringify(overrideInfo()));
  console.log('gesture(关窗) ', JSON.stringify(gesture()));

  console.log('\n=== 2) 用户自己按电源键锁屏，保活会不会点亮 ===');
  sh('input keyevent 26');
  await sleep(2500);
  console.log('after power-key: power=' + powerMode() + ' wakefulness=' + wakefulness());
  const r1 = await sc.ensureAwake();
  console.log('ensureAwake() ->', JSON.stringify(r1));
  await sleep(2000);
  console.log('after ensureAwake: power=' + powerMode() + ' wakefulness=' + wakefulness());

  console.log('\n--- 收尾还原 ---');
  await sc.screenOn();
  await sleep(1500);
  console.log('final displays', JSON.stringify(displays()));
  console.log('final gesture ', JSON.stringify(gesture()));
  console.log('final power   ', powerMode(), wakefulness());
  process.exitCode = 0;
})().catch((e) => { console.log('FATAL', e.message, e.stack && e.stack.split('\n')[1]); process.exitCode = 1; });
