// 桌面布局密度：把 dpi 调低，让 App 拿到更大的 dp，从而切到平板/多栏布局。
// 断点与换算依据见 layout-density.js 头注释。
const assert = require('assert');
const { dpiForTablet, swDpFor, MIN_SW_DP } = require('../src/main/layout-density.js');

const cases = [];
function t(name, fn) { cases.push([name, fn]); }

t('dpiForTablet: 2340x1080 -> 280（minPx=1080，1080*160/600=288 下取整到 280）', () => {
  // sw = 1080*160/280 = 617dp >= 600
  const d = dpiForTablet(2340, 1080);
  assert.strictEqual(d, 280);
  assert.ok(swDpFor(2340, 1080, d) >= MIN_SW_DP, 'sw=' + swDpFor(2340, 1080, d));
});

t('dpiForTablet: 1264x2800（真机竖屏）-> 330（1264*160/600=337 下取整到 330）', () => {
  const d = dpiForTablet(1264, 2800);
  assert.strictEqual(d, 330);
  assert.ok(swDpFor(1264, 2800, d) >= MIN_SW_DP, 'sw=' + swDpFor(1264, 2800, d));
});

t('dpiForTablet: 1080x2340 -> 280', () => {
  const d = dpiForTablet(1080, 2340);
  assert.strictEqual(d, 280);
  assert.ok(swDpFor(1080, 2340, d) >= MIN_SW_DP, 'sw=' + swDpFor(1080, 2340, d));
});

t('dpiForTablet: 尺寸不合法时返回 0', () => {
  assert.strictEqual(dpiForTablet(0, 0), 0);
  assert.strictEqual(dpiForTablet(undefined, 100), 0);
  assert.strictEqual(dpiForTablet('abc', 'def'), 0);
});

t('dpiForTablet: 夹在 80~640 之间', () => {
  assert.ok(dpiForTablet(320, 320) >= 80, '小尺寸不能算出低于 80 的 dpi');
  assert.ok(dpiForTablet(20000, 20000) <= 640, '大尺寸不能算出高于 640 的 dpi');
});

t('dpiForTablet: 宽高顺序不影响结果', () => {
  assert.strictEqual(dpiForTablet(1080, 2340), dpiForTablet(2340, 1080));
});

t('swDpFor: 440dpi 的 1264x2800 = 460dp（手机布局，低于 600）', () => {
  assert.strictEqual(swDpFor(1264, 2800, 440), 460);
  assert.ok(swDpFor(1264, 2800, 440) < MIN_SW_DP);
});

t('swDpFor: dpi 为 0 时返回 0', () => {
  assert.strictEqual(swDpFor(1000, 1000, 0), 0);
});

t('dpiForTablet: 算出来的 dpi 三档都能过平板门槛', () => {
  for (const [w, h] of [[2340, 1080], [1264, 2800], [2560, 1600], [1280, 800]]) {
    const d = dpiForTablet(w, h);
    const sw = swDpFor(w, h, d);
    assert.ok(sw >= MIN_SW_DP, w + 'x' + h + ' dpi=' + d + ' sw=' + sw + ' 未达标');
  }
});

let fail = 0;
for (const [name, fn] of cases) {
  try { fn(); } catch (e) { fail++; console.error('FAIL ' + name + '\n  ' + e.message); }
}
console.log('pass=' + (cases.length - fail) + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
