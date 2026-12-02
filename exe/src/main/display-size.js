// 虚拟屏尺寸规划（纯函数，可离线单测）。
//
// 先看清一件事：scrcpy 的 RESIZE_DISPLAY 消息里**只有宽高，没有 dpi**
// （control.js 的 resizeDisplay：type + u16 w + u16 h，5 字节），服务端
// NewDisplayCapture.triggerResize() 用的是 `displayInfo.getDpi()`，也就是这块
// 虚拟屏建出来时的 dpi。所以「改像素」= 同时改 App 拿到的 dp
// （dp = 像素 / (dpi/160)）。
//
// 实测教训（2026-11-27，真机 1264x2800 dpi560，App=知乎）：
//   虚拟屏 1264x2800 → App 拿到 sw=361dp（正常手机布局）
//   虚拟屏  480x1064 → App 拿到 sw=137dp（**布局被压烂**，比任何真机都窄）
// 也就是说「窗口像素 = 虚拟屏像素」这种 1:1 映射看着最清晰，但会把 App 压成
// 一条细缝。640dp 是平板门槛、320dp 是手机下限，137dp 谁都不认。
//
// 所以这里不做 1:1 映射，改成：**虚拟屏按窗口比例跟着变，但限定在基准的
// 0.7~1.6 倍之间**，并且再用 dp 下限兜一道（绝不低于 240dp）。
//   - 窗口缩小 → 虚拟屏最多缩到基准 70%，画质略降但 App 布局还认得出来；
//   - 窗口放大 → 虚拟屏最多放大到基准 160%，像素更多、字更清楚，同时
//     App 会拿到更宽的 dp（361 → 578dp 左右），自然变成平板式宽布局。
// 这条路和 CarPlus 一致：它的 calcDisplaySize / resizeByRatio 也是「按比例
// 算目标尺寸再发给手机」，不是让窗口像素直接等于屏幕像素。

const MIN_FACTOR = 0.7;
const MAX_FACTOR = 1.6;
// dp 硬下限。240dp 是「按计算器」的下限，不是真实手机的下限 —— 用户 m32144
// 报的「排版错完了」就是窗口一缩、虚拟屏被压到 253dp 时知乎那种排版崩掉：
// 搜索框溢出屏幕、文字和图片叠在一起。AOSP 里 SCREENLAYOUT_SIZE_SMALL 是
// 320dp，主流机型设计基准 360dp，所以这里抬到 320dp。
const MIN_SW_DP = 320;

/**
 * 规划一次虚拟屏 resize。
 *
 * @param {object} p
 * @param {number} p.baseW 基准虚拟屏宽（会话刚建出来时的宽）
 * @param {number} p.baseH 基准虚拟屏高
 * @param {number} p.baseWinW 基准窗口的画布宽（CSS 像素，开窗时量的）
 * @param {number} p.baseWinH 基准窗口的画布高
 * @param {number} p.winW 当前窗口的画布宽
 * @param {number} p.winH 当前窗口的画布高
 * @param {number} [p.dpi] 虚拟屏 dpi（用来算 dp 下限）
 * @param {{width:number,height:number}} [p.phys] 物理屏尺寸（长边上限参考）
 * @returns {{width:number,height:number,factor:number,clamped:boolean,swDp:number}|null}
 */
function planVdResize(p) {
  const num = (v) => (Number.isFinite(Number(v)) && Number(v) > 0 ? Number(v) : null);
  const baseW = num(p && p.baseW);
  const baseH = num(p && p.baseH);
  const bww = num(p && p.baseWinW);
  const bwh = num(p && p.baseWinH);
  const winW = num(p && p.winW);
  const winH = num(p && p.winH);
  if (!baseW || !baseH || !bww || !bwh || !winW || !winH) return null;

  // 用「窗口变了多少倍」当基准。宽高各算一次取平均，避免某一维被标题栏
  // 之类的固定高度带偏（窗口高 1223 里标题栏+导航栏占掉 74，比例会失真）。
  const fx = winW / bww;
  const fy = winH / bwh;
  let factor = (fx + fy) / 2;
  if (!Number.isFinite(factor) || factor <= 0) return null;

  const raw = factor;
  factor = Math.min(MAX_FACTOR, Math.max(MIN_FACTOR, factor));

  // dp 下限兜一道：dp = 短边像素 / (dpi/160)，短边不够就把 factor 抬上去。
  const dpi = num(p && p.dpi) || 0;
  if (dpi > 0) {
    const shortPx = Math.min(baseW, baseH) * factor;
    const swDp = shortPx / (dpi / 160);
    if (swDp < MIN_SW_DP) {
      const need = (MIN_SW_DP * (dpi / 160)) / Math.min(baseW, baseH);
      factor = Math.min(MAX_FACTOR, Math.max(factor, need));
    }
  }

  // 长边不超过物理屏长边的 1.6 倍（再多就是白烧编码器，手机也画不出细节）
  const physLong = Math.max(num(p && p.phys && p.phys.width) || 0,
    num(p && p.phys && p.phys.height) || 0) || 4096;
  const baseLong = Math.max(baseW, baseH);
  if (baseLong * factor > physLong * 1.6) factor = (physLong * 1.6) / baseLong;

  factor = Math.max(0.4, factor);
  const width = Math.max(160, Math.round(baseW * factor));
  const height = Math.max(160, Math.round(baseH * factor));
  const shortPx = Math.min(width, height);
  return {
    width,
    height,
    factor: Math.round(factor * 1000) / 1000,
    clamped: Math.abs(factor - raw) > 0.001,
    swDp: dpi > 0 ? Math.round(shortPx / (dpi / 160)) : 0,
  };
}

/**
 * 把一个「想要的目标尺寸」夹进合理区间（不依赖基准，只做绝对边界）。
 * 保留给不经过窗口比例的场景（例如以后做尺寸滑块）。
 */
function clampVdSize(wantW, wantH, phys, dpi) {
  const w = Math.round(Number(wantW));
  const h = Math.round(Number(wantH));
  if (!Number.isFinite(w) || !Number.isFinite(h) || w < 1 || h < 1) return null;
  const d = Number(dpi) > 0 ? Number(dpi) : 0;
  let f = 1;
  // dp 下限：短边至少 MIN_SW_DP
  if (d > 0) {
    const shortPx = Math.min(w, h);
    const swDp = shortPx / (d / 160);
    if (swDp < MIN_SW_DP) f = (MIN_SW_DP * (d / 160)) / shortPx;
  }
  const physLong = Math.max(
    Number(phys && phys.width) || 0,
    Number(phys && phys.height) || 0) || 4096;
  const long = Math.max(w, h) * f;
  if (long > physLong * 1.6) f = (physLong * 1.6) / Math.max(w, h);
  const outW = Math.max(160, Math.round(w * f));
  const outH = Math.max(160, Math.round(h * f));
  return {
    width: outW, height: outH, scaled: outW !== w || outH !== h,
    swDp: d > 0 ? Math.round(Math.min(outW, outH) / (d / 160)) : 0,
  };
}

module.exports = { planVdResize, clampVdSize, MIN_FACTOR, MAX_FACTOR, MIN_SW_DP };
