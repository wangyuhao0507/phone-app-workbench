'use strict';
// 来电监听离线单测：解析 `dumpsys telephony.registry` 的那几行，以及状态机
// （响铃只报一次、通话结束报一次、读失败不误报）。
// 不碰手机、不碰 adb。

const assert = require('assert');
const {
  parseCallState,
  CallWatcher,
  CALL_STATE_RINGING,
  CALL_STATE_OFFHOOK,
  CALL_STATE_IDLE,
} = require('../src/main/call-watch.js');

const cases = [];
function test(name, fn) { cases.push({ name, fn }); }

// 真实的 dumpsys 片段（Honor PPG-AN00 上抓到的样子，字段会出现多次）
const IDLE = [
  'Phone Id=0:',
  '    mCallState=0',
  '    mCallIncomingNumber=',
  'Phone Id=1:',
  '    mCallState=0',
  '    mCallIncomingNumber=',
].join('\n');

const RINGING = [
  'Phone Id=0:',
  '    mCallState=1',
  '    mCallIncomingNumber=13800138000',
].join('\r\n');

const OFFHOOK = [
  'Phone Id=0:',
  '    mCallState=2',
].join('\n');

test('解析空闲：mCallState=0 → 不在通话、不响铃', () => {
  const r = parseCallState(IDLE);
  assert.strictEqual(r.state, CALL_STATE_IDLE);
  assert.strictEqual(r.ringing, false);
  assert.strictEqual(r.inCall, false);
});

test('解析响铃：mCallState=1 → ringing，号码取到、去掉 \\r', () => {
  const r = parseCallState(RINGING);
  assert.strictEqual(r.state, CALL_STATE_RINGING);
  assert.strictEqual(r.ringing, true);
  assert.strictEqual(r.inCall, true);
  assert.strictEqual(r.number, '13800138000');
});

test('解析通话中：mCallState=2 → 不响铃但 inCall', () => {
  const r = parseCallState(OFFHOOK);
  assert.strictEqual(r.state, CALL_STATE_OFFHOOK);
  assert.strictEqual(r.ringing, false);
  assert.strictEqual(r.inCall, true);
});

test('只认第一处 mCallState（双卡时第二份不能盖掉第一份）', () => {
  const two = 'mCallState=1\nmCallIncomingNumber=10086\nmCallState=0\n';
  const r = parseCallState(two);
  assert.strictEqual(r.state, 1);
  assert.strictEqual(r.ringing, true);
  assert.strictEqual(r.number, '10086');
});

test('读不到字段（空串/垃圾）→ state=-1，不响铃也不通话', () => {
  for (const bad of ['', null, undefined, 'garbage', 'mCallState=']) {
    const r = parseCallState(bad);
    assert.strictEqual(r.state, -1);
    assert.strictEqual(r.ringing, false);
    assert.strictEqual(r.inCall, false);
  }
});

// 假的 adb：按队列返回 stdout，或者抛错
function fakeAdb(seq) {
  const q = seq.slice();
  return {
    calls: 0,
    exists: () => true,
    serial: 'fake-serial',
    async shell() {
      this.calls++;
      const next = q.length > 1 ? q.shift() : q[0];
      if (next instanceof Error) throw next;
      return { stdout: next, stderr: '' };
    },
  };
}

function makeWatcher(seq) {
  const events = [];
  const logs = [];
  const adb = fakeAdb(seq);
  const w = new CallWatcher({
    adb,
    log: (level, msg) => logs.push(level + ':' + msg),
    onRinging: async (st) => events.push('ringing:' + st.number),
    onEnded: async () => events.push('ended'),
  });
  return { w, adb, events, logs };
}

test('空闲 → 响铃：只触发一次 onRinging；再读还是响铃，不重复触发', async () => {
  const { w, events } = makeWatcher([IDLE, RINGING, RINGING]);
  await w.tick();
  await w.tick();
  await w.tick();
  assert.deepStrictEqual(events, ['ringing:13800138000']);
});

test('响铃 → 通话 → 空闲：通话结束通知一次，不重复', async () => {
  const { w, events } = makeWatcher([RINGING, OFFHOOK, IDLE, IDLE]);
  await w.tick();
  await w.tick();
  await w.tick();
  await w.tick();
  assert.deepStrictEqual(events, ['ringing:13800138000', 'ended']);
});

test('手机掉线（shell 抛错）：不触发任何事件，也不改状态', async () => {
  const { w, events } = makeWatcher([new Error('error: closed'), new Error('error: closed')]);
  const a = await w.tick();
  const b = await w.tick();
  assert.strictEqual(a, null);
  assert.strictEqual(b, null);
  assert.deepStrictEqual(events, []);
  assert.strictEqual(w.snapshot().state, -1);
});

test('adb 没 serial：一条命令都不发', async () => {
  const { w, adb } = makeWatcher([IDLE]);
  w.adb = { exists: () => true, serial: null, shell: async () => { adb.calls++; return { stdout: '' }; } };
  const r = await w.tick();
  assert.strictEqual(r, null);
  assert.strictEqual(adb.calls, 0);
});

test('reset() 后同一通电话会重新报一次（断开重连的场景）', async () => {
  const { w, events } = makeWatcher([RINGING, RINGING]);
  await w.tick();
  w.reset();
  await w.tick();
  assert.deepStrictEqual(events, ['ringing:13800138000', 'ringing:13800138000']);
});

test('一次 tick 还没跑完时并发再调：直接返回 null（不堆命令）', async () => {
  const { w, adb } = makeWatcher([IDLE]);
  const p1 = w.tick();
  const r2 = await w.tick();
  await p1;
  assert.strictEqual(r2, null);
  assert.strictEqual(adb.calls, 1);
});

(async () => {
  let pass = 0;
  for (const c of cases) {
    try {
      await c.fn();
      pass++;
      console.log('  ok   ' + c.name);
    } catch (e) {
      console.log('  FAIL ' + c.name);
      console.log('       ' + (e && e.message));
      process.exitCode = 1;
    }
  }
  console.log('  call-watch: pass=' + pass + ' fail=' + (cases.length - pass));
})();