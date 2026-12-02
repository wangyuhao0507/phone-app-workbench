'use strict';
// secondary-home.js 的离线单测。
//
// 这块逻辑的真机风险在于「解析写错 → 按钮点了没反应」，而真机上一按没反应
// 很难看出是解析错、是 ROM 没有这个 category、还是 am 报错被吞了。所以把
// 三种输出格式（--brief / 详细 / resolve-activity）与回退顺序都用假 adb 输出
// 钉住。
//
// 真机/模拟器实测输出（2026-11-26）：
//   $ cmd package query-activities -a android.intent.action.MAIN -c android.intent.category.SECONDARY_HOME --brief
//   1 activities found:
//     Activity #0:
//       priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true
//       com.android.launcher3/.secondarydisplay.SecondaryDisplayLauncher
//
//   $ cmd package resolve-activity -a android.intent.action.MAIN -c android.intent.category.HOME --brief
//   priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true
//   com.android.launcher3/.uioverrides.QuickstepLauncher

const assert = require('assert');
const SH = require('../src/main/secondary-home');

let pass = 0;
let fail = 0;
function ok(name, fn) {
  try {
    fn();
    pass++;
    console.log('ok   ' + name);
  } catch (e) {
    fail++;
    console.log('FAIL ' + name + '\n     ' + e.message);
  }
}

// ---- 真机/模拟器的原样输出 ----
const BRIEF = [
  '1 activities found:',
  '  Activity #0:',
  '    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true',
  '    com.android.launcher3/.secondarydisplay.SecondaryDisplayLauncher',
  '',
].join('\n');

const DETAIL = [
  '1 activities found:',
  '  Activity #0:',
  '    priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true',
  '    ActivityInfo:',
  '      name=com.android.launcher3.secondarydisplay.SecondaryDisplayLauncher',
  '      packageName=com.android.launcher3',
  '      enabled=true exported=true directBootAware=false',
  '',
].join('\n');

const RESOLVE = [
  'priority=0 preferredOrder=0 match=0x108000 specificIndex=-1 isDefault=true',
  'com.android.launcher3/.uioverrides.QuickstepLauncher',
].join('\n');

ok('splitComponent：简写类名展开成完整类名', () => {
  assert.deepStrictEqual(SH.splitComponent('com.foo/.Bar'),
    { pkg: 'com.foo', cls: 'com.foo.Bar' });
  assert.deepStrictEqual(SH.splitComponent('com.foo/com.foo.Bar'),
    { pkg: 'com.foo', cls: 'com.foo.Bar' });
});

ok('splitComponent：没有斜杠 / 半截 / 空串都返回 null', () => {
  assert.strictEqual(SH.splitComponent('com.foo'), null);
  assert.strictEqual(SH.splitComponent('/Bar'), null);
  assert.strictEqual(SH.splitComponent('com.foo/'), null);
  assert.strictEqual(SH.splitComponent(''), null);
  assert.strictEqual(SH.splitComponent(null), null);
});

ok('parseQueryActivities：--brief 输出（真机原样）', () => {
  assert.deepStrictEqual(SH.parseQueryActivities(BRIEF),
    [{ pkg: 'com.android.launcher3', cls: 'com.android.launcher3.secondarydisplay.SecondaryDisplayLauncher' }]);
});

ok('parseQueryActivities：详细输出（name= + packageName=）', () => {
  assert.deepStrictEqual(SH.parseQueryActivities(DETAIL),
    [{ pkg: 'com.android.launcher3', cls: 'com.android.launcher3.secondarydisplay.SecondaryDisplayLauncher' }]);
});

ok('parseQueryActivities：0 activities found 返回空数组，不瞎猜', () => {
  assert.deepStrictEqual(SH.parseQueryActivities('0 activities found:\n'), []);
  assert.deepStrictEqual(SH.parseQueryActivities(''), []);
  assert.deepStrictEqual(SH.parseQueryActivities(null), []);
});

ok('parseQueryActivities：多条候选按出现顺序返回', () => {
  const two = [
    '2 activities found:',
    '  Activity #0:',
    '    a=1',
    '    com.one/.Sec',
    '  Activity #1:',
    '    a=1',
    '    com.two/.Sec',
  ].join('\n');
  assert.deepStrictEqual(SH.parseQueryActivities(two).map((c) => c.pkg), ['com.one', 'com.two']);
});

ok('parseResolveActivity：取最后一行组件（前面的都是 key=value）', () => {
  assert.deepStrictEqual(SH.parseResolveActivity(RESOLVE),
    { pkg: 'com.android.launcher3', cls: 'com.android.launcher3.uioverrides.QuickstepLauncher' });
});

ok('parseResolveActivity：空输入返回 null', () => {
  assert.strictEqual(SH.parseResolveActivity(''), null);
  assert.strictEqual(SH.parseResolveActivity('priority=0'), null);
});

ok('rankCandidates：默认 home 包里的候选排前面，并去重', () => {
  const list = [
    { pkg: 'com.other', cls: 'com.other.Sec' },
    { pkg: 'com.home', cls: 'com.home.Sec' },
    { pkg: 'com.other', cls: 'com.other.Sec' },
  ];
  const r = SH.rankCandidates(list, 'com.home');
  assert.deepStrictEqual(r.map((c) => c.pkg), ['com.home', 'com.other']);
  assert.strictEqual(r.length, 2);
});

ok('homePlan：有候选时先组件、最后一定有 intent 兜底', () => {
  const plan = SH.homePlan({
    secondary: [{ pkg: 'com.android.launcher3', cls: 'com.android.launcher3.secondarydisplay.SecondaryDisplayLauncher' }],
    defaultHome: { pkg: 'com.android.launcher3', cls: 'com.android.launcher3.uioverrides.QuickstepLauncher' },
  });
  assert.strictEqual(plan[0].kind, 'component');
  assert.strictEqual(plan[0].cls, 'com.android.launcher3.secondarydisplay.SecondaryDisplayLauncher');
  assert.strictEqual(plan[plan.length - 1].kind, 'intent');
  // 默认 home 组件也会被排进去（有些 ROM 的副屏 Activity 没打 category）
  assert.ok(plan.some((p) => p.kind === 'component' && /QuickstepLauncher$/.test(p.cls)));
});

ok('homePlan：什么都没有时只剩 intent 一档（不会返回空计划）', () => {
  const plan = SH.homePlan({});
  assert.strictEqual(plan.length, 1);
  assert.strictEqual(plan[0].kind, 'intent');
});

ok('homePlan：缓存过的组件排在最前（同机不反复查）', () => {
  const cached = { pkg: 'com.miui.home', cls: 'com.miui.home.Secondary' };
  const plan = SH.homePlan({
    cached,
    secondary: [{ pkg: 'com.android.launcher3', cls: 'com.android.launcher3.SecondaryDisplayLauncher' }],
  });
  assert.strictEqual(plan[0].pkg, 'com.miui.home');
});

ok('startArgsFor：组件档拼 -n，intent 档拼 -a/-c，都带 --display', () => {
  assert.strictEqual(SH.startArgsFor({ kind: 'component', pkg: 'a.b', cls: 'a.b.C' }, 46),
    'am start --display 46 -n a.b/a.b.C');
  assert.strictEqual(SH.startArgsFor({ kind: 'intent' }, 46),
    'am start --display 46 -a android.intent.action.MAIN -c android.intent.category.HOME');
  // 没有 displayId 时不能拼出 `--display undefined`
  assert.strictEqual(SH.startArgsFor({ kind: 'intent' }, null),
    'am start -a android.intent.action.MAIN -c android.intent.category.HOME');
  assert.strictEqual(SH.startArgsFor(null, 1), null);
});

ok('startFailed：成功与「本来就在前台」都算成功', () => {
  assert.strictEqual(SH.startFailed('Starting: Intent { cmp=a/b }'), false);
  assert.strictEqual(SH.startFailed('Warning: Activity not started, its current task has been brought to the front'), false);
  assert.strictEqual(SH.startFailed(''), false);
});

ok('startFailed：Error / 不存在 / 权限拒绝 都算失败', () => {
  assert.strictEqual(SH.startFailed('Error type 3\nError: Activity class {a/b} does not exist.'), true);
  assert.strictEqual(SH.startFailed('Exception occurred while executing'), true);
  assert.strictEqual(SH.startFailed('java.lang.SecurityException: Permission Denial'), true);
  assert.strictEqual(SH.startFailed('Unable to find explicit activity class'), true);
  // 荣耀这条真实报错：没装/没匹配到 service 时的口径，不能当成成功
  assert.strictEqual(SH.startFailed('Error: Not found; no service started.'), true);
});

console.log('----------------------------------------');
console.log('pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
