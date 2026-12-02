'use strict';
// 真机探针：验证「记住的 IP 已经作废，靠 mDNS 把手机找回来」这条兜底路径。
//
// 背景（真机实测）：手机重启/换网后 DHCP 会发新地址（192.168.1.10 → .7），
// config.json 里记的还是旧 IP，`adb connect 旧IP` 永远 10060 超时。mDNS 名
// （adb-AVAY…）跟着手机走，换 IP 不变 —— 这是唯一能自愈的路。
//
// 为了走到这条路径，探针会先把手机全部 disconnect 掉，并用 ADB_MDNS=0 关掉
// adb 客户端自己的 mDNS 自动重连（否则 adb 自己就连回去了，掩盖被测逻辑）。
//
// 用法：node test/probe-mdns.js [adbServerPort]

const http = require('http');
const path = require('path');
const { Adb } = require('../src/main/adb.js');
const { rankMdns } = require('../src/main/phone-pick.js');

const PORT = Number(process.argv[2] || 5038);

function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

async function main() {
  // ADB_MDNS=0：禁止 adb 客户端自己用 mDNS 自动连上手机，否则测不到兜底逻辑
  process.env.ADB_MDNS = '0';
  const adb = new Adb({ serverPort: PORT });
  if (!adb.exists()) {
    console.log('找不到 adb：' + adb.adbPath);
    process.exitCode = 1;
    return;
  }

  console.log('== 1. 清场：把手机全断开 ==');
  try { await adb.disconnect(); } catch (_) { /* 可能本来就没连 */ }
  await sleep(500);
  let devs = adb.devices();
  console.log('   devices =', devs.map((d) => d.serial + '|' + d.state).join(', ') || '(空)');

  console.log('== 2. 记住的旧 IP 确认连不上 ==');
  const stale = '192.168.1.10';
  let staleOut = '';
  try { staleOut = await adb.connect(stale); } catch (e) { staleOut = 'ERR ' + e.message; }
  console.log(`   connect ${stale} → ${staleOut}`);

  console.log('== 3. mDNS 能不能报出手机真实地址 ==');
  let svc = [];
  try { svc = await adb.mdnsServices(); } catch (e) {
    console.log('   mdns services 失败：' + e.message);
  }
  console.log('   services =', svc.map((s) => `${s.name}|${s.type}|${s.addr}`).join(' ; ') || '(空)');
  if (!svc.length) {
    console.log('结论：mDNS 没发现手机（手机不在同一局域网 or 无线调试关了）');
    process.exitCode = 1;
    return;
  }

  console.log('== 4. 按 rankMdns 顺序逐个 connect ==');
  const cands = rankMdns(svc, []);
  let ok = false;
  for (const s of cands) {
    let out = '';
    try { out = await adb.connect(s.addr); } catch (e) { out = 'ERR ' + e.message; }
    const phone = adb.devices().find((d) => d.state === 'device' && !d.isEmulator);
    console.log(`   connect ${s.addr} → ${out.trim()}  真机=${phone ? phone.serial : '无'}`);
    if (phone) { ok = true; break; }
  }

  console.log('== 5. 连上后能不能干活（wifiIp + model）==');
  const phone = adb.devices().find((d) => d.state === 'device' && !d.isEmulator);
  if (phone) {
    adb.serial = phone.serial;
    try {
      const ip = await adb.wifiIp();
      const model = await adb.model();
      console.log(`   model=${model} wifiIp=${ip}`);
    } catch (e) {
      console.log('   adb 命令失败：' + e.message);
    }
  }

  console.log('----------------------------------------');
  console.log(ok
    ? '结论：记住的 IP 作废后，靠 mDNS 找回手机 ✅'
    : '结论：mDNS 有记录但都没连上 ❌');
  process.exitCode = ok ? 0 : 1;

  // 收尾：别留挂着的 socket（Windows 上直接 exit 会撞 libuv assert）
  http.globalAgent.destroy();
  await sleep(100);
}

main().catch((e) => {
  console.error('崩了：', e);
  process.exitCode = 1;
});
