'use strict';
// 离线重扫全部 App 图标：直接对着真实的 stateDir 跑一遍 Apps.scan(force)
// 用法：node test/rescan-icons.js <serial> [adbServerPort]
//
// 为什么需要它：图标提取逻辑改过（ICON_VERSION +1）之后，产品自己也会在下次扫描时
// 清掉旧图标，但那要走一遍完整扫描且必须在界面跑起来后。
// 这个脚本让「升级后第一次启动」不必等 —— 提前把缓存和图标做好。
//
// 现在图标由手机上的 wbicons.dex 用系统 PackageManager 直接给（见 tools/icondex/），
// 全量 168 个 App 约 4 秒（dex 2.8s + pull 1.6s）。

const path = require('path');
const os = require('os');

const { Adb } = require('../src/main/adb.js');
const { Apps } = require('../src/main/apps.js');

const SERIAL = process.argv[2] || '';
const PORT = Number(process.argv[3] || 5038);

// 与主进程一致：Electron 的 userData 目录
const STATE_DIR = path.join(process.env.APPDATA || os.homedir(), '投屏工作台', 'state');

(async () => {
  if (!SERIAL) {
    console.log('用法：node test/rescan-icons.js <serial> [adbServerPort]');
    process.exitCode = 1;
    return;
  }
  const adb = new Adb({ serverPort: PORT });
  adb.serial = SERIAL;
  adb.devices();

  const apps = new Apps({
    adb,
    dexPath: path.join(__dirname, '..', 'vendor', 'wbicons.dex'),
    stateDir: STATE_DIR,
    tmpDir: path.join(os.tmpdir(), 'toupping-apps'),
    log: (m) => console.log('  [apps] ' + m),
  });

  console.log('stateDir =', STATE_DIR);
  const t0 = Date.now();
  const r = await apps.scan(null, { force: true });
  const secs = ((Date.now() - t0) / 1000).toFixed(1);

  const withIcon = r.apps.filter((a) => a.icon).length;
  const noIcon = r.apps.filter((a) => !a.icon).length;
  const files = require('fs').readdirSync(apps.iconsDir);
  console.log(`\n扫完：${r.total} 个，用时 ${secs}s`);
  console.log(`  有图标 ${withIcon}，没图标 ${noIcon}，图标文件 ${files.length} 个`);
  console.log('  没图标的：', r.apps.filter((a) => !a.icon).map((a) => `${a.label}(${a.pkg})`).join(', ') || '(无)');

  process.exitCode = 0;
})();
