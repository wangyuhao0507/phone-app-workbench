// display-size.js 的单测（planVdResize / clampVdSize）。
//
// 这里最要紧的是把 2026-11-27 真机踩到的那个坑固化成断言：
// 窗口拖小时不能把虚拟屏压到 dp 不够（实测 480x1064@560dpi 只剩 137dp，
// App 布局直接烂掉）。
const assert = require('assert');
const { planVdResize, clampVdSize, MIN_FACTOR, MAX_FACTOR, MIN_SW_DP } =
  require('../src/main/display-size.js');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try { fn(); pass++; console.log('  ok   ' + name); }
  catch (e) { fail++; console.log('  FAIL ' + name + ' -> ' + e.message); }
}

// 真机基准：虚拟屏 1264x2800 / 560dpi，窗口画布 519x1149
const BASE = {
  baseW: 1264, baseH: 2800, baseWinW: 519, baseWinH: 1149,
  dpi: 560, phys: { width: 1264, height: 2800 },
};

console.log('== display-size ==');

t('窗口原样时不动（factor≈1，尺寸就是基准）', () => {
  const r = planVdResize({ ...BASE, winW: 519, winH: 1149 });
  assert.strictEqual(r.factor, 1);
  assert.deepStrictEqual([r.width, r.height], [1264, 2800]);
  assert.strictEqual(r.clamped, false);
});

t('窗口缩到 55%：被 dp 下限顶住，不会真缩到 55%', () => {
  const r = planVdResize({ ...BASE, winW: 519 * 0.55, winH: 1149 * 0.55 });
  // 320dp 下限（用户 m32144：240dp 时知乎排版崩了）会把 factor 从 0.7 抬到 ~0.886，
  // 所以现在的结果不是 MIN_FACTOR，而是「最低到 320dp」。
  assert.ok(r.factor > MIN_FACTOR - 1e-9, 'factor=' + r.factor);
  assert.ok(r.factor < 1, 'factor=' + r.factor);
  assert.strictEqual(r.clamped, true);
  assert.ok(r.swDp >= MIN_SW_DP, 'swDp=' + r.swDp);
  // 反例固化：253dp（0.7 倍）就是用户看到「排版错完了」的那一档
  assert.ok(r.swDp > 253, '不该掉到 253dp：swDp=' + r.swDp);
});

t('窗口拖到极小也绝不低于 dp 下限（这是真机 bug 的回归断言）', () => {
  const r = planVdResize({ ...BASE, winW: 120, winH: 260 });
  assert.ok(r.swDp >= MIN_SW_DP, '压烂了：swDp=' + r.swDp + ' (' + r.width + 'x' + r.height + ')');
  // 反例固化：480 宽的虚拟屏在 560dpi 下只有 137dp —— 正是要避免的
  assert.ok(r.width > 480, '不该缩到 480 宽：' + r.width);
});

t('窗口放大：虚拟屏跟着放大，但不超过 1.6 倍', () => {
  const r = planVdResize({ ...BASE, winW: 519 * 3, winH: 1149 * 3 });
  assert.strictEqual(r.factor, MAX_FACTOR);
  assert.strictEqual(r.width, Math.round(1264 * MAX_FACTOR));
});

t('放大后 dp 变宽（这是「像平板布局」的来源）', () => {
  const r = planVdResize({ ...BASE, winW: 519 * 1.5, winH: 1149 * 1.5 });
  assert.ok(r.swDp > 361, '放大后 swDp 应大于开机时的 361，实际 ' + r.swDp);
});

t('长边不超过物理屏长边的 1.6 倍', () => {
  const r = planVdResize({ ...BASE, winW: 519 * 9, winH: 1149 * 9 });
  assert.ok(Math.max(r.width, r.height) <= 2800 * 1.6 + 1, JSON.stringify(r));
});

t('缺少任一必要参数返回 null', () => {
  assert.strictEqual(planVdResize({ ...BASE, winW: 0 }), null);
  assert.strictEqual(planVdResize({ ...BASE, baseWinH: undefined }), null);
  assert.strictEqual(planVdResize(null), null);
});

t('没有 dpi 时也给出尺寸（只是不算 swDp）', () => {
  const r = planVdResize({ ...BASE, dpi: 0, winW: 519, winH: 1149 });
  assert.strictEqual(r.swDp, 0);
  assert.deepStrictEqual([r.width, r.height], [1264, 2800]);
});

t('clampVdSize：小尺寸被 dp 下限抬起来', () => {
  const r = clampVdSize(480, 1064, BASE.phys, 560);
  assert.strictEqual(r.scaled, true);
  assert.ok(r.swDp >= MIN_SW_DP, 'swDp=' + r.swDp);
});

t('clampVdSize：合法尺寸原样通过', () => {
  const r = clampVdSize(1264, 2800, BASE.phys, 560);
  assert.deepStrictEqual([r.width, r.height, r.scaled], [1264, 2800, false]);
});

t('两个函数对同一输入的宽高比都保持（±1%）', () => {
  for (const [w, h] of [[300, 660], [2000, 4400]]) {
    const r = planVdResize({ ...BASE, winW: w, winH: h });
    const ratio = r.width / r.height;
    assert.ok(Math.abs(ratio - 1264 / 2800) < 0.01, w + 'x' + h + ' -> ' + r.width + 'x' + r.height);
  }
});

console.log('  pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
