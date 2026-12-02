'use strict';
// 端到端：把手机上的 App 卸掉，看 installer 能不能自己装回去。
//   node test/probe-install-e2e.js <serial> [adbServerPort]

const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { Installer, PKG, APK_NAME } = require('../src/main/installer.js');

const serial = process.argv[2];
const serverPort = Number(process.argv[3] || 5038);
if (!serial) {
  console.error('用法：node test/probe-install-e2e.js <serial> [adbServerPort]');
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
  console.log('  [' + level + '] ' + msg);
}

async function installed() {
  const out = await adb.shell(`pm list packages ${PKG}`);
  return String(out).includes(`package:${PKG}`);
}

async function main() {
  const out = {};
  console.log('设备：' + serial);

  out.before = await installed();
  console.log('1. 卸载前已安装 =', out.before);

  if (out.before) {
    console.log('2. 卸载……');
    await adb.shell('pm uninstall ' + PKG, { timeout: 60000 }).catch(() => {});
    for (let i = 0; i < 10 && (await installed()); i++) {
      await new Promise((r) => setTimeout(r, 500));
    }
    out.afterUninstall = await installed();
    console.log('3. 卸载后已安装 =', out.afterUninstall, '（应为 false）');
  }

  console.log('4. installer.ensure() 自动装回去……');
  const inst = new Installer({
    adbProvider: () => adb,
    apkPath: path.join(__dirname, '..', 'vendor', APK_NAME),
    log: LOG,
  });
  const r = await inst.ensure({ timeout: 180000 });
  out.ensure = r;
  console.log('   ensure =', JSON.stringify(r));

  for (let i = 0; i < 10 && !(await installed()); i++) {
    await new Promise((x) => setTimeout(x, 500));
  }
  out.afterInstall = await installed();
  console.log('5. 装完后已安装 =', out.afterInstall, '（应为 true）');

  const ok = out.before === true && out.afterUninstall !== true
    && r.state === 'ok' && r.action === 'installed' && out.afterInstall === true;
  console.log('\n结果 =', JSON.stringify(out, null, 2));
  console.log('结论：' + (ok ? '没装 → 自动装回来了 ✅' : '有问题 ⚠️'));
  process.exitCode = ok ? 0 : 1;
}

main().catch((e) => {
  console.error('崩了：' + (e && e.stack ? e.stack : e));
  process.exitCode = 1;
});
