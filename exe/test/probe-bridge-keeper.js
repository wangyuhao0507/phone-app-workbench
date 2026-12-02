'use strict';
// 用真机（这里是模拟器）跑一遍 BridgeKeeper 的真实路径，不做任何 mock：
//   1. 第一次探活（forward 已经在）
//   2. 模拟「手机端服务被冻/被杀」：force-stop 掉 App，再让 keeper 自己点醒它
//   3. 确认点醒之后 health 恢复
// 跑法：node test/probe-bridge-keeper.js <serial> [adbServerPort]

const path = require('path');
const http = require('http');
const { Adb, DEFAULT_SERVER_PORT } = require('../src/main/adb.js');
const { Files } = require('../src/main/files.js');
const { BridgeKeeper } = require('../src/main/bridge-keeper.js');

const serial = process.argv[2] || 'emulator-5558';
const serverPort = Number(process.argv[3] || DEFAULT_SERVER_PORT);

const adbPath = path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const adb = new Adb({ adbPath, serverPort });
adb.serial = serial;

let filePort = 0;
const files = new Files({ portProvider: () => filePort || 7788 });

async function forward() {
  const out = await adb.forwardTcp0('tcp:7788');
  filePort = Number(String(out).trim()) || 0;
  return filePort;
}

const keeper = new BridgeKeeper({
  adbProvider: () => adb,
  filesProvider: () => files,
  refreshForward: () => forward(),
  log: (lv, m) => console.log(`[${lv}] ${m}`),
  onState: (s) => console.log(`[state] ${s.before} -> ${s.bridge}`),
});

(async () => {
  console.log('=== 0. 准备 ===');
  await adb.exec(['forward', '--remove-all']);
  await forward();
  console.log('filePort =', filePort);
  const ens = await keeper.ensureApp();
  console.log('ensureApp =', JSON.stringify(ens));

  console.log('\n=== 1. 正常探活 ===');
  let r = await keeper.probe();
  console.log('probe =', JSON.stringify({ state: r.state, woke: r.woke, app: r.health && r.health.app }));
  if (r.state !== 'ok') { console.log('!! 第一步就不通，后面没意义'); process.exit(1); }

  console.log('\n=== 2. 杀掉手机端 App（模拟被系统清理/冻结到不可用）===');
  await adb.exec(['shell', 'am force-stop com.workbench.app']);
  await new Promise((res) => setTimeout(res, 1200));
  r = await keeper.probe();
  console.log('probe(被杀后) =', JSON.stringify({ state: r.state, woke: r.woke, err: r.error || null }));

  console.log('\n=== 3. 不手动干预，等 keeper 下一轮自己恢复 ===');
  // 上一轮已经把 lastWake 置位，这里直接把时间窗打回过去，模拟 10 秒后再探
  keeper.lastWake = 0;
  await new Promise((res) => setTimeout(res, 500));
  r = await keeper.probe();
  console.log('probe(自愈后) =', JSON.stringify({ state: r.state, woke: r.woke, app: r.health && r.health.app }));

  console.log('\n=== 4. snapshot ===');
  console.log(JSON.stringify(keeper.snapshot(), null, 2).slice(0, 400));

  const ok = r.state === 'ok';
  console.log('\n结论：' + (ok ? '被强行杀掉后能自愈 ✅' : '自愈失败 ❌'));
  // fetch 的 keep-alive 连接还挂在 libuv 上，直接 process.exit() 会撞
  // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING)`（退出码 1，看着像失败）。
  // 用 exitCode 让它自然退出。
  keeper.stop();
  if (http && http.globalAgent) http.globalAgent.destroy();
  process.exitCode = ok ? 0 : 1;
})().catch((e) => { console.error('崩了：', e); process.exit(1); });
