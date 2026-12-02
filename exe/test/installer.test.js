'use strict';
// 手机端 App 安装器的离线单测。不碰手机、不碰 adb。
//
// 验的是「什么时候该装、什么时候不该装」这条判断，因为装错的代价很高：
// 每装一次，手机上那条 App 的「所有文件访问权限」（appops）和前台服务都会
// 掉一遍，用户会看到「文件桥突然连不上了」。所以装之前必须先确认手机上
// 到底有没有 —— 而 `dumpsys package <pkg>` 在没装时输出是空的、不会报错，
// 只有 `pm list packages <pkg>` 的空输出才是可靠判据（真机实测）。

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { Installer, APK_NAME } = require('../src/main/installer.js');

const cases = [];
function test(name, fn) { cases.push({ name, fn }); }

// 假 adb：shell 命令按预设返回值，install 记录调用次数
function fakeAdb(opts = {}) {
  const shells = [];
  let installs = 0;
  return {
    shells,
    installs: () => installs,
    exists: () => opts.exists !== false,
    serial: opts.serial === null ? null : (opts.serial || 'fake-serial'),
    async shell(cmd) {
      shells.push(cmd);
      if (opts.shellThrow) throw new Error(opts.shellThrow);
      if (cmd.includes('pm list packages')) {
        // 没装时 pm 的输出是空字符串，装了才有 package:xxx
        return opts.installed ? 'package:com.workbench.app\n' : '';
      }
      if (cmd.includes('dumpsys package')) {
        return opts.installed ? '    versionName=1.0\n' : '';
      }
      return '';
    },
    async install(localApk) {
      installs++;
      if (opts.installFail) throw new Error(opts.installFail);
      return 'Success';
    },
  };
}

function tmpApk(size = 1024) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-inst-'));
  const p = path.join(dir, APK_NAME);
  if (size > 0) fs.writeFileSync(p, Buffer.alloc(size));
  return p;
}

function make(o = {}) {
  const adb = o.adb !== undefined ? o.adb : fakeAdb({ installed: false });
  const states = [];
  const logs = [];
  const inst = new Installer({
    adbProvider: () => adb,
    apkPath: o.apkPath || tmpApk(),
    log: (lvl, msg) => logs.push(lvl + ':' + msg),
    onState: (s) => states.push(s),
  });
  return { inst, adb, states, logs };
}

test('手机上已经装了：不重复安装（重装会掉权限和前台服务）', async () => {
  const { inst, adb } = make({ adb: fakeAdb({ installed: true }) });
  const r = await inst.ensure();
  assert.strictEqual(r.state, 'ok');
  assert.strictEqual(r.action, 'none');
  assert.strictEqual(adb.installs(), 0, '已经装了就不该再装一遍');
  assert.strictEqual(inst.snapshot().installedVersion, '1.0');
});

test('手机上没装：装一次，并回读版本号', async () => {
  const { inst, adb } = make({ adb: fakeAdb({ installed: false }) });
  const r = await inst.ensure();
  assert.strictEqual(r.state, 'ok');
  assert.strictEqual(r.action, 'installed');
  assert.strictEqual(adb.installs(), 1);
  assert.ok(adb.shells.some((c) => c.includes('pm list packages')), '装之前必须先查装没装');
});

test('force：已经装了也要重装（用户点「重新安装手机端」）', async () => {
  const { inst, adb } = make({ adb: fakeAdb({ installed: true }) });
  const r = await inst.ensure({ force: true });
  assert.strictEqual(r.action, 'reinstalled');
  assert.strictEqual(adb.installs(), 1);
});

test('没有手机：直接 no-device，不发任何命令', async () => {
  const adb = fakeAdb({ serial: null });
  const { inst } = make({ adb });
  const r = await inst.ensure();
  assert.strictEqual(r.state, 'no-device');
  assert.strictEqual(adb.shells.length, 0);
  assert.strictEqual(adb.installs(), 0);
});

test('交付包里没有 APK：报 no-apk，不能装作装好了', async () => {
  const { inst, adb, logs } = make({ apkPath: tmpApk(0) });
  const r = await inst.ensure();
  assert.strictEqual(r.state, 'no-apk');
  assert.strictEqual(adb.installs(), 0);
  assert.ok(logs.some((l) => l.startsWith('warn')), '缺安装包要出警告');
});

test('安装失败：报 failed 并带上原因', async () => {
  const { inst } = make({ adb: fakeAdb({ installed: false, installFail: 'INSTALL_FAILED_INSUFFICIENT_STORAGE' }) });
  const r = await inst.ensure();
  assert.strictEqual(r.state, 'failed');
  assert.ok(/INSUFFICIENT_STORAGE/.test(r.error), r.error);
});

test('查不出包（shell 抛错）：报 unknown，不盲装也不装成功的假象', async () => {
  const adb = fakeAdb({ shellThrow: 'error: device offline' });
  const { inst, logs } = make({ adb });
  const r = await inst.ensure();
  assert.strictEqual(r.state, 'unknown', '查不出来不能当成没装');
  assert.strictEqual(adb.installs(), 0, '链路坏的时候不该去盲装（会卡满 180 秒超时）');
  assert.ok(logs.some((l) => l.startsWith('warn')), '查不出来要出警告');
});

test('system_server 挂了（Broken pipe）：同样报 unknown', async () => {
  // 真机/模拟器实测：system_server 死后 `pm list packages` 会输出
  // `cmd: Failure calling service package: Broken pipe (32)` 并以 exit 224 退出，
  // 不是空输出。若把它当成「没装」就会去盲装。
  const adb = fakeAdb({ shellThrow: 'cmd: Failure calling service package: Broken pipe (32)' });
  const { inst } = make({ adb });
  const r = await inst.ensure();
  assert.strictEqual(r.state, 'unknown');
  assert.strictEqual(adb.installs(), 0);
});

test('状态只在变化时回调，不刷屏', async () => {
  const { inst, states } = make({ adb: fakeAdb({ installed: true }) });
  await inst.ensure();
  const n = states.length;
  await inst.ensure();
  assert.strictEqual(states.length, n, '状态没变就不该再回调');
});

test('snapshot 字段齐全（界面要用）', async () => {
  const { inst } = make({ adb: fakeAdb({ installed: true }) });
  await inst.ensure();
  const s = inst.snapshot();
  assert.ok('state' in s && 'installedVersion' in s && 'bundledVersion' in s
    && 'hasApk' in s && 'error' in s && 'lastCheck' in s);
  assert.strictEqual(s.hasApk, true);
});

async function main() {
  let pass = 0;
  let fail = 0;
  for (const c of cases) {
    try {
      await c.fn();
      pass++;
      console.log('ok   ' + c.name);
    } catch (e) {
      fail++;
      console.log('FAIL ' + c.name + '\n     ' + (e && e.message));
    }
  }
  console.log('----------------------------------------');
  console.log('pass=' + pass + ' fail=' + fail);
  // 不要用 process.exit()：Windows 上还有正在关闭的 libuv 句柄时强退会撞
  // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`，退出码变 1。
  process.exitCode = fail ? 1 : 0;
}

main();
