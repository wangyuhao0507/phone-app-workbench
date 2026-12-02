'use strict';
// 选设备 + mDNS 解析的纯逻辑单测（不依赖手机）
//
// 两个真事故在这里锁死：
//   1. 真机掉线时模拟器被顶替成「已连接」（界面显示连上了，实际连的是模拟器）；
//   2. 手机 DHCP 换 IP 后记住的旧地址永远连不上，只能靠 mDNS 名找回。

const assert = require('assert');
const {
  bareSerial, matchesKnown, pickBest, parseMdnsServices, rankMdns, mdnsRecover,
} = require('../src/main/phone-pick.js');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  ok   ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' :: ' + (e && e.message)); fail++; }
}

console.log('== phone-pick.js ==');

const REAL = {
  serial: 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp',
  state: 'device', model: 'PPG-AN00', isWireless: true, isEmulator: false,
};
const REAL_PLAIN = {
  serial: 'adb-<phone-serial>-fj7pns._adb-tls-connect._tcp',
  state: 'device', model: 'PPG-AN00', isWireless: true, isEmulator: false,
};
const REAL_IP = {
  serial: '192.168.1.10:5555', state: 'device', model: 'PPG-AN00',
  isWireless: true, isEmulator: false,
};
const EMU = {
  serial: 'emulator-5558', state: 'device', model: 'Android SDK built for x86 64',
  isWireless: false, isEmulator: true,
};
const KNOWN_REAL = [{ model: 'PPG-AN00', serial: REAL.serial, ip: '192.168.1.10' }];

t('bareSerial: 去掉 mDNS 重复序号', () => {
  assert.strictEqual(bareSerial('adb-AVAY (2)._adb-tls-connect._tcp'),
    'adb-AVAY._adb-tls-connect._tcp');
  assert.strictEqual(bareSerial('adb-AVAY (12)._adb-tls-connect._tcp'),
    'adb-AVAY._adb-tls-connect._tcp');
  assert.strictEqual(bareSerial('adb-AVAY._adb._tcp'), 'adb-AVAY._adb._tcp');
  assert.strictEqual(bareSerial(null), '');
});

t('matchesKnown: 带序号 / 不带序号 / 换 IP 都认成同一台', () => {
  assert.ok(matchesKnown(REAL, KNOWN_REAL));
  assert.ok(matchesKnown(REAL_PLAIN, KNOWN_REAL), '不带序号的那条也算同一台');
  assert.ok(matchesKnown(REAL_IP, KNOWN_REAL), '换了 IP 认型号');
  assert.ok(!matchesKnown(EMU, KNOWN_REAL), '模拟器不能被认成真机');
});

t('pickBest: 有真机时绝不选模拟器', () => {
  const got = pickBest([EMU, REAL], KNOWN_REAL);
  assert.strictEqual(got.serial, REAL.serial);
  // 顺序反一下也一样
  assert.strictEqual(pickBest([REAL, EMU], KNOWN_REAL).serial, REAL.serial);
});

t('pickBest: 真机掉线 + 只剩不认识模拟器 → 返回 null（不顶替）', () => {
  assert.strictEqual(pickBest([EMU], KNOWN_REAL), null);
});

t('pickBest: 记录为空时允许用模拟器（首次开发）', () => {
  assert.strictEqual(pickBest([EMU], []).serial, 'emulator-5558');
});

t('pickBest: 认识这台模拟器时可以用', () => {
  const known = [{ model: 'Android SDK built for x86 64', serial: 'emulator-5558' }];
  assert.strictEqual(pickBest([EMU], known).serial, 'emulator-5558');
});

t('pickBest: 记录里混着模拟器时也不算「认识」（2026-12-02 真机事故）', () => {
  // config.phones 里同时有 emulator-5558 和一台真机；真机掉线后只剩模拟器。
  // 如果不把模拟器从「认识」里滤掉，会直接顶替成「已连接」，
  // 界面显示连上了，实际连的是模拟器（重连后实测撞到）。
  const known = [
    { model: 'Android SDK built for x86 64', serial: 'emulator-5558' },
    { model: 'PPG-AN00', serial: 'adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp' },
  ];
  assert.strictEqual(pickBest([EMU], known), null);
});

t('pickBest: 没有 device 状态的设备 → null', () => {
  assert.strictEqual(pickBest([{ serial: 'x', state: 'offline' }], KNOWN_REAL), null);
  assert.strictEqual(pickBest([], KNOWN_REAL), null);
  assert.strictEqual(pickBest(null, KNOWN_REAL), null);
});

t('pickBest: 两台真机时优先认识的那台', () => {
  const other = { serial: '192.168.1.10:5555', state: 'device', model: 'OTHER', isEmulator: false };
  assert.strictEqual(pickBest([other, REAL_IP], KNOWN_REAL).serial, REAL_IP.serial);
  assert.strictEqual(pickBest([other], KNOWN_REAL).serial, other.serial, '都不认识就用第一台');
});

t('parseMdnsServices: 真实输出（含 (2) 序号与制表符）', () => {
  const text = [
    'List of discovered mdns services',
    'adb-<phone-serial>-fj7pns (2)\t_adb-tls-connect._tcp\t192.168.1.10:37275',
    'adb-<phone-serial>-fj7pns\t_adb._tcp\t192.168.1.10:5555',
    '',
  ].join('\r\n');
  const got = parseMdnsServices(text);
  assert.strictEqual(got.length, 2);
  assert.deepStrictEqual(got[0], {
    name: 'adb-<phone-serial>-fj7pns (2)',
    type: '_adb-tls-connect._tcp',
    addr: '192.168.1.10:37275',
  });
  assert.strictEqual(got[1].name, 'adb-<phone-serial>-fj7pns');
});

t('parseMdnsServices: 空输出 / 只有表头 / 无关服务都过滤掉', () => {
  assert.deepStrictEqual(parseMdnsServices(''), []);
  assert.deepStrictEqual(parseMdnsServices('List of discovered mdns services\n'), []);
  assert.deepStrictEqual(
    parseMdnsServices('_http._tcp\t_http._tcp\t192.168.1.10:80'), [],
    '不是 _adb 的服务不要');
  assert.deepStrictEqual(
    parseMdnsServices('adb-x\t_adb._tcp\t192.168.1.10'), [],
    '没有端口的行不要');
});

t('rankMdns: 认识的手机排前面，无线调试端口优先于直连端口', () => {
  const svc = [
    { name: 'adb-OTHER', type: '_adb-tls-connect._tcp', addr: '10.0.0.2:1111' },
    { name: 'adb-AVAY', type: '_adb._tcp', addr: '10.0.0.1:5555' },
    { name: 'adb-AVAY', type: '_adb-tls-connect._tcp', addr: '10.0.0.1:2222' },
  ];
  const known = [{ serial: 'adb-AVAY (2)._adb-tls-connect._tcp', model: 'PPG-AN00' }];
  const got = rankMdns(svc, known);
  assert.strictEqual(got[0].addr, '10.0.0.1:2222', '认识的 + tls 端口排第一');
  assert.strictEqual(got[1].addr, '10.0.0.1:5555', '认识的直连端口排第二');
  assert.strictEqual(got[2].name, 'adb-OTHER', '不认识的排最后');
  assert.deepStrictEqual(rankMdns([], known), []);
});

t('rankMdns: 不认识任何手机时 tls 端口仍然优先', () => {
  const svc = [
    { name: 'adb-A', type: '_adb._tcp', addr: '1.1.1.1:5555' },
    { name: 'adb-B', type: '_adb-tls-connect._tcp', addr: '1.1.1.2:2222' },
  ];
  assert.strictEqual(rankMdns(svc, [])[0].addr, '1.1.1.2:2222');
});

// mdnsRecover 是异步的，单独跑
async function asyncTests() {
  console.log('== mdnsRecover（异步）==');
  const at = async (name, fn) => {
    try { await fn(); console.log('  ok   ' + name); pass++; }
    catch (e) { console.log('  FAIL ' + name + ' :: ' + (e && e.message)); fail++; }
  };

  await at('mdns 没有结果：直接失败，不发 connect', async () => {
    let connected = 0;
    const r = await mdnsRecover({
      mdnsServices: async () => [],
      connect: async () => { connected++; return 'connected'; },
      devices: () => [],
    }, []);
    assert.strictEqual(r.ok, false);
    assert.strictEqual(connected, 0);
  });

  await at('第一个端口 connect 成功且设备表真有真机 → 立刻返回', async () => {
    const r = await mdnsRecover({
      mdnsServices: async () => [
        { name: 'adb-A', type: '_adb-tls-connect._tcp', addr: '10.0.0.1:2222' },
        { name: 'adb-B', type: '_adb._tcp', addr: '10.0.0.1:5555' },
      ],
      connect: async () => 'connected to 10.0.0.1:2222',
      devices: () => [{ serial: '10.0.0.1:2222', state: 'device', isEmulator: false }],
    }, []);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.addr, '10.0.0.1:2222');
    assert.strictEqual(r.serial, '10.0.0.1:2222');
    assert.strictEqual(r.tried.length, 1, '第一个就成了，不该试第二个');
  });

  await at('connect 说成功但设备表空的（假成功）→ 继续试下一个', async () => {
    const tried = [];
    const r = await mdnsRecover({
      mdnsServices: async () => [
        { name: 'adb-A', type: '_adb-tls-connect._tcp', addr: '10.0.0.1:2222' },
        { name: 'adb-B', type: '_adb._tcp', addr: '10.0.0.1:5555' },
      ],
      connect: async (a) => { tried.push(a); return 'connected to ' + a; },
      devices: () => (tried.length === 1
        ? []
        : [{ serial: '10.0.0.1:5555', state: 'device', isEmulator: false }]),
    }, []);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.addr, '10.0.0.1:5555', '要试到第二个');
    assert.strictEqual(tried.length, 2);
  });

  await at('connect 抛错 → 记进 tried 并试下一个', async () => {
    const r = await mdnsRecover({
      mdnsServices: async () => [
        { name: 'adb-A', type: '_adb-tls-connect._tcp', addr: '10.0.0.1:2222' },
        { name: 'adb-B', type: '_adb._tcp', addr: '10.0.0.1:5555' },
      ],
      connect: async (a) => {
        if (a.endsWith('2222')) throw new Error('10060 timeout');
        return 'connected';
      },
      devices: () => [{ serial: '10.0.0.1:5555', state: 'device', isEmulator: false }],
    }, []);
    assert.strictEqual(r.ok, true);
    assert.strictEqual(r.addr, '10.0.0.1:5555');
    assert.ok(r.tried[0].includes('10060'), '失败原因要留在 tried 里');
  });

  await at('只有模拟器在设备表 → 不算找回真机', async () => {
    const r = await mdnsRecover({
      mdnsServices: async () => [
        { name: 'adb-A', type: '_adb-tls-connect._tcp', addr: '10.0.0.1:2222' },
      ],
      connect: async () => 'connected',
      devices: () => [{ serial: 'emulator-5558', state: 'device', isEmulator: true }],
    }, []);
    assert.strictEqual(r.ok, false, '模拟器不能算找回手机');
  });

  await at('mdnsServices 抛错 → 失败但不崩', async () => {
    const r = await mdnsRecover({
      mdnsServices: async () => { throw new Error('adb 挂了'); },
      connect: async () => 'connected',
      devices: () => [],
    }, []);
    assert.strictEqual(r.ok, false);
  });

  await at('认识的那台排前面：先试 tls 端口', async () => {
    const order = [];
    await mdnsRecover({
      mdnsServices: async () => [
        { name: 'adb-OTHER', type: '_adb-tls-connect._tcp', addr: '10.0.0.9:9999' },
        { name: 'adb-AVAY', type: '_adb._tcp', addr: '10.0.0.1:5555' },
      ],
      connect: async (a) => { order.push(a); throw new Error('nope'); },
      devices: () => [],
    }, [{ serial: 'adb-AVAY (2)._adb-tls-connect._tcp', model: 'PPG-AN00' }]);
    assert.strictEqual(order[0], '10.0.0.1:5555', '认识的那台要先试');
  });

  console.log('----------------------------------------');
  console.log(`pass=${pass} fail=${fail}`);
  process.exitCode = fail ? 1 : 0;
}

asyncTests().catch((e) => {
  console.error(e);
  process.exitCode = 1;
});
