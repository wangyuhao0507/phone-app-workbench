'use strict';
// 纯 Node 单测入口（不含 Electron）：node test/run.js
// 协议层 / adb 层都必须能离线跑通，R0-1 才有意义。

const { spawnSync } = require('child_process');
const fs = require('fs');
const os = require('os');
const path = require('path');

const files = ['protocol.test.js', 'adb.test.js', 'session.test.js', 'apps.test.js', 'files.test.js', 'bridge-keeper.test.js', 'phone-pick.test.js', 'store.test.js', 'installer.test.js', 'secondary-home.test.js', 'device-message.test.js', 'layout-density.test.js', 'display-size.test.js', 'screen.test.js', 'local-files.test.js', 'file-bridge-retry.test.js', 'tasks.test.js', 'task-reminder.test.js', 'call-watch.test.js', 'app-watch.test.js'];
let failed = 0;

// 子进程的输出写到临时文件，不走管道。
//
// 原来用 execFileSync 的默认管道，Windows 上偶发（约 1/15）
//   `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 76`
// 退出码变 1，把「全绿」报成 FAILED 1。根因是子进程退出时管道上还有未完成的
// 异步写，libuv 在关闭的 async handle 上再发信号。落盘改写就没有这个问题，
// 输出照样完整收得到（而且长输出不会撞 maxBuffer）。
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-test-'));

try {
  for (const f of files) {
    const full = path.join(__dirname, f);
    console.log('\n### ' + f);
    const outFile = path.join(tmp, f + '.out');
    const fd = fs.openSync(outFile, 'w');
    let r;
    try {
      r = spawnSync(process.execPath, [full], {
        stdio: ['ignore', fd, fd],
        windowsHide: true,
        timeout: 180000,
      });
    } finally {
      fs.closeSync(fd);
    }
    const out = fs.readFileSync(outFile, 'utf8');
    if (out) process.stdout.write(out);
    if (r.error) {
      console.error('启动失败：' + r.error.message);
      failed++;
    } else if (r.status !== 0) {
      failed++;
    }
  }
} finally {
  try { fs.rmSync(tmp, { recursive: true, force: true }); } catch (_) { /* 清不掉也无所谓 */ }
}

console.log('\n=== ' + (failed ? 'FAILED ' + failed : 'ALL PASS') + ' ===');
process.exitCode = failed ? 1 : 0;
