'use strict';
// 文件桥保活离线单测：用假的 adb / files 复现「手机被系统冻住 → 点醒 → 恢复」。
// 不碰手机、不碰 adb。验的是判断逻辑：
//   - 探得通就什么都不做（不能每 5 秒发一次 adb shell）
//   - 探不通才点醒，点醒后只等一下再探一次
//   - 十分钟内不重复点醒（防止和用户操作抢）
//   - 没有手机时别乱发命令

const assert = require('assert');
const { BridgeKeeper, SERVICE, PKG } = require('../src/main/bridge-keeper.js');

const cases = [];
function test(name, fn) { cases.push({ name, fn }); }

// 假的 adb：记录收到的 shell 命令
function fakeAdb(opts = {}) {
  const shells = [];
  return {
    shells,
    exists: () => opts.exists !== false,
    serial: opts.serial === null ? null : (opts.serial || 'fake-serial'),
    // 设备表：默认给一台在线的真机。传 { devices: [...] } 可以造掉线/模拟器场景。
    async devicesAsync() {
      return opts.devices || [{ serial: 'fake-serial', state: 'device', isEmulator: false }];
    },
    devices() {
      return opts.devices || [{ serial: 'fake-serial', state: 'device', isEmulator: false }];
    },
    async shell(cmd, o) {
      shells.push(cmd);
      if (opts.fail) throw new Error('adb 挂了');
      if (opts.shellError) throw new Error(opts.shellError);
      return { stdout: '', stderr: '' };
    },
  };
}

// 假的 files：按 hl 数组依次返回（true=成功，Error=失败），用尽后重复最后一个
function fakeFiles(hl) {
  let i = 0;
  const seq = hl.slice();
  return {
    calls: 0,
    beats: 0,      // 心跳发了几次
    beatArgs: [],
    async health() {
      this.calls++;
      const v = seq.length > 1 ? seq.shift() : seq[0];
      if (v instanceof Error) throw v;
      return v || { app: '手机工作台', pcOnline: true };
    },
    async heartbeat(name) {
      this.beats++;
      this.beatArgs.push(name);
      return { ok: true };
    },
  };
}

function make(o) {
  const adb = o.adb !== undefined ? o.adb : fakeAdb();
  const files = o.files !== undefined ? o.files : fakeFiles([{ app: 'x' }]);
  let forwarded = 0;
  const states = [];
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => files,
    refreshForward: async () => { forwarded++; },
    log: () => {},
    onState: (s) => states.push(s),
  });
  // 测试里不想真等 1.5 秒
  k._sleep = async () => {};
  return { k, adb, files, states, forwardedCount: () => forwarded };
}

// probe() 里硬编码了 1.5 秒等待，这里替换掉
const origProbe = BridgeKeeper.prototype.probe;

test('探得通：不点醒手机、不看诊断命令', async () => {
  const { k, adb, forwardedCount } = make({ files: fakeFiles([{ app: 'x', pcOnline: true }]) });
  // 把 1.5 秒等待打成 0
  k._origSleep = null;
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'ok');
  assert.ok(!adb.shells.some((c) => c.includes('start-foreground-service')), '不该点醒：' + adb.shells.join(' | '));
  assert.strictEqual(forwardedCount(), 0);
});

test('探不通：先原地等一拍再探一次，通了就什么都不动', async () => {
  // 2026-12-01 真机实测：这台 Honor 的冻结是**短时**的 —— probe-freeze-vs-tunnel.js
  // 24 轮里坏 2 轮，每轮 3 秒内自己就恢复了。keeper 的第一探撞进这些窗口时，
  // 后面那套「重建 forward + 发服务命令」全是白干还刷日志。等 1.2 秒再探一次
  // 就能挡掉，而且只在失败路径上付这 1.2 秒。
  const files = fakeFiles([new Error('ECONNRESET'), { app: 'x', pcOnline: true }]);
  const { k, adb, states, forwardedCount } = make({ files });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'ok');
  assert.strictEqual(r.retried, true, '应该走「等一拍再探」这条路');
  assert.strictEqual(r.woke, false, '重探就好了，不该点醒手机');
  assert.strictEqual(adb.shells.length, 0, '这一轮一条 adb 命令都不该发：' + adb.shells.join(' | '));
  assert.strictEqual(forwardedCount(), 0, '连 forward 都不该动');
  assert.ok(states.some((s) => s.bridge === 'ok'));
});

test('等一拍也不通：才重做 forward，仅此就恢复（不点醒手机）', async () => {
  // 2026-11-30 真机自查：健康状态下每 45 秒刷「文件桥没响应，已点醒手机上的服务」，
  // 真因是第一探用的是主进程记着的旧端口。重做 forward 不动手机、不抢用户界面，
  // 所以要在点醒之前先来一次；这一条就通了就不该碰手机。
  //
  // 2026-12-01 起失败路径上退避两档（1.2 秒、2 秒）各探一次，所以这里要喂满
  // 「首探 + 两次退避 = 3 次失败」，第四次的健康返回才是 forward 重建后那一探。
  const files = fakeFiles([
    new Error('ECONNRESET'), new Error('ECONNRESET'), new Error('ECONNRESET'),
    { app: 'x', pcOnline: true },
  ]);
  const { k, adb, states, forwardedCount } = make({ files });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'ok');
  assert.strictEqual(r.woke, false, 'forward 重建就好了，不该点醒手机');
  assert.strictEqual(r.forwarded, true);
  assert.strictEqual(adb.shells.length, 0, '这一轮一条 adb 命令都不该发：' + adb.shells.join(' | '));
  assert.strictEqual(forwardedCount(), 1, 'forward 应该重做一次');
  assert.ok(states.some((s) => s.bridge === 'ok'));
});

test('forward 重建也失败：才点醒手机，点醒后再建一次', async () => {
  // 只有「重做 forward 也救不回来」才说明是手机那头的事（被冻/服务没起来），
  // 这时候才值得去动手机；解冻会重开监听端口，所以点醒之后还要再建一次 forward。
  const files = fakeFiles([
    new Error('ECONNRESET'), new Error('ECONNRESET'), new Error('ECONNRESET'),
    { app: 'x', pcOnline: true },
  ]);
  const adb = fakeAdb();
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => files,
    refreshForward: async () => ({ ok: false, reason: 'no-device' }),
    log: () => {},
  });
  k._sleep = async () => {};
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'ok');
  assert.strictEqual(r.woke, true, 'forward 救不回来时该点醒手机');
  const svc = adb.shells.filter((c) => c.includes('start-foreground-service'));
  assert.strictEqual(svc.length, 1, '应该只点醒一次');
  assert.ok(svc[0].includes(SERVICE), svc[0]);
});

test('探不通且点醒也没用：最多「发服务命令 + 拉一次界面」，报 starting', async () => {
  // 2026-12-01 真机验收改的语义：`am start-foreground-service` 在冻结态下
  // 会返回成功但解不开冻（health 仍 000），只有拉界面前台能解。所以二探还
  // 失败时不再傻等下一轮（一轮 50 秒），当场升级到拉界面 —— 但只拉一次。
  const files = fakeFiles([new Error('timeout')]);
  const { k, adb, states } = make({ files });
  // 拉界面这事现在只许在「用户真的在等文件桥」时做（用户 m35338：
  // 手机页面一直自己跳回工作台 App，根因就是保活每 45 秒拉一次）。
  k.requestForegroundWake();
  const r = await withFastSleep(k);
  // 刚被拉到前台，进程需要一两轮才恢复监听 → 报 starting 而不是 unreachable
  assert.strictEqual(r.state, 'starting');
  assert.strictEqual(r.failStreak, 1);
  // 一次 probe 最多五条 shell：发服务 + 读电源状态/点亮（两处各一次）+ 拉界面。
  // 屏灭时「先点亮屏再探」和「拉界面兜底」都会各自确认一次电源状态，所以
  // keyevent 可能出现两次 —— 但每条路径都只发一次，不会循环刷。
  assert.ok(adb.shells.length <= 6, 'probe 内只该点醒一次、拉界面一次，实际：' + adb.shells.join(' | '));
  const svc = adb.shells.filter((c) => c.includes('start-foreground-service'));
  const ui = adb.shells.filter((c) => c.includes('am start --user 0 -n'));
  const wake = adb.shells.filter((c) => c.includes('input keyevent 224'));
  assert.strictEqual(svc.length, 1, '服务命令发一次');
  assert.strictEqual(ui.length, 1, '拉界面兜底一次');
  assert.ok(wake.length >= 1 && wake.length <= 2, '点亮屏 1~2 次，实际 ' + wake.length);
  // 点亮屏一定在拉界面之前 —— 熄屏时 am start 是无效的
  assert.ok(adb.shells.indexOf(wake[0]) < adb.shells.indexOf(ui[0]), '必须先点亮屏再拉界面');
  assert.ok(states.some((s) => s.bridge === 'starting'));
});

test('没人问：绝不把手机上 App 的界面拉到前台（用户 m35338）', async () => {
  // 「工作台 app 一直在跳转桌面」的根因：保活每 45 秒自己发一次
  // `am start --user 0 -n com.workbench.app/.MainActivity` 解冻，
  // 手机屏幕上就跟着跳。
  const files = fakeFiles([new Error('timeout'), new Error('timeout')]);
  const { k, adb } = make({ files });
  await withFastSleep(k);
  const ui = adb.shells.filter((c) => c.includes('am start --user 0 -n'));
  assert.strictEqual(ui.length, 0, '没人问就不许拉界面，实际：' + adb.shells.join(' | '));
});

test('屏已经是 Awake：拉界面之前不再发 WAKEUP', async () => {
  // 用户自己按了「熄屏但继续投屏」时，控制通道是通的；那种情况不该把屏点亮。
  const adb = fakeAdb();
  const base = adb.shell.bind(adb);
  adb.shell = async (cmd, o) => {
    if (cmd.startsWith('dumpsys power')) { adb.shells.push(cmd); return 'mWakefulness=Awake\n'; }
    return base(cmd, o);
  };
  const files = fakeFiles([new Error('timeout')]);
  const { k } = make({ adb, files });
  await withFastSleep(k);
  const wake = adb.shells.filter((c) => c.includes('input keyevent 224'));
  assert.strictEqual(wake.length, 0, '屏已经亮着就别再点亮，实际：' + adb.shells.join(' | '));
});

test('10 秒内不重复点醒', async () => {
  const files = fakeFiles([new Error('timeout')]);
  const { k, adb } = make({ files });
  await withFastSleep(k);
  const n1 = adb.shells.length;
  await withFastSleep(k);
  assert.strictEqual(adb.shells.length, n1, '第二次 probe 立刻又点醒了，应该被 lastWake 挡住');
});

test('没有手机：不发任何命令', async () => {
  const adb = fakeAdb({ serial: null });
  const { k } = make({ adb });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'no-device');
  assert.strictEqual(adb.shells.length, 0);
});

// 2026-11-30 真机实测：手机一连上又掉线时，adb 会把这个 transport 名下的所有
// forward 一起删掉，于是文件桥必然连不上。旧逻辑把这当成「App 被冻」，每 50 秒
// 点醒一次手机、刷一条「文件桥没响应，已点醒手机上的服务」，日志看着像天天出故障。
// 掉线该交给重连循环，探活这里必须先分清「手机不见了」和「服务没起来」。
test('手机掉线：报 no-device，不点醒、不重建 forward、不刷日志', async () => {
  const logs = [];
  const adb = fakeAdb({ devices: [] });                 // 设备表空的 = 掉线
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('ECONNREFUSED')]),
    refreshForward: async () => { throw new Error('不该重建'); },
    log: (lvl, msg) => logs.push(lvl + ':' + msg),
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'no-device');
  assert.strictEqual(r.offline, true);
  assert.strictEqual(adb.shells.length, 0, '掉线时一条 adb 命令都不该发：' + adb.shells.join(' | '));
  assert.ok(!logs.some((l) => l.includes('点醒')), '不该刷「已点醒」：' + logs.join(' | '));
});

test('用户自己熄了屏：报 screen-off，一条 adb 命令都不发、不点亮屏', async () => {
  // 2026-12-01 用户 m31445 第 6 条「息屏按钮按下去了，但手机屏幕确实亮的」。
  // 真因：熄屏后文件桥必然 000（熄屏 → MagicOS 把 App 冻到 oom_score_adj=200），
  // keeper 判定「被冻住」→ `input keyevent 224` 把屏点亮 → 熄屏按钮几十秒后失效。
  // 熄屏期间连不上是**预期行为**，keeper 必须让路。
  const logs = [];
  const adb = fakeAdb();                                // 一台在线真机
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('timeout')]),  // 熄屏时必然探不通
    refreshForward: async () => { throw new Error('不该重建'); },
    isUserOff: () => true,
    demand: () => false,
    log: (lvl, msg) => logs.push(lvl + ':' + msg),
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'screen-off');
  assert.strictEqual(r.screenOff, true);
  assert.strictEqual(adb.shells.length, 0, '熄屏期间不该发任何 adb 命令：' + adb.shells.join(' | '));
  assert.ok(!logs.some((l) => l.includes('点亮屏幕')), '不该点亮：' + logs.join(' | '));
});

test('用户熄了屏、但此刻在用文件桥（demand）：不让路，照常去救', async () => {
  const adb = fakeAdb();
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('timeout'), { app: 'x' }]),
    refreshForward: async () => {},
    isUserOff: () => true,
    demand: () => true,                                  // 用户正开着文件抽屉
    log: () => {},
  });
  const r = await withFastSleep(k);
  // 有需求时不能「让路」直接报 screen-off —— 那样文件抽屉要等一次超时才失败。
  assert.notStrictEqual(r.state, 'screen-off', '有需求时不该让路');
  assert.ok(adb.shells.length > 0 || r.state === 'ok', '有需求时该动手：' + adb.shells.join(' | '));
});

test('手机锁着屏：一条 adb 命令都不发，也不点亮屏（用户 m34426 第 3 条）', async () => {
  const logs = [];
  const adb = fakeAdb();
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('timeout')]),
    refreshForward: async () => { throw new Error('不该重建'); },
    isLocked: () => true,                                 // 用户把手机锁了
    demand: () => true,                                  // 但文件抽屉开着也不该点亮
    log: (lvl, msg) => logs.push(lvl + ':' + msg),
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'screen-off');
  assert.strictEqual(r.locked, true);
  assert.strictEqual(adb.shells.length, 0, '锁屏时不该发任何 adb 命令：' + adb.shells.join(' | '));
});

test('没人用工作台（demand=false）：不点亮屏，只报手机休眠', async () => {
  const logs = [];
  const adb = fakeAdb();
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('timeout')]),
    refreshForward: async () => {},
    demand: () => false,                                 // 没窗口、也没动文件
    log: (lvl, msg) => logs.push(lvl + ':' + msg),
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'screen-off');
  assert.ok(!adb.shells.some((c) => c.includes('keyevent 224')), '不该点亮屏：' + adb.shells.join(' | '));
  assert.ok(!adb.shells.some((c) => c.includes('am start --user 0 -n')), '也不该拉界面：' + adb.shells.join(' | '));
  assert.ok(logs.some((l) => l.includes('没人用工作台')), '该记一条说明：' + logs.join(' | '));
});

test('设备表里只有模拟器：也当手机不在线，不点醒', async () => {
  const adb = fakeAdb({ devices: [{ serial: 'emulator-5558', state: 'device', isEmulator: true }] });
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('ECONNREFUSED')]),
    refreshForward: async () => { throw new Error('不该重建'); },
    log: () => {},
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'no-device');
  assert.strictEqual(adb.shells.length, 0);
});

test('查设备表抛错：当作在线，继续按老路探（不因为 adb 抖一下就不保活）', async () => {
  const adb = fakeAdb();
  adb.devicesAsync = async () => { throw new Error('adb: protocol fault'); };
  adb.devices = () => { throw new Error('adb: protocol fault'); };
  const { k } = make({ adb, files: fakeFiles([{ app: 'x', pcOnline: true }]) });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'ok');
});

test('ensureApp：先补文件权限再拉服务，且都幂等', async () => {
  const { k, adb } = make({});
  await k.ensureApp();
  const first = adb.shells.slice();
  assert.ok(first.some((c) => c.includes('appops') && c.includes(PKG) && c.includes('MANAGE_EXTERNAL_STORAGE')),
    '要下发 appops：' + first.join(' | '));
  assert.ok(first.some((c) => c.includes('start-foreground-service')));
  // 第二次不该重复下发 appops（granted 已置位），但服务还是要拉（解冻用）
  adb.shells.length = 0;
  await k.ensureApp();
  assert.ok(!adb.shells.some((c) => c.includes('appops')), 'appops 不该重复下发');
  assert.ok(adb.shells.some((c) => c.includes('start-foreground-service')), '服务每次都要拉（用于解冻）');
});

test('ensureApp：没有手机时直接返回，不报错', async () => {
  const adb = fakeAdb({ serial: null });
  const { k } = make({ adb });
  const r = await k.ensureApp();
  assert.strictEqual(r.ok, false);
  assert.strictEqual(adb.shells.length, 0);
});

test('snapshot 给出快照字段', async () => {
  const { k } = make({ files: fakeFiles([{ app: 'x' }]) });
  await withFastSleep(k);
  const s = k.snapshot();
  assert.ok('state' in s && 'lastOk' in s && 'failStreak' in s && 'health' in s);
  assert.strictEqual(s.state, 'ok');
  assert.ok(s.lastOk > 0);
});

// ---- 心跳：手机界面靠它显示「电脑已连上」 ----
// 手机端 /api/health 的 pcOnline 判据是「最近 10 秒内收到过心跳」，
// 而 exe 侧此前实现了 /api/heartbeat 却从没调用过 —— 手机上永远显示「电脑未连接」。
test('探活成功后发一次心跳，并带上电脑名', async () => {
  const files = fakeFiles([{ app: '手机工作台' }]);
  const k = new BridgeKeeper({
    adbProvider: () => fakeAdb(),
    filesProvider: () => files,
    refreshForward: async () => {},
    pcName: 'DESKTOP-TEST',
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'ok');
  // _beat 是 fire-and-forget，给它一个 tick 落盘
  await new Promise((res) => setTimeout(res, 10));
  assert.strictEqual(files.beats, 1);
  assert.deepStrictEqual(files.beatArgs, ['DESKTOP-TEST']);
});

test('探活失败（连不上）不发心跳', async () => {
  const files = fakeFiles([new Error('timeout')]);
  const k = new BridgeKeeper({
    adbProvider: () => fakeAdb({ shellError: 'boom' }),
    filesProvider: () => files,
    refreshForward: async () => {},
  });
  const r = await withFastSleep(k);
  assert.notStrictEqual(r.state, 'ok');
  await new Promise((res) => setTimeout(res, 10));
  assert.strictEqual(files.beats, 0);
});

test('files 客户端没有 heartbeat 方法也不崩', async () => {
  const files = fakeFiles([{ app: 'x' }]);
  delete files.heartbeat;      // 模拟旧版 / 桩实现
  const k = new BridgeKeeper({
    adbProvider: () => fakeAdb(),
    filesProvider: () => files,
    refreshForward: async () => {},
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'ok');
});

// ---- 手机刚开机：adbd 已就绪但服务还拉不起来 ----
// 真机实测（2026-11-25 重启后）：adb 已经能连上手机，但
// `am start-foreground-service` 会短暂返回 `Error: Not found; no service started.`，
// 约 15～20 秒后才消失。这属于时序，不能当成故障每 5 秒刷一条警告。
test('开机时序：服务还没就绪时只提示一次，不刷警告', async () => {
  const logs = [];
  const adb = fakeAdb({ shellError: 'Error: Not found; no service started.' });
  const files = fakeFiles([new Error('timeout')]);
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => files,
    refreshForward: async () => {},
    log: (lvl, msg) => logs.push(lvl + ':' + msg),
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'starting', '应该是 starting 而不是 unreachable');
  assert.ok(!logs.some((l) => l.startsWith('warn')), '开机时序不该出 warn：' + logs.join(' | '));
  // 再探一次（还是没就绪）：提示不该重复
  await withFastSleep(k);
  const infos = logs.filter((l) => l.includes('还没就绪'));
  assert.strictEqual(infos.length, 1, '提示只该出现一次，实际 ' + infos.length);
});

test('开机时序：True 故障仍然报 warn 和 unreachable', async () => {
  const logs = [];
  const adb = fakeAdb({ shellError: 'error: device offline' });
  const files = fakeFiles([new Error('timeout')]);
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => files,
    refreshForward: async () => {},
    log: (lvl, msg) => logs.push(lvl + ':' + msg),
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'unreachable', '真故障必须报 unreachable');
  assert.ok(logs.some((l) => l.startsWith('warn')), '真故障要出 warn');
});

test('开机时序：一旦恢复就清掉 starting 标记', async () => {
  const adb = fakeAdb({ shellError: 'Error: Not found; no service started.' });
  const files = fakeFiles([new Error('timeout')]);
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => files,
    refreshForward: async () => {},
    log: () => {},
  });
  await withFastSleep(k);
  assert.strictEqual(k.snapshot().state, 'starting');
  // 服务起来了：不再报错，health 通
  adb.shell = async () => ({ stdout: '', stderr: '' });
  files.health = async () => ({ app: '手机工作台', pcOnline: true });
  k.lastWake = 0;
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'ok');
  assert.strictEqual(k._notReadyLogged, false, '恢复后标记要清掉');
});

// ---- 「没装 App」和「开机没就绪」报的是同一句话 ----
// 真机实测（模拟器 emulator-5558）：手机上压根没装这个 App 时，
// `am start-foreground-service -n com.no.such.pkg/.BridgeService` 报的也是
// `Error: Not found; no service started.` —— 与开机时序一模一样。
// 唯一的区别是 `pm list packages <pkg>` 的空输出。分不清的话，新用户第一次用
// 会永久卡在「刚开机，正在等它（这是正常的，不用管）」。
function fakeAdbPerCmd(handlers) {
  const shells = [];
  return {
    shells,
    exists: () => true,
    serial: 'fake-serial',
    async devicesAsync() {
      return [{ serial: 'fake-serial', state: 'device', isEmulator: false }];
    },
    devices() {
      return [{ serial: 'fake-serial', state: 'device', isEmulator: false }];
    },
    async shell(cmd) {
      shells.push(cmd);
      for (const h of handlers) {
        if (h.match.test(cmd)) {
          if (h.throw) throw new Error(h.throw);
          return h.out || '';
        }
      }
      return '';
    },
  };
}

test('没装 App：识别成 not-installed，不报成「刚开机正在等」', async () => {
  const logs = [];
  const adb = fakeAdbPerCmd([
    { match: /start-foreground-service/, throw: 'Error: Not found; no service started.' },
    { match: /pm list packages/, out: '' },   // 空输出 = 没装
  ]);
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('ECONNRESET')]),
    refreshForward: async () => {},
    log: (lvl, msg) => logs.push(lvl + ':' + msg),
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'not-installed', '必须区分出「没装」：' + r.state);
  assert.ok(!logs.some((l) => l.includes('这是正常的，不用管')), '不能让人干等：' + logs.join(' | '));
  assert.ok(logs.some((l) => l.includes('还没装')), '要明确说没装：' + logs.join(' | '));
});

test('装了 App 但服务没起来：仍按开机时序处理（starting）', async () => {
  const logs = [];
  const adb = fakeAdbPerCmd([
    { match: /start-foreground-service/, throw: 'Error: Not found; no service started.' },
    { match: /pm list packages/, out: 'package:com.workbench.app\n' },
  ]);
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('ECONNRESET')]),
    refreshForward: async () => {},
    log: (lvl, msg) => logs.push(lvl + ':' + msg),
  });
  const r = await withFastSleep(k);
  assert.strictEqual(r.state, 'starting', '装了就该是时序问题：' + r.state);
});

test('not-installed 只提示一次，不每 5 秒刷警告', async () => {
  const logs = [];
  const adb = fakeAdbPerCmd([
    { match: /start-foreground-service/, throw: 'Error: Not found; no service started.' },
    { match: /pm list packages/, out: '' },
  ]);
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('ECONNRESET')]),
    refreshForward: async () => {},
    log: (lvl, msg) => logs.push(lvl + ':' + msg),
  });
  await withFastSleep(k);
  await withFastSleep(k);
  const warns = logs.filter((l) => l.includes('还没装'));
  assert.strictEqual(warns.length, 1, '同一条提示只该出现一次，实际 ' + warns.length);
});

test('not-installed 时会请主进程去装（光提示没用）', async () => {
  let asked = 0;
  const adb = fakeAdbPerCmd([
    { match: /start-foreground-service/, throw: 'Error: Not found; no service started.' },
    { match: /pm list packages/, out: '' },
  ]);
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('ECONNRESET')]),
    refreshForward: async () => {},
    log: () => {},
    onNeedInstall: async () => { asked++; },
  });
  await withFastSleep(k);
  assert.strictEqual(asked, 1, '发现没装就该去装一次');
});

test('30 秒内不重复请安装（装一次可能要好几十秒）', async () => {
  let asked = 0;
  const adb = fakeAdbPerCmd([
    { match: /start-foreground-service/, throw: 'Error: Not found; no service started.' },
    { match: /pm list packages/, out: '' },
  ]);
  const k = new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => fakeFiles([new Error('ECONNRESET'), new Error('ECONNRESET')]),
    refreshForward: async () => {},
    log: () => {},
    onNeedInstall: async () => { asked++; },
  });
  // 两轮之间把 lastWake 拨回 0，绕过「10 秒内不点醒」的闸，单独验安装请求的节流
  await withFastSleep(k);
  k.lastWake = 0;
  await withFastSleep(k);
  assert.strictEqual(asked, 1, '装一次没完就再请一次会打架，实际 ' + asked);
});

test('装好了 clearInstallPending 会重新判断（含重授 appops）', async () => {
  const k = new BridgeKeeper({
    adbProvider: () => fakeAdbPerCmd([]),
    filesProvider: () => fakeFiles([]),
    refreshForward: async () => {},
    log: () => {},
  });
  k._notInstalledLogged = true;
  k.granted = true;
  k.clearInstallPending();
  assert.strictEqual(k._notInstalledLogged, false);
  assert.strictEqual(k.granted, false, '重装后 appops 掉了，必须重新授');
});

// probe 内部有 await new Promise(r => setTimeout(r, 1500))，把全局 setTimeout 临时压成 0
async function withFastSleep(k) {
  const real = global.setTimeout;
  global.setTimeout = (fn, ms, ...a) => real(fn, ms === 1500 ? 0 : ms, ...a);
  try {
    return await origProbe.call(k);
  } finally {
    global.setTimeout = real;
  }
}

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
  // 不要用 process.exit()：Windows 上在还有正在关闭的 libuv 句柄时强退会撞
  // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 76`，
  // 退出码变成 1，把「全绿」报成失败（偶发，约 1/6，见 run.js 的 FAILED 1）。
  // 改成置退出码让事件循环自然结束。
  process.exitCode = fail ? 1 : 0;
}

main();
