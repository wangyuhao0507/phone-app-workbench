'use strict';
// 「回桌面」按钮要拉起哪个 Activity。
//
// 为什么不能写死组件名：上一版在 session.js 里硬编码了
// `com.hihonor.android.launcher/com.android.launcher3.SecondaryDisplayLauncher`，
// 那是荣耀自家 launcher 的副屏 Activity。换小米/OPPO/vivo/三星这台机器上根本
// 不存在这个名字，「回桌面」按钮就直接废掉（而且报错还是 `am` 那一坨原文）。
//
// AOSP 自己的做法（RootWindowContainer.resolveSecondaryHomeActivity）是在
// **当前默认 home 包**里找带 SECONDARY_HOME category 的 activity。我们照抄成
// 一条回退链，每一档都是「能用就用，用不了往下退」：
//
//   1. 本次进程里已经找到过的组件（同一台手机不必反复查）
//   2. `cmd package query-activities -c android.intent.category.SECONDARY_HOME`
//      的第一条 —— 系统已经替我们挑好了，这是最准的一档
//   3. 上面查不到 / 查出来的跑不起来时，退到「默认 home 那次 start 的 intent」
//      形式（`am start -a MAIN -c HOME --display N`），让系统自己解析
//   4. 全失败才让界面把按钮藏掉，而不是给一个点了没反应的按钮
//
// 这一层单独抽出来是为了能离线单测：adb 输出格式在真机/模拟器/不同 ROM 上
// 会有细微差别，解析逻辑写错的话表现是「按钮点了没反应」，很难在真机上定位。

/** 把 `com.foo/.Bar` 或 `com.foo/com.foo.Bar` 拆成 { pkg, cls }。 */
function splitComponent(s) {
  const t = String(s || '').trim();
  if (!t) return null;
  const i = t.indexOf('/');
  if (i <= 0) return null;
  const pkg = t.slice(0, i).trim();
  let cls = t.slice(i + 1).trim();
  if (!pkg || !cls) return null;
  // `am`/`pm` 都接受 `.Bar` 这种简写，但我们要拼命令行，统一展开成完整类名
  if (cls.startsWith('.')) cls = pkg + cls;
  return { pkg, cls };
}

/**
 * 解析 `cmd package query-activities ... --brief` 的输出。
 *
 * 真机长这样（每个候选两行，`Activity #N:` 是分隔）：
 *   1 activities found:
 *     Activity #0:
 *       priority=0 ... isDefault=true
 *       com.android.launcher3/.secondarydisplay.SecondaryDisplayLauncher
 *
 * 也兼容不带 `--brief` 的详细输出（`name=` / `packageName=` 成对出现）。
 */
function parseQueryActivities(out) {
  const text = String(out || '');
  const list = [];
  // 详细输出：name= 与 packageName= 成对
  if (/ActivityInfo:/.test(text)) {
    const re = /name=([^\s]+)[\s\S]{0,400}?packageName=([^\s]+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const cls = m[1].trim();
      const pkg = m[2].trim();
      if (pkg && cls) list.push({ pkg, cls: cls.startsWith('.') ? pkg + cls : cls });
    }
    if (list.length) return list;
  }
  // --brief：形如 `com.foo/.Bar` 的整行
  const lines = text.split(/\r?\n/);
  for (const line of lines) {
    const t = line.trim();
    if (!t || /=$/.test(t) || /^Activity #\d+:/.test(t)) continue;
    if (!t.includes('/')) continue;
    if (/\s/.test(t)) continue;
    const c = splitComponent(t);
    // 排除 `priority=0 ...` 这类带等号的行已被上面的 continue 挡掉
    if (c) list.push(c);
  }
  return list;
}

/**
 * 从一堆候选里挑第一个能用 `am start -n <pkg>/<cls>` 拉起的。
 *
 * `preferredPkg` 是当前默认 home 的包名。AOSP 的语义是「在默认 home 包里找
 * SECONDARY_HOME」，所以同一个包里的候选优先 —— 否则可能拉起一个第三方
 * 副屏桌面（用户装的那种「副屏启动器」），跟手机桌面不是一套风格。
 */
function rankCandidates(list, preferredPkg) {
  const seen = new Set();
  const out = [];
  const push = (c) => {
    if (!c || !c.pkg || !c.cls) return;
    const key = c.pkg + '/' + c.cls;
    if (seen.has(key)) return;
    seen.add(key);
    out.push(c);
  };
  const arr = Array.isArray(list) ? list : [];
  if (preferredPkg) for (const c of arr) if (c && c.pkg === preferredPkg) push(c);
  for (const c of arr) push(c);
  return out;
}

/**
 * 解析 `cmd package resolve-activity -a MAIN -c HOME --brief`。
 * 输出是几行 `key=value` 加上最后一行 `com.android.launcher3/.uioverrides.QuickstepLauncher`，
 * 也可能只有那最后一行。
 */
function parseResolveActivity(out) {
  const lines = String(out || '').split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const t = lines[i].trim();
    if (!t || t.includes('=') || t.includes(' ')) continue;
    const c = splitComponent(t);
    if (c) return c;
  }
  return null;
}

/**
 * 把「回桌面」要试的东西排成一条链。
 *
 * 返回数组，元素形如：
 *   { kind: 'component', pkg, cls }      → am start --display N -n pkg/cls
 *   { kind: 'intent' }                   → am start --display N -a MAIN -c HOME
 *
 * 顺序就是尝试顺序。最后一个一定是 intent —— 它不需要知道任何组件名，
 * 由系统自己解析，是最后的兜底。
 */
function homePlan(opts = {}) {
  const cached = opts.cached || null;
  const secondary = Array.isArray(opts.secondary) ? opts.secondary : [];
  const defaultHome = opts.defaultHome || null;
  const plan = [];
  const pushComp = (c) => {
    if (!c || !c.pkg || !c.cls) return;
    if (plan.some((p) => p.kind === 'component' && p.pkg === c.pkg && p.cls === c.cls)) return;
    plan.push({ kind: 'component', pkg: c.pkg, cls: c.cls });
  };
  pushComp(cached);
  const ranked = rankCandidates(secondary, defaultHome && defaultHome.pkg);
  for (const c of ranked) pushComp(c);
  // 默认 home 自己：有些 ROM 的副屏 Activity 没打 SECONDARY_HOME category，
  // 但默认 home 在虚拟屏上照样能起（就是行为上不是「副屏专用」那一套）
  pushComp(defaultHome);
  plan.push({ kind: 'intent' });
  return plan;
}

/** 把一档计划变成 `am start` 的参数字符串（不含前置的 `am start --display N`）。 */
function startArgsFor(step, displayId) {
  if (!step) return null;
  const d = Number.isInteger(displayId) ? ' --display ' + displayId : '';
  if (step.kind === 'component') {
    return 'am start' + d + ' -n ' + step.pkg + '/' + step.cls;
  }
  if (step.kind === 'intent') {
    return 'am start' + d + ' -a android.intent.action.MAIN -c android.intent.category.HOME';
  }
  return null;
}

/**
 * `am start` 的输出算不算失败。
 * 成功是 `Starting: Intent { ... }` 或 `Warning: Activity not started, ...`
 * （后者说明本来就在前台，也算成功）；失败是 `Error:` / `does not exist` /
 * `Unable to find` / `Permission Denial` 这些。
 */
function startFailed(out) {
  const s = String(out || '');
  if (/Warning: Activity not started/i.test(s)) return false;
  return /Error|does not exist|Unable to find|Permission Denial|Exception/i.test(s);
}

module.exports = {
  splitComponent,
  parseQueryActivities,
  parseResolveActivity,
  rankCandidates,
  homePlan,
  startArgsFor,
  startFailed,
};
