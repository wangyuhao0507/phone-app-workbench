'use strict';
// 待办提醒的「该不该响」判断。这块逻辑最容易错在边界上，所以逐条钉住。

const assert = require('assert');
const { parseHM, dayKey, shouldRemind, remindText } = require('../src/main/task-reminder.js');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try {
    fn();
    pass++;
    console.log('  ok   ' + name);
  } catch (e) {
    fail++;
    console.log('  FAIL ' + name + ' :: ' + (e && e.message));
  }
}

// 造一个本地时间：注意不能用 new Date('2026-11-30T09:00:00')，那按 UTC 解析，
// 东八区会变成 17:00，测出来的东西和跑起来的不一样。
function at(y, mo, d, h, mi) {
  return new Date(y, mo - 1, d, h, mi, 0, 0);
}

// ---------------- parseHM ----------------

t('parseHM：正常时分', () => {
  assert.deepStrictEqual(parseHM('09:00'), { h: 9, m: 0 });
  assert.deepStrictEqual(parseHM('21:30'), { h: 21, m: 30 });
  assert.deepStrictEqual(parseHM(' 7:05 '), { h: 7, m: 5 });
});

t('parseHM：格式不对一律 null（宁可不提醒也别乱提醒）', () => {
  for (const bad of ['', null, undefined, '9', '0900', '25:00', '09:60', 'ab:cd', '9:5']) {
    assert.strictEqual(parseHM(bad), null, '不该接受 ' + JSON.stringify(bad));
  }
});

// ---------------- dayKey ----------------

t('dayKey：用本地时区，不用 toISOString（UTC 晚上会跨天）', () => {
  assert.strictEqual(dayKey(at(2026, 11, 30, 23, 59)), '2026-11-30');
  assert.strictEqual(dayKey(at(2026, 1, 1, 0, 0)), '2026-01-01');
  assert.strictEqual(dayKey(at(2026, 3, 6, 12, 0)), '2026-03-06');
});

// ---------------- shouldRemind ----------------

t('关掉开关：永不提醒', () => {
  const r = shouldRemind({ now: at(2026, 11, 30, 9, 0), enabled: false, time: '09:00', lastDay: '' });
  assert.strictEqual(r.fire, false);
  assert.strictEqual(r.reason, 'disabled');
});

t('时间写错：不提醒（且不崩）', () => {
  const r = shouldRemind({ now: at(2026, 11, 30, 9, 0), enabled: true, time: '25:99', lastDay: '' });
  assert.strictEqual(r.fire, false);
  assert.strictEqual(r.reason, 'bad-time');
});

t('还没到点：不提醒', () => {
  const r = shouldRemind({ now: at(2026, 11, 30, 8, 59), enabled: true, time: '09:00', lastDay: '' });
  assert.strictEqual(r.fire, false);
  assert.strictEqual(r.reason, 'too-early');
});

t('到点了：提醒一次', () => {
  const r = shouldRemind({ now: at(2026, 11, 30, 9, 0), enabled: true, time: '09:00', lastDay: '' });
  assert.strictEqual(r.fire, true);
  assert.strictEqual(r.day, '2026-11-30');
});

t('同一天第二次：不重复提醒', () => {
  const r = shouldRemind({ now: at(2026, 11, 30, 9, 30), enabled: true, time: '09:00', lastDay: '2026-11-30' });
  assert.strictEqual(r.fire, false);
  assert.strictEqual(r.reason, 'done-today');
});

t('跨天：昨天响过了，今天到点还要响', () => {
  const r = shouldRemind({ now: at(2026, 12, 1, 9, 0), enabled: true, time: '09:00', lastDay: '2026-11-30' });
  assert.strictEqual(r.fire, true);
  assert.strictEqual(r.day, '2026-12-01');
});

t('过了 12 小时不再补（晚上十点开机不该弹早上的提醒）', () => {
  const r = shouldRemind({ now: at(2026, 11, 30, 22, 0), enabled: true, time: '09:00', lastDay: '' });
  assert.strictEqual(r.fire, false);
  assert.strictEqual(r.reason, 'too-late');
});

t('过了 11 小时 59 分仍在窗口内', () => {
  const r = shouldRemind({ now: at(2026, 11, 30, 20, 59), enabled: true, time: '09:00', lastDay: '' });
  assert.strictEqual(r.fire, true);
});

t('今天没有活：不打扰', () => {
  const r = shouldRemind({
    now: at(2026, 11, 30, 9, 0), enabled: true, time: '09:00', lastDay: '', hasTask: false,
  });
  assert.strictEqual(r.fire, false);
  assert.strictEqual(r.reason, 'no-task');
});

t('hasTask 不传：按「有活」处理（调用方查不到就当有）', () => {
  const r = shouldRemind({ now: at(2026, 11, 30, 9, 5), enabled: true, time: '09:00', lastDay: '' });
  assert.strictEqual(r.fire, true);
});

t('都传空：不崩，返回不提醒', () => {
  const r = shouldRemind({});
  assert.strictEqual(r.fire, false);
});

// ---------------- remindText ----------------

t('remindText：最多六条，多的写「另外 N 件」', () => {
  const r = remindText({
    title: '今天 9 件事',
    lines: ['（逾期）交电费', 'a', 'b', 'c', 'd', 'e', 'f', 'g', 'h'],
  });
  assert.strictEqual(r.title, '今天 9 件事');
  assert.strictEqual(r.body.split('\n').length, 7, '六条 + 一行「另外」');
  assert.ok(r.body.includes('另外 3 件'));
});

t('remindText：没有 lines 就用 body 兜底', () => {
  const r = remindText({ title: '今天 2 件事', body: 'a、b' });
  assert.strictEqual(r.body, 'a、b');
});

t('remindText：全空也不崩', () => {
  const r = remindText(null);
  assert.strictEqual(r.title, '今天的待办');
  assert.strictEqual(r.body, '');
});

console.log('----------------------------------------');
console.log('pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
