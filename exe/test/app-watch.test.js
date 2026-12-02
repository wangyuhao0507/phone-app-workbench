'use strict';
// 纯 Node 单测：node test/app-watch.test.js

const assert = require('assert');
const { parseTops, onPhoneMain, AppWatcher } = require('../src/main/app-watch.js');

let pass = 0; let fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}
async function at(name, fn) {
  try { await fn(); pass++; console.log('  ok   ' + name); } catch (e) { fail++; console.log('  FAIL ' + name + '\n       ' + (e && e.message)); }
}

const DUMP_TWO = [
  'Display #0 (activities from top to bottom):',
  '  * Task{d482997 #52889 type=standard A=10245:com.tencent.mm U=0 visible=true}',
  '    mLastPausedActivity: ActivityRecord{1 u0 com.other/.X t1}',
  '      topResumedActivity=ActivityRecord{228148233 u0 com.tencent.mm/.ui.LauncherUI t52889}',
  'Display #209 (activities from top to bottom):',
  '      topResumedActivity=ActivityRecord{229022865 u0 com.hihonor.android.launcher/com.android.launcher3.SecondaryDisplayLauncher t52928}',
].join('\n');

t('解析多块屏：各自取到 topResumedActivity 的包名', () => {
  const m = parseTops(DUMP_TWO);
  assert.strictEqual(m.get(0), 'com.tencent.mm');
  assert.strictEqual(m.get(209), 'com.hihonor.android.launcher');
});

t('只用 topResumedActivity，不抓 mLastPausedActivity', () => {
  const m = parseTops(DUMP_TWO);
  assert.strictEqual(m.get(0), 'com.tencent.mm');
  assert.notStrictEqual(m.get(0), 'com.other');
});

t('没有前台的那块屏不出现在结果里', () => {
  const m = parseTops('Display #7 (activities from top to bottom):\n  * Task{x #1 type=home}');
  assert.strictEqual(m.has(7), false);
});

t('空串 / 垃圾输入不抛错', () => {
  assert.strictEqual(parseTops('').size, 0);
  assert.strictEqual(parseTops(null).size, 0);
  assert.strictEqual(parseTops('hello').size, 0);
});

t('onPhoneMain：只有 display 0 是它才算', () => {
  const m = parseTops(DUMP_TWO);
  assert.strictEqual(onPhoneMain(m, 'com.tencent.mm'), true);
  assert.strictEqual(onPhoneMain(m, 'com.zhihu.android'), false);
  assert.strictEqual(onPhoneMain(m, ''), false);
});

function fakeAdb(dump, opts = {}) {
  return {
    serial: opts.serial === undefined ? 'fake' : opts.serial,
    shells: [],
    async shell(cmd) { this.shells.push(cmd); if (opts.throwIt) throw new Error('closed'); return typeof dump === 'function' ? dump() : dump; },
  };
}

(async () => {
  await at('手机前台是同一个 App：报一次 taken，之后不重复', async () => {
    const events = [];
    const adb = fakeAdb(DUMP_TWO);
    const w = new AppWatcher({
      adb,
      sessions: () => [{ id: 's1', pkg: 'com.tencent.mm', displayId: 209 }],
      onTaken: (e) => events.push(e),
      isLocked: () => false,
    });
    const r = await w.tick();
    assert.deepStrictEqual(events, [{ id: 's1', pkg: 'com.tencent.mm', taken: true }]);
    assert.strictEqual(r.changed.length, 1);
    await w.tick();
    assert.strictEqual(events.length, 1);
  });

  await at('手机上换成别的 App 后报一次 taken:false', async () => {
    const events = [];
    let dump = DUMP_TWO;
    const adb = fakeAdb(() => dump);
    const w = new AppWatcher({
      adb,
      sessions: () => [{ id: 's1', pkg: 'com.tencent.mm', displayId: 209 }],
      onTaken: (e) => events.push(e),
    });
    await w.tick();
    dump = [
      'Display #0 (activities from top to bottom):',
      '      topResumedActivity=ActivityRecord{1 u0 com.zhihu.android/.app.ui.activity.MainActivity t9}',
      'Display #209 (activities from top to bottom):',
      '      topResumedActivity=ActivityRecord{2 u0 com.tencent.mm/.ui.LauncherUI t52889}',
    ].join('\n');
    await w.tick();
    assert.deepStrictEqual(events[1], { id: 's1', pkg: 'com.tencent.mm', taken: false });
  });

  await at('窗口里自己跳到别的 App：不误报「被手机抢走」', async () => {
    const events = [];
    const adb = fakeAdb([
      'Display #0 (activities from top to bottom):',
      '      topResumedActivity=ActivityRecord{1 u0 com.hihonor.android.launcher/.drawer.DrawerLauncher t2}',
      'Display #209 (activities from top to bottom):',
      '      topResumedActivity=ActivityRecord{2 u0 com.android.chrome/.Main t3}',
    ].join('\n'));
    const w = new AppWatcher({ adb, sessions: () => [{ id: 's1', pkg: 'com.zhihu.android', displayId: 209 }], onTaken: (e) => events.push(e) });
    await w.tick();
    assert.deepStrictEqual(events, []);
  });

  await at('锁屏：一条命令都不发（实测锁屏后 dumpsys 会挂住）', async () => {
    const adb = fakeAdb(DUMP_TWO);
    const w = new AppWatcher({ adb, sessions: () => [{ id: 's1', pkg: 'x', displayId: 1 }], isLocked: () => true });
    assert.strictEqual(await w.tick(), null);
    assert.strictEqual(adb.shells.length, 0);
  });

  await at('没有窗口：不发命令', async () => {
    const adb = fakeAdb(DUMP_TWO);
    const w = new AppWatcher({ adb, sessions: () => [] });
    assert.strictEqual(await w.tick(), null);
    assert.strictEqual(adb.shells.length, 0);
  });

  await at('adb 没 serial：一条命令都不发', async () => {
    const adb = fakeAdb(DUMP_TWO, { serial: null });
    const w = new AppWatcher({ adb, sessions: () => [{ id: 's1', pkg: 'x', displayId: 1 }] });
    assert.strictEqual(await w.tick(), null);
    assert.strictEqual(adb.shells.length, 0);
  });

  await at('adb 抛错：向外抛（start() 里会兜住），不留下 busy 卡死', async () => {
    const adb = fakeAdb(null, { throwIt: true });
    const w = new AppWatcher({ adb, sessions: () => [{ id: 's1', pkg: 'x', displayId: 1 }] });
    let threw = false;
    try { await w.tick(); } catch (_) { threw = true; }
    assert.strictEqual(threw, true);
    assert.strictEqual(w.busy, false);
  });

  console.log('  app-watch: pass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
})();