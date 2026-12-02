// screen.gestureRegion 的回归测试（用户 m20121「后台的时候还是影响到我手机上的操作了」）。
//
// 这条链上曾经有两个真 bug，都必须被钉死：
//  1) 判据写死「手势区底边 == physicalSize().height(2800)」——
//     手机转成横屏后底边天然就是 1264，于是每次关窗都误判「被污染」，
//     接着 `am crash --user 0 com.android.systemui`。日志里 20 分钟撞了 11 次，
//     用户在用的手机上状态栏一遍遍闪。
//  2) 正则 `\[\d+,\d+\]` 不认负号 —— 真正坏掉时恰恰是负坐标
//     `[-1536,0][-1396,140]|…`（-1536 = -(2800-1264)，按 2800 宽的横屏算出来
//     的区域贴到 1264 宽的竖屏上，整块跑出屏幕外），一个矩形都匹配不上，
//     反而报 found:false（当成健康，不修）。
//
// 用假 adb 喂合成文本，不连手机 —— 判据本身必须能离线验。
const assert = require('assert');
const path = require('path');
const Screen = require('../src/main/screen.js').Screen;

let pass = 0;
let fail = 0;
const t = (name, fn) => {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' :: ' + e.message); }
};

// 假 adb：按命令关键字返回预设文本
function fakeAdb(map) {
  return {
    exec: async (args) => {
      const cmd = Array.isArray(args) ? args.join(' ') : String(args);
      for (const k of Object.keys(map)) {
        if (cmd.indexOf(k) >= 0) return map[k];
      }
      return '';
    },
  };
}
const DISPLAY = (w, h, rot) =>
  'Display id 0: DisplayInfo{"内置屏幕", displayId 0, real ' + w + ' x ' + h
  + ', ..., rotation ' + rot + ', state ON, ...}\nDisplayMetrics{density=3.5, width=' + w + ', height=' + h + '}';
const WM = 'Physical size: 1264x2800\nPhysical density: 560';
const GESTURE = (region) =>
  '  6: name=GestureNavBottom, id=30037, displayId=0, inputConfig=NOT_FOCUSABLE,'
  + ' frame=[0,0][0,0], touchableRegion=' + region + ', ownerPid=4092, ownerUid=10079, dispatchingTimeout=5000ms\n'
  + "    870: channelName='GestureNavBottom', status=NORMAL, isFocusMonitor=false, responsive=true\n";

const healthy = '[0,2660][140,2723]|[1124,2660][1264,2723]|[0,2723][1264,2800]';
const broken = '[-1536,0][-1396,140]|[-1536,140][-1459,1124]|[-1536,1124][-1396,1264]';

async function fakeRegion(display, gesture) {
  const sc = new Screen({ adb: fakeAdb({ 'dumpsys input': gesture, 'cmd display get-displays': display, 'wm size': WM }) });
  return sc.gestureRegion();
}
async function fakeMain(display) {
  const sc = new Screen({ adb: fakeAdb({ 'cmd display get-displays': display, 'wm size': WM }) });
  return sc.mainDisplay();
}

(async () => {
  console.log('== mainDisplay：读当前方向，而不是自然方向 ==');
  t('竖屏 → 1264x2800 rot0', async () => {});
  {
    const m = await fakeMain(DISPLAY(1264, 2800, 0));
    t('竖屏 → ' + JSON.stringify(m), () => {
      assert.strictEqual(m.width, 1264);
      assert.strictEqual(m.height, 2800);
      assert.strictEqual(m.rotation, 0);
    });
  }
  {
    const m = await fakeMain(DISPLAY(2800, 1264, 1));
    t('横屏 → ' + JSON.stringify(m), () => {
      assert.strictEqual(m.width, 2800);
      assert.strictEqual(m.height, 1264);
      assert.strictEqual(m.rotation, 1);
    });
  }

  console.log('\n== gestureRegion：健康状态 ==');
  {
    const g = await fakeRegion(DISPLAY(1264, 2800, 0), GESTURE(healthy));
    t('竖屏 + 正常手势区 → ok', () => {
      assert.strictEqual(g.found, true);
      assert.strictEqual(g.ok, true);
      assert.strictEqual(g.reason, null);
      assert.strictEqual(g.rects.length, 3);
    });
  }
  {
    // 关键回归：横屏时底边是 1264，老代码写死 2800 会误判成「被污染」→ crash SystemUI
    const land = '[0,1124][140,1187]|[2660,1124][2800,1187]|[0,1187][2800,1264]';
    const g = await fakeRegion(DISPLAY(2800, 1264, 1), GESTURE(land));
    t('横屏 + 正常手势区 → 不能再误判成污染（老 bug 1）', () => {
      assert.strictEqual(g.found, true);
      assert.strictEqual(g.ok, true, '横屏底边 1264 应判健康，实际 reason=' + g.reason);
      assert.strictEqual(g.mainWidth, 2800);
      assert.strictEqual(g.mainHeight, 1264);
    });
  }

  console.log('\n== gestureRegion：真坏掉的状态 ==');
  {
    const g = await fakeRegion(DISPLAY(1264, 2800, 0), GESTURE(broken));
    t('负坐标必须被解析出来并判越界（老 bug 2）', () => {
      assert.strictEqual(g.found, true, '不能报 found:false —— 那等于当成健康');
      assert.strictEqual(g.ok, false);
      assert.strictEqual(g.reason, 'offscreen-negative');
      assert.strictEqual(g.rects.length, 3);
      assert.strictEqual(g.rects[0].l, -1536);
      assert.strictEqual(g.rects[0].r, -1396);
    });
  }
  {
    // 底边超过主屏高度也算越界
    const g = await fakeRegion(DISPLAY(1264, 2800, 0), GESTURE('[0,3000][140,3100]|[1124,3000][1264,3100]'));
    t('底边超出主屏 → beyond-screen', () => {
      assert.strictEqual(g.ok, false);
      assert.strictEqual(g.reason, 'beyond-screen');
    });
  }

  console.log('\n== gestureRegion：读不到就不该动 SystemUI ==');
  {
    const g = await fakeRegion(DISPLAY(1264, 2800, 0), 'nothing here');
    t('没有 GestureNavBottom → found:false 且 ok:true', () => {
      assert.strictEqual(g.found, false);
      assert.strictEqual(g.ok, true);
      assert.strictEqual(g.reason, 'no-gesture-window');
    });
  }
  {
    // 灭屏时系统会把它设成 <empty>。2026-12-01 起把它判成「可疑」而不是「健康」，
    // 因为虚拟屏尺寸污染之后也是这个形态（用户 m32536「手机返回手势还是没有效果」）；
    const g = await fakeRegion(DISPLAY(1264, 2800, 0), '  6: name=GestureNavBottom, id=1, displayId=0, touchableRegion=<empty>, ownerPid=1\n');
    t('<empty> → found:true 且 ok:false（reason:empty-region），交给修复流程细判', () => {
      assert.strictEqual(g.found, true);
      assert.strictEqual(g.ok, false);
      assert.strictEqual(g.reason, 'empty-region');
    });
  }

  console.log('\n== repairGesture：健康时必须直接跳过（不许 crash 任何东西） ==');
  {
    const calls = [];
    const adb = {
      exec: async (args) => {
        const cmd = Array.isArray(args) ? args.join(' ') : String(args);
        calls.push(cmd);
        if (cmd.indexOf('dumpsys input') >= 0) return GESTURE(healthy);
        if (cmd.indexOf('cmd display get-displays') >= 0) return DISPLAY(1264, 2800, 0);
        if (cmd.indexOf('wm size; wm density') >= 0) return WM;
        if (cmd.indexOf('pidof') >= 0) return '4092';
        return '';
      },
    };
    const sc = new Screen({ adb });
    const r = await sc.repairGesture();
    t('健康 → method:none、零副作用', () => {
      assert.strictEqual(r.method, 'none');
      assert.strictEqual(r.restarted, false);
      const touched = calls.filter((c) => c.indexOf('wm size ') === 0 || c.indexOf('am crash') >= 0 || c.indexOf('pkill') >= 0);
      assert.deepStrictEqual(touched, [], '不该发这些命令：' + touched.join(' | '));
    });
  }

  console.log('\n== repairGesture：真坏了要用 wm size 抖正，不再 am crash ==');
  {
    let phase = 0;
    const calls = [];
    const adb = {
      exec: async (args) => {
        const cmd = Array.isArray(args) ? args.join(' ') : String(args);
        calls.push(cmd);
        if (cmd.indexOf('wm size reset') >= 0) { phase = 1; return ''; }
        if (cmd.indexOf('dumpsys input') >= 0) return GESTURE(phase === 0 ? broken : healthy);
        if (cmd.indexOf('cmd display get-displays') >= 0) return DISPLAY(1264, 2800, 0);
        if (cmd.indexOf('wm size; wm density') >= 0) return WM;
        if (cmd.indexOf('pidof') >= 0) return '4092';
        return '';
      },
    };
    const sc = new Screen({ adb });
    const r = await sc.repairGesture();
    t('越界 → wm size 抖正后 ok，且从未 am crash', () => {
      assert.strictEqual(r.method, 'wm-size');
      assert.strictEqual(r.ok, true);
      assert.strictEqual(r.restarted, true);
      const crashed = calls.filter((c) => c.indexOf('am crash') >= 0 || c.indexOf('pkill') >= 0);
      assert.deepStrictEqual(crashed, [], '不该再 crash SystemUI：' + crashed.join(' | '));
      assert.ok(calls.some((c) => c.indexOf('wm size reset') >= 0), '应该 reset 回来');
      assert.ok(!calls.some((c) => c.indexOf('cmd activity crash') >= 0),
        '越界矩形这种形态不需要重启 SystemUI');
    });
  }

  // 2026-12-01（用户 m32536）：<empty> 只能靠重启 SystemUI 修，而且灭屏时不许动它 ——
  // 灭屏/正在重启的 SystemUI 也会把区域设成 <empty>，那是正常态。
  console.log('\n== repairGesture：<empty> 要重启 SystemUI，但灭屏/冷却期内不许动 ==');
  {
    const EMPTY = '  6: name=GestureNavBottom, id=1, displayId=0, touchableRegion=<empty>, ownerPid=1\n';
    // ① 亮屏 + <empty> → 发 cmd activity crash，换 pid 后区域恢复
    {
      const calls = [];
      let pid = 4092;
      let restarted = false;
      const adb = {
        exec: async (args) => {
          const cmd = Array.isArray(args) ? args.join(' ') : String(args);
          calls.push(cmd);
          if (cmd.indexOf('cmd activity crash') >= 0) { pid = 7777; restarted = true; return ''; }
          if (cmd.indexOf('dumpsys input') >= 0) return GESTURE(restarted ? healthy : EMPTY);
          if (cmd.indexOf('cmd display get-displays') >= 0) return DISPLAY(1264, 2800, 0);
          if (cmd.indexOf('wm size; wm density') >= 0) return WM;
          if (cmd.indexOf('pidof') >= 0) return String(pid);
          if (cmd.indexOf('dumpsys display') >= 0) return '';   // powerMode 读不到 → 当作亮屏
          return '';
        },
      };
      const sc = new Screen({ adb });
      const r = await sc.repairGesture();
      t('<empty> + 亮屏 → 重启 SystemUI 后 ok', () => {
        assert.strictEqual(r.method, 'systemui+jiggle');
        assert.strictEqual(r.ok, true, '重启后手势区应恢复');
        assert.strictEqual(r.pidBefore, 4092);
        assert.strictEqual(r.pidAfter, 7777);
        assert.ok(calls.some((c) => c.indexOf('cmd activity crash --user 0 com.android.systemui') >= 0));
      });
    }
    // ② 灭屏 + <empty> → 一条命令都不发
    {
      const calls = [];
      const adb = {
        exec: async (args) => {
          const cmd = Array.isArray(args) ? args.join(' ') : String(args);
          calls.push(cmd);
          if (cmd.indexOf('dumpsys input') >= 0) return GESTURE(EMPTY);
          if (cmd.indexOf('cmd display get-displays') >= 0) return DISPLAY(1264, 2800, 0);
          if (cmd.indexOf('wm size; wm density') >= 0) return WM;
          if (cmd.indexOf('dumpsys SurfaceFlinger') >= 0) return 'powerMode=Off\n';
          if (cmd.indexOf('pidof') >= 0) return '4092';
          return '';
        },
      };
      const sc = new Screen({ adb });
      const r = await sc.repairGesture();
      t('灭屏时 <empty> → skipped-dark，不重启任何东西', () => {
        assert.strictEqual(r.method, 'skipped-dark');
        assert.ok(!calls.some((c) => c.indexOf('cmd activity crash') >= 0 || c.indexOf('wm size ') >= 0));
      });
    }
  }

  // 2026-11-28 用户 m25023 第 3 条：「息屏几十秒后为什么会亮屏」。
  // 老 settleAfterClose() 第一行无条件 restore()，而 restore() 只要 _userOff
  // 就 screenOn() —— _userOff 正是「用户自己按了熄屏」才置上的。于是
  // 「点熄屏 → 关窗口 → 屏幕自己亮了」。下面两条钉住这个行为。
  console.log('\n== settleAfterClose：关窗不许替用户撤销熄屏（用户 m25023 第 3 条）==');
  {
    const calls = [];
    const adb = {
      exists: () => true,
      serial: 's',
      async exec(args) {
        calls.push(args.join(' '));
        const s = args.join(' ');
        if (s.indexOf('dumpsys SurfaceFlinger') >= 0) return 'powerMode=Off';
        return '';
      },
    };
    const sc = new Screen({ adb });
    // 模拟「用户自己点了熄屏」
    sc._off = true;
    sc._userOff = true;
    await sc.settleAfterClose();
    const woke = calls.filter((c) => c.indexOf('power-reset') >= 0 || c.indexOf('KEYCODE_WAKEUP') >= 0);
    t('用户主动熄屏后关窗 → 绝不点亮屏幕', () => {
      assert.deepStrictEqual(woke, [], '关窗不该发点亮命令：' + woke.join(' | '));
    });
  }
  {
    const calls = [];
    const adb = {
      exists: () => true,
      serial: 's',
      async exec(args) {
        calls.push(args.join(' '));
        const s = args.join(' ');
        if (s.indexOf('dumpsys SurfaceFlinger') >= 0) return 'powerMode=Off';
        return '';
      },
    };
    const sc = new Screen({ adb });
    sc._off = true;
    sc._userOff = true;
    // 显式要求还屏时才点（退出程序的路径会这样调）
    await sc.settleAfterClose({ restore: true });
    t('显式 settleAfterClose({restore:true}) → 仍然会点亮', () => {
      assert.ok(calls.some((c) => c.indexOf('power-reset') >= 0), '要求还屏时应该点亮');
    });
  }

  // ---- 锁屏判据（用户 m27779：锁屏后电脑端必须黑屏、不能操作）----
  //
  // 判据选 inputRestricted 不选 showing，理由是真机实测：
  //   亮屏未锁        showing=false inputRestricted=false
  //   电源键后（灭屏）showing=true  inputRestricted=true
  //   按电源唤醒(锁屏)showing=true  inputRestricted=true
  //   上滑解锁后      showing=true  inputRestricted=true   ← showing 不翻回来
  // 所以用 showing 判会把「已解锁」当「还锁着」，电脑端永远黑屏。
  const KEYGUARD = (showing, restricted) =>
    'WINDOW MANAGER WINDOWS (dumpsys window windows)\n'
    + '  mCurrentFocus=null\n'
    + '  KeyguardServiceDelegate\n'
    + '    showing=' + showing + '\n'
    + '    inputRestricted=' + restricted + '\n'
    + '    occluded=false\n'
    + '    trusted=false\n'
    + '  mIsImeShowing=false\n';
  {
    const cases = [
      ['false', 'false', false, '亮屏未锁'],
      ['true', 'true', true, '电源键后（灭屏）'],
      ['true', 'true', true, '按电源唤醒（还在锁屏）'],
      // 关键：解锁后 showing 仍是 true，只有 inputRestricted 翻成 false
      ['true', 'false', false, '上滑解锁后'],
    ];
    for (const [sh, ir, want, label] of cases) {
      const sc = new Screen({ adb: fakeAdb({ 'dumpsys window': KEYGUARD(sh, ir) }) });
      // eslint-disable-next-line no-await-in-loop
      const got = await sc.locked();
      t('locked(): ' + label + ' → ' + want, () => {
        assert.strictEqual(got, want,
          'showing=' + sh + ' inputRestricted=' + ir + ' 时应判 ' + want);
      });
    }
    // 字段撞名保护：别的段里也有 inputRestricted，必须只认 KeyguardServiceDelegate 那段
    const confused = '  SomethingElse\n    showing=true\n    inputRestricted=true\n';
    const sc = new Screen({ adb: fakeAdb({ 'dumpsys window': confused }) });
    const got = await sc.locked();
    t('locked(): 没有 KeyguardServiceDelegate 段时按「没锁」放行', () => {
      assert.strictEqual(got, false, '读不到判据时宁可放行，别把用户在用的窗口全黑掉');
    });
    // adb 抖了也不能把窗口黑掉
    const sc2 = new Screen({ adb: { exec: async () => { throw new Error('device offline'); } } });
    const got2 = await sc2.locked();
    t('locked(): adb 报错时按「没锁」放行', () => {
      assert.strictEqual(got2, false);
    });
  }

  console.log('\npass=' + pass + ' fail=' + fail);
  process.exitCode = fail ? 1 : 0;
})().catch((e) => { console.log('FATAL', e.message); process.exitCode = 1; });
