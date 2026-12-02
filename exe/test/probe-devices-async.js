// 量 devices() 同步版 vs devicesAsync() 异步版对主线程的影响。
//
// 判据：在 Node 里起一个 50ms 的定时器（模拟主进程的 IPC/数据转发心跳），
// 分别在同步/异步查设备期间记录定时器的最大延迟。
//   同步版会把整个线程按住 → 定时器延迟 ≈ adb 命令耗时
//   异步版不会           → 定时器延迟 ≈ 正常运行抖动
//
// 用法：node test/probe-devices-async.js [serial] [adbServerPort]
'use strict';

const path = require('path');
const { Adb } = require('../src/main/adb');

const serial = process.argv[2] || '';
const port = Number(process.argv[3] || 5038);

const adbPath = path.join(__dirname, '..', 'vendor', 'adb', 'adb.exe');
const adb = new Adb({ adbPath, serverPort: port });

function measure(label, fn, rounds = 5) {
  return new Promise(async (resolve) => {
    const lags = [];
    let last = process.hrtime.bigint();
    const timer = setInterval(() => {
      const now = process.hrtime.bigint();
      lags.push(Number(now - last) / 1e6 - 50);
      last = now;
    }, 50);
    const t0 = process.hrtime.bigint();
    let n = 0;
    for (let i = 0; i < rounds; i++) {
      try {
        const r = fn();
        if (r && typeof r.then === 'function') await r;
        n++;
      } catch (e) {
        break;
      }
    }
    const total = Number(process.hrtime.bigint() - t0) / 1e6;
    clearInterval(timer);
    const worst = lags.length ? Math.max(...lags) : null;
    const m = {
      label, rounds: n, totalMs: Math.round(total), perCallMs: n ? Math.round(total / n) : null,
      ticks: lags.length, worstLagMs: worst === null ? null : Math.round(worst),
    };
    resolve(m);
  });
}

(async () => {
  if (!adb.exists()) { console.log(JSON.stringify({ err: 'adb 不存在：' + adbPath })); return; }
  if (serial) adb.serial = serial;
  const out = {};
  out.devices = (await adb.devicesAsync().catch((e) => { out.errDevices = e.message; return []; })).map((d) => d.serial + ' ' + d.state);
  out.sync = await measure('devices() 同步', () => adb.devices());
  out.async = await measure('devicesAsync() 异步', () => adb.devicesAsync());
  // 交叉验一遍：两边解析结果必须一样
  const s = adb.devices();
  const a = await adb.devicesAsync();
  out.sameLength = s.length === a.length;
  out.sameSerials = JSON.stringify(s.map((d) => d.serial)) === JSON.stringify(a.map((d) => d.serial));
  console.log(JSON.stringify(out, null, 2));
})().catch((e) => { console.log('ERR ' + e.message); process.exitCode = 1; });
