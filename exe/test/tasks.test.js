'use strict';

/**
 * tasks.js 的离线单测。
 *
 * 任务清单的风险不在崩溃，在「数据悄悄丢」和「同步把删掉的又弄回来」——
 * 这两类 bug 手点根本验不出来，所以这里把边界全钉住。
 */

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const T = require('../src/main/tasks.js');
const { Tasks, parseDate, daysBetween, bucketOf, normalize, dateKey, todayKey } = T;

const tests = [];
function t(name, fn) { tests.push({ name, fn }); }

let tmpDir = '';
function tmpFile(name) {
  return path.join(tmpDir, name || 'tasks.json');
}

function fresh(name) {
  return new Tasks({ file: tmpFile(name) });
}

// ---------- 日期工具 ----------

t('parseDate：合法日期原样返回', () => {
  assert.strictEqual(parseDate('2026-12-01'), '2026-12-01');
  assert.strictEqual(parseDate('2026-01-31'), '2026-01-31');
});

t('parseDate：2 月 30 日这种不存在的日期返回 null（不能滚到 3 月 2 日）', () => {
  assert.strictEqual(parseDate('2026-02-30'), null);
  assert.strictEqual(parseDate('2026-13-01'), null);
  assert.strictEqual(parseDate('2026-00-10'), null);
});

t('parseDate：乱写的一律 null，不抛错', () => {
  for (const bad of ['', null, undefined, '2026/12/01', '12-01', 'abc', 20261201, '2026-12-1']) {
    assert.strictEqual(parseDate(bad), null, String(bad));
  }
});

t('daysBetween：跨月、跨年都对', () => {
  assert.strictEqual(daysBetween('2026-11-30', '2026-12-01'), 1);
  assert.strictEqual(daysBetween('2026-12-31', '2027-01-01'), 1);
  assert.strictEqual(daysBetween('2026-12-01', '2026-11-30'), -1);
  assert.strictEqual(daysBetween('2026-11-30', '2026-11-30'), 0);
  assert.strictEqual(daysBetween('bad', '2026-11-30'), null);
});

t('dateKey 用本地时区：晚上 23:30 不能跨到第二天', () => {
  const d = new Date(2026, 11, 1, 23, 30, 0);
  assert.strictEqual(dateKey(d), '2026-12-01');
});

// ---------- 时间桶 ----------

t('bucketOf：逾期/今天/明天/本周/以后/已完成 分得对', () => {
  const today = '2026-11-30';
  const mk = (date, done) => ({ date, done: !!done });
  assert.strictEqual(bucketOf(mk('2026-11-29'), today), 'overdue');
  assert.strictEqual(bucketOf(mk('2026-11-30'), today), 'today');
  assert.strictEqual(bucketOf(mk('2026-12-01'), today), 'tomorrow');
  assert.strictEqual(bucketOf(mk('2026-12-06'), today), 'week');   // +6 天
  assert.strictEqual(bucketOf(mk('2026-12-07'), today), 'later');  // +7 天
  assert.strictEqual(bucketOf(mk(null), today), 'later');
  assert.strictEqual(bucketOf(mk('2026-11-01', true), today), 'done');
});

t('bucketOf：已完成的不进逾期（做完了就不该再骂你）', () => {
  assert.strictEqual(bucketOf({ date: '2020-01-01', done: true }, '2026-11-30'), 'done');
});

// ---------- 记录规整 ----------

t('normalize：标题为空返回 null', () => {
  assert.strictEqual(normalize({ title: '' }), null);
  assert.strictEqual(normalize({ title: '   ' }), null);
  assert.strictEqual(normalize({}), null);
  assert.strictEqual(normalize(null), null);
});

t('normalize：脏字段被纠正而不是抛错', () => {
  const it = normalize({ title: '  买菜  ', date: '2026-02-30', priority: 99, done: 'yes' });
  assert.strictEqual(it.title, '买菜');
  assert.strictEqual(it.date, null);
  assert.strictEqual(it.priority, 0);
  assert.strictEqual(it.done, false);
  assert.ok(it.id.startsWith('t_'));
});

t('normalize：超长标题被截断到 200 字', () => {
  const it = normalize({ title: 'x'.repeat(500) });
  assert.strictEqual(it.title.length, T.TITLE_MAX);
});

// ---------- 增删改 ----------

t('add：写进文件、能读回来', () => {
  const s = fresh('add.json');
  const it = s.add({ title: '交电费', date: '2026-12-01', priority: 2 });
  assert.ok(it && it.id);
  assert.strictEqual(it.done, false);
  const s2 = new Tasks({ file: tmpFile('add.json') });
  s2.load();
  assert.strictEqual(s2.alive().length, 1);
  assert.strictEqual(s2.alive()[0].title, '交电费');
  assert.strictEqual(s2.alive()[0].priority, 2);
});

t('add：标题为空抛错，不留半条记录', () => {
  const s = fresh('add-empty.json');
  assert.throws(() => s.add({ title: '  ' }), /标题不能为空/);
  assert.strictEqual(s.alive().length, 0);
});

t('update：改标题/日期/优先级都生效，updatedAt 会变', () => {
  const s = fresh('upd.json');
  const it = s.add({ title: 'a' });
  const before = it.updatedAt;
  const wait = new Promise((r) => setTimeout(r, 5));
  return wait.then(() => {
    s.update(it.id, { title: 'b', date: '2026-12-05', priority: 1 });
    const got = s.get(it.id);
    assert.strictEqual(got.title, 'b');
    assert.strictEqual(got.date, '2026-12-05');
    assert.strictEqual(got.priority, 1);
    assert.ok(got.updatedAt >= before);
  });
});

t('update：不传的字段不动（别把没改的清空）', () => {
  const s = fresh('upd2.json');
  const it = s.add({ title: 'a', note: '备注', date: '2026-12-01' });
  s.update(it.id, { title: 'b' });
  const got = s.get(it.id);
  assert.strictEqual(got.note, '备注');
  assert.strictEqual(got.date, '2026-12-01');
});

t('update：非法日期抛错，不乱写', () => {
  const s = fresh('upd3.json');
  const it = s.add({ title: 'a' });
  assert.throws(() => s.update(it.id, { date: '2026-02-30' }), /日期格式/);
  assert.strictEqual(s.get(it.id).date, null);
});

t('update：date 传空字符串 = 清掉日期（不是报错）', () => {
  const s = fresh('upd4.json');
  const it = s.add({ title: 'a', date: '2026-12-01' });
  s.update(it.id, { date: '' });
  assert.strictEqual(s.get(it.id).date, null);
});

t('toggle：勾上记 doneAt，取消勾清空 doneAt', () => {
  const s = fresh('tog.json');
  const it = s.add({ title: 'a' });
  const done = s.toggle(it.id);
  assert.strictEqual(done.done, true);
  assert.ok(done.doneAt > 0);
  const undone = s.toggle(it.id);
  assert.strictEqual(undone.done, false);
  assert.strictEqual(undone.doneAt, null);
});

t('remove：立墓碑但记录还在文件里（不是真删）', () => {
  const s = fresh('rm.json');
  const it = s.add({ title: 'a' });
  s.remove(it.id);
  assert.strictEqual(s.alive().length, 0);
  assert.ok(s.get(it.id), '墓碑应该还留着');
  assert.strictEqual(s.get(it.id).deleted, true);
  // 重新读盘也要还在
  const s2 = new Tasks({ file: tmpFile('rm.json') });
  s2.load();
  assert.ok(s2.get(it.id));
  assert.strictEqual(s2.alive().length, 0);
});

t('remove 两次不报错，第二次 changed=false', () => {
  const s = fresh('rm2.json');
  const it = s.add({ title: 'a' });
  assert.strictEqual(s.remove(it.id).changed, true);
  assert.strictEqual(s.remove(it.id).changed, false);
});

// ---------- 合并（最关键） ----------

t('merge：对方新建的收下', () => {
  const s = fresh('m1.json');
  const r = s.merge([{ id: 't_x1', title: '对方的任务', updatedAt: 1000 }]);
  assert.strictEqual(r.added, 1);
  assert.strictEqual(s.alive().length, 1);
});

t('merge：updatedAt 大的赢（改过的盖掉没改的）', () => {
  const s = fresh('m2.json');
  const it = s.add({ title: '旧标题' });
  it.updatedAt = 1000;
  s.save();
  s.merge([{ id: it.id, title: '新标题', updatedAt: 2000 }]);
  assert.strictEqual(s.get(it.id).title, '新标题');
});

t('merge：本地更新时不被旧数据盖掉', () => {
  const s = fresh('m3.json');
  const it = s.add({ title: '本地新' });
  it.updatedAt = 5000;
  s.save();
  s.merge([{ id: it.id, title: '对方旧', updatedAt: 1000 }]);
  assert.strictEqual(s.get(it.id).title, '本地新');
});

t('merge：墓碑能同步过去（对方删了，我这边也消失）', () => {
  const s = fresh('m4.json');
  const it = s.add({ title: '要删的' });
  it.updatedAt = 1000;
  s.save();
  s.merge([{ id: it.id, title: '要删的', deleted: true, updatedAt: 2000 }]);
  assert.strictEqual(s.alive().length, 0, '对方删了，这边也该没了');
});

t('merge：对方没有我的记录时，不能把我的删掉', () => {
  const s = fresh('m5.json');
  s.add({ title: '我独有的' });
  s.add({ title: '也是我的' });
  const r = s.merge([]);   // 对方是个空库
  assert.strictEqual(r.total, 2);
  assert.strictEqual(s.alive().length, 2);
});

t('merge：空数组/垃圾输入不抛错', () => {
  const s = fresh('m6.json');
  s.add({ title: 'a' });
  assert.doesNotThrow(() => s.merge(null));
  assert.doesNotThrow(() => s.merge('not-array'));
  assert.doesNotThrow(() => s.merge([null, 42, {}, { title: '' }]));
  assert.strictEqual(s.alive().length, 1);
});

t('merge：同样的数据合两次结果一致（幂等）', () => {
  const s = fresh('m7.json');
  const incoming = [
    { id: 't_a', title: 'A', updatedAt: 100 },
    { id: 't_b', title: 'B', updatedAt: 100 },
  ];
  const r1 = s.merge(incoming);
  const r2 = s.merge(incoming);
  assert.strictEqual(r1.added, 2);
  assert.strictEqual(r2.added, 0);
  assert.strictEqual(r2.kept, 2);
  assert.strictEqual(s.alive().length, 2);
});

t('merge：updatedAt 相同则保留本地（不来回翻）', () => {
  const s = fresh('m8.json');
  const it = s.add({ title: '本地版' });
  it.updatedAt = 700;
  s.save();
  s.merge([{ id: it.id, title: '对方版', updatedAt: 700 }]);
  assert.strictEqual(s.get(it.id).title, '本地版');
});

// ---------- 容错 ----------

t('load：文件不存在时当空库，不报错', () => {
  const s = new Tasks({ file: path.join(tmpDir, 'nope', 'tasks.json') });
  const r = s.load();
  assert.strictEqual(r.ok, true);
  assert.strictEqual(s.alive().length, 0);
});

t('load：坏 JSON 另存 .bad 留证，不覆盖用户数据', () => {
  const f = tmpFile('bad.json');
  fs.writeFileSync(f, '{ 这不是 json', 'utf8');
  const s = new Tasks({ file: f });
  const r = s.load();
  assert.strictEqual(r.ok, false);
  assert.ok(r.bad && fs.existsSync(r.bad), '.bad 文件应该留着');
  assert.strictEqual(s.alive().length, 0);
});

t('load：带 BOM 的文件能读（PowerShell 写过 BOM，踩过）', () => {
  const f = tmpFile('bom.json');
  fs.writeFileSync(f, '\uFEFF' + JSON.stringify({ version: 1, items: [{ title: '带 BOM' }] }), 'utf8');
  const s = new Tasks({ file: f });
  s.load();
  assert.strictEqual(s.alive().length, 1);
  assert.strictEqual(s.alive()[0].title, '带 BOM');
});

t('save：写盘是原子的（不留 .tmp）', () => {
  const s = fresh('atomic.json');
  s.add({ title: 'a' });
  assert.ok(fs.existsSync(tmpFile('atomic.json')));
  assert.ok(!fs.existsSync(tmpFile('atomic.json') + '.tmp'), '.tmp 应该已经 rename 掉');
});

// ---------- Markdown 导出（手机端就看这个） ----------

t('toMarkdown：按桶分组、带勾选框、逾期在最前面', () => {
  const s = fresh('md.json');
  s.add({ title: '过期的', date: '2026-11-29' });
  s.add({ title: '今天的', date: '2026-11-30' });
  const done = s.add({ title: '做完了的', date: '2026-11-30' });
  s.toggle(done.id);
  const md = s.toMarkdown('2026-11-30');
  assert.ok(md.startsWith('# 任务清单'), md.slice(0, 40));
  assert.ok(md.indexOf('## 逾期（1）') > 0, '该有逾期分组');
  assert.ok(md.indexOf('## 今天（1）') > 0, '该有今天分组');
  assert.ok(md.indexOf('## 已完成（1）') > 0, '该有已完成分组');
  assert.ok(md.indexOf('- [ ] 过期的') > 0);
  assert.ok(md.indexOf('- [x] 做完了的') > 0);
  assert.ok(md.indexOf('逾期') < md.indexOf('## 今天'), '逾期要在今天前面');
});

t('toMarkdown：紧急标成粗体、备注单独一行', () => {
  const s = fresh('md2.json');
  s.add({ title: '交材料', date: '2026-11-30', priority: 2, note: '要先打印\n再签字' });
  const md = s.toMarkdown('2026-11-30');
  assert.ok(md.indexOf('**紧急**') > 0);
  assert.ok(md.indexOf('  > 要先打印') > 0);
  assert.ok(md.indexOf('  > 再签字') > 0);
});

t('toMarkdown：空库有明确文案，不是一片空白', () => {
  const s = fresh('md3.json');
  const md = s.toMarkdown('2026-11-30');
  assert.ok(md.indexOf('暂时没有任务') > 0);
});

// ---------- 通知摘要 ----------

t('summary：今天 + 逾期都算「今天要办」，没有就返回 null', () => {
  const s = fresh('sum.json');
  assert.strictEqual(s.summary('2026-11-30'), null);
  s.add({ title: 'A', date: '2026-11-30' });
  s.add({ title: 'B', date: '2026-11-28' });
  s.add({ title: 'C', date: '2026-12-10' });   // 以后的不算
  const r = s.summary('2026-11-30');
  assert.strictEqual(r.count, 2);
  assert.strictEqual(r.overdue, 1);
  assert.ok(r.title.indexOf('2 件') > 0);
});

// ---------- 墓碑清理 ----------

t('purgeTombstones：只清老的，新的墓碑留着等同步', () => {
  const s = fresh('tomb.json');
  const a = s.add({ title: 'a' });
  const b = s.add({ title: 'b' });
  s.remove(a.id);
  s.remove(b.id);
  // 把 a 的墓碑改老，b 保持新鲜
  s.get(a.id).updatedAt = Date.now() - 40 * 86400000;
  s.save();
  const n = s.purgeTombstones(30 * 86400000);
  assert.strictEqual(n, 1);
  assert.strictEqual(s.get(a.id), null);
  assert.ok(s.get(b.id));
});

// ---------- 分组排序 ----------

t('grouped：同桶内按日期升序、同日期按优先级降序、没日期的垫底', () => {
  const s = fresh('grp.json');
  const today = '2026-11-30';
  s.add({ title: '无日期', date: null });
  s.add({ title: '低', date: today, priority: 0 });
  s.add({ title: '高', date: today, priority: 2 });
  const g = s.grouped(today);
  const titles = g.today.map((x) => x.title);
  assert.strictEqual(titles[0], '高', '同日期优先级高的在前');
  assert.strictEqual(titles[1], '低');
  assert.strictEqual(g.later.length, 1);
});

// ---------- 跑 ----------

tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-tasks-'));
let pass = 0;
let fail = 0;
const pending = [];

for (const c of tests) {
  try {
    const r = c.fn();
    if (r && typeof r.then === 'function') {
      pending.push(r.then(() => { pass++; console.log('ok   ' + c.name); })
        .catch((e) => { fail++; console.log('FAIL ' + c.name + ' -> ' + (e && e.message)); }));
    } else {
      pass++;
      console.log('ok   ' + c.name);
    }
  } catch (e) {
    fail++;
    console.log('FAIL ' + c.name + ' -> ' + (e && e.message));
  }
}

Promise.all(pending).then(() => {
  // 先清空再统一报数（测试别名与隔离目录）
  try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch (_) { /* ignore */ }
  console.log('---');
  console.log('tasks: pass=' + pass + ' fail=' + fail);
  if (fail > 0) process.exitCode = 1;
});
