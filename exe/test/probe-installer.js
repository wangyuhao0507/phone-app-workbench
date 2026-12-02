'use strict';
// 真机/模拟器探针：验证 installer 的判断链路与 bridge-keeper 的「没装 / 未就绪」分流。
//   node test/probe-installer.js <serial> [adbServerPort]
// 不装任何东西（除非显式 --force），只读状态。

const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Installer, PKG, APK_NAME } = require('../src/main/installer.js');
const { BridgeKeeper } = require('../src/main/bridge-keeper.js');

const serial = process.argv[2];
const serverPort = Number(process.argv[3] || 5038);
if (!serial) {
  console.error('用法：node test/probe-installer.js <serial> [adbServerPort]');
  process.exit(2);
}

const adb = new Adb({
  adbPath: path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe'),
  serverPort,
  serial,
});

const log = [];
function LOG(level, msg) {
  log.push(level + ':' + msg);
  console.log('[' + level + '] ' + msg);
}

async function main() {
  console.log('设备：' + serial);
  const inst = new Installer({
    adbProvider: () => adb,
    apkPath: path.join(__dirname, '..', 'vendor', APK_NAME),
    log: LOG,
    onState: (s) => console.log('[state] ' + JSON.stringify(s)),
  });

  console.log('\n--- 1. 本地交付包 ---');
  console.log('hasApk =', inst.hasApk(), '(' + inst.snapshot().hasApk + ')');

  console.log('\n--- 2. 手机上装了什么 ---');
  const out = await adb.shell(`pm list packages ${PKG}`);
  console.log('pm list packages →', JSON.stringify(String(out).trim()));

  console.log('\n--- 3. installer.ensure()（已装则不该重装） ---');
  const r = await inst.ensure();
  console.log('ensure =', JSON.stringify(r));
  console.log('snapshot =', JSON.stringify(inst.snapshot()));

  console.log('\n--- 4. bridge-keeper 对「没装」的识别 ---');
  // 临时把包名换成一个肯定不存在的，模拟「没装」
  const fakeKeeper = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => ({ health: async () => { throw new Error('ECONNRESET'); } }),
    refreshForward: async () => {},
    log: LOG,
  });
  const installed = await fakeKeeper.isInstalled(adb);
  console.log('isInstalled(真包名) =', installed, '（应为 true）');

  const missing = await adb.shell('pm list packages com.no.such.pkg.app');
  console.log('pm list packages com.no.such.pkg.app →', JSON.stringify(String(missing).trim()), '（应为空）');

  let svcErr = null;
  try {
    await adb.shell('am start-foreground-service -n com.no.such.pkg.app/.BridgeService');
  } catch (e) {
    svcErr = e.message;
  }
  console.log('拉起不存在的服务 →', svcErr ? svcErr.split('\n')[0] : '(没报错)');
  console.log('注意：这句错误与「开机还没就绪」完全相同 —— 只能靠 pm list packages 区分');

  const ok = inst.hasApk() && r.state === 'ok' && installed === true;
  console.log('\n结论：' + (ok ? '安装器判断链路正常 ✅' : '有问题 ⚠️'));
  console.log('日志条数：' + log.length);
  // 别用 process.exit()：Windows 上还有正在关闭的 libuv 句柄时会撞
  // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`，退出码变 1。
  process.exitCode = ok ? 0 : 1;
  // execFile 的内部句柄要让它自然收尾
  setTimeout(() => {}, 50);
}

main().catch((e) => {
  console.error('崩了：' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
});
