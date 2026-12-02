// 桌面布局密度：把 dpi 调低，让 App 拿到更大的 dp，从而切到平板/多栏布局。
//
// 为什么这件事只能这么做：我们的虚拟屏里跑的就是手机上那个 APK（与三星 DeX 同源），
// Office / WPS 在 DeX 里也是「安卓版被拉大」，不是 Windows 版。App 会不会换成平板
// 布局，只看它拿到的 smallestWidth：sw_dp = min(宽像素, 高像素) / (dpi / 160)。
// Android 门槛是 sw >= 600dp（res/layout-sw600dp），各家平板 UI 也用这个断点。
// 2026-11-26 实测同一 App、同一 2340x1080 像素：dpi 440 -> sw393dp 手机布局；
// dpi 240 -> sw720dp 信息密度上升；dpi 160 -> sw1080dp 三栏并排。
// 所以只要把 dpi 压到刚好过门槛，不用改分辨率。

const MIN_SW_DP = 600;   // Android 平板布局门槛，也是各家平板 UI 的断点
const MIN_DPI = 80;      // 再低字就糊了，没有实用价值
const MAX_DPI = 640;     // 比手机本身还密没有意义

// 让 smallestWidth 刚好 >= 600dp 的 dpi。
// minPx * 160 / dpi >= 600  =>  dpi <= minPx * 160 / 600
// 向下取到 10 的整数倍：留余量（系统对不整除的 dp 向下取整），界面上也不出现怪数字。
function dpiForTablet(width, height) {
  const w = Math.abs(Math.floor(Number(width) || 0));
  const h = Math.abs(Math.floor(Number(height) || 0));
  const minPx = Math.min(w, h);
  if (!minPx) return 0;
  let dpi = Math.floor((minPx * 160) / MIN_SW_DP / 10) * 10;
  if (dpi < MIN_DPI) dpi = MIN_DPI;
  if (dpi > MAX_DPI) dpi = MAX_DPI;
  return dpi;
}

// 给定 dpi 与像素尺寸，算 App 会拿到的 sw（界面提示用）
function swDpFor(width, height, dpi) {
  const minPx = Math.min(Math.abs(Number(width) || 0), Math.abs(Number(height) || 0));
  const d = Number(dpi) || 0;
  if (!minPx || !d) return 0;
  return Math.round((minPx * 160) / d);
}

module.exports = { MIN_SW_DP, MIN_DPI, MAX_DPI, dpiForTablet, swDpFor };
