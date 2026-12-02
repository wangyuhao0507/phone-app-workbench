'use strict';
// 选哪台设备、以及从 mDNS 里找手机。
//
// 这两件事都出过真事故（电机场景实测），所以单独抽出来做成纯函数，
// 好写单测，也好在 index.js 里复用同一份判断：
//   1. 真机掉线时把模拟器顶替成「已连接」，界面显示连上了，实际连的是模拟器；
//   2. 手机 DHCP 换地址（192.168.1.10 → .7）后，死磕记住的旧 IP 永远连不上，
//      而 mDNS 名是跟着手机走的 —— 这是唯一的自愈途径。

/**
 * 去掉 mDNS 的重复序号后缀。
 * 同一台手机在 `adb mdns services` 里可能出现两条记录：
 * `adb-AVAY… (2) _adb-tls-connect._tcp` 与 `adb-AVAY… _adb._tcp`。
 */
function bareSerial(serial) {
  return String(serial || '').replace(/\s*\(\d+\)/, '').trim();
}

/**
 * 这台设备是不是我们记录过的那台手机。
 * 无线调试的 serial 有好几副面孔（mDNS 带序号 / mDNS 不带 / `IP:PORT`），
 * 所以先全等、再比去掉序号的串、最后比型号。
 */
function matchesKnown(d, known) {
  const serial = String((d && d.serial) || '');
  const bare = bareSerial(serial);
  const model = String((d && d.model) || '');
  return (known || []).some((p) => {
    const ps = String((p && p.serial) || '');
    if (ps && (ps === serial || bareSerial(ps) === bare)) return true;
    if (p && p.model && model && p.model === model) return true;
    return false;
  });
}

/**
 * 从设备表里挑一台该用的。
 *
 * - 有真机就绝不选模拟器：曾经 `phones[0] || find(...)` 在真机掉线时直接抓了
 *   `emulator-5558`，界面显示「已连接」，用户以为手机好了。
 * - 只剩模拟器时，只有「本来就认识它」（开发调试场景）或从来没记录过任何手机
 *   才接手；否则宁可返回 null，让重连循环继续去找那台真机。
 */
const emuOf = (p) => /^emulator-/i.test(String((p && p.serial) || ''));

function pickBest(list, known) {
  const usable = (list || []).filter((d) => d.state === 'device');
  const real = usable.filter((d) => !d.isEmulator);
  const k = known || [];
  if (real.length) {
    return real.find((d) => matchesKnown(d, k)) || real[0];
  }
  const emu = usable.find((d) => d.isEmulator);
  if (!emu) return null;
  // 用户这次点名要连的就是这台模拟器（连接框里自己填的 / 会话内说过一次），
  // 那就连它 —— 「不顶替」是给自动重连用的规矩，不该挡住手动连接。
  // 2026-12-02 加：真机离线时开发调试必须能连模拟器，否则界面一直「没找到手机」。
  const named = k.some((p) => p && p.explicit && emuOf(p) && String(p.serial || '') === String(emu.serial || ''));
  if (named) return emu;
  // 记住列表里可能混着模拟器（历史版本记过、或者开发时手动连过），
  // 判断「本来就认识这台模拟器」时必须把它滤掉：否则真机一掉线，
  // 模拟器就又顶替成「已连接」（2026-12-02 实测又撞了一次：
  // config.phones 里有 emulator-5558，重连后界面显示连上模拟器）。
  const kReal = k.filter((p) => !emuOf(p));
  if (matchesKnown(emu, kReal) || !kReal.length) return emu;
  return null;
}

/**
 * 解析 `adb mdns services` 的输出。
 *
 * 真实输出（列之间是制表符，服务名里可能带空格，所以不能按空白切）：
 *   List of discovered mdns services
 *   adb-<phone-serial>-fj7pns (2)	_adb-tls-connect._tcp	192.168.1.10:37275
 *   adb-<phone-serial>-fj7pns	_adb._tcp	192.168.1.10:5555
 */
function parseMdnsServices(text) {
  const out = [];
  for (const raw of String(text || '').split(/\r?\n/)) {
    const line = raw.trim();
    if (!line || /^List of/i.test(line)) continue;
    const cols = line.split('\t').map((s) => s.trim()).filter(Boolean);
    if (cols.length < 3) continue;
    const [name, type, addr] = cols;
    if (!/_adb/.test(type) || !/:\d+$/.test(addr)) continue;
    out.push({ name, type, addr });
  }
  return out;
}

/**
 * mDNS 候选地址排序：认识的手机排前面，无线调试端口（`_adb-tls-connect`）
 * 排在直连端口（`_adb._tcp`）前面 —— 前者不依赖事先 `adb tcpip 5555`。
 */
function rankMdns(cands, known) {
  const k = known || [];
  const rank = (s) => {
    const knownHit = k.some((p) => String((p && p.serial) || '').startsWith(s.name)) ? 0 : 1;
    const tls = /_adb-tls-connect\._tcp$/.test(s.type) ? 0 : 1;
    return knownHit * 2 + tls;
  };
  return cands.slice().sort((a, b) => rank(a) - rank(b));
}

/**
 * 靠 mDNS 把手机找回来。
 *
 * 背景（真机实测）：手机重启/换网后 DHCP 会发新地址（192.168.1.10 → .7），
 * 配置里记的还是旧 IP，`adb connect 旧IP` 永远 10060 超时。mDNS 名
 * （adb-AVAY…）跟着手机走，换 IP 不变 —— 这是唯一能自愈的路。
 *
 * 依赖注入成 { mdnsServices, connect, devices }，方便整条路径单测
 * （真机探针见 test/probe-mdns.js）。
 *
 * @returns {Promise<{ok:boolean, addr?:string, serial?:string, tried:string[]}>}
 */
async function mdnsRecover(adb, known, opts = {}) {
  const log = opts.log || (() => {});
  const tries = [];
  let svc = [];
  try {
    svc = await adb.mdnsServices();
  } catch (e) {
    log('warn', 'mdns services 失败：' + (e && e.message));
    return { ok: false, tried: tries };
  }
  if (!svc || !svc.length) return { ok: false, tried: tries };

  for (const s of rankMdns(svc, known)) {
    let out = '';
    try {
      out = await adb.connect(s.addr);
    } catch (e) {
      tries.push(s.addr + ' ERR ' + (e && e.message));
      continue;
    }
    tries.push(s.addr + ' ' + String(out).trim());
    // connect 成功不代表真连上了：adb 会先返回 "connected to ..." 再掉线，
    // 所以必须回查一遍设备表，确认真的有一台真机在 device 状态。
    // 优先用异步版：这条路径跑在每 3 秒的轮询里，同步调用会把主进程按住。
    let list = [];
    try {
      list = adb.devicesAsync ? await adb.devicesAsync() : adb.devices();
    } catch (_) { list = []; }
    const phone = (list || []).find((d) => d.state === 'device' && !d.isEmulator);
    if (phone) {
      return { ok: true, addr: s.addr, serial: phone.serial, tried: tries };
    }
  }
  return { ok: false, tried: tries };
}

module.exports = {
  bareSerial, matchesKnown, pickBest, parseMdnsServices, rankMdns, mdnsRecover,
};