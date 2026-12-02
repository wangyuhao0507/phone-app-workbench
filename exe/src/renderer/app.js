'use strict';
// 渲染进程主逻辑（规格 §6.2 桌面 / §6.1 连接 / §6.6 文件抽屉 / §6.7 设置）
//
// 三层结构：
//   1. 桌面：状态胶囊 + 右上按钮组 + 左侧应用栏 + 舞台
//   2. 悬浮窗：每个 App 一个 DOM 窗口 + 一个 WebCodecs 解码器（各自独立 canvas）
//   3. 面板：文件抽屉 / 设置页 / 连接对话框
//
// 与主进程的全部往来只走 window.wb（preload 白名单）。

// 注意：必须用 var。preload 用 contextBridge 注入的 window.wb 是
// non-configurable 全局属性，顶层 `const wb` 会撞上它并抛
// `SyntaxError: Identifier 'wb' has already been declared`，整个脚本不执行。
const WB = window.wb;
const $ = (id) => document.getElementById(id);

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function el(tag, cls, text) {
  const n = document.createElement(tag);
  if (cls) n.className = cls;
  if (text !== undefined && text !== null) n.textContent = text;
  return n;
}

function toast(msg, kind) {
  const host = $('toast-host');
  const t = el('div', 'toast' + (kind ? ' ' + kind : ''), msg);
  host.appendChild(t);
  setTimeout(() => {
    t.style.transition = 'opacity 240ms';
    t.style.opacity = '0';
    setTimeout(() => t.remove(), 260);
  }, kind === 'err' ? 4200 : 2400);
}

// 单例 toast：同一个 key 只复用一个节点，适合「进度」这种每秒刷新的消息。
// 原来扫描进度每来一条就 toast 一个新的，167 个 App 扫完堆成几百条，
// 底部 toast 列把整个屏幕都盖住了（用户 m11251 第 4 条）。
function toastSticky(key, msg, kind) {
  const host = $('toast-host');
  if (!state.stickyToasts) state.stickyToasts = new Map();
  let t = state.stickyToasts.get(key);
  if (!t) {
    t = el('div', 'toast' + (kind ? ' ' + kind : ''), msg);
    host.appendChild(t);
    state.stickyToasts.set(key, t);
  } else {
    t.textContent = msg;
  }
  return t;
}

function clearToast(key) {
  if (!state.stickyToasts) return;
  const t = state.stickyToasts.get(key);
  if (!t) return;
  state.stickyToasts.delete(key);
  t.style.transition = 'opacity 200ms';
  t.style.opacity = '0';
  setTimeout(() => t.remove(), 220);
}

// --- 自建输入框 ---------------------------------------------------------
// Electron 的渲染进程没有实现 window.prompt：调用会直接抛
// "prompt() is not supported."，函数在那一行就中断了。原来「新建文件夹」
// 用的是 prompt，所以点了完全没反应（用户 m11251 第 2 条）。
// 凡是需要用户敲字的地方都走这里，返回 Promise<string|null>。
function askText(opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    const mask = el('div', 'ask-mask');
    const box = el('div', 'ask-box');
    box.appendChild(el('div', 'ask-title', o.title || '请输入'));
    if (o.label) box.appendChild(el('div', 'ask-label', o.label));
    const input = document.createElement('input');
    input.className = 'ask-input';
    input.type = 'text';
    input.spellcheck = false;
    if (o.placeholder) input.placeholder = o.placeholder;
    if (o.value) input.value = o.value;
    box.appendChild(input);
    const err = el('div', 'ask-err');
    box.appendChild(err);
    const acts = el('div', 'ask-acts');
    const cancel = el('button', 'btn btn-ghost btn-sm', o.cancelText || '取消');
    const ok = el('button', 'btn btn-sm', o.okText || '确定');
    acts.appendChild(cancel);
    acts.appendChild(ok);
    box.appendChild(acts);
    mask.appendChild(box);
    document.body.appendChild(mask);

    let done = false;
    const close = (val) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(val);
    };
    const submit = () => {
      const v = input.value;
      const msg = o.validate ? o.validate(v) : '';
      if (msg) { err.textContent = msg; input.focus(); return; }
      close(v);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(null); }
      else if (e.key === 'Enter') { e.stopPropagation(); submit(); }
    };
    document.addEventListener('keydown', onKey, true);
    cancel.addEventListener('click', () => close(null));
    ok.addEventListener('click', submit);
    mask.addEventListener('click', (e) => { if (e.target === mask) close(null); });
    setTimeout(() => { input.focus(); input.select(); }, 0);
  });
}

// 只要一个「同意/取消」的确认框（没有输入框）。
//
// 为什么要它：装完手机端 App 想顺手问一句「要不要转无线」，而 `confirm()`
// 在 Electron 里同样不可用（和 prompt 一样直接抛），所以复用 `.ask-box`
// 那套样式自己画一个。返回 Promise<boolean>。
function askConfirm(opts) {
  const o = opts || {};
  return new Promise((resolve) => {
    const mask = el('div', 'ask-mask');
    const box = el('div', 'ask-box');
    box.appendChild(el('div', 'ask-title', o.title || '确认'));
    if (o.desc) {
      const d = el('div', 'ask-label', o.desc);
      d.style.whiteSpace = 'pre-wrap';
      box.appendChild(d);
    }
    const acts = el('div', 'ask-acts');
    const cancel = el('button', 'btn btn-ghost btn-sm', o.cancelText || '取消');
    const ok = el('button', 'btn btn-sm', o.okText || '确定');
    acts.appendChild(cancel);
    acts.appendChild(ok);
    box.appendChild(acts);
    mask.appendChild(box);
    document.body.appendChild(mask);

    let done = false;
    const close = (val) => {
      if (done) return;
      done = true;
      document.removeEventListener('keydown', onKey, true);
      mask.remove();
      resolve(val);
    };
    const onKey = (e) => {
      if (e.key === 'Escape') { e.stopPropagation(); close(false); }
      else if (e.key === 'Enter') { e.stopPropagation(); close(true); }
    };
    document.addEventListener('keydown', onKey, true);
    cancel.addEventListener('click', () => close(false));
    ok.addEventListener('click', () => close(true));
    mask.addEventListener('click', (e) => { if (e.target === mask) close(false); });
    setTimeout(() => ok.focus(), 0);
  });
}

async function call(channel, arg) {
  const r = await WB.invoke(channel, arg);
  if (!r || r.ok !== true) {
    const err = new Error((r && r.error) || '调用失败');
    err.code = r && r.code;
    err.status = r && r.status;
    throw err;
  }
  return r.data;
}

// 调不通只提示不抛（界面动作不该因为一个 IPC 失败整块崩）
async function tryCall(channel, arg, label) {
  try {
    return await call(channel, arg);
  } catch (e) {
    toast((label ? label + '：' : '') + e.message, 'err');
    return null;
  }
}

function fmtSize(n) {
  if (n === null || n === undefined) return '';
  if (n < 1024) return n + ' B';
  if (n < 1024 * 1024) return (n / 1024).toFixed(1) + ' KB';
  if (n < 1024 * 1024 * 1024) return (n / 1048576).toFixed(1) + ' MB';
  return (n / 1073741824).toFixed(2) + ' GB';
}

function fmtTime(ms) {
  if (!ms) return '';
  const d = new Date(ms);
  if (Number.isNaN(d.getTime())) return '';
  const p = (x) => String(x).padStart(2, '0');
  return `${d.getMonth() + 1}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`;
}

function base64ToBlob(b64, type) {
  const bin = atob(b64);
  const arr = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) arr[i] = bin.charCodeAt(i);
  return new Blob([arr], { type: type || 'application/octet-stream' });
}

function bufToBase64(buf) {
  const bytes = new Uint8Array(buf);
  let s = '';
  const CHUNK = 0x8000;
  for (let i = 0; i < bytes.length; i += CHUNK) {
    s += String.fromCharCode.apply(null, bytes.subarray(i, i + CHUNK));
  }
  return btoa(s);
}

// ---------------------------------------------------------------------------
// 状态
// ---------------------------------------------------------------------------

const state = {
  config: {},
  conn: { connected: false, phone: null, filePort: 0, devices: [] },
  bridge: { state: 'idle', health: null },   // 文件桥探活状态（与投屏窗口无关）
  apps: [],
  appFilter: '',
  sessions: new Map(),        // id -> win 对象
  pendingMeta: new Map(),     // id -> {width,height,codec}
  pendingFrames: new Map(),   // id -> [pkt]
  pendingState: new Map(),    // id -> 'streaming' | {state,error}（窗口还没建好时先存着）
  pendingResize: new Map(),   // id -> {width,height}（同上）
  pendingAudioConfig: new Map(),  // id -> 音频 CONFIG（窗口还没建好时先存着）
  // 音频（规格 §R2「可选的单路音频」）。state.audio.who 是当前出声的那个会话 id，
  // 只允许一路：多路同时播是噪音，而且手机侧的 REMOTE_SUBMIX 也抢不过来。
  audio: { ctx: null, who: null, master: null },
  // 刚推到手机的那段文字（用来吞掉 clipboard_autosync 的回声，见 wb:clipboard）
  lastPush: null,
  selectedDev: null,
  focusedId: null,            // 当前焦点窗口的会话 id（Alt+Tab 轮换、Win+D 用）
  oriWarned: false,           // 「这个 App 不支持横屏」这一轮是否已经提示过
  screenOff: false,
  allHidden: false,           // 一键隐藏全部窗口的状态
  fileAutoExpanded: false,    // 右列是为了看文件面板才展开的（关面板时收回去）
  filePath: '.',
  fileItems: [],
  fileSel: new Set(),
  // 本地工作目录（文件抽屉下半栏）。path 是相对 localDir 的子路径，
  // 跟手机侧那套 filePath 各走各的 —— 上半栏翻目录不能把下半栏也带跑。
  localPath: '.',
  localItems: [],
  localInfo: { dir: '', exists: false, entries: 0 },
  // 手机锁屏了吗（用户 m27779 的安全要求）。锁着时所有窗口盖黑幕、拒收输入 ——
  // 实测锁屏后虚拟屏照常出帧照常吃输入，等于绕过了手机锁屏。
  locked: false,
  wakeMask: null,
};

// ---------------------------------------------------------------------------
// 桌面：状态胶囊 + 按钮组
// ---------------------------------------------------------------------------

function renderStatus() {
  const pill = $('status-pill');
  const c = state.conn;
  const on = !!(c.connected && c.phone);
  pill.classList.toggle('on', on);
  if (on) {
    const p = c.phone;
    $('sp-model').textContent = p.model || p.serial || '已连接';
    $('sp-meta').textContent = p.serial || '';
    $('btn-disconnect').disabled = false;
  } else {
    $('sp-model').textContent = '未连接';
    $('sp-meta').textContent = '点这里连接手机';
    $('btn-disconnect').disabled = true;
  }
  const desc = $('set-conn-desc');
  if (desc) {
    const viaWifi = !!(on && c.phone && c.phone.isWireless);
    // 文件桥是独立的一条链路（手机上的服务会被系统冻结），单独显示它的状态，
    // 不要和「连没连上手机」混成一句话 —— 冻结时 adb 是通的，只有文件桥不通。
    const bridgeText = bridgeLabel();
    desc.textContent = on
      ? (c.phone.model || c.phone.serial) + '（' + (viaWifi ? '无线' : '有线') + ' · ' + bridgeText + '）'
      : '未连接';
    // 「切回有线」只对无线连接有意义（规格 §6.1：通道可用时提供该按钮，执行 adb usb）
    const usbBtn = $('set-wifi-to-usb');
    if (usbBtn) usbBtn.classList.toggle('hidden', !viaWifi);
  }
  renderWelcomeAside();
  renderAppbarFoot();
  // 说明块 / 日历待办 / 投屏窗口区三块的显隐（用户 m29738）
  applyHomeLayout();
}

// 文件桥状态 → 一句人话
function bridgeLabel() {
  const b = state.bridge;
  if (!state.conn.connected) return '未连接';
  if (!b || b.state === 'idle') return '检查中';
  if (b.state === 'ok') return '正常';
  if (b.state === 'starting') return '等手机启动';
  if (b.state === 'not-installed') return '手机端没装';
  if (b.state === 'unreachable') return '连不上';
  if (b.state === 'no-device') return '未连接';
  // 手机锁屏/睡着了而没人用工作台：这不是故障，别显示成「连不上」
  if (b.state === 'screen-off') return '手机休眠';
  return String(state.conn.filePort || '未就绪');
}

// 欢迎卡右侧的「当前连接」五行。空态也给值，避免一行横杠看着像坏了。
function renderWelcomeAside() {
  const c = state.conn;
  const on = !!(c.connected && c.phone);
  const set = (id, text, cls) => {
    const n = $(id);
    if (!n) return;
    n.textContent = text;
    n.className = cls || '';
  };
  const q = { smooth: '流畅', balanced: '均衡', high: '高清' }[state.config.quality] || '均衡';
  const eyebrow = $('wa-eyebrow');
  if (eyebrow) eyebrow.textContent = on ? '已连接 · ' + (c.phone.isWireless ? '无线调试' : 'USB 数据线') : '还没连接手机';
  if (on) {
    set('wa-device', c.phone.model || c.phone.serial || '已连接');
    set('wa-via', c.phone.isWireless ? '无线 · ' + shortIp(c.phone.serial) : '有线');
    const bl = bridgeLabel();
    set('wa-bridge', bl, bl === '正常' ? 'ok' : (bl === '连不上' || bl === '未连接' ? 'bad' : ''));
  } else {
    set('wa-device', '—');
    set('wa-via', '—');
    set('wa-bridge', '—');
  }
  set('wa-quality', q);
}

// 应用栏标题右侧的 App 数量 + 底部那一行状态
function renderAppbarFoot() {
  // 标题是「常用」，旁边的数字就该是钉住的数量，不是全部 App 数。
  // 全部数量放在底部那行（「左栏 4 个 · 共 168」），早先标题旁显示 168、
  // 下面却只列 4 个，看着像列表没加载完。
  const pinnedCount = state.apps.length
    ? state.apps.filter((a) => pinList().includes(a.pkg)).length
    : 0;
  const cnt = $('appbar-count');
  if (cnt) cnt.textContent = String(pinnedCount);
  const foot = $('appbar-foot-text');
  if (!foot) return;
  if (!state.conn.connected) foot.textContent = '等手机连上';
  else if (!state.apps.length) foot.textContent = '还没扫描';
  else foot.textContent = '左栏 ' + pinnedCount + ' 个 · 共 ' + state.apps.length;
}

function shortIp(serial) {
  const s = String(serial || '');
  // mDNS 服务名太长，顶栏塞不下；把中间那段序列号省掉只留尾巴
  if (s.length > 26) return s.slice(0, 10) + '…' + s.slice(-8);
  return s;
}

// 电量：单独走一条 IPC（dumpsys battery 要真的往手机发命令，
// 不能塞进每次刷新都跑的 adb:state 里）。没有手机时直接藏掉。
async function refreshBattery() {
  const box = $('sp-batt');
  const val = $('sp-batt-val');
  if (!box || !val) return;
  if (!state.conn.connected) {
    box.classList.add('hidden');
    return;
  }
  try {
    const b = await call('device:battery');
    if (b && Number.isFinite(b.level)) {
      val.textContent = b.level + '%' + (b.charging ? ' ⚡' : '');
      box.classList.remove('hidden');
      box.title = b.charging ? '正在充电' : '电量 ' + b.level + '%';
      return;
    }
  } catch (_) { /* 读不到就藏起来，不打扰 */ }
  box.classList.add('hidden');
}


async function refreshAdbState(quiet) {
  const was = !!(state.conn && state.conn.connected);
  try {
    const s = await call('adb:state');
    state.conn = s;
    // 锁屏门禁的初值：窗口刚建好那两秒还等不到 pushState，
    // 不在这里取一次的话会先露一段锁屏画面。
    if (s && s.locked !== undefined) applyLocked(!!s.locked);
    // 连上那一刻按设置排一次「N 秒后自动熄屏」（用户 m35338 第 4 条）
    if (!was && s && s.connected) armAutoOff();
  } catch (e) {
    if (!quiet) toast('读取 adb 状态失败：' + e.message, 'err');
  }
  renderStatus();
  // 电量单独取（dumpsys battery 要真往手机发命令），失败就藏起来不打扰
  refreshBattery().catch(() => {});
}

// ---------------------------------------------------------------------------
// 应用栏
// ---------------------------------------------------------------------------

function appIconUrl(icon) {
  if (!icon) return null;
  return 'wbicon://app/' + encodeURIComponent(icon);
}

/**
 * 图标在浅色界面上「看不看得见」的判定。
 *
 * 手机端的自适应图标由「背景层 + 前景字形」两层组成，Android 桌面会把两层叠起来显示。
 * 我们抽取图标时，落到 state/icons/ 的往往只是前景层 —— 一层透明底上的纯白字形
 * （知乎/钉钉/微信实测都是：89% 全透明 + 11% 纯白，Termux 那几个 SVG 是 fill="#ffffff"）。
 * 深色界面下白字形看得见，换成浅色界面就等于隐形了。
 *
 * 三种情况分开处理：
 *   1. 可见像素几乎为 0 —— 图标本身是坏的（KernelSU / GKD 的 SVG 用了 8 位十六进制色
 *      #ff1e110d，SVG 不认，等于什么都没画），退回首字母。
 *   2. 透明底 + 可见像素大多数是亮的 —— 白字形，垫深色底板。
 *   3. 其余（实心方形图标、彩色字形）—— 原样显示。
 *
 * 判据用「可见像素里亮色占多少」，而不是「亮色占整图多少」：
 * Termux 的 ">_" 只占画面 5%，按整图算会被漏判。
 */
function markGlyph(img, wrap, letter) {
  try {
    const S = 24;
    const c = document.createElement('canvas');
    c.width = S;
    c.height = S;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    ctx.drawImage(img, 0, 0, S, S);
    const d = ctx.getImageData(0, 0, S, S).data;
    let clear = 0;
    let lit = 0;
    let visible = 0;
    let n = 0;
    for (let i = 0; i < d.length; i += 4) {
      n++;
      if (d[i + 3] < 24) { clear++; continue; }
      visible++;
      const lum = 0.114 * d[i] + 0.587 * d[i + 1] + 0.299 * d[i + 2];
      if (lum > 170) lit++;
    }
    const visiblePct = (visible / n) * 100;
    const litFrac = visible ? lit / visible : 0;

    if (visiblePct < 2) {
      // 什么都没画出来，用首字母兜底，别留一个空心方块
      wrap.textContent = '';
      wrap.appendChild(el('span', 'ai-fallback', (letter || '?').slice(0, 1)));
      return;
    }
    wrap.classList.toggle('light-glyph', visiblePct < 96 && litFrac > 0.55);
  } catch (_) {
    // 画布被污染 / 解码失败都不影响图标本身，静默跳过
  }
}

function renderApps() {
  const grid = $('app-grid');
  grid.textContent = '';
  // 应用清单变了，左栏标题旁的数量和底部那行都要跟着变（早先只在
  // renderStatus 里刷，扫完 App 数量一直显示 0）
  renderAppbarFoot();

  if (!state.conn.connected) {
    const empty = el('div', 'fd-empty', '连接手机后\n这里会出现手机上的 App');
    empty.style.gridColumn = '1 / -1';
    grid.appendChild(empty);
    renderLibrary();
    return;
  }

  // 左栏只渲染钉住的「常用」。用户 m12791：常用的就那几个，168 个全摊在
  // 侧栏上又长又难找，全部应用改成点右下角进独立页面挑。
  const pinned = pinList();
  const byPkg = new Map(state.apps.map((a) => [a.pkg, a]));
  const items = pinned.map((p) => byPkg.get(p)).filter(Boolean);
  if (!items.length) {
    const empty = el('div', 'fd-empty', state.apps.length
      ? '左栏还空着\n点下面的「全部应用」，把常用的钉上来'
      : '还没有应用清单\n点上面的刷新按钮扫描');
    empty.style.gridColumn = '1 / -1';
    grid.appendChild(empty);
  } else {
    for (const a of items) grid.appendChild(makeAppItem(a, false));
  }
  markRunningApps();
  renderLibrary();
}

// 当前钉住的 pkg 列表（配置里可能留着已卸载的包，渲染时按实际清单过滤）
function pinList() {
  const p = state.config && state.config.pinned;
  return Array.isArray(p) ? p : [];
}

async function togglePin(pkg) {
  const cur = pinList().slice();
  const i = cur.indexOf(pkg);
  if (i >= 0) cur.splice(i, 1);
  else cur.push(pkg);
  // 走 patchConfig 而不是直接写 state.config：它会拿主进程写回的新配置覆盖本地，
  // 免得下次 store:patch 带旧 pinned 把刚钉的又盖掉。
  await patchConfig({ pinned: cur });
  renderApps();
  toast(i >= 0 ? '已从常用里移除' : '已钉到左栏常用', 'ok');
}

// App 的兼容性提示（标记由手机侧 PackageManager 给出，见 docs/PC模式-对照与借鉴.md §2.5）。
// 只做「说实话」，不替用户拿主意：能开就给一句预期，真开不了就别开一个空窗口让人猜。
function compatText(a) {
  if (!a) return '';
  if (a.noLauncher) return '这个 App 没有桌面入口，开出来会是空窗口';
  const bits = [];
  if (a.fixedOrientation) bits.push('锁定了屏幕方向');
  if (a.notResizeable) bits.push('没有声明可缩放');
  if (a.forcedResize) bits.push('会被拉伸显示');
  if (!bits.length) return '';
  return bits.join('、') + '（可能摆不平）';
}

function makeAppItem(a, withPin) {
  const item = el('button', 'app-item');
  const warn = compatText(a);
  item.title = (a.label || a.pkg) + '\n' + a.pkg + (warn ? '\n⚠ ' + warn : '');
  item.dataset.pkg = a.pkg;
  // 没有桌面入口的置灰：点它注定是空窗口，先给一眼看出来的信号
  if (a.noLauncher) item.classList.add('app-noentry');
  const iconWrap = el('div', 'ai-icon');
  const url = appIconUrl(a.icon);
  if (url) {
    const img = document.createElement('img');
    img.alt = '';
    img.loading = 'lazy';
    // 监听必须在 src 之前挂：走缓存时 load 可能瞬间完成，先设 src 再挂监听会漏掉事件，
    // 那些「透明底 + 白字形」的图标就一直留着白底看不见（Termux 那几个实测就是）。
    img.addEventListener('error', () => {
      iconWrap.textContent = '';
      iconWrap.appendChild(el('span', 'ai-fallback', (a.label || '?').slice(0, 1)));
    });
    img.addEventListener('load', () => markGlyph(img, iconWrap, a.label));
    img.src = url;
    if (img.complete && img.naturalWidth) markGlyph(img, iconWrap, a.label);
    iconWrap.appendChild(img);
  } else {
    iconWrap.appendChild(el('span', 'ai-fallback', (a.label || '?').slice(0, 1)));
  }
  item.appendChild(iconWrap);
  item.appendChild(el('span', 'ai-label', a.label || a.pkg));
  item.addEventListener('click', () => {
    if (withPin) closeLibrary();
    openApp(a);
  });
  // 右键：同一个 App 确实有「同时开两路」的正当场景（比如开着同一份文档的两个视图），
  // 左键路径已经改成来回切了（用户 m27676 第 4 条），多开只能从这里走。
  item.addEventListener('contextmenu', (e) => {
    e.preventDefault();
    const running = [...state.sessions.values()].filter((w) => w && w.pkg === a.pkg).length;
    showCtxMenu(e, [{
      label: running ? '再开一个窗口' : '打开',
      run: () => { if (withPin) closeLibrary(); openApp({ ...a, forceNew: true }); },
    }]);
  });
  if (withPin) {
    const pinned = pinList().includes(a.pkg);
    const star = el('button', 'pin-btn' + (pinned ? ' on' : ''));
    star.title = pinned ? '从左栏常用里移除' : '钉到左栏常用';
    star.innerHTML = '<svg viewBox="0 0 24 24" fill="' + (pinned ? 'currentColor' : 'none')
      + '" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round">'
      + '<path d="M12 3.6l2.6 5.3 5.9.9-4.3 4.1 1 5.8-5.2-2.7-5.2 2.7 1-5.8L3.5 9.8l5.9-.9z"/></svg>';
    star.addEventListener('click', (e) => {
      e.stopPropagation();
      togglePin(a.pkg);
    });
    item.appendChild(star);
  }
  return item;
}

// 全部应用页面
function renderLibrary() {
  const grid = $('al-grid');
  if (!grid) return;
  grid.textContent = '';
  const q = state.appFilter.trim().toLowerCase();
  const list = state.apps.filter((a) => {
    if (!q) return true;
    return (a.label || '').toLowerCase().includes(q) || (a.pkg || '').toLowerCase().includes(q);
  });
  const count = $('al-count');
  if (count) count.textContent = q ? list.length + ' / ' + state.apps.length : String(state.apps.length);
  if (!state.conn.connected) {
    grid.appendChild(el('div', 'fd-empty', '连接手机后\n这里会出现手机上的 App'));
    return;
  }
  if (!list.length) {
    grid.appendChild(el('div', 'fd-empty', state.apps.length ? '没有匹配的应用' : '还没有应用清单\n点上面的刷新按钮扫描'));
    return;
  }
  for (const a of list) grid.appendChild(makeAppItem(a, true));
  markRunningApps();
}

function openLibrary() {
  renderLibrary();
  $('app-library').classList.add('show');
  const s = $('al-search');
  if (s) setTimeout(() => s.focus(), 60);
}

function closeLibrary() {
  $('app-library').classList.remove('show');
  const s = $('al-search');
  if (s) s.value = '';
  state.appFilter = '';
}

function markRunningApps() {
  const running = new Set(Array.from(state.sessions.values()).map((w) => w.pkg));
  for (const n of document.querySelectorAll('.app-item')) {
    n.classList.toggle('running', running.has(n.dataset.pkg));
  }
}

let scanBusy = false;

async function scanApps(force) {
  if (scanBusy) return;
  if (!state.conn.connected) {
    toast('先连接手机', 'err');
    return;
  }
  scanBusy = true;
  const badge = $('btn-apps-refresh');
  badge.style.opacity = '0.4';
  try {
    const r = await call('apps:scan', { force: !!force });
    state.apps = r.apps || [];
    renderApps();
    if (r.cached) toast('已从缓存载入 ' + state.apps.length + ' 个应用');
    else toast('扫描完成：' + state.apps.length + ' 个应用', 'ok');
  } catch (e) {
    toast('扫描应用失败：' + e.message, 'err');
  } finally {
    scanBusy = false;
    badge.style.opacity = '';
  }
}

// 应用栏自动收起（规格 §6.2：无操作 10 秒）
let idleTimer = 0;
function bumpIdle() {
  if (!state.config.hideAppBarAfterIdle) return;
  $('appbar').classList.remove('hidden-idle');
  clearTimeout(idleTimer);
  idleTimer = setTimeout(() => {
    if (!state.config.hideAppBarAfterIdle) return;
    $('appbar').classList.add('hidden-idle');
  }, 10000);
}

document.addEventListener('mousemove', (e) => {
  if (!state.config.hideAppBarAfterIdle) return;
  if (e.clientX < 10) {
    clearTimeout(idleTimer);
    $('appbar').classList.remove('hidden-idle');
    return;
  }
  bumpIdle();
});

// ---------------------------------------------------------------------------
// 悬浮窗 + WebCodecs
// ---------------------------------------------------------------------------

let zTop = 10;

function scanNal(data) {
  let i = 0;
  let idr = false;
  let param = false;
  while (i + 4 < data.length) {
    if (data[i] === 0 && data[i + 1] === 0 && (data[i + 2] === 1 || (data[i + 2] === 0 && data[i + 3] === 1))) {
      const off = data[i + 2] === 1 ? i + 3 : i + 4;
      const type = data[off] & 0x1f;
      if (type === 5) idr = true;
      if (type === 7 || type === 8) param = true;
      i = off + 1;
    } else i++;
  }
  return { idr, param };
}

function codecString(codec) {
  if (codec === 'h264') return 'avc1.42E01E';
  if (codec === 'h265') return 'hev1.1.6.L93.B0';
  return 'avc1.42E01E';
}

// ---------------------------------------------------------------------------
// 音频（规格 §R2「可选的单路音频」）
//
// 链路：手机 AudioRecord → 服务端 opus 编码 → 12 字节包元的裸 opus 包 →
//       AudioDecoder 解码 → AudioData → WebAudio 排队播放。
//
// 几个必须记住的点：
//  ① 采样率/声道是编译期常量（48000Hz 立体声），服务端**不发**这两个值；
//  ② CONFIG 包不是数据，要先拆出 description（OPUS 是 AOPUSHDR 里那段
//     OpusHead，主进程已拆好）再 configure；
//  ③ 只允许一路出声。多路同时播既是噪音，手机侧 REMOTE_SUBMIX 也抢不过来。
// ---------------------------------------------------------------------------

const AUDIO_SAMPLE_RATE = 48000;
const AUDIO_CHANNELS = 2;

function audioCtx() {
  if (!state.audio.ctx) {
    try {
      state.audio.ctx = new AudioContext({ sampleRate: AUDIO_SAMPLE_RATE });
    } catch (_) {
      // 某些环境下带 sampleRate 构造会失败，退回默认采样率再自己重采样
      state.audio.ctx = new AudioContext();
    }
    state.audio.master = state.audio.ctx.createGain();
    state.audio.master.gain.value = 1;
    state.audio.master.connect(state.audio.ctx.destination);
  }
  return state.audio.ctx;
}

// 让某一路开始出声（同时把别的路静音）
async function audioFocus(w) {
  if (!w || !w.audio) return;
  state.audio.who = w.id;
  const ctx = audioCtx();
  if (ctx.state === 'suspended') {
    try { await ctx.resume(); } catch (_) { /* 没用户手势时会被拒，下次点击再试 */ }
  }
  markAudioButtons();
}

function audioStop(w) {
  if (!w || !w.audio) return;
  w.audio.muted = true;
  if (state.audio.who === w.id) state.audio.who = null;
  try {
    if (w.audio.decoder && w.audio.decoder.state !== 'closed') w.audio.decoder.close();
  } catch (_) { /* ignore */ }
  w.audio.decoder = null;
  w.audio.configured = false;
  w.audio.nextTime = 0;
  if (w.audio.gain) w.audio.gain.gain.value = 0;
}

// 建/补齐这一路的输出节点。
//
// 必须单独抽出来：`wb:audio-config` 可能比 `wb:session` 先到，那条路径会自己
// 造一个 w.audio 兜底，但**没有 gain**；后来 setupAudio 又因为 `w.audio` 已存在
// 而走不到建 gain 的分支 → playAudioData 一开头就 return，声音全被丢掉
// （实测现象：configured:true、packetsFed:27、played:0、gain:null）。
function ensureAudioGain(w) {
  if (!w) return null;
  if (!w.audio) w.audio = { codec: 'opus', muted: true, nextTime: 0 };
  const ctx = audioCtx();
  if (!w.audio.gain) {
    w.audio.gain = ctx.createGain();
    w.audio.gain.gain.value = 0;   // 默认不出声，等用户点小喇叭
    w.audio.gain.connect(state.audio.master);
  }
  return w.audio.gain;
}

// 会话带了音频头就建解码器。description 从主进程的 CONFIG 包来。
function setupAudio(w, info) {
  if (!info || info.disabled) {
    w.audioBlocked = info && info.codec === 'disabled' ? '手机上没开音频输出（Android 13 以下或系统限制）' : null;
    return;
  }
  w.audio = w.audio || {};
  w.audio.codec = info.codec;
  w.audio.muted = true;      // 默认静音，等用户点小喇叭
  w.audio.nextTime = 0;
  ensureAudioGain(w);        // 输出节点：每路一个 gain，只有拿到焦点那路是 1
  markAudioButtons();
}

function audioLabel(codec) {
  if (codec === 'opus') return 'Opus';
  if (codec === 'aac') return 'AAC';
  if (codec === 'flac') return 'FLAC';
  if (codec === 'raw') return 'PCM';
  return codec || '音频';
}

async function configureAudioDecoder(w, m) {
  if (!w || !m) return;
  // 先确保 w.audio 和 gain 都在（CONFIG 可能比会话头先到）
  ensureAudioGain(w);
  if (!w.audio) return;
  const codec = w.audio.codec || m.codec || 'opus';
  // safeAudioCodecString：opus → 'opus'，aac → 'mp4a.40.2'，其余保守走 opus
  const cfg = { codec: audioCodecString(codec, m.description), sampleRate: AUDIO_SAMPLE_RATE, numberOfChannels: AUDIO_CHANNELS };
  if (m.description) cfg.description = m.description;
  try {
    const support = await AudioDecoder.isConfigSupported(cfg);
    if (!support.supported) {
      w.audio.error = '这台电脑不支持 ' + cfg.codec + ' 音频';
      markAudioButtons();
      return;
    }
  } catch (e) {
    w.audio.error = '音频解码器不支持：' + e.message;
    markAudioButtons();
    return;
  }
  if (w.audio.decoder && w.audio.decoder.state !== 'closed') {
    try { w.audio.decoder.close(); } catch (_) { /* ignore */ }
  }
  w.audio.nextTime = 0;
  w.audio.decoder = new AudioDecoder({
    output(data) {
      try {
        playAudioData(w, data);
      } finally {
        data.close();
      }
    },
    error(e) {
      w.audio.error = '音频解码出错：' + (e && e.message);
      markAudioButtons();
    },
  });
  w.audio.decoder.configure(cfg);
  w.audio.configured = true;
  w.audio.error = null;
  markAudioButtons();
}

function audioCodecString(codec, description) {
  if (codec === 'aac') return 'mp4a.40.2';
  if (codec === 'opus') return 'opus';
  if (codec === 'flac') return 'flac';
  // raw = 服务端不编码的裸 PCM16，WebCodecs 里是 pcm-s16（实测 isConfigSupported = true）
  if (codec === 'raw') return 'pcm-s16';
  return 'opus';
}

// 把解出来的 AudioData 排到 WebAudio 时间线上。
//
// 播放位置用 nextTime 累加而不是「收到就立刻播」：网络抖动会让包忽快忽慢，
// 立刻播就是一顿一顿的。nextTime 落后于当前时间太多（>0.5s，说明卡过）
// 就重新对齐，避免越积越久变成几秒延迟。
function playAudioData(w, data) {
  if (!w.audio || !w.audio.gain) return;
  const ctx = audioCtx();
  const frames = data.numberOfFrames;
  const ch = data.numberOfChannels;
  const buf = ctx.createBuffer(ch || AUDIO_CHANNELS, frames, data.sampleRate || AUDIO_SAMPLE_RATE);
  for (let c = 0; c < (ch || AUDIO_CHANNELS); c++) {
    const dst = buf.getChannelData(c);
    try {
      data.copyTo(dst, { planeIndex: c, format: 'f32-planar' });
    } catch (_) {
      // 有些配置只给 planar 交织，退化按单声道拷一次
      try { data.copyTo(dst, { planeIndex: 0, format: 'f32-planar' }); } catch (__) { /* ignore */ }
      break;
    }
  }
  const src = ctx.createBufferSource();
  src.buffer = buf;
  src.connect(w.audio.gain);
  const now = ctx.currentTime;
  if (!w.audio.nextTime || w.audio.nextTime < now - 0.5) w.audio.nextTime = now + 0.02;
  try {
    src.start(w.audio.nextTime);
  } catch (_) {
    return;
  }
  w.audio.nextTime += frames / (data.sampleRate || AUDIO_SAMPLE_RATE);
  w.audio.played = (w.audio.played || 0) + 1;
}

// 点小喇叭：开/关这一路的声音。
async function toggleAudio(w) {
  if (!w || !w.audio) return;
  if (w.audio.error) {
    toast(w.audio.error, 'err');
    return;
  }
  const on = state.audio.who === w.id && !w.audio.muted;
  if (on) {
    w.audio.muted = true;
    if (w.audio.gain) w.audio.gain.gain.value = 0;
    state.audio.who = null;
    markAudioButtons();
    return;
  }
  // 单路：先把别人静音
  for (const o of state.sessions.values()) {
    if (o.audio && o.audio.gain) {
      o.audio.gain.gain.value = 0;
      o.audio.muted = true;
    }
  }
  w.audio.muted = false;
  if (w.audio.gain) w.audio.gain.gain.value = 1;
  await audioFocus(w);
  toast('「' + (w.label || w.pkg) + '」的声音已开', 'ok');
}

// 把电脑剪贴板里的字推到手机剪贴板。
//
// 只置位、不粘贴：推过去之后用户自己在手机 App 里长按粘贴。反过来
// （手机上复制 → 电脑上粘贴）不需要按钮 —— 主进程收到手机的剪贴板消息就
// 直接写进电脑剪贴板了。
//
// 记住推上去的内容：我们改手机剪贴板之后，服务端的 clipboard_autosync
// 会把它当成「手机剪贴板变了」再推回来一次。那是我们自己的回声，不该
// 再提示一遍「已同步手机剪贴板」。
async function pushClipboard(w) {
  // clipboard:read-local 的 data 就是字符串本身（call() 已经把外层剥了）
  const local = await tryCall('clipboard:read-local', null, null);
  const r = await tryCall('clipboard:push-to-phone', w.id, '同步剪贴板失败');
  if (!r) return;
  if (r.ok) {
    state.lastPush = { text: String(local || ''), at: Date.now() };
  }
  toast('已把电脑剪贴板同步到手机（' + (r.length || 0) + ' 字）', 'ok');
}

// 窗口标题栏上的小喇叭：显示/隐藏 + 状态
function markAudioButtons() {
  for (const w of state.sessions.values()) {
    const btn = w.audioBtn;
    if (!btn) continue;
    if (!w.audio) {
      btn.classList.add('hidden');
      continue;
    }
    btn.classList.remove('hidden');
    const on = state.audio.who === w.id && !w.audio.muted;
    btn.classList.toggle('on', on);
    btn.title = w.audio.error
      ? w.audio.error
      : (on ? '声音已开（点一下静音）' : '打开这一路的声音（同时只一路出声）');
  }
}

// 窗口的定位父级。
//
// 用户 m29738 之后，#stage 里多了「日历 + 待办」那一块（#home-panel），窗口
// 挂到了 #win-area 上 —— 所有算窗口几何的地方都必须换成这块，否则窗口会按
// 整个舞台（含日历）去算，位置和吸附全错位。
// 兜底回 #stage：没连手机时 #home-panel 是隐藏的，#win-area 铺满整个舞台，
// 两者尺寸其实一样；但 #win-area 一旦 display:none（理论上不该发生）量出来是
// 0×0，那时候退回 #stage 至少还能算出个正数。
function winParent() {
  const area = $('win-area');
  if (area && area.clientWidth > 0 && area.clientHeight > 0) return area;
  return $('stage');
}

// 舞台可用区域（扣掉定位父级的 padding）。
function stageBox() {
  const stage = winParent();
  return {
    w: Math.max(260, ((stage ? stage.clientWidth : 0) || window.innerWidth - 420) - 26),
    h: Math.max(360, ((stage ? stage.clientHeight : 0) || window.innerHeight - 120) - 28),
  };
}

// 平铺格子：整页横向三等分，格子宽度**恒定**，不跟着侧栏开关伸缩。
//
// 用户 m14768 第 4 条：「多个窗口并排不要重叠」「窗口里面铺满」。
// 用户 m33542：「默认按照 1/3 页面铺满 从左到右依次排列」。
// 用户 m33894 第 1 条：展开/收起日历待办时窗口大小会变 —— 那正是「按当前舞台
// 宽度除以列数」的结果：舞台从整页缩到 2/3 页，两列就从 411 变成 469。
// 现在改成「列宽 = 整页 / 3」这个常量，侧栏展开只是少放一列，窗口不缩。
// 窗口之间的缝隙（固定值，用户 m34881：「把三个窗口的间距固定」）。
// 不跟着工作台缩放——缩放时变的是格子宽度，缝隙看起来疏密才一致。
const COL_GAP = 14;

// 整页宽度（不含左栏）。侧栏展开时舞台只是整页的一部分，
// 所以这里取「舞台宽 + 舞台左右内边距 + 侧栏宽」。
//
// 2026-12-02（用户 m34426「拖动工作台 投屏窗口也随着增大减小 但是比例不变」）：
// 这里以前有个「只增不减」的 `PAGE_W_MEMO`，结果主窗口缩小以后列宽还按大窗口
// 算，窗口就顶到外面去。其实 `舞台宽 + 侧栏宽 + 26` 恒等于「窗口宽 - 左栏宽」，
// 本来就是常量，不需要记忆 —— 去掉 memo，改成实时量，列宽自然跟着主窗口缩放。
const STAGE_PAD_X = 26; // #stage 的 padding: 16px 12px 12px 14px → 左右共 26

function fullPageWidth() {
  const b = stageBounds();
  const desk = document.getElementById('desktop');
  const side = document.getElementById('homeside');
  // 收起时 `#homeside` 还在（宽 0），但它自己带 12px 右内边距，量出来是 12 ——
  // 直接加进整页宽会让列宽每列多 4px，三列加起来溢出、最后一列被挤掉。
  // 所以收起态一律按 0 算。
  const collapsed = !!(desk && desk.classList.contains('side-collapsed'));
  const sideW = (!collapsed && side && !side.classList.contains('hidden')) ? side.offsetWidth : 0;
  return Math.round(b.w + STAGE_PAD_X + sideW);
}

function pageColumnWidth() {
  // 关键：要把 `#stage` 的左右内边距（26）也扣掉。
  // 否则「侧栏一列 + 舞台两列」在右列展开时会差十几像素只挤下一列
  // （实测 1782 宽的窗口：不扣内边距 → 列宽 492，舞台 980 放不下 2×492+10=994，
  //  于是右列一开就只剩一个窗口在台上，第二个被收进右缘 —— 用户会以为坏了）。
  // 扣掉之后 484 + 484 + 484 + 2×gap + 26 = 整页，右列一开正好剩两列。
  return Math.max(240, Math.floor((fullPageWidth() - COL_GAP * 2 - STAGE_PAD_X) / 3));
}

// 当前舞台能放几列 1/3 页（侧栏展开时剩两列）。
function maxColumns() {
  const colW = pageColumnWidth();
  const stageW = stageBounds().w;
  const fit = Math.floor((stageW + COL_GAP) / (colW + COL_GAP));
  return Math.max(1, Math.min(3, fit));
}

function tileSlots(count) {
  const box = stageBounds();
  const colW = pageColumnWidth();
  const cols = Math.max(1, Math.min(count, maxColumns()));
  // 列宽固定成「整页 / 3」，正好铺满整页；待办展开时舞台只放得下 2 列，
  // 右边留出第三列的空位 —— 从左往右排，加窗口只会往右接，不会整体挪。
  const slots = [];
  // 用户 m35990 第 2 条：「文件的按钮面板 不要和投屏窗口左右错位 一个在左
  // 一个在右 很丑」。舞台宽度和「列宽 × N」很少正好相等（2 列时多出
  // 几十像素），以前一律从左边贴齐，右边就空一条 —— 视觉上就是「窗口全挤
  // 在左、面板孤零零在右」。整体居中后两侧留白一样，才像同一套栅格。
  const total = cols * colW + (cols - 1) * COL_GAP;
  const x0 = Math.max(0, Math.round((box.w - total) / 2));
  for (let i = 0; i < cols; i++) {
    slots.push({
      x: x0 + Math.round(i * (colW + COL_GAP)),
      y: 0,
      w: colW,
      h: Math.max(260, box.h),
    });
  }
  return slots;
}

// 按「这个窗口会落在哪一格」反推虚拟屏该开多大（用户 m35990 第 1 条）。
// 只做估算：真实比例要等会话回包才知道，用手机物理比例当基准足够
// （竖屏 App 绝大多数就是主屏比例）。
function plannedFrame() {
  try {
    const n = Math.max(1, state.sessions.size + 1);
    const slots = slotsForCount(n);
    if (!slots.length) return null;
    const slot = slots[Math.min(tileIndexForNew(), slots.length - 1)];
    const phoneW = Number(state.config.vdWidth) || 1264;
    const phoneH = Number(state.config.vdHeight) || 2800;
    if (!(phoneW > 0 && phoneH > 0)) return null;
    const ratio = phoneW / phoneH;
    const chrome = 38 + (state.config && state.config.showNavBar ? 34 : 0);
    const availH = Math.max(200, slot.h - chrome);
    let w = slot.w;
    let h = Math.round(w / ratio);
    if (h > availH) {
      h = availH;
      w = Math.round(h * ratio);
    }
    w = Math.max(240, Math.floor(w / 2) * 2);
    h = Math.max(320, Math.floor(h / 2) * 2);
    // dpi 跟着像素一起缩，保证 App 的 sw(dp) 与手机上一致
    const dpi = Math.max(120, Math.min(640, Math.round((560 * w) / phoneW)));
    return { w, h, dpi };
  } catch (_) {
    return null;
  }
}

// 窗口列数：整页横向切成三份，每份就是「1/3 页」。
//
// 用户 m33542：「投屏窗口打开的时候默认按照 1/3 页面铺满 从左到右依次排列
// 如果待办事项展开的话就最多两个页面 再打开就隐藏待办事项窗口」。
//
// 所以列数不是「有几个窗口就切几份」，而是：
//   · 待办那一列收起 → 舞台就是整页 → 3 列，每列 1/3 页
//   · 待办那一列展开 → 舞台剩 2/3 页 → 2 列，每列仍是 1/3 页
// 窗口比列数还多（用户把「最多几个窗口」调高过）时按实际数量切：
// 宁可窄一点，也不能叠在一起。
const COL_CAP_NO_SIDE = 3;
const COL_CAP_WITH_SIDE = 2;

function sidePanelOpen() {
  const connected = !!(state.conn && state.conn.connected);
  return connected && state.config.homeCollapsed !== true;
}

function columnCap() {
  return sidePanelOpen() ? COL_CAP_WITH_SIDE : COL_CAP_NO_SIDE;
}

// 给定窗口数，返回该用几份格子。
//
// 注意这里**不再**「有几个窗口就切几份」：列宽恒定（整页/3），放不下的窗口
// 由 `retileWindows()` 挪进最小化（用户 m33894 第 1 条：不希望窗口被压缩变形）。
function slotsForCount(n) {
  return tileSlots(Math.max(1, n || 1));
}

// 把一个手机画幅（宽高比 ratio）等比塞进格子并居中：先按格子宽度算高度，
// 高度超了就反过来按高度算宽度 —— 这样既不裁画面也不留太多黑边。
//
// 垂直方向靠上对齐、不居中：竖屏手机塞进宽格子后高度只占一半，
// 居中会在画面上方留一大块空白 —— 正是用户 m11251 第 1 条抱怨的
// 「上面一部分是空的，窗口无法拖拽上去」。
/**
 * 一格 = 一个窗口的外框（用户 m34881 选了「固定框」方案）。
 *
 * 以前是「按画面比例把窗口缩进格子里」：9:20 的手机屏要塞进一列宽 482、高 1060
 * 的格子，可用高度只有 988，于是窗口只能给 446 宽 —— 一列空 36px，两窗之间就
 * 变成 50px 缝、最后一列右边还空 505px（实测，用户 m34850 说的「不齐」）。
 *
 * 现在外框严格等于格子：宽高都跟格子一致，缝隙恒等于 COL_GAP；画面在框内由
 * `.win-canvas-wrap` 的 flex 居中 + 画布 `max-width/height:100%` 自己等比缩放，
 * 多出来的部分是深色底（像手机边框）。这样三列严格等距，且随主窗口等比缩放。
 */
function fitInSlot(slot) {
  return {
    x: slot.x,
    y: slot.y,
    w: Math.max(220, Math.round(slot.w)),
    h: Math.max(240, Math.round(slot.h)),
  };
}

// 新窗口该占第几格：按「在场且占格子」的窗口数算（铺满/最小化的不算）。
function tileIndexForNew() {
  let n = 0;
  for (const w of state.sessions.values()) {
    if (!w || !w.node) continue;
    if (w.fillSaved || w.minimized) continue;
    n++;
  }
  return n;
}

// 窗口固定在格子里，不能自由拖动/拉角（用户 m34881：「A 好一点，因为目前我们
// 窗口就不设置自由拖动了，A 这样整体性应该好」）。
// 留成常量而不是把代码删掉：以后要放回自由拖动，把它改成 false 就够。
const GRID_LOCKED = true;
const WIN_LOCK_HINT = '窗口按列自动排布，不能拖动（缩小/关闭用标题栏右侧的按钮）';

function winGeometry(sess, opts = {}) {
  // 规格 §6.2：默认按会话分辨率等比开窗，并保留每个 App 的窗口位置。
  // 注意记忆的是**屏幕像素**，绝不能反过来当虚拟屏分辨率用（主进程那边同理）。
  //
  // 尺寸要按「舞台实际大小」算，不能写死小尺寸：虚拟屏是手机原生的
  // 1264×2800，塞进 350×775 的窗口就是 3.6 倍降采样，手机上的小字全糊成
  // 一团（用户 m11251 第 3 条）。
  const remembered = (state.config.windows || {})[sess.pkg] || {};
  const ratio = (sess.width || 720) / (sess.height || 1560);
  const defSlot = fitInSlot(tileSlots(1)[0], ratio);
  // 位置记忆不再参与摆放（用户 m33542）：要「打开就按 1/3 页从左到右依次排列」，
  // 记忆位置会让第一个窗口停在 x=278 这种旧坐标上，看起来就是「没按 1/3 排」。
  // 旧实现在这里判 keepWindowPosition + usableMemory，现在统一走下面的格子。
  // 大小记忆也一并停用：平铺按画面比例重算，记着的大小只会让同屏窗口不一致。
  const useMem = false;
  if (!useMem) {
    // 这个 App 第一次开（或旧版本留下的小窗 / 换了环境）→ 进舞台平铺，不叠在别人身上。
    // tiled 标记让「关掉一个 / 新开一个 / 画面转了 90 度」时能整体重排。
    const count = Math.max(1, Number.isFinite(opts.count) ? opts.count : state.sessions.size + 1);
    const raw = Number.isFinite(opts.index) ? opts.index : tileIndexForNew();
    // 格子数固定成 3（侧栏展开时 2），新窗口按顺序占第几格 ——
    // 一个窗口也是 1/3 页宽，不会一上来就铺满整个舞台（用户 m33542）。
    const slots = slotsForCount(count);
    const index = Math.max(0, Math.min(slots.length - 1, raw));
    const slot = fitInSlot(slots[index], ratio);
    return { x: slot.x, y: slot.y, w: slot.w, h: slot.h, tiled: true };
  }
  const box = stageBox();
  // 换档档位是「舞台的百分比」，套到当前舞台重算像素（换了电脑/拉伸了工作台
  // 之后档位还是那个档位，而不是旧的像素值）。其余情况照搬记忆的像素。
  let outW;
  let outH;
  if (Number.isFinite(remembered.sc) && remembered.sc > 0) {
    const s = sizeFromScale(remembered.sc, ratio);
    outW = s.w;
    outH = s.h;
  } else {
    outW = Math.max(220, remembered.w || 0);
    outH = Math.max(240, remembered.h || 0);
  }
  return {
    x: Number.isFinite(remembered.x) ? remembered.x : 24,
    // 舞台现在从 y=0 起（#dock 已挪到最右列跨两行），默认落点留一点内边距。
    y: Number.isFinite(remembered.y) ? remembered.y : 12,
    // 记忆值必须夹回舞台可视范围内：可能是上一版布局（或别的分辨率）存下来的，
    // 直接套用会开出一个比舞台还高的窗口 —— 舞台被撑高后窗口又按更大的舞台去算，
    // 来回喂成一个 7000px 的舞台，窗口一半在屏幕外。
    w: Math.min(Math.max(240, box.w - 8), outW),
    h: Math.min(Math.max(260, box.h - 8), outH),
    tiled: false,
    // 形态要一起恢复：铺满 / 换档。只恢复位置大小的话，用户把知乎铺满舞台、
    // 关掉再开，会得到一个「看起来没铺满」的窗口（调研文档 §2.1）。
    fullscreen: !!remembered.fullscreen,
    scale: Number.isFinite(remembered.sc) ? remembered.sc : null,
  };
}

// 两个矩形是否相交（留 1px 容差，贴边不算叠）。
function rectsOverlap(a, b) {
  return !(a.x + a.w <= b.x + 1 || b.x + b.w <= a.x + 1
    || a.y + a.h <= b.y + 1 || b.y + b.h <= a.y + 1);
}

// 新窗口要落在 (geo) 这里，会不会压到已经在场的窗口？
// 只比「没最小化的」——最小化的窗口只剩标题栏，被压住也看不见。
// 铺满舞台的也不比：它本来就占满整个舞台，拿它去判重叠等于「永远重叠」，
// 结果是每开一个新窗就把别的窗口全打散重排，用户铺满看东西时布局就乱了。
function overlapsAny(geo, exceptId) {
  const a = { x: geo.x, y: geo.y, w: geo.w, h: geo.h };
  for (const w of state.sessions.values()) {
    if (w.id === exceptId || !w.node || w.minimized || w.fillSaved) continue;
    const r = {
      x: parseInt(w.node.style.left, 10) || 0,
      y: parseInt(w.node.style.top, 10) || 0,
      w: w.node.offsetWidth,
      h: w.node.offsetHeight,
    };
    if (rectsOverlap(a, r)) return true;
  }
  return false;
}

// 把所有窗口改成平铺（包括用户亲手拖过的）。
//
// 只在「位置真的撞上了」时调用：真机实测（2026-11-26）先开知乎（配置里还留着
// 上一版的记忆位置 2,6 / 556×1232），再开 WPS 和钉钉 —— 后两个老老实实平铺，
// 知乎却照搬记忆值，结果三个窗口里两个重叠。用户 m14768 第 4 条要的是
// 「多个窗口并排不要重叠」，宁可这次的记忆位置作废，也不能叠在一起。
function tileEverything() {
  for (const w of state.sessions.values()) {
    if (!w.node) continue;
    w.geoSource = 'tile';
  }
  retileWindows();
}

/**
 * 有没有任意两个窗口压在一起（只看真在显示的）。
 *
 * 为什么需要它：`retileWindows()` 只按「靠平铺摆的」窗口数切格子。第二个窗口
 * 新建时它自己算 1 个 → 铺满整个舞台，把按记忆位置摆的邻居压住。压住的后果
 * 不只是难看 —— 被盖住那个窗口的「返回/桌面」按钮点不到（用户 m18020 报的
 * 「横屏不能返回桌面」，一开始以为只是横屏的问题，其实竖屏两窗也会）。
 * `overlapsAny(geo, ...)` 只比「新窗口 vs 别人」，比不出「别人 vs 别人」。
 */
function anyOverlap() {
  const list = [];
  for (const w of state.sessions.values()) {
    if (!w.node || w.minimized || w.fillSaved) continue;
    list.push({
      x: parseInt(w.node.style.left, 10) || 0,
      y: parseInt(w.node.style.top, 10) || 0,
      w: w.node.offsetWidth,
      h: w.node.offsetHeight,
    });
  }
  for (let i = 0; i < list.length; i++) {
    for (let j = i + 1; j < list.length; j++) {
      if (rectsOverlap(list[i], list[j])) return true;
    }
  }
  return false;
}

// 让一个窗口「让位」：不动它的尺寸，直接收进右缘的最小化里（用户 m33894 第 1 条）。
//
// 为什么不是压缩窗口：列宽是整页/3 的常量，侧栏一展开舞台只剩两列，第三个窗口
// 如果硬塞进去，要么被缩窄（正是用户抱怨的「大小会变」）、要么被侧栏裁掉一半。
// 收进最小化以后会话照常跑、右缘有图标能点回来，尺寸一点没动。
function shelfOverflow(w) {
  if (!w || !w.node || w.minimized) return false;
  w.minimized = true;
  // 记一笔「是被列数挤出来的」，收起待办腾出格子后要自动放回来。
  // 用户自己点「最小化到右边缘」的不带这个标记，不会被自动弹出来。
  w.shelfedByLayout = true;
  w.node.classList.add('minimized');
  rememberGeometry(w);
  return true;
}

// 收起待办（或关掉窗口）以后腾出格子，把之前被挤进右缘的窗口放回来。
function restoreShelved() {
  const room = maxColumns() - [...state.sessions.values()]
    .filter((w) => w.node && !w.minimized && !w.fillSaved).length;
  if (room <= 0) return 0;
  let n = 0;
  for (const w of state.sessions.values()) {
    if (n >= room) break;
    if (!w.shelfedByLayout || !w.node) continue;
    w.shelfedByLayout = false;
    w.minimized = false;
    w.node.classList.remove('minimized');
    n++;
  }
  return n;
}

// 把所有「靠平铺摆的」窗口按当前数量重排一遍。
// 用户亲手拖过/缩过的窗口（geoSource = 'memory'）保持不动 —— 那是他的选择。
//
// 列宽恒定、列数受当前舞台限制；放不下的收进最小化，绝不压缩、绝不叠在一起。
function retileWindows() {
  // 列宽恒定的新模型下（用户 m33894 第 1 条），窗口位置由「第几列」决定，
  // 不再只重排 geoSource==='tile' 的那些 —— 否则被拖过的窗口在收起/展开
  // 之后会留在旧坐标，看着像「没人管它在哪」。
  const tiles = [...state.sessions.values()].filter((w) => w.node);
  if (!tiles.length) return;
  const slots = slotsForCount(tiles.length);
  let idx = 0;
  let shelfed = 0;
  for (const w of tiles) {
    // 已经铺满/缩放/最小化的窗口不要被平铺逻辑改尺寸 —— 它们有自己的还原快照，
    // 也不占格子（否则后开的窗口会跳到第二格，左边空一格）。
    if (w.fillSaved || w.zoomed || w.minimized) continue;
    if (idx >= slots.length) {
      if (shelfOverflow(w)) shelfed++;
      continue;
    }
    const g = fitInSlot(slots[idx], (w.width || 720) / (w.height || 1560));
    idx++;
    w.node.style.left = g.x + 'px';
    w.node.style.top = g.y + 'px';
    w.node.style.width = g.w + 'px';
    w.node.style.height = g.h + 'px';
  }
  if (shelfed) {
    toast('待办展开只放得下 ' + slots.length + ' 个窗口，多出来的 ' + shelfed
      + ' 个已收进右缘；关掉一个或收起待办再点右缘图标就能回来', 'ok');
  }
}

// 切画面方向：capture_orientation 只在服务端启动时生效，所以必须把所有窗口
// 关掉再按新方向重开。用户 m14768 第 3 条「屏幕能不能加上横屏显示」。
//
// 真机实测（2026-11-26）踩过的两个坑，都在这里处理掉：
// 1) 主进程 stop 会 pkill 本 scid 的服务端并 disable-display，紧接着连开会撞上
//    「上一个虚拟屏还没销毁」→ 全关后歇 1.5 秒。
// 2) 三个服务端同时往手机上挤，第二个起就会报 `timeout reading session meta`
//    或 `server did not open sock` → 每个开之间歇 600ms，失败的再重试。
async function switchOrientation(next) {
  const pkgs = [...state.sessions.values()].map((w) => ({ pkg: w.pkg, label: w.label, icon: w.icon }));
  await patchConfig({ orientation: next });
  // 换了方向就是新的一轮，之前的「不支持横屏」提示要能重新弹
  state.oriWarned = false;
  if (!pkgs.length) {
    toast(next === 'landscape' ? '已切到横屏' : '已切到竖屏', 'ok');
    return;
  }
  toast(next === 'landscape' ? '切到横屏，正在重开窗口…' : '切到竖屏，正在重开窗口…');
  for (const s of [...state.sessions.values()]) {
    // 单个窗口关不掉不能拖垮整条重开流程（真机实测撞过：切横屏后只剩 1 个窗口）。
    try { await closeWindow(s.id); } catch (_) { /* 继续关下一个 */ }
  }
  await new Promise((z) => setTimeout(z, 1500));
  let fail = 0;
  for (const p of pkgs) {
    let done = false;
    for (let t = 0; t < 4 && !done; t++) {
      try {
        const sess = await call('session:create', p);
        createWindowFor(sess);
        done = true;
      } catch (err) {
        if (t === 3) { fail++; toast('重开 ' + (p.label || p.pkg) + ' 失败：' + err.message, 'err'); }
        await new Promise((z) => setTimeout(z, 900));
      }
    }
    await new Promise((z) => setTimeout(z, 600));
  }
  retileWindows();
  if (!fail) toast(next === 'landscape' ? '已切到横屏' : '已切到竖屏', 'ok');
}

function createWindowFor(sess) {
  const geo = winGeometry(sess);
  const node = el('div', 'win');
  node.dataset.id = sess.id;
  node.style.left = geo.x + 'px';
  node.style.top = geo.y + 'px';
  node.style.width = geo.w + 'px';
  node.style.height = geo.h + 'px';
  node.tabIndex = 0;

  const bar = el('div', 'win-bar');
  const iconUrl = appIconUrl(sess.icon);
  if (iconUrl) {
    const img = document.createElement('img');
    img.src = iconUrl;
    img.alt = '';
    bar.appendChild(img);
  }
  const title = el('span', 'win-title', sess.label || sess.pkg);
  bar.appendChild(title);
  const badge = el('span', 'win-badge', '连接中');
  bar.appendChild(badge);

  const actions = el('div', 'win-actions');
  const mkBtn = (title2, svg, onClick) => {
    const b = el('button', 'icon-btn');
    b.title = title2;
    b.innerHTML = svg;
    b.addEventListener('click', (e) => { e.stopPropagation(); onClick(e); });
    return b;
  };
  // 标题栏按钮精简（用户 m32979「投屏上面的那些窗口，缩放按钮有一点冗余」）。
  //
  // 原来一排最多 7 个图标：一键缩放 / 大小换档 / 原尺寸 1:1 / 小喇叭 / 剪贴板 /
  // 最小化 / 关闭 —— 三个都是「改尺寸」，四个又各管一摊，谁在干什么只能靠悬停
  // 提示去猜。现在：
  //   · 平时只有【小喇叭（真有声音才出现）+ ⋯ + ×】三个（没声音时只剩两个）
  //   · 剪贴板 / 最小化 / 关闭收进 ⋯ 菜单，点开有字
  //   · 改大小就靠拖标题栏挪位置 + 拖右下角改尺寸（用户 m33894 第 3 条：
  //     「铺满 / 1:1 / 换一档这几个都没什么用，能拖动调整大小就行」）
  // 窗口回到了自由布局（用户 m33294「退回吧 不固定窗口 我发现不对」）。
  const audioBtn = mkBtn('打开这一路的声音（同时只一路出声）',
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M11 5 6 9H3v6h3l5 4V5z"/><path d="M15.5 8.5a5 5 0 0 1 0 7"/></svg>',
    () => toggleAudio(w));
  audioBtn.classList.add('icon-btn-audio', 'hidden');
  actions.appendChild(audioBtn);
  actions.appendChild(mkBtn('更多（剪贴板、最小化、关闭）',
    '<svg viewBox="0 0 24 24" fill="currentColor"><circle cx="6" cy="12" r="1.6"/><circle cx="12" cy="12" r="1.6"/><circle cx="18" cy="12" r="1.6"/></svg>',
    (e) => showWindowMenu(w, e)));
  actions.appendChild(mkBtn('关闭', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M6 6l12 12M18 6L6 18"/></svg>', () => closeWindow(sess.id)));
  bar.appendChild(actions);

  const wrap = el('div', 'win-canvas-wrap');
  const canvas = document.createElement('canvas');
  canvas.width = sess.width || 720;
  canvas.height = sess.height || 1560;
  wrap.appendChild(canvas);

  const overlay = el('div', 'win-overlay');
  overlay.appendChild(el('div', 'spinner'));
  overlay.appendChild(el('div', '', '正在打开 ' + (sess.label || sess.pkg) + '…'));
  wrap.appendChild(overlay);

  // 锁屏幕（用户 m27779：锁屏后电脑端必须黑屏、不能操作）。
  // 放在画布之上、且不透明 —— 半透明还能看出画面轮廓，等于没挡住。
  // 显示与否由 .win.locked 控制（applyLocked 里加/删这个类）。
  const lockMask = el('div', 'win-lock');
  lockMask.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="10" width="16" height="11" rx="2"/><path d="M8 10V7a4 4 0 0 1 8 0v3"/></svg>'
    + '<div>手机锁屏了</div>'
    + '<div class="lk-sub">在手机上解锁后自动恢复</div>';
  wrap.appendChild(lockMask);

  // 隐藏的可编辑层：只为让输入法（IME）有地方组字。
  //
  // 原来窗口根节点是 tabIndex=0 的 div，浏览器**不会**在它上面启动输入法 ——
  // 组字状态根本不会进入，于是 compositionend / paste 两条中文路径全是死代码，
  // 用户拿中文输入法一个字也打不进去（2026-11-27 第三方评审指出，源码核实属实：
  // 全仓 createElement('input') 只有 askText / checkbox / 选文件三处，都不在窗口内）。
  //
  // 这里放一个 contenteditable 的元素承接 IME 组字，焦点由 focusWindow 给，
  // 不依赖点击命中，所以 pointer-events:none 不影响画布上的触摸注入。
  const ime = el('div', 'win-ime');
  ime.contentEditable = 'true';
  ime.spellcheck = false;
  ime.setAttribute('autocorrect', 'off');
  ime.setAttribute('autocapitalize', 'off');
  ime.setAttribute('aria-hidden', 'true');
  wrap.appendChild(ime);

  const resize = el('div', 'win-resize');
  node.appendChild(bar);
  node.appendChild(wrap);
  node.appendChild(resize);

  let nav = null;
  if (state.config.showNavBar) {
    nav = buildNav(sess.id);
    node.appendChild(nav);
  }

  winParent().appendChild(node);

  const w = {
    id: sess.id,
    pkg: sess.pkg,
    label: sess.label,
    icon: sess.icon,
    node,
    canvas,
    ctx: canvas.getContext('2d', { alpha: false }),
    overlay,
    badge,
    nav,
    width: sess.width || 720,
    height: sess.height || 1560,
    decoder: null,
    config: null,
    waitingKey: true,
    configuredFor: '',
    frames: 0,
    bytes: 0,
    t0: performance.now(),
    lastErr: null,
    chain: Promise.resolve(),
    minimized: false,
    zoomed: false,
    zoomSaved: null,
    streaming: false,
    // 'tile' = 靠舞台平铺摆的，重排时跟着动；'memory' = 用户拖过/缩过，别动它。
    geoSource: geo.tiled ? 'tile' : 'memory',
    // 音频：null = 这个会话没有音频通道；有对象 = 有（可能还没 configure）
    audio: null,
    audioBtn,
    audioBlocked: null,
    // 承接输入法组字的可编辑层（见上面 ime 的注释）
    ime,
    // 这块屏能不能改尺寸（flex 屏才行，见主进程 session.js 的 flexDisplay）。
    canResize: sess.canResize === true,
    // 改虚拟屏尺寸时的基准：会话刚建出来时的虚拟屏宽高。
    // 之后 resize 会改 w.width/w.height，但「窗口 vs 虚拟屏」的换算要用
    // 手机上那块屏的真实比例，所以基准单独留一份。
    vdBaseW: sess.width || 720,
    vdBaseH: sess.height || 1560,
    resizeTimer: null,
    lastVdSize: null,
    // resize 的基准：第一次量到的画布尺寸 = 虚拟屏基准尺寸对应的窗口大小。
    // 之后每次都用「当前画布 / 这个基准」算倍率，交给主进程换算虚拟屏尺寸。
    baseWinW: 0,
    baseWinH: 0,
    lastVdKey: null,
  };
  state.sessions.set(sess.id, w);

  // 新窗口如果正好赶上手机锁屏（或者本来就锁着），立刻盖黑幕 ——
  // 否则从建窗到下一次 2 秒轮询之间会露出一帧锁屏前的画面。
  if (state.locked) node.classList.add('locked');

  // resize 的基准**不在这里定**：此刻窗口还没参与布局（offsetWidth 可能还是 0
  // 或者中间的过渡值，真机实测量到 365x737），而 canvas 还是 300x150 的默认尺寸，
  // 要等第一帧到了 applyResize 才会按画幅改它。
  // 基准改到「第一帧画上去之后」定 —— 那时 canvas 的 CSS 尺寸已经是最终值，
  // 它正好等于「虚拟屏基准尺寸对应的窗口可用区」。见 decode 的 output 回调。

  // 有新窗口进来，所有靠平铺的窗口重排一次（否则新窗会叠在别人身上）。
  //
  // 还有一种情况：新窗自己带记忆位置（geoSource='memory'），而那个位置正好压在
  // 已经在场的窗口上 —— 真机实测就撞过（知乎记忆位置 2,6/556×1232 盖住平铺的
  // WPS 与钉钉）。这种情况下不再尊重记忆值，整体改成平铺，保证不重叠。
  if (geo.tiled) {
    // 用户 m33542：窗口默认按 1/3 页从左到右依次排列。
    // 所以每开一个窗口就把在场的窗口一起重新列一遍（哪怕之前被拖过），
    // 否则「第一个拖到右下、第二个落到左格」会叠在一起，也就不叫依次排列了。
    // 排完之后用户想怎么拖都行，直到再开下一个窗口。
    tileEverything();
  } else if (overlapsAny(geo, sess.id)) {
    tileEverything();
  }

  // 形态也要一起恢复（调研文档 §2.1）。顺序有讲究：先换档、再铺满 ——
  // 铺满会把 left/top/width/height 全改成舞台尺寸，反过来的话换档那一步
  // 会用铺满后的尺寸当基准，档位就不对了。
  //
  // 最小化**故意不恢复**：最小化是 `display:none`，用户点左栏 App 想打开它，
  // 结果窗口是隐形的，看起来就是「点了没反应」。这个状态记下来只为排查用。
  if (Number.isFinite(geo.scale)) {
    const idx = WIN_SCALES.findIndex((s) => Math.abs(s - geo.scale) < 0.01);
    if (idx >= 0) w.scaleIdx = idx;
  }
  if (geo.fullscreen) fillStageNow(w);

  node.addEventListener('pointerdown', () => focusWindow(w), true);
  // 双击标题栏：在「铺满舞台」和「原来的大小位置」之间来回切。
  // 虚拟屏是手机原生分辨率（1264×2800），只有铺满舞台时才接近 1:1 ——
  // 这是把手机上的小字看清楚最直接的办法（用户 m11251 第 3 条）。
  // 双击标题栏铺满：用户 m33894 第 3 条说「铺满整个舞台」没什么用、
  // 能拖动调整大小就行 —— 所以这个快捷方式也一起撤了，双击标题栏不再是陷阱。
  makeDraggable(w, bar);
  makeResizable(w, resize);
  wireCanvasInput(w);
  makeKeyboard(w);

  renderStatus();
  markRunningApps();
  syncScreenOffUI();
  focusWindow(w);

  // 先到的事件已经缓存下来了，装好就立刻消化
  const meta = state.pendingMeta.get(sess.id);
  if (meta) {
    state.pendingMeta.delete(sess.id);
    w.chain = w.chain.then(() => configureDecoder(w, meta));
  }
  const frames = state.pendingFrames.get(sess.id);
  if (frames) {    state.pendingFrames.delete(sess.id);
    for (const pkt of frames) enqueuePacket(w, pkt);
  }
  // 状态（streaming / warn / error）也可能比窗口先到，补上应用一次
  const st = state.pendingState.get(sess.id);
  if (st) {
    state.pendingState.delete(sess.id);
    applyState(w, st);
  }
  // 尺寸变化同理
  const rz = state.pendingResize.get(sess.id);
  if (rz) {
    state.pendingResize.delete(sess.id);
    applyResize(w, rz);
  }
  // 音频 CONFIG 可能比窗口先到（服务端把音频头发得很快），补一次
  const ac = state.pendingAudioConfig.get(sess.id);
  if (ac) {
    state.pendingAudioConfig.delete(sess.id);
    ensureAudioGain(w);
    if (ac.codec) w.audio.codec = ac.codec;
    w.chain = w.chain.then(() => configureAudioDecoder(w, ac));
  }
  return w;
}

function buildNav(id) {
  const nav = el('div', 'win-nav');
  const mk = (title, svg, fn) => {
    const b = el('button', 'icon-btn');
    b.title = title;
    b.innerHTML = svg;
    b.addEventListener('click', () => fn());
    return b;
  };
  // 这三个按钮的实测依据（2026-11-26 真机 Honor PPG-AN00 / Android 17 重新测过，
  // 推翻了 2026-11-25 那份 R0-6 结论）：
  //
  // 1) 返回 BACK(4)：有效。走 scrcpy 控制通道即可，知乎能从长文页退回列表页。
  //    注意：早期「BACK 无效」的判断是解析方法错的产物 —— 当时用
  //    `sed 截取 Display #N 段 + grep -m1 'u0 pkg/act'`，而段里
  //    `mLastPausedActivity: ... u0 pkg/act ...` 排在 topResumedActivity 前面，
  //    抓到的根本不是当前前台页。必须只认 `topResumedActivity=` 那一行。
  //
  // 2) ~~「全部应用」~~ 2026-11-28 已按用户 m26112 去掉（底部导航栏只留返回与重启）。
  //    左栏底部和 Win+A 都还能打开全部应用，不必在窗口里再放一份。
  //
  //    它原先替代的是「桌面」按钮：那个按钮走 Session.home → am start
  //    SecondaryDisplayLauncher，用户 m20824 报「按了就黑屏」。2026-11-27 真机
  //    逐项复核，两条路都是死的：
  //
  //    A) am start --display N 拉起那块屏的桌面：launcher 真的起来了
  //       （topResumedActivity 变成 SecondaryDisplayLauncher、窗口
  //       isReadyForDisplay=true 且有 Surface），但画布 100% 纯黑
  //       （mean 0.01 / max 0.8）。原因是副屏桌面窗口本身是
  //       fmt=TRANSPARENT + SHOW_WALLPAPER，而 SurfaceFlinger 在这块
  //       Display 的 layer 树里**没有 wallpaper 层**（dumpsys wallpaper 只有
  //       mDisplayId=0），透明背景无处合成 → 黑。这不是我们传参错，是这块
  //       虚拟屏上根本画不出桌面。
  //    B) input -d N keyevent 3（HOME，带屏号）：frames 1851 → 1851、
  //       topResumedActivity 不变，**连按键都没送进去**。（对照：同样写法的
  //       keyevent 4 BACK 能让 frames 涨、画面变化，说明 input -d 本身通，
  //       只是 HOME 在这块屏上没有接收者 —— 屏上没有注册 HOME intent 的
  //       前台任务管理器。）
  //    另外 com.hihonor.magicvoice 的 SecondaryDisplayLauncher 直接
  //    SecurityException（第三方应用不许起它），FallbackHome 也不动画面。
  //
  //    结论：这块虚拟屏**没有可用的桌面**，所以这里当时改成了「全部应用」按钮；
  //    后来用户 m26112 说「底部那个全部 app 按钮没有必要」，干脆去掉 ——
  //    左栏底部的「全部应用」和 Win+A 都是入口，窗口里不必再放一个。
  //
  // 3) 最近任务 APP_SWITCH(187)：虚拟屏上**没有任何实现**，所以不给按钮。
  //    adb input -d N keyevent 187 / --longpress / MENU / 连按两次 / 底部上滑
  //    （快滑 + 800ms 慢滑）/ scrcpy 控制通道 / am start 各种 RecentsActivity
  //    全部无效：Honor 的 mRecentsComponent 虽然在 pm 里查得到，但 am start
  //    报 "Activity class does not exist"。与其放一个点了没反应的按钮，不如不放。
  nav.appendChild(mk('返回', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M15 5l-7 7 7 7"/></svg>', () => sendInput(id, 'back')));
  // 桌面：2026-12-01 加回来过一版，当天又按用户 m31748 去掉了。
  //
  // 用户原话：「怎么又加上回到桌面这个按钮了，回到桌面后只显示壁纸，而且不能
  // 返回 app，之前是删掉的」。加回来的依据是 §三十四 复测过 `op:'home'` 之后
  // 画布 mean 57.8 → 157.3（不再是纯黑），但那只证明「画面能出来」，**证明不了
  // 回得去**：那块虚拟屏上是 SecondaryDisplayLauncher，它没有「最近任务」，
  // 也没有任何方式把之前那个 App 重新拉到前台（§三十四 第 6 节已确认虚拟屏
  // 没有 recents 实现）。于是按下桌面 = 用户唯一的入口被扫掉，只能点「重启 App」
  // 从头来。**画面能显示不等于这条路可用** —— 这是加按钮时漏考虑的一环。
  nav.appendChild(mk('重启 App', '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M20 11a8 8 0 1 0-2.3 5.7"/><path d="M20 5v6h-6"/></svg>', () => sendInput(id, 'restartApp')));
  return nav;
}

/**
 * 把承接组字的可编辑层挪到用户刚点的地方。
 *
 * 为什么必须挪：Windows 的中文输入法把候选词条画在**光标所在位置**，
 * 而 .win-ime 一直是窗口左上角 1×1 的透明点（style.css:445）。于是用户
 * 在画面中间点进搜索框、敲拼音，候选词条出现在窗口左上角 —— 离视线十几厘米，
 * 用户只会看到「桌面端打了拼音什么都没发生」，自然报「不能输入中文」。
 * （2026-11-27 用户 m20824 第 2 条。真机配合画布截图确认：注入层本身是通的，
 *  搜索框里确实收到了「qqqwww中文测试」。）
 *
 * 坐标系：.win-ime 是绝对定位在 .win-canvas-wrap 里的，所以要用
 * canvas 的 getBoundingClientRect 换算到 wrap 内坐标。
 */
function moveIme(w, clientX, clientY) {
  if (!w.ime) return;
  const wrap = w.ime.parentElement;
  if (!wrap) return;
  const wr = wrap.getBoundingClientRect();
  let x = clientX - wr.left;
  let y = clientY - wr.top;
  // 夹在可视区内：候选条会向右下方展开，贴边时往里收一点
  x = Math.max(0, Math.min(x, wr.width - 2));
  y = Math.max(0, Math.min(y, wr.height - 2));
  w.ime.style.left = Math.round(x) + 'px';
  w.ime.style.top = Math.round(y) + 'px';
}

function focusWindow(w) {
  for (const other of state.sessions.values()) other.node.classList.toggle('focused', other === w);
  w.node.style.zIndex = String(++zTop);
  state.focusedId = w.id;
  // 焦点交给窗口里的可编辑层，不是根节点。
  //
  // 根节点是 tabIndex=0 的 div，浏览器不会在它上面启动输入法，用户切中文输入法
  // 打了个寂寞（2026-11-27 第三方评审 P0-1）。可编辑层拿到焦点后 IME 就会组字，
  // compositionend 才有 e.data。
  try {
    (w.ime || w.node).focus({ preventScroll: true });
  } catch (_) { try { w.node.focus(); } catch (__) { /* ignore */ } }

  // 焦点会再被浏览器抢走一次，这里补回来。
  //
  // 2026-11-28 实测：点画布之后 document.activeElement 是 `div.win`（className
  // 是 "win focused"），不是 `.win-ime`。原因是 mousedown 的**默认动作**在事件
  // 派发结束之后才跑，它会把焦点挪到点击目标最近的可聚焦祖先 —— canvas 不可聚焦，
  // 于是落到 tabIndex=0 的窗口根节点上，把上面刚给 .win-ime 的焦点顶掉。
  //
  // 焦点不在可编辑元素上，浏览器就不启动输入法，`input` 事件也一个都不来 ——
  // 用户看到的就是「英文中文全都打不进去」。所以这里排一个 0ms 的补丁，等默认
  // 动作跑完再把焦点抢回 .win-ime。
  clearTimeout(w.focusTimer);
  w.focusTimer = setTimeout(() => {
    if (state.focusedId !== w.id) return;
    const a = document.activeElement;
    if (a === w.ime) return;
    // 用户自己把焦点放进真正的输入框（对话框、搜索框）时不要抢
    if (a && /^(INPUT|TEXTAREA|SELECT)$/.test(a.tagName)) return;
    try { (w.ime || w.node).focus({ preventScroll: true }); } catch (_) { /* ignore */ }
  }, 0);
}

// 恢复一个被最小化的窗口并聚焦（点 App 图标来回切、点右缘图标都走这里）。
function restoreWindow(w) {
  if (!w || !w.node) return;
  w.node.classList.remove('minimized');
  w.minimized = false;
  rememberGeometry(w);
  focusWindow(w);
  renderStatus();
  syncScreenOffUI();
}

function toggleMinimize(node) {
  node.classList.toggle('minimized');
  const w = state.sessions.get(node.dataset.id);
  if (w) {
    w.minimized = node.classList.contains('minimized');
    // 最小化也是一种形态，关掉再开要能回到最小化（调研文档 §2.1）
    rememberGeometry(w);
  }
  renderStatus();
  // 最小化之后窗口是 display:none，桌面上就再也看不见它了 —— 必须让右缘那个
  // 恢复入口露面，否则用户点完「最小化」这个窗口就彻底失联，只能关掉重开。
  // （2026-11-27 实测：最小化后 dockItems=0、swappable=[]、窗口 offsetParent===null，
  //   Alt+Tab 也换不回来。syncScreenOffUI 里统一算「还有没有藏起来的窗口」。）
  syncScreenOffUI();
  if (w && w.minimized) toast('已最小化「' + (w.label || w.pkg) + '」，会话还在跑；点右缘的图标恢复', 'ok');
}

/**
 * 一键缩放：在大尺寸与紧凑尺寸之间切换（CarPlus 画面设置里的「悬浮窗一键缩放」）。
 *
 * 只改**窗口在桌面上的显示大小**，不动虚拟屏分辨率 —— 两者混用正是早先
 * A3 那个 bug（把窗口像素当成虚拟屏宽高传给了 scrcpy-server）。视频帧是
 * 按虚拟屏分辨率解码、再由 CSS 缩放到元素上的，所以改元素尺寸不会重配解码器。
 */
/**
 * 铺满舞台 / 还原。
 *
 * 为什么要这个：虚拟屏是手机原生分辨率（本机 1264×2800），窗口默认按舞台
 * 八成开，理论上接近 1:1；但用户一旦拖小或点了「一键缩放」，画面就会被降
 * 采样成 3 倍多，手机上的小字立刻糊（用户 m11251 第 3 条）。双击标题栏
 * 直接铺满，是最快的「看清楚」手段。
 */
function toggleFillStage(w) {
  if (!w || !w.node) return;
  const node = w.node;
  if (w.fillSaved) {
    const s = w.fillSaved;
    w.fillSaved = null;
    node.style.left = s.left;
    node.style.top = s.top;
    node.style.width = s.width;
    node.style.height = s.height;
    node.classList.remove('filled');
    w.zoomed = false;
    rememberGeometry(w);
    // 铺满时把虚拟屏放大了，还原窗口也要把它收回来（syncVdSize 会算倍率）
    syncVdSize(w);
    toast('已还原窗口大小');
    return;
  }
  fillStageNow(w);
  focusWindow(w);
  rememberGeometry(w);
  toast('已铺满，再双击标题栏还原', 'ok');
}

/**
 * 铺满这一步本身（不带提示、不抢焦点），供「双击标题栏」和「重开窗口时恢复
 * 上次是铺满的」两条路共用。
 *
 * 为什么要抽出来：恢复上次状态发生在建窗过程中，那时候弹 toast 会盖住
 * 「正在打开…」的遮罩，focusWindow 也还没到该抢焦点的时候。
 */
function fillStageNow(w) {
  if (!w || !w.node) return;
  const node = w.node;
  // 铺满前先清掉「一键缩放」的状态，否则再点缩放会用错的基准
  if (w.zoomed) {
    w.zoomed = false;
    w.zoomSaved = null;
    node.classList.remove('zoomed');
  }
  // **只在第一次铺满时记还原点**。这条会被反复调用：铺满会把虚拟屏放大，
  // 服务端回一条新 meta，applyResize 见到 fillSaved 又调一次 —— 第二次要是
  // 照样覆盖 fillSaved，存下来的就是「已经铺满」的几何，还原时窗口纹丝不动
  // （真机实测：双击还原后窗口还是 1140x1290）。
  if (!w.fillSaved) {
    w.fillSaved = {
      left: node.style.left, top: node.style.top,
      width: node.style.width, height: node.style.height,
    };
  }
  node.style.left = '0px';
  node.style.top = '0px';
  // 尺寸取「真正装窗口的那个容器」的内宽高。
  // 坑：`winParent()` 在 `#win-area` 量不到尺寸时会退回 `#stage`
  // （例如刚关掉一个窗口、`#win-area` 还没恢复的那一瞬），
  // 而 `#stage` 的 clientWidth/clientHeight **含 26/28px 的内边距** ——
  // 直接拿它当宽高，铺满后窗口比舞台大一圈，右边和下边被 `overflow:hidden`
  // 裁掉（实测出现 1280×1122 对 1254×1094）。所以退回 `#stage` 时改用
  // `stageBounds()`（已经扣掉 padding）。
  const area = winParent();
  let bw;
  let bh;
  if (area && area.id === 'win-area' && area.clientWidth > 0) {
    bw = area.clientWidth;
    bh = area.clientHeight;
  } else {
    const b = stageBounds();
    bw = b.w;
    bh = b.h;
  }
  node.style.width = bw + 'px';
  node.style.height = bh + 'px';
  node.classList.add('filled');
  // 铺满 = 想要尽可能大的虚拟屏（CarPlus 的 calcFullScreenSize 那一档）。
  // 以前这里直接 return（「铺满跟虚拟屏尺寸无关」），但铺满恰恰是最该放大的
  // 时候：窗口占满舞台、画布还按手机比例居中，剩下的余量全部浪费成降采样。
  syncVdSize(w);
}

/**
 * 原尺寸 1:1：把画布按解码帧的原始像素铺开，窗口装不下的部分在窗口内滚动。
 *
 * 为什么要这个：画面清晰度只取决于「画布 CSS 尺寸 / 帧像素尺寸」这个比值。
 * 帧是手机原生分辨率（本机 1264×2800），窗口按舞台八成开时约 2.5 倍降采样，
 * 手机上的小字就已经发虚；再点「一键缩放」变 3.6 倍，字基本糊成一团
 * （用户 m11251 第 3 条）。1:1 是唯一能保证每个像素都落在屏幕上的形态。
 *
 * 只改 CSS 尺寸，不动 canvas.width/height（那是解码缓冲区，改了要重配解码器，
 * 还会让触摸映射算错）。
 */
function toggleActualSize(w) {
  if (!w || !w.node || !w.canvas) return;
  const node = w.node;

  // 1:1 退出：把进入前的几何原样还回去。
  //
  // 2026-12-01 用户 m31445 第 3 条：「退出 1:1 的时候这个窗口没有复原，
  // 内容复原了」。原因是进入时先清掉了 filled/zoomed 的标记却**没有还原它们的
  // 尺寸**，于是记下来的「还原基准」是那个被铺满/缩小过的几何 —— 退出时等于
  // 把窗口还成铺满的大小。现在进入前先把基态规整好，再记基准。
  if (w.actualSize) {
    w.actualSize = false;
    node.classList.remove('actual');
    w.canvas.style.width = '';
    w.canvas.style.height = '';
    if (w.actualSaved) {
      const s = w.actualSaved;
      w.actualSaved = null;
      if (s.left) node.style.left = s.left;
      if (s.top) node.style.top = s.top;
      if (s.width) node.style.width = s.width;
      if (s.height) node.style.height = s.height;
    }
    clampToStage(w);
    rememberGeometry(w);
    toast('已还原缩放显示');
    return;
  }

  // 进入 1:1 之前：先把「铺满 / 缩小」这两个形态还原成它们各自的基准几何，
  // 否则下面记下来的 actualSaved 是错的。
  if (w.fillSaved) {
    const s = w.fillSaved;
    w.fillSaved = null;
    node.classList.remove('filled');
    if (s.left) node.style.left = s.left;
    if (s.top) node.style.top = s.top;
    if (s.width) node.style.width = s.width;
    if (s.height) node.style.height = s.height;
  }
  if (w.zoomed) {
    const s = w.zoomSaved || {};
    w.zoomed = false;
    w.zoomSaved = null;
    node.classList.remove('zoomed');
    if (s.left) node.style.left = s.left;
    if (s.top) node.style.top = s.top;
    if (s.width) node.style.width = s.width;
    if (s.height) node.style.height = s.height;
  }

  // 记下当前几何，退出 1:1 时原样还回去
  w.actualSaved = {
    left: node.style.left, top: node.style.top,
    width: node.style.width, height: node.style.height,
  };

  // 1:1 **让窗口长到装得下**（用户 m31748 第 2 条：「显示窗口没有跟着一直扩大」）。
  //
  // 上一版为了修「变横条」把窗口尺寸完全冻住了，结果画布 1264×2800 塞在一个
  // 285×631 的小窗里，横竖都要滚，用户只看到「点了没变大」。
  // 现在按画布原始像素反算窗口该多大：宽 = 帧宽/DPR、高 = 帧高/DPR + 标题栏 + 导航栏，
  // 再被舞台可用区封顶（宽高都放不下时至少把宽吃满，纵向再滚）。
  //
  // 「原始像素」必须按系统缩放折算：Windows 125% 时 CSS 像素比物理像素大，
  // 画布按 1264 CSS px 画会被系统再插值一次，反而不锐利。CSS 尺寸取
  // `帧像素 / devicePixelRatio` —— 这样每个画面像素正好落在屏幕的一个物理像素上。
  const nw = w.canvas.width || w.width || 720;
  const nh = w.canvas.height || w.height || 1560;
  const dpr = Math.max(1, Number(window.devicePixelRatio) || 1);
  const cssW = Math.round(nw / dpr);
  const cssH = Math.round(nh / dpr);
  w.canvas.style.width = cssW + 'px';
  w.canvas.style.height = cssH + 'px';
  node.classList.add('actual');
  w.actualSize = true;

  // 标题栏 38 + 导航栏 34（与 style.css 的 .win-bar / .win-nav 高度一致）。
  // 不扣这两条的话窗口永远差 72px，画布底部必然出现一条滚动。
  const CHROME = 38 + 34;
  // 纵向要滚动时，Windows 那条竖滚动条会吃掉 17px 宽度：窗口按画布宽 1:1 给足之后
  // 可视区只剩 1264-17，反而多出一条横向滚动条（实测 wins 1264 / client 1247），
  // 横向那条又把高度再吃掉 17。所以宽要多留这一条滚动条的余量。
  const SCROLLBAR_W = 20;
  const b = stageBounds();
  const needScrollY = cssH + CHROME > b.h;
  const wantW = Math.min(cssW + (needScrollY ? SCROLLBAR_W : 0), b.w);
  const wantH = Math.min(cssH + CHROME, b.h);
  // 中心点不动，只长个子（和换档按钮同一套心智，窗口不会突然跑到别处）
  const cx = (parseInt(node.style.left, 10) || 0) + node.offsetWidth / 2;
  const cy = (parseInt(node.style.top, 10) || 0) + node.offsetHeight / 2;
  node.style.width = Math.max(220, Math.round(wantW)) + 'px';
  node.style.height = Math.max(240, Math.round(wantH)) + 'px';
  node.style.left = Math.round(Math.max(b.x, Math.min(b.x + b.w - wantW, cx - wantW / 2))) + 'px';
  node.style.top = Math.round(Math.max(b.y, Math.min(b.y + b.h - wantH, cy - wantH / 2))) + 'px';
  clampToStage(w);
  focusWindow(w);
  // 不写回记忆：1:1 是个临时视图，别把「现在这个大小」当成用户的窗口尺寸
  const fits = cssW <= b.w && cssH + CHROME <= b.h;
  toast(fits
    ? '已按手机原始像素显示（每像素对应屏幕一像素），整个画面都在窗口里'
    : '已按手机原始像素显示；窗口装不下的部分可以滚动（或把「日历」收起来腾地方）', 'ok');
}

function toggleZoom(w) {
  if (!w) return;
  const el2 = w.node;
  // 1:1 显示状态下点缩放：先退出 1:1，否则画布会被固定像素尺寸撑着不动
  if (w.actualSize) {
    w.actualSize = false;
    w.actualSaved = null;
    el2.classList.remove('actual');
    if (w.canvas) { w.canvas.style.width = ''; w.canvas.style.height = ''; }
  }
  if (!w.zoomed) {
    // 记下当前几何，恢复时原样还回去
    w.zoomSaved = {
      left: el2.style.left, top: el2.style.top,
      width: el2.style.width, height: el2.style.height,
    };
    // 紧凑尺寸：保持在原位置附近，宽高各缩到 62%
    const cw = Math.max(240, Math.round(el2.offsetWidth * 0.62));
    const ch = Math.max(260, Math.round(el2.offsetHeight * 0.62));
    el2.style.width = cw + 'px';
    el2.style.height = ch + 'px';
    el2.classList.add('zoomed');
    w.zoomed = true;
    toast('已缩小，再点放大', 'ok');
  } else {
    const s = w.zoomSaved || {};
    el2.style.left = s.left || el2.style.left;
    el2.style.top = s.top || el2.style.top;
    el2.style.width = s.width || '';
    el2.style.height = s.height || '';
    el2.classList.remove('zoomed');
    w.zoomed = false;
    w.zoomSaved = null;
    toast('已放大', 'ok');
  }
}

/**
 * 一键隐藏所有窗口（CarPlus 的「一键隐藏」）。
 *
 * 和「最小化」不同：这里用 display:none 藏起来但**不关会话** —— 虚拟屏、
 * 解码、输入通道全都还活着，再点一次原样回来。这正是「App 在后台继续跑」
 * 的核心体验：手机前台不受影响，电脑上一个都不占地方。
 */
function hideAllWindows() {
  const all = [...state.sessions.values()];
  if (!all.length) return false;
  let n = 0;
  for (const w of all) {
    w.node.dataset.hiddenByUser = w.node.classList.contains('hidden') ? '0' : '1';
    if (!w.node.classList.contains('hidden')) n++;
    w.node.classList.add('hidden');
  }
  state.allHidden = true;
  renderStatus();
  syncScreenOffUI();
  // 窗口全藏起来之后桌面右缘留一个小图标，不然用户找不到回来的路
  const dock = $('hidden-dock');
  if (dock) {
    const cnt = $('hidden-count');
    if (cnt) cnt.textContent = String(n || all.length);
    dock.classList.remove('hidden');
  }
  toast('已隐藏 ' + (n || all.length) + ' 个窗口，会话还在跑；点右缘的图标恢复', 'ok');
  return true;
}

function restoreAllWindows() {
  let n = 0;
  let last = null;
  for (const w of state.sessions.values()) {
    let touched = false;
    if (w.node.classList.contains('hidden')) {
      w.node.classList.remove('hidden');
      touched = true;
    }
    // 最小化的也要捞出来：右缘图标是它们唯一的恢复入口，只处理 .hidden
    // 等于点了没反应（2026-11-27 实测）。
    if (w.minimized || w.node.classList.contains('minimized')) {
      w.node.classList.remove('minimized');
      w.minimized = false;
      touched = true;
    }
    if (touched) { n++; last = w; }
  }
  state.allHidden = false;
  // 恢复完给最后一个焦点，用户能立刻接着操作（不然焦点可能落在被藏起来的旧窗口上）
  if (last) focusWindow(last);
  renderStatus();
  syncScreenOffUI();
  const dock = $('hidden-dock');
  if (dock) dock.classList.add('hidden');
  if (n) toast('已恢复 ' + n + ' 个窗口', 'ok');
  return n > 0;
}

function toggleHideAll() {
  if (state.allHidden) restoreAllWindows();
  else hideAllWindows();
}

// ---------------------------------------------------------------------------
// 桌面级快捷键（调研文档 §2.3：照抄 DeX / 华为电脑模式 / 小米工作台三家的交集）
//
// 为什么必须做：这些键在窗口里按下去会被 makeKeyboard 吃掉，当成手机上的按键
// 发给虚拟屏 —— 用户在电脑上按 Alt+Tab 想切窗口，结果手机 App 收到了一个
// 「TAB」。所以要在**捕获阶段**先拦下来，且只在没有输入框/对话框抢焦点时生效。
//
// 只用三家里至少两家都有、且不跟 Windows 系统键冲突的那些：
//   Alt+Tab        窗口轮换（Win+Tab 被系统占着，不能用）
//   Ctrl+W         关掉当前窗口（不是关程序）
//   Win            打开全部应用（Win 单独按被系统开始菜单占用，所以用 Win+A）
//   Win+D          全部隐藏 / 恢复（跟 Windows 的「显示桌面」同义）
//   Win+←/→        窗口靠左半屏 / 靠右半屏
//   Win+↑          铺满舞台；Win+↓ 还原
// ---------------------------------------------------------------------------

// 焦点在可输入元素里时，所有桌面快捷键都让路（用户是真的在打字）
function typingTarget() {
  const a = document.activeElement;
  if (!a) return false;
  // 窗口里那个承接输入法的可编辑层不算「在打字」。
  //
  // 它永远是 contenteditable（否则输入法不启动，见 createWindowFor 里 ime 的注释），
  // 而 focusWindow 又把焦点交给它 —— 若在这里判 true，Alt+Tab / Ctrl+W / Win+D
  // 就全废了。它是我们自己的输入通道，不是用户的输入框。
  if (a.classList && a.classList.contains('win-ime')) return false;
  const tag = (a.tagName || '').toUpperCase();
  if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT') return true;
  if (a.isContentEditable) return true;
  // 模态输入框（新建文件夹那种）是临时插进来的 .ask-mask 节点，存在就说明开着
  if (document.querySelector('.ask-mask')) return true;
  return false;
}

// 侧边/整块浮层开着时（抽屉、设置、连接面板、全部应用），除了开关它们的键，
// 其余快捷键让路 —— 否则 Alt+Tab 会在你看着设置页时把窗口换掉。
// 判据是各自的显示类：这些都是「平时在 DOM 里、加了 .show 才出现」。
function overlayOpen() {
  for (const id of ['file-drawer', 'settings', 'connect-dialog', 'app-library']) {
    const n = $(id);
    if (n && n.classList.contains('show')) return true;
  }
  return false;
}

// 按 zIndex 从高到低取「可以切换的」窗口（隐藏的、最小化的不参与）
function swappableWindows() {
  return [...state.sessions.values()]
    .filter((w) => w.node && !w.minimized
      && !w.node.classList.contains('minimized')
      && !w.node.classList.contains('hidden'))
    .sort((a, b) => (parseInt(b.node.style.zIndex, 10) || 0) - (parseInt(a.node.style.zIndex, 10) || 0));
}

function focusedWindow() {
  if (state.focusedId) {
    const w = state.sessions.get(state.focusedId);
    if (w && w.node) return w;
  }
  const list = swappableWindows();
  return list.length ? list[0] : null;
}

function cycleWindows(back) {
  const list = swappableWindows();
  if (list.length < 2) {
    if (list.length === 1) focusWindow(list[0]);
    return;
  }
  const cur = focusedWindow();
  const at = cur ? list.indexOf(cur) : -1;
  const next = list[(at + (back ? -1 : 1) + list.length * 2) % list.length];
  if (next) {
    // 从「最小化/隐藏」里捞出来的窗口要先恢复可见，否则焦点给了一个看不见的窗
    next.node.classList.remove('minimized');
    next.minimized = false;
    focusWindow(next);
    toast('「' + (next.label || next.pkg) + '」', 'ok');
  }
}

// 半屏：靠左 / 靠右。铺满状态下先还原，否则 fillSaved 会把半屏盖回去。
/**
 * 窗口里给画面用的可用区（裁掉标题栏与底部导航栏）。
 *
 * 为什么不用 `canvas.clientWidth`：canvas 只在收到第一帧之后才被
 * applyResize 按画幅改尺寸，建窗那一刻它还是 300x150 的默认值 ——
 * 真机实测把 resize 基准记成了 363x164（正好是 300x150 减去边距的怪数），
 * 之后所有倍率都算歪。窗口尺寸一建出来就是确定的，拿它推算才靠谱。
 */
function canvasArea(w) {
  if (!w || !w.node) return { w: 0, h: 0 };
  const outerW = w.node.offsetWidth;
  const outerH = w.node.offsetHeight;
  if (!outerW || !outerH) return { w: 0, h: 0 };
  const bar = 38;                                   // .win-bar 固定高
  const nav = (w.node.classList.contains('actual') || !w.nav ||
    w.nav.classList.contains('hidden')) ? 0 : 34;   // .win-nav 固定高
  return { w: Math.max(1, outerW), h: Math.max(1, outerH - bar - nav) };
}

/**
 * 窗口尺寸变了以后，把新尺寸同步给手机上的虚拟屏（CarPlus 式「调整画面大小」）。
 *
 * 和「只是把画面缩一缩」不同：这条会真的让服务端调
 * `virtualDisplay.resize(w, h, dpi)`，dpi 不动、像素变，所以 App 拿到的
 * dp（= 像素 / (dpi/160)）跟着变，会真的重新排版 —— 这才有「像桌面」的观感。
 * 只有 flex 屏能做（主进程 Session.resizeDisplay 会自己拦非 flex）。
 *
 * 为什么直接把「窗口像素」当「虚拟屏像素」：
 *   画面的清晰度只取决于「画布 CSS 尺寸 / 帧像素尺寸」这个比值。两者相等
 *   就是 1:1，每个手机像素正好落在屏幕一个像素上，字最清楚。窗口拖大时
 *   虚拟屏跟着变大，App 也真的按更大的屏幕重新排版 —— CarPlus 的
 *   calcDisplaySize 是同一套思路（车机端算好目标尺寸发给手机）。
 *
 * 两个必须的处理：
 *  1) **防抖 400ms**。拖拽手柄 pointermove 每帧都改窗口尺寸，每帧发一次 resize
 *     会让服务端不停重配编码器，画面全花。等手停再发。
 *  2) **尺寸夹取在主进程**（display-size.js）：窗口拖太小/太大时不能照搬，
 *     否则 App 排版崩掉或白烧编码器。主进程会返回实际用的尺寸（scaled）。
 */
function syncVdSize(w, opts = {}) {
  if (!w || !w.node || !w.canResize) return;
  // 铺满也参与：窗口占满舞台就是「尽量大」，让虚拟屏涨到倍率上限，
  // 字最清楚（画布仍按手机比例居中，不拉伸）。倍率上限由主进程夹。
  if (state.config.resizeDisplay !== true) return;
  clearTimeout(w.resizeTimer);
  const delay = Number.isFinite(opts.delay) ? opts.delay : 400;
  w.resizeTimer = setTimeout(() => {
    const area = canvasArea(w);
    if (!area.w || !area.h) return;
    const cw = area.w;
    const ch = area.h;
    // 基准由建窗时定下（见 createWindowFor）。这里只兜底：万一那时窗口还没
    // 参与布局，就用这次量到的补上，并且这一轮不发 resize —— 本来就是基准，
    // 发了也是白改一次虚拟屏。
    if (!w.baseWinW || !w.baseWinH) {
      w.baseWinW = cw;
      w.baseWinH = ch;
      return;
    }
    const key = cw + 'x' + ch;
    if (w.lastVdKey === key) return;
    w.lastVdKey = key;
    // 标一下「下一条 meta 是我们自己 resize 换来的」：applyResize 见到它就
    // 不去重算窗口几何，否则用户刚拖好的尺寸会被按新画幅改回去。
    w.selfResize = true;
    call('session:input', {
      id: w.id,
      op: 'resize',
      arg: { baseWinW: w.baseWinW, baseWinH: w.baseWinH, winW: cw, winH: ch },
    }).then((r) => {
      if (!r) return;
      if (r.ok === false && r.reason === 'not-flex') {
        // 不是 flex 屏（开关刚打开、老会话还在）：不再重试，免得每次拖都刷屏
        w.canResize = false;
        toast('这一路不是可调尺寸的屏，窗口只缩放画面', 'warn');
        return;
      }
      w.lastVdSize = { width: r.width, height: r.height };
    }).catch((e) => {
      w.lastVdKey = null;
      console.warn('同步虚拟屏尺寸失败：' + e.message);
    });
  }, delay);
}

function snapHalf(w, side) {
  if (!w || !w.node) return;
  // 窗口固定在格子里（用户 m34881 选 A 方案），半屏会把格子体系打乱。
  if (GRID_LOCKED) {
    toast('窗口按列自动排布，不能拖到半屏', 'ok');
    return;
  }
  if (w.fillSaved) toggleFillStage(w);
  // 用 stageBounds 而不是 stageBox：半屏要真的贴到视觉边缘（用户 m27676 第 2 条）。
  // stageBox 扣了 26/28px 的平铺余量，用它会让两半之间空出一大块。
  const box = stageBounds();
  const gap = 8;
  const halfW = Math.max(220, Math.round((box.w - gap) / 2));
  const h = Math.round(box.h);
  w.node.style.left = (side === 'left' ? box.x : box.x + halfW + gap) + 'px';
  w.node.style.top = box.y + 'px';
  w.node.style.width = halfW + 'px';
  w.node.style.height = h + 'px';
  w.userSized = true;
  w.geoSource = 'memory';
  w.scaleIdx = null;
  rememberGeometry(w);
  syncVdSize(w);
}

function toggleFillFocused() {
  const w = focusedWindow();
  if (w) toggleFillStage(w);
}

function closeFocused() {
  const w = focusedWindow();
  if (w) closeWindow(w.id);
}

/**
 * 返回 true 表示这个键被桌面层消费掉了（不要再往手机发）。
 * 返回 false 就让事件继续走原来的路（窗口注入 / 输入框）。
 */
function handleDesktopShortcut(e) {
  const win = e.metaKey;      // 电脑上 Win 键 = metaKey
  const alt = e.altKey;
  const ctrl = e.ctrlKey;
  const key = (e.key || '').toLowerCase();

  // Win+A：全部应用。这条要放在所有「让路」判断之前 —— 它既是那个浮层的开关，
  // 打开时会自动把焦点放进搜索框，于是 typingTarget() 变真、再按一次就关不掉了。
  // 实测踩过：键盘打开全部应用之后，Win+A / Win+D / Ctrl+W 全部失效。
  if (win && !ctrl && !alt && key === 'a') {
    if ($('app-library').classList.contains('show')) closeLibrary();
    else openLibrary();
    return true;
  }

  if (typingTarget()) return false;

  // 抽屉 / 设置 / 连接面板 / 全部应用开着时，其余快捷键让路
  if (overlayOpen()) return false;

  // Alt+Tab / Alt+Shift+Tab：窗口轮换
  if (alt && !ctrl && key === 'tab') {
    cycleWindows(e.shiftKey);
    return true;
  }

  // Win+D：全部隐藏 / 恢复
  if (win && !ctrl && !alt && key === 'd') {
    toggleHideAll();
    return true;
  }

  // Ctrl+W：关当前窗口（只关这一路投屏，不退出程序）
  if (ctrl && !win && !alt && key === 'w') {
    closeFocused();
    return true;
  }

  // Win+← / →：半屏
  if (win && !ctrl && !alt && (key === 'arrowleft' || key === 'arrowright')) {
    const w = focusedWindow();
    if (w) snapHalf(w, key === 'arrowleft' ? 'left' : 'right');
    return true;
  }

  // Win+↑ 铺满 / Win+↓ 还原
  if (win && !ctrl && !alt && (key === 'arrowup' || key === 'arrowdown')) {
    toggleFillFocused();
    return true;
  }

  return false;
}

// —— 窗口位置的两条铁律（用户 m27676 第 2 条）——
//
// 「还有页面边缘没有边界 窗口可以到页面里面去了」实测是两个 bug：
//   1) 左边写的是 `Math.max(-w.offsetWidth + 60, …)` —— 允许拖出屏幕 90%，
//      只留 60px 露着。窗口一旦被拖到那里，标题栏上的按钮就点不到了。
//   2) #stage 自己有 padding: 16px 12px 12px 14px，而 .win 的 left/top 是相对
//      **padding 盒**算的 —— 所以 left:0 其实贴在 padding 内侧，跟视觉边缘
//      差着 14px，看起来「没有边界」。
//
// 这里把可用矩形算一次（stageBounds），拖动/新建/吸附全用它，不再各写一套。
// 返回值是「相对 .win 的定位父级（#stage 的 padding 盒）的可用左上角与宽高」。
function stageBounds() {
  const stage = winParent();
  if (!stage) return { x: 0, y: 0, w: window.innerWidth, h: window.innerHeight };
  const cs = getComputedStyle(stage);
  const pl = parseFloat(cs.paddingLeft) || 0;
  const pr = parseFloat(cs.paddingRight) || 0;
  const pt = parseFloat(cs.paddingTop) || 0;
  const pb = parseFloat(cs.paddingBottom) || 0;
  // 扣掉 padding 之后剩下的才是真正能摆窗口的区域。
  // left/top 是相对 padding 盒左上角（padding 之外那一圈），所以起点要 ≥ 0 表示
  // 贴着 padding 内沿；终点 = clientWidth - pl - pr。
  return {
    x: 0,
    y: 0,
    w: Math.max(240, stage.clientWidth - pl - pr),
    h: Math.max(280, stage.clientHeight - pt - pb),
  };
}

// 把窗口夹进 stageBounds：整窗都在里面，不留半截在外。
function clampToStage(w) {
  const b = stageBounds();
  const ww = w.node.offsetWidth || 240;
  const wh = w.node.offsetHeight || 260;
  const maxX = Math.max(0, b.w - ww);
  const maxY = Math.max(0, b.h - wh);
  const x = Math.max(b.x, Math.min(maxX, parseInt(w.node.style.left, 10) || 0));
  const y = Math.max(b.y, Math.min(maxY, parseInt(w.node.style.top, 10) || 0));
  w.node.style.left = x + 'px';
  w.node.style.top = y + 'px';
  return { x, y };
}

// 吸附：拖到离舞台边缘 12px 以内就贴上去。
// 只贴四边（左/右/上/下），不做半屏 —— 半屏是 Win+←/→ 的语义，
// 拖动时自动半屏会让人「随手一拖窗口就变一半大」，很烦。
const SNAP_PX = 12;
function snapToEdges(w, x, y) {
  const b = stageBounds();
  const ww = w.node.offsetWidth || 240;
  const wh = w.node.offsetHeight || 260;

  // 邻居：除自己以外、还看得见的窗口（最小化/铺满的不参与）
  const others = [];
  for (const o of state.sessions.values()) {
    if (!o || o === w || !o.node || o.minimized || o.fillSaved) continue;
    others.push({
      x: parseInt(o.node.style.left, 10) || 0,
      y: parseInt(o.node.style.top, 10) || 0,
      w: o.node.offsetWidth,
      h: o.node.offsetHeight,
    });
  }

  // 横向候选：舞台两条边 + 每个邻居的四条对齐线。
  // 吸附只认同一条带上的邻居（纵向有交集），否则隔着一行也会被拉过去。
  let nx = x;
  let snapped = false;
  let bestD = SNAP_PX + 1;
  const takeX = (v, need) => {
    const d = Math.abs(v - x);
    if (d > SNAP_PX || d >= bestD) return;
    if (need && !(y + wh > need.y + 1 && need.y + need.h > y + 1)) return;
    bestD = d;
    nx = v;
    snapped = true;
  };
  takeX(b.x, null);
  takeX(b.w - ww, null);
  for (const o of others) {
    takeX(o.x - ww, o);      // 我的右边贴上它的左边
    takeX(o.x + o.w, o);     // 我的左边贴上它的右边
    takeX(o.x, o);           // 左边对齐
    takeX(o.x + o.w - ww, o); // 右边对齐
  }

  let ny = y;
  bestD = SNAP_PX + 1;
  const takeY = (v, need) => {
    const d = Math.abs(v - y);
    if (d > SNAP_PX || d >= bestD) return;
    if (need && !(x + ww > need.x + 1 && need.x + need.w > x + 1)) return;
    bestD = d;
    ny = v;
    snapped = true;
  };
  takeY(b.y, null);
  takeY(b.h - wh, null);
  for (const o of others) {
    takeY(o.y - wh, o);      // 我的下边贴上它的上边
    takeY(o.y + o.h, o);     // 我的上边贴上它的下边
    takeY(o.y, o);           // 上对齐
    takeY(o.y + o.h - wh, o); // 下对齐
  }

  // 最后夹进可用区（保证「绝不会跑到页面外面去」）
  const right = b.w - ww;
  const bottom = b.h - wh;
  const cx = Math.max(b.x, Math.min(right, nx));
  const cy = Math.max(b.y, Math.min(bottom, ny));
  // clamped 和 snapped 要分开：只要位置被夹过就不等于原值，
  // 早先把「位置变了」当「吸附上了」，结果拖到中间也会亮蓝边。
  return { x: cx, y: cy, snapped, clamped: cx !== x || cy !== y };
}

/**
 * 把窗口缩到可用区以内（只缩不放），保持长宽比。
 *
 * 为什么需要：`clampToStage()` 只挪位置不改尺寸。日历块是收/展切换的，
 * 收起时窗口区从 659 长到 1063，用户把窗口拉到接近全高之后再点「展开」，
 * 窗口就比可用区高出 404px —— 溢出部分被 `overflow:hidden` 剪掉，底部那排
 * 「返回 / 重启 App」按钮直接点不到（实测 relY=0、bottomGap=-404）。
 * 位置夹取治不了这个，必须缩尺寸。
 */
function shrinkToStage(w) {
  if (!w || !w.node) return false;
  if (w.fillSaved || w.zoomed || w.minimized) return false;
  const b = stageBounds();
  const ww = w.node.offsetWidth;
  const wh = w.node.offsetHeight;
  if (!ww || !wh) return false;
  if (ww <= b.w && wh <= b.h) return false;
  // 等比缩到刚好装下：取两个方向的较小比例
  const k = Math.min(b.w / ww, b.h / wh);
  w.node.style.width = Math.max(220, Math.floor(ww * k)) + 'px';
  w.node.style.height = Math.max(240, Math.floor(wh * k)) + 'px';
  // 用户亲手调过的尺寸要重记，否则下次开窗还按旧的溢出尺寸开
  rememberGeometry(w);
  return true;
}

function makeDraggable(w, handle) {
  if (GRID_LOCKED) {
    handle.classList.add('win-bar-fixed');
    handle.title = WIN_LOCK_HINT;
    return;
  }
  let sx = 0;
  let sy = 0;
  let ox = 0;
  let oy = 0;
  let dragging = false;
  handle.addEventListener('pointerdown', (e) => {
    if (e.target.closest('button')) return;
    dragging = true;
    sx = e.clientX;
    sy = e.clientY;
    ox = parseInt(w.node.style.left, 10) || 0;
    oy = parseInt(w.node.style.top, 10) || 0;
    try { handle.setPointerCapture(e.pointerId); } catch (_) { /* 合成事件无活跃指针 */ }
    focusWindow(w);
  });
  handle.addEventListener('pointermove', (e) => {
    if (!dragging) return;
    // 拖动过程中就把窗口夹在舞台里（用户要求「不能跑到页面里面去」），
    // 同时靠近边缘自动吸附 —— 松手那一刻已经是对的位置，不用再修一次。
    const nx = ox + (e.clientX - sx);
    const ny = oy + (e.clientY - sy);
    const p = snapToEdges(w, nx, ny);
    w.node.style.left = p.x + 'px';
    w.node.style.top = p.y + 'px';
    // 吸附时给个轻微的高亮暗示，让人知道「贴住了」
    w.node.classList.toggle('snapped', p.snapped);
  });
  const end = () => {
    if (!dragging) return;
    dragging = false;
    w.node.classList.remove('snapped');
    // 用户亲手摆过位置，就别再被自动平铺挪走（规格 §6.2 保持窗口位置）。
    w.geoSource = 'memory';
    rememberGeometry(w);
  };
  handle.addEventListener('pointerup', end);
  handle.addEventListener('pointercancel', end);
}

function makeResizable(w, grip) {
  if (GRID_LOCKED) {
    grip.classList.add('hidden');
    return;
  }
  let sx = 0;
  let sy = 0;
  let ow = 0;
  let oh = 0;
  let on = false;
  grip.addEventListener('pointerdown', (e) => {
    e.stopPropagation();
    on = true;
    sx = e.clientX;
    sy = e.clientY;
    ow = w.node.offsetWidth;
    oh = w.node.offsetHeight;
    try { grip.setPointerCapture(e.pointerId); } catch (_) { /* 合成事件无活跃指针 */ }
  });
  grip.addEventListener('pointermove', (e) => {
    if (!on) return;
    // 上限夹在舞台里：拖到舞台外面去以后就再也抓不回来了。
    // 用 stageBounds 而不是 stageBox —— 后者留了 26/28px 的额外余量给平铺用，
    // 手动拉大小的时候应该允许真的拉到边缘（用户 m27676 第 2 条「边缘没有边界」）。
    const box = stageBounds();
    w.node.style.width = Math.max(220, Math.min(box.w, ow + (e.clientX - sx))) + 'px';
    w.node.style.height = Math.max(240, Math.min(box.h, oh + (e.clientY - sy))) + 'px';
    // 拉大之后右/下边可能已经超出可用区，顺手夹一下
    clampToStage(w);
  });
  const end = () => {
    if (!on) return;
    on = false;
    // 用户亲手调过大小，之后手机转横屏/竖屏就不再自动改他的窗口尺寸。
    w.userSized = true;
    w.geoSource = 'memory';
    // 手调过大小就不再属于任何预设档 —— 不写这一行的话，换档按钮还按老档位
    // 推算「下一档」，第一次点会跳到一个和当前大小毫无关系的位置。
    w.scaleIdx = null;
    rememberGeometry(w);
    // 开了「窗口尺寸跟着虚拟屏走」时，把手停后的尺寸同步给手机
    // （CarPlus 式改尺寸：虚拟屏真变，App 真重排版）
    syncVdSize(w);
  };
  grip.addEventListener('pointerup', end);
  grip.addEventListener('pointercancel', end);
}

// 窗口尺寸预设：按舞台的固定比例换档，等比缩放（不改画布分辨率，只改窗口）。
// 用户 m14768 第 3 条「屏幕大小不能自己调整吗」—— 右下角有拖拽手柄，但
// 16×16 完全看不见，所以再补一条明面上的换档路径。
//
// 档位是「默认窗口尺寸的百分比」，不是「舞台高度的百分比」。这点很重要：
// 横屏 App（2340×1080）的默认窗口本来就受舞台宽度封顶，如果拿舞台高度乘
// 系数去算，100% / 82% / 66% 三档全部撞在同一个宽度上（实测四种档位量出来
// 高度都是 514），换档按钮看起来完全没反应。
const WIN_SCALES = [0.5, 0.66, 0.82, 1];
function cycleWinSize(w) {
  if (!w || !w.node) return;
  // 1:1 状态下换档没有意义（画布像素是被撑死的），先退回去再换档。
  // 以前这里没退，点换档窗口变了但画面纹丝不动，看起来就是「换档坏了」。
  if (w.actualSize) toggleActualSize(w);
  if (w.fillSaved) toggleFillStage(w);
  // 夹取用 stageBounds()（#win-area 的真实可用区，无 padding），
  // 早先一边用 stageBox()（扣了 26/28 留白）、一边用它算 left/top，
  // 两边差了几十像素，窗口贴边时会忽多忽少露出一截。
  const b = stageBounds();
  const ratio = (w.width || 720) / (w.height || 1560);
  const base = fitInSlot(tileSlots(1)[0], ratio);
  // 找当前最接近的一档，往下一档推
  const cur = Number.isFinite(w.scaleIdx)
    ? WIN_SCALES[w.scaleIdx]
    : w.node.offsetWidth / Math.max(1, base.w);
  let idx = WIN_SCALES.findIndex((s) => Math.abs(s - cur) < 0.06);
  idx = idx < 0 ? WIN_SCALES.length - 1 : (idx + 1) % WIN_SCALES.length;
  const scale = WIN_SCALES[idx];
  // 先算出「真正要用的」宽高，再拿这两个值去算 left/top ——
  // 以前拿未夹取的 wd/h 算位置，宽高被夹到舞台上限后位置就偏了。
  const wd = Math.max(220, Math.min(b.w, Math.round(base.w * scale)));
  const hd = Math.max(240, Math.min(b.h, Math.round(base.h * scale)));
  // 中心点不动，只换大小（否则换档后窗口会跑到舞台外面去）
  const cx = (parseInt(w.node.style.left, 10) || 0) + w.node.offsetWidth / 2;
  const cy = (parseInt(w.node.style.top, 10) || 0) + w.node.offsetHeight / 2;
  w.node.style.width = wd + 'px';
  w.node.style.height = hd + 'px';
  w.node.style.left = Math.round(Math.max(b.x, Math.min(b.x + b.w - wd, cx - wd / 2))) + 'px';
  w.node.style.top = Math.round(Math.max(b.y, Math.min(b.y + b.h - hd, cy - hd / 2))) + 'px';
  w.userSized = true;
  w.geoSource = 'memory';
  w.scaleIdx = idx;
  rememberGeometry(w);
  syncVdSize(w);
  toast('窗口 ' + Math.round(scale * 100) + '%');
}

/**
 * 记住一个 App 的窗口状态（几何 + 形态）。
 *
 * 只记 x/y/w/h 是不够的：用户把知乎铺满舞台、把 WPS 缩到 50%、把钉钉最小化，
 * 关掉再开回来应该还是那个样子。`store.js:67` 的注释里早写了
 * `{x,y,w,h,hidden,fullscreen}`，但这里一直只写前四个（调研文档
 * `docs/PC模式-对照与借鉴.md` §2.1 那条），所以形态每次都丢。
 *
 * 现在额外记：
 *   fullscreen  —— 铺满舞台（fillSaved 存在即铺满）
 *   sc          —— 窗口大小换档的档位（WIN_SCALES 里那一档，没换过就是 null）
 *   minimized   —— 最小化
 *   os          —— 环境指纹 {sw, sh, dpr}，窗口上次是在哪个舞台尺寸下摆的
 *
 * 环境指纹为什么要：舞台大小一变（换了电脑、改了工作台窗口大小、屏幕缩放变了），
 * 上次的像素值就不再合适。尺度的判据沿用 `winGeometry` 里 `memTooSmall` 那套
 * 思路 —— 记忆值要么跟当前默认尺寸接近、要么就作废重排，别把 3.6 倍降采样的
 * 小糊窗一代代传下去。
 */
function rememberGeometry(w) {
  if (!state.config.keepWindowPosition) return;
  const cur = (state.config.windows || {})[w.pkg] || {};
  // 量尺寸有两个坑：
  //   ① 最小化是 `display:none`（style.css:388），此时 offsetWidth 是 0；
  //   ② 铺满时量到的是整个舞台，不是用户原来要的大小。
  // 所以：铺满 → 用还原后该回去的那组值；量不到 → 沿用上一次记的；再量不到就不写
  // （宁可留旧值，也绝不写 0 —— 写进去重开就是 0×0 的隐形窗）。
  const saved = w.fillSaved || null;
  const sw = saved ? parseInt(saved.width, 10) : NaN;
  const sh = saved ? parseInt(saved.height, 10) : NaN;
  let g;
  if (Number.isFinite(sw) && sw > 0 && Number.isFinite(sh) && sh > 0) {
    g = { x: parseInt(saved.left, 10) || 0, y: parseInt(saved.top, 10) || 0, w: sw, h: sh };
  } else if (w.node.offsetWidth > 0 && w.node.offsetHeight > 0) {
    g = {
      x: parseInt(w.node.style.left, 10) || 0,
      y: parseInt(w.node.style.top, 10) || 0,
      w: w.node.offsetWidth,
      h: w.node.offsetHeight,
    };
  } else if (Number.isFinite(cur.w) && cur.w > 0 && Number.isFinite(cur.h) && cur.h > 0) {
    g = { x: cur.x || 0, y: cur.y || 0, w: cur.w, h: cur.h };
  } else {
    return;
  }
  g.fullscreen = !!w.fillSaved;
  g.sc = Number.isFinite(w.scaleIdx) ? WIN_SCALES[w.scaleIdx] : null;
  // 不记「最小化」这个状态：重开 App 时窗口应当直接出现，而不是因为上次
  // 正好最小化、这次点图标后「已开」却看不见窗口（只能去右缘把���拽回来）。
  g.minimized = false;
  g.os = screenFingerprint();
  // 本地也要更新：winGeometry() 读的是 state.config.windows，只写主进程的话
  // 同一进程里重开窗口读到的还是旧值（关闭再打开时位置大小就丢了）。
  if (!state.config.windows) state.config.windows = {};
  state.config.windows[w.pkg] = g;
  WB.invoke('store:window-set', { pkg: w.pkg, state: g }).catch(() => {});
}

/** 舞台此刻的环境指纹。舞台尺寸变了，记忆的像素值就不再可比。 */
function screenFingerprint() {
  const box = stageBox();
  return {
    sw: Math.round(box.w),
    sh: Math.round(box.h),
    dpr: Number((window.devicePixelRatio || 1).toFixed(2)),
  };
}

/**
 * 上次记下的窗口状态，能不能直接照搬到现在的舞台。
 *
 * 逻辑顺序（任何一道不过就当没记过）：
 *   ① 环境指纹：舞台宽或高差 15% 以上、或屏幕缩放变了 → 换了环境，像素值不可比。
 *      只差一点就照搬 —— 用户挪一下工作台窗口不该把布局全清掉。
 *   ② 形态优先：`fullscreen` 和换档档位 `sc` 都是「相对舞台」的量，跟舞台多大
 *      无关，所以只要有这两个标记就直接可用，**不做尺寸判断**。
 *      （踩过：铺满时存下来的 w/h 是当时的舞台尺寸，横竖屏来回切一次就变成
 *      「514 < 默认 908」，被尺寸闸判成糊窗，铺满状态就丢了。）
 *   ③ 剩下只有裸 x/y/w/h 时才比尺寸：明显小于当前默认（< 72%）就是旧版本
 *      留下的糊窗，宁可重排。
 *
 * 尺寸比较**不分方向**（长边比长边、短边比短边）。原因：`winGeometry` 拿到的
 * 画幅来自会话创建那一刻的 session meta，而不少 App 一启动就自己转屏
 * （模拟器上「手机工作台」「应用管理」都是先报 1080×2340、随即 resize 成
 * 2340×1080）。如果拿竖屏的默认尺寸去卡一条横屏记忆，高度必然「太小」，
 * 记忆每次都被判废 —— 实测就是这条让「记忆位置」在转屏 App 上完全失效。
 * 老版本的糊窗（350×775 这种）在两个方向上都过不了闸，照样被丢弃。
 */
const MEM_ENV_TOLERANCE = 0.15;
const MEM_SIZE_FLOOR = 0.72;
function usableMemory(mem, defSlot) {
  if (!mem) return false;
  if (mem.os && Number.isFinite(mem.os.sw) && mem.os.sw > 0) {
    const now = screenFingerprint();
    const dw = Math.abs(mem.os.sw - now.sw) / Math.max(1, now.sw);
    const dh = Math.abs((mem.os.sh || 0) - now.sh) / Math.max(1, now.sh);
    if (dw > MEM_ENV_TOLERANCE || dh > MEM_ENV_TOLERANCE) return false;
    if (mem.os.dpr && now.dpr && Math.abs(mem.os.dpr - now.dpr) > 0.01) return false;
  }
  if (mem.fullscreen === true) return true;
  if (Number.isFinite(mem.sc) && mem.sc > 0) return true;
  if (!Number.isFinite(mem.w) || !Number.isFinite(mem.h)) return false;
  if (mem.w < 220 || mem.h < 240) return false;
  const memLong = Math.max(mem.w, mem.h);
  const memShort = Math.min(mem.w, mem.h);
  // 横竖两个方向都试一次，任一个过闸就认（见上面「不分方向」那段）。
  const boxes = [
    [Math.max(defSlot.w, defSlot.h), Math.min(defSlot.w, defSlot.h)],
    [Math.min(defSlot.w, defSlot.h), Math.max(defSlot.w, defSlot.h)],
  ];
  return boxes.some(([long, short]) =>
    memLong >= long * MEM_SIZE_FLOOR && memShort >= short * MEM_SIZE_FLOOR);
}

/**
 * 记忆里记的是「档位」，套到现在的舞台上要重新算像素 ——
 * 换了一台电脑（或工作台窗口被拉伸）之后，档位要还是那个档位，而不是旧的像素值。
 *
 * 基准必须与 `cycleWinSize` 完全一致（默认窗口尺寸 × 系数），否则换档到 50%
 * 关窗重开，算出来的大小跟换档当时看到的不一样。
 */
function sizeFromScale(scale, ratio) {
  const box = stageBox();
  const base = fitInSlot(tileSlots(1)[0], ratio);
  const w = Math.round(base.w * scale);
  const h = Math.round(base.h * scale);
  return { w: Math.min(box.w, Math.max(220, w)), h: Math.min(box.h, Math.max(240, h)) };
}

async function closeWindow(id) {
  const w = state.sessions.get(id);
  if (w) {
    try { if (w.decoder && w.decoder.state !== 'closed') w.decoder.close(); } catch (_) { /* ignore */ }
    w.node.remove();
    state.sessions.delete(id);
  }
  state.pendingMeta.delete(id);
  state.pendingFrames.delete(id);
  state.pendingState.delete(id);
  state.pendingResize.delete(id);
  state.pendingAudioConfig.delete(id);
  await tryCall('session:stop', id);
  // 关掉一个窗，剩下的靠平铺的窗口重新铺开，不留空洞。
  retileWindows();
  // 关掉最后一个窗时，一键隐藏的状态要跟着复位（否则按钮还高亮着）
  if (state.sessions.size === 0) state.allHidden = false;
  renderStatus();
  markRunningApps();
  syncScreenOffUI();
}

// --- 解码 ---------------------------------------------------------------

function enqueuePacket(w, pkt) {
  w.chain = w.chain.then(() => feedPacket(w, pkt)).catch((e) => {
    w.lastErr = e.message;
  });
}

async function configureDecoder(w, meta) {
  const key = (meta.codec || 'h264') + '/' + meta.width + 'x' + meta.height;
  if (w.decoder && w.configuredFor === key) return;
  if (w.decoder && w.decoder.state !== 'closed') {
    try { w.decoder.close(); } catch (_) { /* ignore */ }
  }
  w.configuredFor = key;
  w.width = meta.width;
  w.height = meta.height;
  w.canvas.width = meta.width;
  w.canvas.height = meta.height;
  w.waitingKey = true;
  w.config = null;
  const config = { codec: codecString(meta.codec), optimizeForLatency: true };
  try {
    const support = await VideoDecoder.isConfigSupported(config);
    if (!support.supported) {
      showWinError(w, '这台电脑的 WebCodecs 不支持 ' + config.codec);
      return;
    }
  } catch (e) {
    showWinError(w, '解码器初始化失败：' + e.message);
    return;
  }
  w.decoder = new VideoDecoder({
    output(frame) {
      try {
        if (w.canvas.width !== frame.displayWidth || w.canvas.height !== frame.displayHeight) {
          w.canvas.width = frame.displayWidth;
          w.canvas.height = frame.displayHeight;
        }
        w.ctx.drawImage(frame, 0, 0);
        w.frames++;
        // resize 基准：等第一帧真画上去再定。此刻窗口已经参与布局，尺寸是最终值。
        // 之前在建窗那一刻量（offsetWidth 还是过渡值）拿到 365x737 这种中间数，
        // 之后所有倍率都算歪 —— 真机实测缩小反而把虚拟屏撑到 2308x1042。
        //
        // 这里必须和 syncVdSize 用**同一个度量**（canvasArea：窗口尺寸减去
        // 标题栏与导航栏），否则「基准」和「当前值」量的是两样东西，倍率必然是错的。
        if (!w.baseWinW) {
          const b = canvasArea(w);
          if (b.w > 0 && b.h > 0) {
            w.baseWinW = b.w;
            w.baseWinH = b.h;
          }
        }
      } finally {
        frame.close();
      }
    },
    error(e) {
      w.lastErr = 'decode: ' + (e && e.message);
      showWinError(w, '解码出错：' + (e && e.message));
    },
  });
  w.decoder.configure(config);
  w.t0 = performance.now();
  w.frames = 0;
  w.bytes = 0;
  w.lastErr = null;
  w.waitingKey = true;
}

function showWinError(w, msg) {
  w.overlay.classList.remove('hidden');
  w.overlay.textContent = '';
  w.overlay.appendChild(el('div', '', '⚠'));
  w.overlay.appendChild(el('div', '', msg));
  const retry = el('button', 'btn btn-ghost btn-sm', '重开这个窗口');
  retry.style.marginTop = '10px';
  retry.addEventListener('click', () => {
    closeWindow(w.id).then(() => {
      openApp({ pkg: w.pkg, label: w.label, icon: w.icon });
    });
  });
  w.overlay.appendChild(retry);
  w.badge.textContent = '出错';
}

async function feedPacket(w, pkt) {
  let data = pkt.data;
  if (!(data instanceof Uint8Array)) data = new Uint8Array(data);
  w.bytes += data.length + 1;
  if (pkt.type === 2) {
    w.config = data.slice();
    return;
  }
  if (!w.decoder || w.decoder.state !== 'configured') return;
  const nal = scanNal(data);
  if (w.waitingKey && !(nal.idr || nal.param)) return;
  w.waitingKey = false;
  let payload = data;
  if (nal.idr && w.config) {
    payload = new Uint8Array(w.config.length + data.length);
    payload.set(w.config, 0);
    payload.set(data, w.config.length);
  }
  try {
    w.decoder.decode(new EncodedVideoChunk({
      type: nal.idr ? 'key' : 'delta',
      timestamp: Math.round(performance.now() * 1000),
      data: payload,
    }));
  } catch (e) {
    w.lastErr = 'decode call: ' + e.message;
  }
}

// --- 输入 ---------------------------------------------------------------

function sendInput(id, op, arg) {
  // 锁屏期间界面这一侧也挡一道（主进程那边还有一道，脚本也绕不过去）。
  // 只放行 displayPower —— 锁屏时用户可能还想亮屏。
  if (state.locked && op !== 'displayPower') return;
  WB.invoke('session:input', { id, op, arg }).then((r) => {
    if (r && r.ok === false) toast('操作失败：' + r.error, 'err');
    // 返回键退到了虚拟屏自己的桌面（那块桌面没图标、没最近任务，等于死路）：
    // 立刻在窗口里给一个「回到 XX」，别让用户对着一屏壁纸找不到入口。
    if (op === 'back' && r && r.ok && r.data && r.data.leftApp) {
      const w = state.sessions.get(id);
      if (w) showWinBackOut(w);
    }
  }).catch(() => {});
}

// 「退到桌面了」的出口。刻意不用 showWinError：那条是红色告警 + 「重开这个窗口」
// （会真的关掉再开，慢一次建屏），这里只是退了一页，给个一键拉回来的按钮就够。
function showWinBackOut(w) {
  if (!w || !w.overlay || w.backOutShown) return;
  w.backOutShown = true;
  w.overlay.classList.remove('hidden');
  w.overlay.textContent = '';
  w.overlay.appendChild(el('div', '', '「' + (w.label || w.pkg) + '」已经退到它的桌面了'));
  w.overlay.appendChild(el('div', 'win-note-sub', '这块虚拟屏的桌面上没有图标，点下面的按钮回到 App'));
  const back = el('button', 'btn btn-sm', '回到 ' + (w.label || w.pkg));
  back.style.marginTop = '10px';
  back.addEventListener('click', () => {
    w.backOutShown = false;
    w.overlay.classList.add('hidden');
    sendInput(w.id, 'restartApp');
  });
  w.overlay.appendChild(back);
}

// 锁屏门禁（用户 m27779）：
//   「锁屏后就黑屏 不显示内容也不能操作 必须是息屏状态才可以操作」
//
// 为什么要做：实测锁屏后（wakefulness=Dozing、物理屏 powerMode=Off）
// 往虚拟屏注入输入照样生效、照样出帧 —— 电脑端等于绕过了手机的锁屏。
//
// 三层一起挡：
//   1) 窗口盖一块不透明的黑幕（.win.locked .win-lock），看不见画面
//   2) sendInput 直接 return，界面不再往手机发输入
//   3) 主进程 session:input 也拒收（脚本绕不过界面）
// 只挡投屏窗口，不挡左栏/设置/文件抽屉 —— 那是电脑本地的东西，
// 跟手机锁没锁没关系。
function applyLocked(on) {
  if (state.locked === !!on) return;
  state.locked = !!on;
  for (const w of state.sessions.values()) {
    if (!w || !w.node) continue;
    w.node.classList.toggle('locked', state.locked);
    // 锁上时把焦点从 .win-ime 移走，免得输入法的候选框还挂在锁屏画面上面
    if (state.locked && document.activeElement === w.ime) {
      try { document.activeElement.blur(); } catch (_) { /* ignore */ }
    }
  }
  if (state.locked) {
    hideCtxMenu();
    // 锁屏期间「手机已休眠」那层全屏遮罩必须收掉：它 z-index 80 铺满整页，
    // 会盖住每个窗口自己的「手机锁屏了」黑幕，还挂着一个「点击唤醒手机」的
    // 按钮 —— 点下去只会把手机点亮、仍然停在锁屏页，是个假出路。
    hideWakeMask();
    // 只提示一次，别每 2 秒轮询都弹
    toast('手机锁屏了，电脑端已挡住画面与操作。在手机上解锁后自动恢复', 'warn');
  } else {
    toast('手机已解锁，电脑端恢复', 'ok');
  }
}

// 被手机抢走时窗口直接关闭（用户 m35330），交互逻辑全在主进程 onTaken 里。

function sendKeycode(id, keycode, metaState) {
  sendInput(id, 'keycode', { action: 0, keycode, metaState: metaState || 0 });
  sendInput(id, 'keycode', { action: 1, keycode, metaState: metaState || 0 });
}

function canvasToSession(w, e) {
  const r = w.canvas.getBoundingClientRect();
  const x = ((e.clientX - r.left) / r.width) * w.width;
  const y = ((e.clientY - r.top) / r.height) * w.height;
  return {
    x: Math.max(0, Math.min(w.width, x)),
    y: Math.max(0, Math.min(w.height, y)),
  };
}

// 边缘内滑算不算「返回」
//
// 只认三种最不容易误触的形态（全部按会话像素判，不受 CSS 缩放影响）：
//   · 从左边缘（< 4% 宽）往右滑出 > 12% 宽
//   · 从右边缘（> 96% 宽）往左滑出 > 12% 宽
//   · 竖向位移必须 < 25% 高，且不超过横向位移的 0.8 倍
//     （最后一个条件挡斜着划的情况——斜滑是拖动列表，不是返回）
// 平板/横屏上这些比例同样成立，不需要按方向另写一套。
function edgeBack(w, from, to) {
  const W = w.width || 1;
  const H = w.height || 1;
  const dx = to.x - from.x;
  const dy = Math.abs(to.y - from.y);
  if (dy > H * 0.25) return false;
  if (dy > Math.abs(dx) * 0.8) return false;
  const minDx = W * 0.12;
  // 左边缘：起点在左侧 4% 内，向右滑够远，终点已离开边缘
  if (from.x <= W * 0.04 && dx >= minDx && to.x > W * 0.04) return true;
  // 右边缘：起点在右侧 4% 内，向左滑够远
  if (from.x >= W * 0.96 && -dx >= minDx && to.x < W * 0.96) return true;
  return false;
}

function wireCanvasInput(w) {
  let down = false;
  let moved = false;
  let pressPoint = null;
  // 电脑上单击，手机上偶尔会变成「双击」（用户 2026-12-02 22:40 报：点一下来两下）。
  //
  // 一次点击会从鼠标流里派生出成对的 pointerdown/up（触摸板尤其明显：一次轻点
  // 常给出 down→up→down→up 两组），我们逐条翻译成 touch 就等于连点两下；
  // 安卓把 300ms 内的两下当双击，于是「点一下 = 点两下」。
  // 人手的第二次点击不可能落在 80ms 内，所以把上抬后 80ms 内的按下丢掉即可，
  // 真正的双击（150~300ms）完全不受影响。
  let lastUpAt = 0;
  const SEND_GAP_MS = 80;
  // 一旦认出这是「边缘内滑=返回」，就不再把手势继续投给手机：
  // 否则手机先收到一整条横滑（App 自己会响应），再收到 BACK，两次操作互相打架。
  let edgeSwipe = false;

  w.canvas.addEventListener('pointerdown', (e) => {
    focusWindow(w);
    // 与「上抬」太近的按下丢掉 —— 见 SEND_GAP_MS 那段注释（点一下变两下）。
    if (lastUpAt && Date.now() - lastUpAt < SEND_GAP_MS) return;
    down = true;
    moved = false;
    edgeSwipe = false;
    pressPoint = canvasToSession(w, e);
    // 输入法候选条要跟着点击位置走（见 moveIme 的注释）
    moveIme(w, e.clientX, e.clientY);
    // 合成事件（CDP/自动化测试）没有活跃指针，setPointerCapture 会抛 NotFoundError
    // 并中断整个 handler，导致触摸根本发不出去。捕获失败不该影响投屏操作。
    try { w.canvas.setPointerCapture(e.pointerId); } catch (_) { /* 无活跃指针，忽略 */ }
    sendInput(w.id, 'touch', {
      action: 0, pointerId: 0, x: pressPoint.x, y: pressPoint.y,
      pressure: 1, actionButton: e.button === 2 ? 2 : 1, buttons: e.button === 2 ? 2 : 1,
    });
  });

  w.canvas.addEventListener('pointermove', (e) => {
    if (!down) return;
    const p = canvasToSession(w, e);
    // 移动过程中就认出来是不是边缘内滑；认出来就立刻停止投递触摸，
    // 让 App 根本不知道有这次横滑，只收到后面那一次 BACK。
    if (!edgeSwipe && pressPoint && edgeBack(w, pressPoint, p)) {
      edgeSwipe = true;
      // 收尾要发在「按下的那一点」上，让手机看到的只是边缘一次轻点 —— 发在当前
      // 点上等于让 App 收到一小段横滑，有些 App 会顺手切页，跟返回打架。
      sendInput(w.id, 'touch', {
        action: 1, pointerId: 0, x: pressPoint.x, y: pressPoint.y,
        pressure: 0, actionButton: 0, buttons: 0,
      });
      return;
    }
    if (edgeSwipe) return;
    if (pressPoint && (Math.abs(p.x - pressPoint.x) > 3 || Math.abs(p.y - pressPoint.y) > 3)) moved = true;
    sendInput(w.id, 'touch', { action: 2, pointerId: 0, x: p.x, y: p.y, pressure: 1, actionButton: 1, buttons: 1 });
  });

  const up = (e) => {
    if (!down) return;
    down = false;
    const p = canvasToSession(w, e);
    // 边缘内滑 → 返回（用户 m15474：手机上左右滑动就是返回，投屏里也应该能这么用）
    //
    // 为什么要在电脑侧自己判：虚拟屏没有手势导航的浮层。`dumpsys input` 里
    // GestureNavBottom/GestureNavLeft/GestureNavRight 只有 displayId=0 那一份，
    // 虚拟屏上的 NavigationBar0 即使带系统装饰（vd_system_decorations=true）
    // 点上去也没反应（探针 test/probe-vd-navbar.js、probe-vd-decorations.js 实测）。
    // 所以系统收不到这个手势，只能由我们把「边缘往里滑」翻译成一次 BACK。
    if (edgeSwipe || (pressPoint && edgeBack(w, pressPoint, p))) {
      edgeSwipe = false;
      pressPoint = null;
      sendInput(w.id, 'back');
      return;
    }
    sendInput(w.id, 'touch', { action: 1, pointerId: 0, x: p.x, y: p.y, pressure: 0, actionButton: 0, buttons: 0 });
    lastUpAt = Date.now();
    pressPoint = null;
  };
  w.canvas.addEventListener('pointerup', up);
  w.canvas.addEventListener('pointercancel', up);

  w.canvas.addEventListener('contextmenu', (e) => e.preventDefault());

  // 滚轮 → 滚动
  //
  // 方向：浏览器里 deltaY > 0 = 滚轮往下拨 = 想看更下面的内容；
  // Android 的 MotionEvent.AXIS_VSCROLL 正值表示「往上滚」（内容往下走）。
  // 所以要取反，否则滚轮是反的（用户 m14768 第 1 条）。
  let wheelAcc = 0;
  w.canvas.addEventListener('wheel', (e) => {
    e.preventDefault();
    // 1:1 状态下滚轮先滚**本地窗口**（用户 m31445 第 2 条：以前滚轮永远转给
    // 手机，只有把鼠标放到滚动条上才能动 —— 因为这里无条件 preventDefault
    // 之后就把滚动量发给手机了）。此时画面比窗口大，用户的意图显然是「看
    // 别处」，不是「滚手机页面」。想滚手机内容就先退出 1:1。
    if (w.actualSize) {
      // 滚动容器是 .win-canvas-wrap（style.css:625 `.win.actual .win-canvas-wrap
      // { display:block; overflow:auto }`），不是 .win —— 窗口本身不滚。
      const box = w.canvas.parentElement || w.node;
      const dy0 = e.deltaMode === 1 ? e.deltaY * 16 : (e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY);
      if (e.shiftKey) box.scrollLeft += dy0;
      else box.scrollTop += dy0;
      box.scrollLeft += e.deltaX || 0;
      return;
    }
    // deltaMode 1 = 按行滚（Firefox 常见），换算成像素，免得一格只滚一点点
    const dy = e.deltaMode === 1 ? e.deltaY * 16 : (e.deltaMode === 2 ? e.deltaY * 400 : e.deltaY);
    wheelAcc += dy;
    const step = 60;
    if (Math.abs(wheelAcc) < step) return;
    const notches = Math.sign(wheelAcc) * Math.min(3, Math.floor(Math.abs(wheelAcc) / step));
    wheelAcc -= notches * step;
    const p = canvasToSession(w, e);
    // 默认取反（见上面注释）。但滚轮方向一直没能在真机上实测确认过 ——
    // 模拟器两次都只拿到噪声级位移（shift 5px / err 31~55）。
    // 与其赌，不如给用户一个开关：觉得反了就在这里翻回来。
    const flip = state.config && state.config.wheelFlip === true;
    sendInput(w.id, 'scroll', { x: p.x, y: p.y, v: flip ? notches : -notches });
  }, { passive: false });
}

// 常用键码 → Android keycode
const KEYMAP = {
  Enter: 66, NumpadEnter: 66, Backspace: 67, Tab: 61, Escape: 111,
  ArrowUp: 19, ArrowDown: 20, ArrowLeft: 21, ArrowRight: 22,
  Delete: 112, Home: 122, End: 123, PageUp: 92, PageDown: 93,
  Insert: 124, F1: 131, F2: 132, F3: 133, F4: 134, F5: 135, F6: 136,
  F7: 137, F8: 138, F9: 139, F10: 140, F11: 141, F12: 142,
};

const CTRL_KEYCODE = { a: 29, c: 31, v: 50, x: 52, z: 54 };
const META_CTRL = 4096;
const META_SHIFT = 1;

function makeKeyboard(w) {
  // 键盘事件挂在窗口根节点上（冒泡上来，可编辑层里的也收得到）。
  //
  // 中文输入的真实路径：焦点在 .win-ime（contenteditable）上，输入法组字期间
  // 浏览器把 keydown 标成 isComposing 或 keyCode 229，那时一律不截（否则会往
  // 手机发一串乱码键码）；组字结束后 compositionend 拿到整段 e.data，
  // 走「设手机剪贴板 + Ctrl+V」这条（scrcpy 的 INJECT_TEXT 对中文不可靠）。
  w.node.addEventListener('keydown', (e) => {
    if (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    // 组字过程中的 keydown 不要截：交给 compositionend 统一发
    if (e.isComposing || e.keyCode === 229) return;

    // Ctrl 组合：全选/复制/粘贴/剪切/撤销
    if ((e.ctrlKey || e.metaKey) && !e.altKey) {
      const k = e.key.toLowerCase();
      if (CTRL_KEYCODE[k]) {
        e.preventDefault();
        sendInput(w.id, 'keycode', { action: 0, keycode: CTRL_KEYCODE[k], metaState: META_CTRL });
        sendInput(w.id, 'keycode', { action: 1, keycode: CTRL_KEYCODE[k], metaState: META_CTRL });
        return;
      }
    }

    const mapped = KEYMAP[e.code] || KEYMAP[e.key];
    if (mapped) {
      e.preventDefault();
      const meta = e.shiftKey ? META_SHIFT : 0;
      sendInput(w.id, 'keycode', { action: 0, keycode: mapped, metaState: meta });
      sendInput(w.id, 'keycode', { action: 1, keycode: mapped, metaState: meta });
      return;
    }

    // 可打印字符**不再在这里截**。
    //
    // 2026-11-28 实测教训：这个分支原来会对每个可打印字符 preventDefault 然后
    // 当 ASCII 发给手机。但 .win-ime 拿到焦点之后，我们就等于把这一下按键从
    // 输入法手里抢走了 —— 中文输入法的第一次按键被当成英文字母发到手机，
    // 组字根本起不来，用户看到的就是「中文打不进去」。
    // 现在文字统一由下面 .win-ime 的 input 事件处理（ASCII、中文、粘贴都走它）。
  });

  // 文字注入的唯一入口：.win-ime 的 input 事件。
  //
  // 为什么集中到这里：keydown 里不能再 preventDefault 可打印字符（那样会把按键
  // 从输入法手里抢走，中文永远组不了字，见上面那段注释）。放开之后按键会真的
  // 落进 .win-ime，再由这里统一决定怎么发给手机：
  //   · 纯 ASCII（英文、数字、符号）→ op:'text'，scrcpy 的 INJECT_TEXT
  //   · 含非 ASCII（中文、表情等）→ op:'paste'，设剪贴板再发粘贴键
  // 组字过程中的 input 一律跳过，交给下面的 compositionend 一次发整段。
  w.node.addEventListener('input', (e) => {
    if (!w.ime || e.target !== w.ime) return;
    // 组字中的中间态（拼音字母）不能发，否则手机上会出现一串 nihao
    if (e.isComposing || w.imeComposing || w.imeJustComposed) return;
    const text = w.ime.textContent || '';
    if (!text) return;
    w.ime.textContent = '';
    // eslint-disable-next-line no-control-regex
    const asciiOnly = /^[\x20-\x7e]*$/.test(text);
    sendInput(w.id, asciiOnly ? 'text' : 'paste', { text });
  });

  // 组字开始：标记一下，让上面的 input 闭嘴
  w.node.addEventListener('compositionstart', () => {
    w.imeComposing = true;
    w.imeJustComposed = false;
  });

  // 输入法组字：composition end 之后拿到整段中文，一次发过去
  w.node.addEventListener('compositionend', (e) => {
    if (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    const text = e.data;
    w.imeComposing = false;
    // Chrome 在 compositionend 之后还会补一个 input 事件，那时的 textContent
    // 里也带着刚提交的字。用这个标记把它挡掉，否则一次组字会发两遍。
    w.imeJustComposed = true;
    setTimeout(() => { w.imeJustComposed = false; }, 0);
    // 组字结束后浏览器已经把文字写进可编辑层了，必须清掉：
    // 不清的话下一次组字是在这堆旧字后面继续，发出去的会是「你好世界你好」。
    if (w.ime) w.ime.textContent = '';
    if (!text) return;
    sendInput(w.id, 'paste', { text });
  });

  // 粘贴：读系统剪贴板文本直接注入（Ctrl+V 已被上面拦截，这里兜底
  // 「剪贴板里是中文」的情况，只发一个 paste 动作即可）
  w.node.addEventListener('paste', (e) => {
    if (e.target && /^(INPUT|SELECT|TEXTAREA)$/.test(e.target.tagName)) return;
    const text = (e.clipboardData || window.clipboardData || {}).getData
      ? (e.clipboardData || window.clipboardData).getData('text')
      : '';
    if (!text) return;
    e.preventDefault();
    // 同上：contenteditable 已经准备把这段插进来，我们先拦住并清空
    if (w.ime) w.ime.textContent = '';
    sendInput(w.id, 'paste', { text });
  });
}

// ---------------------------------------------------------------------------
// 打开 / 关闭 App 窗口
// ---------------------------------------------------------------------------

async function openApp(app) {
  if (!state.conn.connected) {
    toast('先连接手机', 'err');
    return;
  }
  // 再点同一个 App 的图标 = 来回切（用户 m27676 第 4 条，参照 CarPlus）：
  //   窗口在 → 最小化；已最小化 → 恢复并聚焦。
  // 以前这里直接往下走 session:create，会开出第二路虚拟屏
  //（实测同 App 两个会话、两路编码、多占一份手机内存），
  // 用户点了半天发现自己开了俩窗口。
  //
  // 想同时开两路的需求仍然在：右键菜单里有「再开一个窗口」，那条路走 forceNew。
  const exist = [...state.sessions.values()].find((w) => w && w.pkg === app.pkg);
  if (exist && !(app && app.forceNew)) {
    if (exist.minimized) {
      restoreWindow(exist);
    } else {
      toggleMinimize(exist.node);
    }
    return;
  }
  if (state.sessions.size >= (state.config.maxWindows || 3)) {
    toast('最多同时开 ' + (state.config.maxWindows || 3) + ' 个窗口，可在设置里调高', 'err');
    return;
  }
  // 用户 m33542：待办那一列展开时最多两个窗口；开第三个就把待办收起来，
  // 把整页让给「三个各占 1/3」的排列。
  if (sidePanelOpen() && state.sessions.size >= COL_CAP_WITH_SIDE) {
    await patchConfig({ homeCollapsed: true });
    toast('第三个窗口要占整页，日历与待办先收起来了（右缘竖条可再展开）', 'ok');
  }
  // 没有桌面入口的 App 开进虚拟屏必定是空窗口（scrcpy 侧报 Cannot create launch intent），
  // 与其让人对着黑框等，不如先说清楚。
  if (app.noLauncher) {
    toast('「' + (app.label || app.pkg) + '」没有桌面入口，开不出来。它可能只是个后台服务或插件。', 'err');
    return;
  }
  const warn = compatText(app);
  // 一条 toast 说清，不再紧接着再弹一条「正在打开」把前一条顶掉
  toast(warn
    ? '正在打开 ' + (app.label || app.pkg) + '…' + warn
    : '正在打开 ' + (app.label || app.pkg) + '…');
  try {
    const opts = { pkg: app.pkg, label: app.label, icon: app.icon };
    // 画面清晰度（用户 m35990 第 1 条：「微信的字比以前差很多」）。
    //
    // 以前虚拟屏固定是手机物理分辨率 1264×2800，窗口却只有 1/3 页（实测
    // 435×1036），等于把手机画面压到 34% 再看 —— 微信那种小字必然糊。
    // 「直接最大化」其实解决不了：竖屏 App 的窗口宽度受舞台高度限制
    // （435 → 最多 474），多出来的空间全是留白，像素还是那 1264 个。
    //
    // 真正的解法是让**虚拟屏按窗口像素开**：1/3 页就开 435×996，并且把 dpi
    // 按同比例缩（560×435/1264≈193）。这样 App 拿到的 sw 仍是
    // 435/(193/160)=361dp，和手机上完全一样（不会切成平板/小屏布局），
    // 但画面是 1:1 上屏，没有降采样，小字立刻清楚。
    const fit = plannedFrame();
    // 用户自己在设置里点了「模拟屏尺寸=自定义」或当前是横屏模式时，不抢他们/横屏那条路的尺寸。
    const keepOwn = state.config.vdSizeMode === 'custom' || state.config.orientation === 'landscape';
    if (fit && !keepOwn) {
      opts.width = fit.w;
      opts.height = fit.h;
      opts.dpi = fit.dpi;
      opts.vdSizeMode = 'custom';
    }
    const sess = await call('session:create', opts);
    createWindowFor(sess);
    // 开窗后自动熄屏（CarPlus 的行为：手机放着不动，屏幕黑着，App 在电脑上继续）
    if (state.config.autoScreenOff && !state.screenOff) {
      await applyScreenOff(true, { quiet: true });
    }
  } catch (e) {
    toast('打开失败：' + e.message, 'err');
  }
}

// ---------------------------------------------------------------------------
// 事件：主进程 → 渲染进程
// ---------------------------------------------------------------------------

WB.on('wb:session', (m) => {
  const w = state.sessions.get(m.id);
  if (!w) {
    state.pendingMeta.set(m.id, m);
    return;
  }
  // 音频头在 ready 事件里一起下来（m.audio = {codec, disabled, fatal}）
  if (m.audio) setupAudio(w, m.audio);
  w.chain = w.chain.then(() => configureDecoder(w, m));
  // 请求了横屏、App 却把自己掰回竖屏（知乎就是）。
  // 真机定论见 session.js 的 _noteOrientation 注释：WPS 拿 rot0 真横屏，
  // 知乎先横后竖 —— 是 App 在 Activity 层 requestOrientation，系统照办，
  // 我们改不了。说清楚，别让人以为功能坏了。
  // 注意：知乎是「先横后竖」，ready 的时候还是横的，所以真正判定走
  // wb:orientation-rejected 那条事件；这里只是把 ready 就已经拒绝的情况也接住。
  if (m.orientationRejected) noteOrientationRejected(w);
});

// App 自己锁了竖屏（ready 之后才判出来的那条路径）
WB.on('wb:orientation-rejected', (m) => {
  if (!m) return;
  const w = state.sessions.get(m.id);
  if (!w) return;
  noteOrientationRejected(w);
});

function noteOrientationRejected(w) {
  if (!w || w.oriRejected) return;
  w.oriRejected = true;
  w.badge.textContent = '竖屏应用 · 不支持横屏';
  w.badge.title = '「' + (w.label || w.pkg) + '」自己锁定了竖屏，横屏设置对它无效。'
    + '它仍会按手机比例显示；想让它变宽屏可以打开「界面密度 → 平板布局」。';
  // 一次就够：同一次切横屏里有几个这样的 App 就弹几个太吵
  if (!state.oriWarned) {
    state.oriWarned = true;
    toast('「' + (w.label || w.pkg) + '」自己锁定了竖屏，横屏对它无效。'
      + '想让它变宽屏，可以在设置里把「界面密度」切成平板布局。', 'warn');
  }
}

// 音频：CONFIG 包 → 建解码器；数据包 → 喂解码器。
// 顺序上必须先 configure 再 decode，否则第一帧就丢。
WB.on('wb:audio-config', (m) => {
  if (!m) return;
  const w = state.sessions.get(m.id);
  if (!w) {
    state.pendingAudioConfig.set(m.id, m);
    return;
  }
  // 不能只 `w.audio = {codec, muted, nextTime}`：那样没有 gain，解码出来的帧
  // 会全被 playAudioData 丢掉。统一走 ensureAudioGain 建节点。
  if (!w.audio) ensureAudioGain(w);
  if (m.codec) w.audio.codec = m.codec;
  w.chain = w.chain.then(() => configureAudioDecoder(w, m));
});

WB.on('wb:audio-packet', (pkt) => {
  if (!pkt) return;
  const w = state.sessions.get(pkt.id);
  if (!w || !w.audio) return;
  w.chain = w.chain.then(() => feedAudio(w, pkt)).catch(() => { /* 丢弃坏包 */ });
});

WB.on('wb:audio-end', (m) => {
  const w = state.sessions.get(m && m.id);
  if (w && w.audio) {
    w.audio.error = '音频流断了：' + (m.error || '');
    markAudioButtons();
  }
});

// 手机上复制了东西：主进程已经把内容写进电脑剪贴板了，这里只提示一声。
//
// 不弹打扰的对话框 —— 剪贴板同步是高频动作，弹窗会烦。用一条 info 级 toast
// 短提示，内容采样前 12 个字符让人确认同步的是什么。
WB.on('wb:clipboard', (m) => {
  if (!m) return;
  const w = state.sessions.get(m.id);
  const text = String(m.text == null ? '' : m.text);
  if (w) w.lastClipboard = { text, at: Date.now() };
  // 我们自己刚推上去的那段又被 autosync 推回来：静默，不重复提示。
  // 5 秒窗口足够覆盖「推上去 → 服务端读剪贴板 → 推回来」这一圈。
  const lp = state.lastPush;
  if (lp && lp.text && lp.text === text && Date.now() - lp.at < 5000) {
    state.lastPush = null;
    return;
  }
  const sample = text.replace(/\s+/g, ' ').slice(0, 12);
  // 不再弹 toast（用户 m27676 第 1 条：「已同步粘贴板出现了很多次」）。
  // 剪贴板同步是后台行为：手机那边复制得越勤，这里弹得越凶，而用户并没有在
  // 看我方界面 —— toast 应该只留给「用户主动操作的结果」。改成顶栏手机胶囊
  // 旁边的一颗小圆点，1.6 秒后自己消失；想看内容点它（展开最近同步的那段）。
  showClipDot(sample + (text.length > 12 ? '…' : ''), text);
});

// 我们推过去的剪贴板，服务端回了确认（同一条 sequence）。只有排查用，
// 正常情况不打扰用户；写进窗口对象供以后的状态面板读。
WB.on('wb:clipboard-ack', (m) => {
  if (!m) return;
  const w = state.sessions.get(m.id);
  if (w) w.clipboardAck = m.sequence;
});

// 拖出失败（主进程在起原生拖拽时出错，比如文件太大或被删了）。
// 拖拽失败时鼠标已经松了，Toast 是唯一能说话的通道。
WB.on('wb:drag-error', (m) => {
  if (m && m.error) toast('拖出失败：' + m.error, 'err');
});

// 音频包喂进解码器。
//
// 两个坑：
//  ① decodeQueueSize 会一直涨（解码比收包慢），涨到 60 就丢掉后续包而不是
//     无限排队 —— 音频晚到没有意义，只会越积越迟；
//  ② 服务端对 c2.android.opus.encoder 会**重算 pts**（AudioEncoder.fixTimestamp，
//     用 System.nanoTime 反推），所以手机发来的 pts 既不从 0 开始、也不严格
//     递增（实测连续两包 182160529 → 182155998）。WebCodecs 要求 chunk 的
//     timestamp 单调，这里强制夹成递增；真播放位置由 playAudioData 的
//     nextTime 累加决定，跟 pts 无关。
function feedAudio(w, pkt) {
  const a = w.audio;
  if (!a || !a.decoder || a.decoder.state !== 'configured') return;
  if (a.decoder.decodeQueueSize > 60) return;
  const data = pkt.data instanceof Uint8Array ? pkt.data : new Uint8Array(pkt.data);
  let ts = Number(pkt.pts);
  if (!Number.isFinite(ts)) ts = (a.lastTs || 0) + 20000;
  if (a.lastTs != null && ts <= a.lastTs) ts = a.lastTs + 1;
  const chunk = new EncodedAudioChunk({ type: 'key', timestamp: ts, data });
  a.lastTs = ts;
  a.packets = (a.packets || 0) + 1;
  try {
    a.decoder.decode(chunk);
  } catch (_) { /* ignore */ }
}

WB.on('wb:frame', (pkt) => {
  if (!pkt) return;
  const w = state.sessions.get(pkt.id);
  if (!w) {
    const arr = state.pendingFrames.get(pkt.id) || [];
    if (arr.length < 400) arr.push(pkt);
    state.pendingFrames.set(pkt.id, arr);
    return;
  }
  enqueuePacket(w, pkt);
});

// 手机侧虚拟屏尺寸变了（App 转横屏、折叠屏展开等）。
// 画布与解码器都要跟着改，否则画面会被拉变形或者停在旧尺寸上。
WB.on('wb:resize', (m) => {
  if (!m) return;
  const w = state.sessions.get(m.id);
  if (!w) {
    state.pendingResize.set(m.id, m);
    return;
  }
  applyResize(w, m);
});

function applyResize(w, m) {
  if (!w || !m || !m.width || !m.height) return;
  w.width = m.width;
  w.height = m.height;
  // 解码器按新尺寸重配（下一次收到 SPS/PPS 后生效）
  w.configuredFor = null;
  w.waitingKey = true;
  w.chain = w.chain.then(() => configureDecoder(w, {
    width: m.width, height: m.height, codec: w.codec,
  }));
  // 画布物理分辨率同步改，CSS 尺寸交给布局自适应
  if (w.canvas) {
    w.canvas.width = m.width;
    w.canvas.height = m.height;
  }
  // 用户没手动调过窗口大小，就跟着新画幅重新适配一次。
  // 手机 App 转横屏时虚拟屏会从 1080×2340 变成 2340×1080，窗口如果还是
  // 竖着那个比例，画面只占中间一条（上下各一大片黑边）。
  //
  // 铺满的窗口例外：它占的是整个舞台，跟画幅比例无关。这里要是照画幅重算，
  // 铺满状态会被一个 2:1 的小窗顶掉（实测：重开一个上次铺满的 App，回来是
  // 552×260 的一条，`.filled` 类还挂着 —— 状态与外观对不上）。
  // 我们自己刚发起的 resize 例外：服务端改完虚拟屏会回一条新 meta，
  // applyResize 会按新画幅重算窗口几何 —— 那就把用户刚拖好的窗口改回去了
  // （真机实测：拖小之后窗口自己弹回 552x1223，看着像「拖不动」）。
  //
  // 注意这里**不能**写成「开关开着就整段跳过」：新开的横屏窗口还是要靠这段
  // 按画幅摆一次，否则一个 2800x1264 的横屏画面会被塞进竖窗口里留一大圈黑边。
  // 用户亲手拖过的窗口由 w.userSized 挡住（makeResizable / cycleWinSize /
  // snapHalf 都会置它），这里只需要挡住「我们自己引起的这一条 meta」。
  // 一次 resize 服务端可能回好几条 meta（旋转校正会连发），所以只吞第一条不够，
  // 但 selfResize 只在发送后置位一次 —— 真正的护栏是 userSized。
  if (w.fillSaved && w.node) {
    fillStageNow(w);
  } else if (w.selfResize) {
    w.selfResize = false;
  } else if (!w.userSized && w.node) {
    if (w.geoSource === 'tile') {
      // 平铺中的窗口交给重排处理：横屏后要重算格子，顺手把别的窗一起铺开。
      retileWindows();
    } else {
      const g = winGeometry({ pkg: w.pkg, width: m.width, height: m.height });
      w.node.style.width = g.w + 'px';
      w.node.style.height = g.h + 'px';
      // 按新画幅重算后可能压到邻居（横屏后窗口变扁变宽，实测会和另一窗重叠）。
      // overlapsAny 原来只在 createWindowFor 里判一次，转屏这条路漏了。
      if (overlapsAny(g, w.id)) {
        tileEverything();
      } else if (g.x != null && g.y != null) {
        w.node.style.left = g.x + 'px';
        w.node.style.top = g.y + 'px';
      }
    }
  }
  if (!w.oriRejected) w.badge.textContent = '已连接 · ' + m.width + '×' + m.height;
}

function applyState(w, s) {
  if (!w || !s) return;
  if (s.state === 'streaming') {
    w.streaming = true;
    w.overlay.classList.add('hidden');
    // 徽章上那句「竖屏应用 · 不支持横屏」比「已连接」有用，别被覆盖掉
    if (!w.oriRejected) w.badge.textContent = '已连接';
  } else if (s.state === 'error') {
    w.streaming = false;
    showWinError(w, s.error || '连接中断');
  } else if (s.state === 'closed') {
    w.streaming = false;
  } else if (s.state === 'warn') {
    // 非致命告警：窗口继续留着，但要让用户看见原因（例如这个 App 没有启动入口）
    w.lastWarn = s.error || '';
    w.badge.textContent = '提示';
    w.badge.title = w.lastWarn;
    if (!w.warnShown) {
      w.warnShown = true;
      toast(s.error || '连接提示', 'warn');
    }
  }
}

WB.on('wb:state', (s) => {
  if (!s) return;
  // 来电（用户 m34833）：手机屏可能是我们关着的，主进程已经把它点亮并弹了
  // 系统通知；界面上再压一条常驻提示，别让用户漏掉。
  if (s.incomingCall !== undefined) {
    state.incomingCall = s.incomingCall || null;
    if (state.incomingCall) {
      const num = state.incomingCall.number;
      toastSticky('call', '手机来电话了' + (num ? '：' + num : '') + ' · 手机屏已点亮', 'ok');
    } else {
      clearToast('call');
    }
  }
  // 「这个 App 被手机抢走了」（用户 m35095）：安卓一个 App 只有一份任务，从手机
  // 桌面打开同一个 App 会把任务整份搬到主屏，我们窗口里只剩虚拟桌面。主进程
  // 每 8 秒比对一次两块屏的前台包名，被抢走时推到这里，窗口里给一条提示 + 一键拉回。
  if (s.taken) {
    const w = state.sessions.get(s.taken.id);
    // 用户 m35330：手机上打开同一个 App 之后，窗口里只剩一张静止壁纸 ——
    // 「不要提示、直接关闭」。主进程已经停了会话，这里把窗口拆掉即可
    // （closeWindow 里的 session:stop 对已不存在的会话是空操作）。
    if (w && s.taken.taken === true) closeWindow(w.id);
    return;
  }
  // 全局连接状态（不是某个窗口的）：掉线/重连由主进程每 3 秒探测后推送
  if (s.disconnected) {
    state.conn = { ...state.conn, connected: false, phone: null };
    renderStatus();
    // 让欢迎页 / 右侧待办列跟着收起：断开后舞台整页空着，只该看到欢迎页
    applyLayoutFromConfig();
    // 用户自己按的「断开」不该说「正在自动重连」—— 那条提示会让人以为
    // 过两秒又连回去了（旧实现确实是 3 秒后自己接回来的，等于骗人）。
    if (s.byUser) toast('已断开连接。要恢复就点左上角手机卡片', 'ok');
    else toast('手机断开了，正在自动重连…', 'warn');
    return;
  }
  if (s.reconnected) {
    refreshAdbState(true).then(() => {
      toast('手机已重新连上', 'ok');
      loadAppsFromCache();
    });
    return;
  }
  // 文件桥端口建好/拆掉时主进程会推一次（首次启动时界面问 adb:state 往往比
  // 主进程建转发早一步，实测拿到 0、主进程实际是 60178 —— 不推这一下就一直对不上）
  if (s.filePort !== undefined) {
    state.conn = { ...state.conn, filePort: s.filePort };
    renderStatus();
    return;
  }
  // 主进程自动把「记住的手机 IP」对齐到真实地址时推一次。引导页「配对码」那块
  // 拿它预填 IP，不跟上的话用户看到的是启动时的旧值（实测是模拟器 10.0.2.15），
  // 照着填永远配对不上。
  if (s.lastPhoneIp !== undefined) {
    state.config = { ...state.config, lastPhoneIp: s.lastPhoneIp };
    const ipBox = $('cd-pair-ip');
    // 只在用户还没自己动过这个框的时候跟着改，别把人家正在输入的地址冲掉
    if (ipBox && !ipBox.dataset.touched) ipBox.value = s.lastPhoneIp;
    return;
  }
  // 手机锁屏状态变了（用户 m27779：锁屏后电脑端必须黑屏、不能操作）。
  // 主进程每 2 秒问一次手机，状态一变就推过来。
  if (s.locked !== undefined) {
    applyLocked(!!s.locked);
    return;
  }
  // 主进程点了系统通知里的待办提醒 → 把日历那块展开并滚到今天
  if (s.openTasks) {
    if (state.config.homeCollapsed === true) toggleHomeCollapsed(false).catch(() => {});
    const list = $('td-list');
    if (list) list.scrollTop = 0;
    return;
  }
  // 文件桥状态变化（主进程每 5 秒探一次，手机被冻会在这里反映出来）
  if (s.bridge) {
    state.bridge = { state: s.bridge, health: s.health };
    renderStatus();
    // 只对「从正常掉到连不上」提示一次，避免每 5 秒弹一次
    if (s.bridge === 'unreachable' && s.bridgeBefore === 'ok') {
      toast('手机上的文件桥没响应了，正在尝试唤醒', 'warn');
    }
    // 手机上没装 App：文件桥永远起不来，提示一次「去装」而不是让人干等
    if (s.bridge === 'not-installed' && s.bridgeBefore !== 'not-installed') {
      toast('手机上还没装「手机工作台」，点设置里的「重新安装手机端」', 'err');
    }
    return;
  }
  // 手机端安装状态（自动装完 / 失败）
  if (s.install) {
    const before = state.install && state.install.state;
    state.install = { state: s.install, error: s.installError };
    renderStatus();
    // 设置页那段文字也要跟着变，否则用户打开设置看到的还是「连上后自动检查」
    syncInstallUI();

    // 「正在装」必须有可见提示（用户 m34686）：插上手机后自动装是后台悄悄做的，
    // 装上没反应会让人以为程序坏了。这里挂一条粘性提示，装完/失败再撤掉。
    if (s.install === 'installing') {
      toastSticky('install', '正在给手机安装「手机工作台」…', 'ok');
      return;
    }
    clearToast('install');

    if (s.install === 'ok' || s.install === 'installed' || s.install === 'reinstalled') {
      if (before === 'installing' || s.install === 'installed' || s.install === 'reinstalled') {
        toast('手机端已就绪', 'ok');
      }
      // 装完顺手问一句要不要转无线（用户 m34696）：这一步不做的话用户会以为
      // 还必须插着线，而「拔线也能用」才是这个程序的意义。
      const ph = state.conn && state.conn.phone;
      if (ph && !ph.isEmulator && !ph.isWireless && before === 'installing') {
        afterInstallAskWifi();
      }
    } else if (s.install === 'failed' && before !== 'failed') {
      toast('手机端安装失败：' + (s.installError || '未知原因'), 'err');
    } else if (s.install === 'no-apk' && before !== 'no-apk') {
      toast('交付包里缺手机端安装包，没法自动安装', 'err');
    }
    return;
  }
  if (s.id === null) {
    toast(s.error || '主进程异常', 'err');
    return;
  }
  const w = state.sessions.get(s.id);
  if (!w) {
    // 主进程在 session:create 的 await 期间就可能推送 ready/streaming，
    // 那时渲染进程的窗口还没建好。丢掉这条状态会让窗口永远停在「连接中」。
    state.pendingState.set(s.id, s);
    return;
  }
  applyState(w, s);
});

WB.on('wb:scan-progress', (p) => {
  if (!p) return;
  const pct = p.total ? Math.round((p.done / p.total) * 100) : 0;
  // 单例复用：只占屏幕底部一行，扫完自己消失（原来每条都新建一个 toast，
  // 扫 167 个 App 就把底部堆满了）。last=true 时清掉。
  if (p.last === true || (p.total && p.done >= p.total)) {
    clearToast('scan');
    return;
  }
  toastSticky('scan', '扫描中 ' + pct + '%' + (p.label ? '（' + p.label + '）' : ''));
});

// HUD 每秒刷新
setInterval(() => {
  for (const w of state.sessions.values()) {
    if (!w.streaming) continue;
    const dt = (performance.now() - w.t0) / 1000;
    if (!dt) continue;
    const fps = (w.frames / dt).toFixed(0);
    const kbps = ((w.bytes * 8) / dt / 1000).toFixed(0);
    if (w.lastErr) { w.badge.textContent = '出错'; continue; }
    // 有些包（如车机版 App）没有可启动的 Activity，虚拟屏里永远是空的。
    // 显示「已连接 · 无画面」比一直 0 fps 更像人话，也提示了下一步。
    if (w.frames === 0 && dt > 6) {
      w.badge.textContent = '已连接 · 无画面';
      continue;
    }
    // 这个 App 自己锁了竖屏：HUD 每秒刷一次，必须在这里也带上，否则那条
    // 「竖屏应用 · 不支持横屏」的提示最多显示 1 秒就被 fps 覆盖掉了。
    const pre = w.oriRejected ? '竖屏应用 · ' : '';
    // 画面缩放比例（用户 m29343「桌面端和手机上看着不一样」的另一半：
    // 解码帧是手机原始像素 1264×2800，窗口只放得下四成就缩到 42%）。
    // 这不是 App 重新排版，是纯缩放 —— 把比例写进徽章，配标题栏那颗
    // 「原尺寸 1:1」按钮，用户一眼能判断「是缩了」还是「真变了」。
    // 接近 1:1 就不显示，免得平时一直占地方。
    let scaleTxt = '';
    if (w.canvas && w.canvas.width > 0) {
      const shown = w.canvas.getBoundingClientRect().width;
      const sc = shown / w.canvas.width;
      if (sc > 0 && sc < 0.95) scaleTxt = ' · 显示 ' + Math.round(sc * 100) + '%';
    }
    w.badge.textContent = pre + fps + ' fps · ' + kbps + ' kbps'
      + (w.oriRejected ? ' · 不支持横屏' : '') + scaleTxt;
  }
}, 1000);

// ---------------------------------------------------------------------------
// 文件抽屉
// ---------------------------------------------------------------------------

function markFileMode(on) {
  const desk = $('desktop');
  if (desk) desk.classList.toggle('file-mode', !!on);
}

function openDrawer() {
  // 用户 m33894 第 2 条：文件一打开就把投屏窗口盖住了。
  // 改成和「日历与待办」同一套逻辑 —— 它占右侧那一列，舞台不动、窗口不被遮。
  const connected = !!(state.conn && state.conn.connected);
  if (!connected) {
    toast('还没连上手机，文件面板要连上手机才能用', 'err');
    return;
  }
  // 右列被收起时先展开，否则列宽是 0，列表没法看。
  // 记一笔「这次是为了看文件才展开的」，关掉面板时再收回去 ——
  // 不然关掉文件面板后右列一直占着，第三个窗口再也回不来（用户 m33894 第 2 条）。
  if (state.config.homeCollapsed === true) {
    state.fileAutoExpanded = true;
    patchConfig({ homeCollapsed: false });
  }
  $('file-drawer').classList.add('show');
  $('file-drawer').setAttribute('aria-hidden', 'false');
  markFileMode(true);
  syncScreenOffUI();   // 顶栏「文件」高亮、「待办」让位（用户 m34202）
  loadFiles(state.filePath);
  loadLocal(state.localPath);
}

function closeDrawer() {
  $('file-drawer').classList.remove('show');
  $('file-drawer').setAttribute('aria-hidden', 'true');
  markFileMode(false);
  hideCtxMenu();
  applyHomeLayout();
  syncScreenOffUI();
  // 为了看文件才展开的右列，关掉面板就收回去（被挤进右缘的窗口会自动回来）
  if (state.fileAutoExpanded) {
    state.fileAutoExpanded = false;
    patchConfig({ homeCollapsed: true }).catch(() => {});
  }
}

async function loadFiles(sub) {
  const list = $('fd-list');
  list.textContent = '';
  const hint = el('div', 'fd-empty', '读取中…');
  list.appendChild(hint);

  // 手机被冻住时主进程要「探测 → 重建转发 → 再试一次」，最坏会花十几秒。
  // 一句「读取中…」干等十几秒，用户只会以为软件卡死了（2026-11-30 实测：
  // 文件抽屉一直停在「读取中…」，其实是文件桥转发端口成了黑洞）。
  // 所以 2.5 秒后换一句能解释的话，让用户知道不是死了、是在等手机。
  const slow = setTimeout(() => {
    if (hint.parentNode === list) hint.textContent = '手机没响应，正在重新连它的文件服务…';
  }, 2500);

  try {
    const r = await call('files:list', sub || '.');
    state.filePath = r.path || sub || '.';
    state.fileItems = r.items || [];
    state.fileSel.clear();
    renderFiles();
  } catch (e) {
    list.textContent = '';
    const box = el('div', 'fd-empty', '打不开这个目录\n' + e.message);
    // 给一个「重试」出口：用户可能刚在手机上把 App 拉回前台，
    // 这时不必关掉抽屉再开一次。
    const again = el('button', 'btn btn-ghost btn-sm', '重试');
    again.style.marginTop = '10px';
    again.addEventListener('click', () => loadFiles(state.filePath || '.'));
    box.appendChild(document.createElement('br'));
    box.appendChild(again);
    list.appendChild(box);
  } finally {
    clearTimeout(slow);
  }
  refreshPhoneRoot();
  updateZipBtn();
}

function joinPath(dir, name) {
  if (!dir || dir === '.') return name;
  return dir.replace(/\/+$/, '') + '/' + name;
}

function parentPath(p) {
  if (!p || p === '.') return '.';
  const parts = p.split('/').filter(Boolean);
  parts.pop();
  return parts.length ? parts.join('/') : '.';
}

function renderFiles() {
  const list = $('fd-list');
  list.textContent = '';

  // 面包屑
  const crumbs = $('fd-path');
  crumbs.textContent = '';
  const mk = (label, target) => {
    const b = el('button', 'crumb', label);
    b.style.background = 'none';
    b.style.border = 'none';
    b.style.cursor = 'pointer';
    b.style.font = 'inherit';
    b.style.padding = '0 2px';
    b.addEventListener('click', () => loadFiles(target));
    crumbs.appendChild(b);
  };
  mk('根目录', '.');
  let acc = '';
  // 同上：根上是 '.'，不过滤掉会多出一个「.」面包屑（截图里就是「根目录 / .」）
  for (const seg of String(state.filePath || '.').split('/').filter((s) => s && s !== '.')) {
    acc = acc ? acc + '/' + seg : seg;
    crumbs.appendChild(el('span', 'muted', ' / '));
    mk(seg, acc);
  }

  if (!state.fileItems.length) {
    list.appendChild(el('div', 'fd-empty', '这个目录是空的\n可以上传文件或新建文件夹'));
    return;
  }

  // 手机端 /api/files 给的字段是 dir（见 apk WsServer 的 items 构造），
  // 早先只认 isDir / type='dir'，结果所有文件夹都被当文件显示、点进去变下载。
  const isDirItem = (i) => !!(i && (i.dir === true || i.isDir === true || i.type === 'dir'));
  const dirs = state.fileItems.filter(isDirItem);
  const files = state.fileItems.filter((i) => !isDirItem(i));
  dirs.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));
  files.sort((a, b) => String(a.name).localeCompare(String(b.name), 'zh'));

  for (const it of dirs.concat(files)) {
    const isDir = isDirItem(it);
    const p = joinPath(state.filePath, it.name);
    const row = el('div', 'fd-row');

    const cb = document.createElement('input');
    cb.type = 'checkbox';
    cb.style.margin = '0 2px 0 0';
    cb.addEventListener('click', (e) => e.stopPropagation());
    cb.addEventListener('change', () => {
      if (cb.checked) state.fileSel.add(p);
      else state.fileSel.delete(p);
      updateZipBtn();
    });
    row.appendChild(cb);

    const ico = el('span', 'fd-ico');
    ico.innerHTML = isDir
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.4h6a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>';
    row.appendChild(ico);

    const name = el('span', 'fd-name', it.name);
    name.title = it.name;
    name.style.cursor = 'pointer';
    // 单击弹操作菜单（用户 m26498：「先按钮吧 单击后给出选项吧 把常用的功能加进去
    // 其实就像在文件夹操作那种」）。目录还是直接进去 —— 那是最常用的一步，
    // 为它多弹一层菜单只会变慢。
    name.addEventListener('click', (e) => {
      if (isDir) loadFiles(p);
      else showCtxMenu(e, phoneEntryMenu(it, p));
    });
    row.appendChild(name);

    // 文件行可拖到资源管理器（拖出去就是复制一份到电脑）。
    // 目录不拖：拖一整个目录出去还得先打包，不如点进去再挑。
    if (!isDir) {
      row.draggable = true;
      row.title = '拖到资源管理器就能保存到电脑';
      // 悬停即预取：startDrag 会扣住鼠标直到松手，不能等拖起来再下载。
      // 只在真的移动到行上时下一次，失败静默（用户可能只是划过）。
      let warmed = false;
      row.addEventListener('pointerenter', () => {
        if (warmed) return;
        warmed = true;
        WB.invoke('files:stageDrag', { path: p }).catch(() => {});
      });
      row.addEventListener('dragstart', (e) => {
        e.preventDefault();
        // 同步告知主进程起原生拖拽；浏览器侧不设拖拽数据（那不是真文件）
        if (WB.startDrag) WB.startDrag(p);
      });
    }

    row.appendChild(el('span', 'fd-size', isDir ? '' : fmtSize(it.size)));
    if (it.mtime) row.appendChild(el('span', 'fd-size', fmtTime(it.mtime)));

    const acts = el('div', 'fd-acts');
    if (!isDir) {
      const dl = el('button', 'icon-btn', '');
      dl.title = '下载到电脑';
      dl.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 4v11"/><path d="M8 11l4 4 4-4"/><path d="M5 20h14"/></svg>';
      dl.addEventListener('click', (e) => { e.stopPropagation(); downloadFile(p); });
      acts.appendChild(dl);
    }
    const del = el('button', 'icon-btn', '');
    del.title = '删除';
    del.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M4 7h16"/><path d="M9 7V4h6v3"/><path d="M6 7l1 13h10l1-13"/></svg>';
    del.addEventListener('click', (e) => { e.stopPropagation(); removeFile(p, it.name); });
    acts.appendChild(del);
    row.appendChild(acts);

    list.appendChild(row);
  }
}

function updateZipBtn() {
  const btn = $('fd-zip');
  btn.disabled = state.fileSel.size === 0;
  btn.textContent = state.fileSel.size ? '打包 ZIP（' + state.fileSel.size + '）' : '打包 ZIP';
}

async function downloadFile(p) {
  toast('正在下载…');
  const r = await tryCall('files:saveAs', { path: p }, '下载失败');
  if (r && r.saved) toast('已保存到 ' + r.path, 'ok');
}

async function removeFile(p, name) {
  if (!confirm('确定删除「' + name + '」吗？手机上下载目录里的 _versions 会留一份备份。')) return;
  const r = await tryCall('files:remove', { path: p }, '删除失败');
  if (r) {
    toast('已删除', 'ok');
    loadFiles(state.filePath);
  }
}

async function uploadFiles(fileList) {
  if (!fileList || !fileList.length) return;
  for (const f of fileList) {
    try {
      // 从资源管理器拖进来的 File 自带真实路径，交给主进程自己读盘上传
      // （几百 MB 的文件若走 base64 IPC，渲染进程会先被字符串拼死）。
      const localPath = WB.pathForFile ? WB.pathForFile(f) : '';
      if (localPath) {
        const r = await call('files:uploadLocal', { path: state.filePath, localPath });
        toast('已上传 ' + (r && r.name ? r.name : f.name), 'ok');
        continue;
      }
      // 退回内联上传（比如从浏览器里拖过来的 Blob，没有本地路径）
      const buf = await f.arrayBuffer();
      const data = bufToBase64(buf);
      await call('files:upload', { path: state.filePath, name: f.name, data });
      toast('已上传 ' + f.name, 'ok');
    } catch (e) {
      toast('上传 ' + f.name + ' 失败：' + e.message, 'err');
    }
  }
  loadFiles(state.filePath);
}

// ---------------------------------------------------------------------------
// 本地工作目录（文件抽屉下半栏）
// ---------------------------------------------------------------------------

// 手机侧目录名显示在上栏头部（"手机 · /storage/emulated/0/Download"）
//
// 以手机为准：`files:root` 直接从手机读（它存在 SharedPreferences 里，进程重启
// 也还在，用户也可能直接在手机上改过）。`bridge:status` 里的 health.workdir
// 是同一个值，但那条路要求文件桥刚好是通的；这里失败就退回缓存值，不让
// 标题栏空着。
async function refreshPhoneRoot() {
  const box = $('fd-root');
  if (!box) return;
  let wd = '';
  try {
    const r = await WB.invoke('files:root');
    if (r && r.ok && r.data && r.data.root) wd = r.data.root;
  } catch (_) { /* 桥没通，下面退回缓存 */ }
  if (!wd) wd = (state.config && state.config.phoneDir) || '';
  box.textContent = wd || '手机工作目录';
  box.title = wd ? (wd + '（点右边的文件夹图标换一个）') : '工作目录未知';
}

// 换手机侧工作目录。校验全在手机端做（必须在手机存储内、不能是存储根、
// 必须可写），这里只把它的报错原样弹出来。
async function changePhoneDir() {
  const cur = (state.config && state.config.phoneDir) || '/storage/emulated/0/Download';
  const v = await askText({
    title: '换手机工作目录',
    label: '手机上要用的绝对路径',
    placeholder: '/storage/emulated/0/Download',
    value: cur,
    okText: '换过去',
    validate: (s) => {
      const t = String(s || '').trim();
      if (!t) return '不能为空';
      if (t[0] !== '/') return '要写绝对路径，以 / 开头，比如 /storage/emulated/0/Download';
      if (t === '/storage/emulated/0' || t === '/storage/emulated/0/') {
        return '不能把整个手机存储当工作目录，请选它下面的一个文件夹';
      }
      return '';
    },
  });
  if (!v) return;
  const target = String(v).trim();
  const r = await tryCall('files:set-root', target, '换手机目录失败');
  if (!r) return;
  const root = (r && r.root) || target;
  toast('手机工作目录已换成 ' + root, 'ok');
  refreshPhoneRoot();
  loadFiles('.');
}

function localStatusLine() {
  const l = state.localInfo || {};
  if (!l.dir) return '还没选文件夹';
  if (!l.exists) return l.dir + '（已不在）';
  return l.dir;
}

async function loadLocal(sub) {
  const list = $('lc-list');
  if (!list) return;
  const foot = $('lc-foot');
  const hint = $('lc-hint');

  // 还没选目录：给一句能看懂的空态，而不是报错
  const st = await WB.invoke('local:status');
  const info = (st && st.ok && st.data) || { dir: '', exists: false, entries: 0 };
  state.localInfo = info;
  if ($('lc-root')) {
    $('lc-root').textContent = localStatusLine();
    $('lc-root').title = info.dir || '';
  }
  if (!info.dir) {
    list.textContent = '';
    list.appendChild(el('div', 'fd-empty', '还没选本地文件夹\n点下面「选择文件夹」，之后下载就会直接进这里'));
    if (foot) foot.classList.remove('hidden');
    if ($('lc-pick2')) $('lc-pick2').classList.remove('hidden');
    if (hint) hint.textContent = '先选一个电脑上的文件夹，下载就会直接进这里';
    return;
  }
  if (!info.exists) {
    list.textContent = '';
    list.appendChild(el('div', 'fd-empty', '这个文件夹不见了：' + info.dir + '\n重新选一个'));
    if (foot) foot.classList.remove('hidden');
    if ($('lc-pick2')) $('lc-pick2').classList.remove('hidden');
    return;
  }
  if (foot) foot.classList.add('hidden');

  list.textContent = '';
  list.appendChild(el('div', 'fd-empty', '读取中…'));
  try {
    const r = await call('local:list', sub || '.');
    state.localPath = r.path || sub || '.';
    state.localItems = r.items || [];
    renderLocal();
  } catch (e) {
    list.textContent = '';
    list.appendChild(el('div', 'fd-empty', '打不开这个目录\n' + e.message));
  }
}

function renderLocal() {
  const list = $('lc-list');
  list.textContent = '';

  // 面包屑
  const crumbs = $('lc-path');
  crumbs.textContent = '';
  const mk = (label, target) => {
    const b = el('button', 'crumb', label);
    b.style.background = 'none';
    b.style.border = 'none';
    b.style.cursor = 'pointer';
    b.style.font = 'inherit';
    b.style.padding = '0 2px';
    b.addEventListener('click', () => loadLocal(target));
    crumbs.appendChild(b);
  };
  mk('工作目录', '.');
  let acc = '';
  // state.localPath 在根上是 '.'，直接 split 会多出一个「.」面包屑
  for (const seg of String(state.localPath || '.').split('/').filter((s) => s && s !== '.')) {
    acc = acc ? acc + '/' + seg : seg;
    crumbs.appendChild(el('span', 'muted', ' / '));
    mk(seg, acc);
  }

  if (!state.localItems.length) {
    list.appendChild(el('div', 'fd-empty', '这个文件夹是空的'));
    return;
  }

  for (const it of state.localItems) {
    const isDir = it.dir === true;
    const p = joinPath(state.localPath, it.name);
    // no-check：下半栏没有勾选框，补一个等宽占位，让两栏文件名对齐（见 style.css）
    const row = el('div', 'fd-row no-check');

    const ico = el('span', 'fd-ico');
    ico.innerHTML = isDir
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M3 7a2 2 0 0 1 2-2h4l2 2.4h6a2 2 0 0 1 2 2V17a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/></svg>'
      : '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linejoin="round"><path d="M6 3h8l4 4v14H6z"/><path d="M14 3v4h4"/></svg>';
    row.appendChild(ico);

    const name = el('span', 'fd-name', it.name);
    name.title = it.name;
    name.addEventListener('click', (e) => {
      if (isDir) {
        loadLocal(p);
      } else {
        // 单击本地文件：弹菜单（跟资源管理器一样），不是直接动作
        showCtxMenu(e, localEntryMenu(it, p));
      }
    });
    row.appendChild(name);

    // 本地文件可以拖进手机窗口以外的任何地方（这里只做「拖出去到资源管理器」意义不大，
    // 所以不挂 draggable —— 本地文件本来就在电脑上）
    row.appendChild(el('span', 'fd-size', isDir ? '' : fmtSize(it.size)));
    if (it.mtime) row.appendChild(el('span', 'fd-size', fmtTime(it.mtime)));

    // 悬停出现「上传到手机」按钮：最常用的一条，别藏在菜单里
    if (!isDir) {
      const acts = el('div', 'fd-acts');
      const up = el('button', 'icon-btn', '');
      up.title = '上传到手机当前目录';
      up.innerHTML = '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 20V9"/><path d="M8 13l4-4 4 4"/><path d="M5 4h14"/></svg>';
      up.addEventListener('click', (e) => { e.stopPropagation(); uploadLocalToPhone(p, it.name); });
      acts.appendChild(up);
      row.appendChild(acts);
    }

    list.appendChild(row);
  }
}

// 单击手机文件/文件夹的菜单
function phoneEntryMenu(it, p) {
  const isDir = !!(it && (it.dir === true || it.isDir === true || it.type === 'dir'));
  const items = [];
  if (isDir) {
    items.push({ label: '打开', run: () => loadFiles(p) });
  } else {
    items.push({ label: '下载到本地工作目录', run: () => downloadToLocal(p) });
    items.push({ label: '下载到…（每次问我）', run: () => downloadFile(p) });
  }
  items.push({ sep: true });
  items.push({ label: '删除', danger: true, run: () => removeFile(p, it.name) });
  return items;
}

// 单击本地文件的菜单
function localEntryMenu(it, p) {
  const items = [];
  items.push({ label: '上传到手机当前目录', run: () => uploadLocalToPhone(p, it.name) });
  items.push({ label: '在资源管理器中显示', run: () => revealLocal(p) });
  items.push({ sep: true });
  items.push({ label: '删除（只删电脑上的）', danger: true, run: () => removeLocal(p, it.name) });
  return items;
}

// --- 弹出菜单 ---
let ctxMenuEls = null;

function hideCtxMenu() {
  const m = $('ctx-menu');
  if (m) m.classList.add('hidden');
  ctxMenuEls = null;
}

// 窗口的「更多」菜单（用户 m32979：标题栏那些缩放按钮冗余）。
//
// 尺寸、剪贴板、最小化这些都是低频操作 —— 放进点开有字的菜单，比一排只能靠
// 悬停提示去猜的图标好认。常驻只留「小喇叭（真有声音才出现）」和「关闭」。
// 窗口是自由布局（用户 m33294 退回了固定布局），所以「换一档大小」也放在这里，
// 而不是再占一个图标位。
function showWindowMenu(w, ev) {
  // 用户 m33894 第 3 条撤掉了「铺满 / 1:1 / 换一档」；之后 m34881 又定了「窗口不设
  // 自由拖动」，位置和列宽都由整页三等分算出来（`GRID_LOCKED`）。所以这里只剩
  // 真正每天会用到的三项：剪贴板、最小化、关闭。要放大就只能等以后另做一档。
  const items = [];
  // 剪贴板：把电脑剪贴板里的字推到手机剪贴板（不粘贴，用户在手机上自己粘）。
  // 「手机复制 → 电脑粘贴」是自动的（主进程直接写电脑剪贴板），不需要按钮。
  items.push({ label: '把电脑剪贴板同步到手机', run: () => pushClipboard(w) });
  items.push({
    label: w.minimized ? '恢复窗口' : '最小化到右边缘',
    run: () => toggleMinimize(w.node),
  });
  items.push({ sep: true });
  items.push({ label: '关闭这个窗口', danger: true, run: () => closeWindow(w.id) });
  showCtxMenu(ev, items);
}

function showCtxMenu(ev, items) {
  const m = $('ctx-menu');
  if (!m) return;
  ev.preventDefault();
  ev.stopPropagation();
  m.textContent = '';
  for (const it of items) {
    if (it.sep) {
      m.appendChild(el('div', 'ctx-sep'));
      continue;
    }
    const b = el('button', 'ctx-item' + (it.danger ? ' danger' : ''), it.label);
    b.addEventListener('click', (e) => {
      e.stopPropagation();
      hideCtxMenu();
      Promise.resolve().then(it.run).catch((err) => toast(err.message || String(err), 'err'));
    });
    m.appendChild(b);
  }
  // 先显示再量尺寸，否则读不到宽高、贴边判断会错
  m.classList.remove('hidden');
  const r = m.getBoundingClientRect();
  const x = Math.min(ev.clientX, window.innerWidth - r.width - 8);
  const y = Math.min(ev.clientY, window.innerHeight - r.height - 8);
  m.style.left = Math.max(8, x) + 'px';
  m.style.top = Math.max(8, y) + 'px';
  ctxMenuEls = true;
}

// --- 两个方向的操作 ---

// 手机 → 本地工作目录（不弹框）
async function downloadToLocal(p) {
  if (!state.localInfo || !state.localInfo.dir) {
    toast('先选一个本地工作文件夹', 'err');
    return;
  }
  toast('正在下载…');
  const r = await tryCall('local:download', { path: p, sub: state.localPath }, '下载失败');
  if (r) {
    toast('已保存到 ' + r.name, 'ok');
    loadLocal(state.localPath);
  }
}

// 本地 → 手机当前目录
async function uploadLocalToPhone(localSub, name) {
  toast('正在上传 ' + (name || '') + '…');
  const r = await tryCall('local:upload', { localSub, phonePath: state.filePath }, '上传失败');
  if (r) {
    toast('已上传 ' + (r.name || name || ''), 'ok');
    loadFiles(state.filePath);
  }
}

async function revealLocal(localSub) {
  const r = await tryCall('local:reveal', { sub: localSub }, '定位失败');
  if (r && r.ok === false) toast(r.reason || '定位失败', 'err');
}

async function removeLocal(localSub, name) {
  if (!confirm('确定从电脑上删除「' + name + '」吗？（手机上的那份不受影响）')) return;
  const r = await tryCall('local:remove', { sub: localSub }, '删除失败');
  if (r) {
    toast('已删除', 'ok');
    loadLocal(state.localPath);
  }
}

async function pickLocalDir() {
  const r = await tryCall('local:pick-dir', null, '选择文件夹失败');
  if (!r || !r.ok) return;
  toast('本地工作目录：' + r.dir, 'ok');
  await loadLocal('.');
}

// ---------------------------------------------------------------------------
// 设置页
// ---------------------------------------------------------------------------

function openSettings() {
  $('mask').classList.add('show');
  $('settings').classList.add('show');
  $('settings').setAttribute('aria-hidden', 'false');
  // 每次打开都重读一次安装状态：用户可能刚在手机上手动卸过
  syncInstallUI();
}

function closeSettings() {
  $('mask').classList.remove('show');
  $('settings').classList.remove('show');
  $('settings').setAttribute('aria-hidden', 'true');
}

function syncSettingsUI() {
  const c = state.config;
  $('set-quality').value = c.quality || 'balanced';
  $('set-max-windows').value = String(c.maxWindows || 3);
  $('set-adb-port').value = String(c.adbServerPort || 5038);
  $('set-phone-addr').value = c.lastPhoneIp || '';
  setSwitch($('set-navbar'), !!c.showNavBar);
  setSwitch($('set-audio'), !!c.audio);
  setSwitch($('set-autohide'), !!c.hideAppBarAfterIdle);
  if ($('set-wheel-flip')) setSwitch($('set-wheel-flip'), c.wheelFlip === true);
  if ($('set-resize-display')) setSwitch($('set-resize-display'), c.resizeDisplay === true);
  // 默认开（store v7）。老配置里没这个字段时 c.showSystemBars 是 true。
  if ($('set-system-bars')) setSwitch($('set-system-bars'), c.showSystemBars !== false);
  setSwitch($('set-keep-active'), c.keepActive !== false);
  setSwitch($('set-screen-off'), !!state.screenOff);
  setSwitch($('set-auto-screen-off'), !!c.autoScreenOff);
    // 「连上手机后自动熄屏」的秒数（0 = 关闭）
    if ($('set-auto-off-sec')) {
      const sec = Number(c.autoOffSec);
      $('set-auto-off-sec').value = [0, 5, 10, 30, 60].indexOf(sec) >= 0 ? String(sec) : '10';
    }

  // 外观（规格 §6.7）
  const themeSel = $('set-theme');
  if (themeSel) themeSel.value = c.theme || 'dark';
  const wallSel = $('set-wallpaper');
  if (wallSel) wallSel.value = (c.wallpaper && c.wallpaper !== 'custom') ? c.wallpaper : 'gradient';
  const wallDesc = $('set-wall-desc');
  if (wallDesc) {
    wallDesc.textContent = c.wallpaper === 'custom' ? '自定义图片（点「选图片」可更换）' : '自带渐变；也可以选极光、纯色或自己的图片';
  }

  // 连接方式 / 固定端口（规格 §6.7）
  const modeSel = $('set-connect-mode');
  if (modeSel) modeSel.value = c.connectMode || 'wifi';
  setSwitch($('set-fixed-port'), c.switchToFixedPort !== false);

  // 屏幕方向 / 虚拟屏尺寸（CarPlus 画面设置）
  const ort = $('set-orientation');
  if (ort) ort.value = c.orientation || 'portrait';
  const dens = $('set-density');
  if (dens) dens.value = c.layoutDensity === 'tablet' ? 'tablet' : 'phone';
  updateDensityHint();
  const vdMode = c.vdSizeMode || 'follow';
  const vdSel = $('set-vd-size');
  if (vdSel) vdSel.value = vdMode;
  const row = $('row-vd-custom');
  if (row) row.classList.toggle('hidden', vdMode !== 'custom');
  const wIn = $('set-vd-w');
  const hIn = $('set-vd-h');
  const dIn = $('set-vd-dpi');
  if (wIn) wIn.value = String(c.vdWidth || 720);
  if (hIn) hIn.value = String(c.vdHeight || 1560);
  if (dIn) dIn.value = String(c.vdDpi || 0);
}

// 主题：只改 body 上的标记，具体配色全在 style.css 里（夜间默认，白天整层覆盖）
function applyTheme(theme) {
  const t = theme === 'light' ? 'light' : 'dark';
  document.body.dataset.theme = t;
}

// 壁纸：三档自带 + 自定义图片（自定义走 wbwall:// 协议，图片在用户的配置目录里）
async function applyWallpaper(kind, url) {
  const w = kind || 'gradient';
  document.body.dataset.wallpaper = w;
  const layer = $('wallpaper-img');
  if (!layer) return;
  if (w !== 'custom') {
    layer.classList.remove('on');
    layer.style.backgroundImage = '';
    return;
  }
  let u = url;
  if (!u) {
    try {
      const r = await call('app:wallpaper-url');
      if (r && r.kind === 'custom' && r.url) u = r.url;
    } catch (_) { /* 读不到就保持渐变 */ }
  }
  if (!u) {
    document.body.dataset.wallpaper = 'gradient';
    layer.classList.remove('on');
    return;
  }
  layer.style.backgroundImage = 'url("' + u + '")';
  layer.classList.add('on');
}

async function pickWallpaper() {
  const btn = $('set-wall-pick');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '选择中…'; }
  try {
    const r = await call('app:pick-wallpaper');
    if (r && r.canceled) return;
    if (r && r.url) {
      state.config = await call('store:get');
      syncSettingsUI();
      await applyWallpaper('custom', r.url);
      toast('壁纸已更新', 'ok');
    }
  } catch (e) {
    toast('选壁纸失败：' + e.message, 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || '选图片'; }
  }
}

// 开机自启：只有打包版才真正写注册表，开发态返回 supported:false
async function syncAutoLaunchUI() {
  const btn = $('set-autolaunch');
  const desc = $('set-autolaunch-desc');
  if (!btn) return;
  try {
    const st = await call('app:autolaunch');
    setSwitch(btn, !!st.enabled);
    btn.disabled = st.supported === false;
    if (desc && st.supported === false) {
      desc.textContent = '只有打包后的版本才能设置开机自启（开发态不写注册表）';
    } else if (desc && st.error) {
      desc.textContent = '开机后自动打开投屏工作台（设置失败：' + st.error + '）';
    }
  } catch (_) { /* 忽略 */ }
}

function setSwitch(node, on) {
  node.classList.toggle('on', on);
  node.setAttribute('aria-checked', on ? 'true' : 'false');
}

// 桌面快捷方式（用户 m25023 第 4 条）。
// 绿色免安装版没有安装器，electron-builder 的 dir 目标也不建快捷方式 ——
// 所以做成设置页里一个按钮，点一下在主进程用 WScript.Shell 建 .lnk
// （与 Escrcpy 的 create-desktop-shortcuts.vbs 同一套 API，只是不用带 vbs）。
async function syncShortcutUI() {
  const btn = $('set-shortcut');
  const desc = $('set-shortcut-desc');
  if (!btn) return;
  try {
    const st = await call('app:shortcut', 'status');
    if (st.supported === false) {
      btn.disabled = true;
      btn.textContent = '不可用';
      if (desc) desc.textContent = st.reason || '当前环境不支持创建快捷方式';
      return;
    }
    if (st.exists) {
      btn.disabled = false;
      btn.textContent = '重新创建';
      if (desc) desc.textContent = '桌面上已有「投屏工作台」图标';
    } else {
      btn.disabled = false;
      btn.textContent = '创建';
    }
  } catch (_) { /* 忽略 */ }
}

async function makeDesktopShortcut() {
  const btn = $('set-shortcut');
  const desc = $('set-shortcut-desc');
  const old = btn ? btn.textContent : '';
  if (btn) { btn.disabled = true; btn.textContent = '创建中…'; }
  try {
    const r = await call('app:shortcut', 'create');
    if (r && r.ok) {
      toast('桌面快捷方式已创建', 'ok');
      if (desc) desc.textContent = '桌面上已有「投屏工作台」图标';
    } else {
      const why = r && r.failed && r.failed.length ? (r.failed[0].err || '') : (r && r.reason) || '未知原因';
      toast('创建快捷方式失败：' + why, 'err');
    }
  } catch (e) {
    toast('创建快捷方式失败：' + e.message, 'err');
  } finally {
    if (btn) { btn.disabled = false; btn.textContent = old || '创建'; }
    await syncShortcutUI();
  }
}

// 手机端 App 的安装状态。连上手机后主进程会自动装（没装就装、旧了就重装），
// 这里只负责把结果说清楚，外加一个「重新安装手机端」的手动按钮。
const INSTALL_TEXT = {
  idle: '连上手机后自动检查，没装就装、旧了就重装',
  unknown: '查不到手机上的安装状态（手机可能刚重启），稍后自动重试',
  'no-device': '还没连上手机，连上后会自动装',
  'no-apk': '交付包里缺手机端安装包，没法自动安装',
  installing: '正在装到手机上，别拔线……',
  ok: '手机上已经装好了',
  failed: '安装失败，点右边按钮重试',
};

async function syncInstallUI() {
  const btn = $('set-app-install');
  const desc = $('set-app-desc');
  if (!btn || !desc) return;
  try {
    const st = await call('app:install-state');
    const text = INSTALL_TEXT[st.state] || INSTALL_TEXT.idle;
    desc.textContent = st.installedVersion && st.state === 'ok'
      ? text + '（' + st.installedVersion + '）'
      : text;
    btn.disabled = st.state === 'installing' || !st.hasApk;
    btn.textContent = st.state === 'ok' ? '重新安装手机端' : '安装到手机';
  } catch (_) { /* 拿不到状态就别挡着界面 */ }
}

async function reinstallPhoneApp() {
  const btn = $('set-app-install');
  const desc = $('set-app-desc');
  if (!btn) return;
  const old = btn.textContent;
  btn.disabled = true;
  btn.textContent = '安装中…';
  if (desc) desc.textContent = '正在装到手机上，别拔线……';
  try {
    const r = await call('app:install-phone', { force: true });
    if (r && r.state === 'ok') {
      toast('手机端已重新装好', 'ok');
    } else if (r && r.state === 'no-apk') {
      toast('交付包里缺手机端安装包', 'err');
    } else {
      toast('安装失败：' + ((r && r.error) || '未知原因'), 'err');
    }
  } catch (e) {
    toast('安装失败：' + (e.message || e), 'err');
  } finally {
    btn.textContent = old;
    syncInstallUI();
  }
}

// 界面密度的提示文案：告诉用户「平板布局」到底会变成多少 dp。
// 换算：sw_dp = min(宽,高)像素 / (dpi/160)，Android 平板门槛是 600dp。
// dpi 由主进程按手机的**真实像素**算（layout:density-preview），这里不自己猜 ——
// 早先用窗口舞台尺寸反推，提示说 290 而实际是 280，误导用户。
async function updateDensityHint() {
  const el = $('set-density-desc');
  if (!el) return;
  const mode = $('set-density') ? $('set-density').value : 'phone';
  if (mode !== 'tablet') { el.textContent = ''; return; }
  try {
    // 注意用 call() 而不是 WB.invoke() —— invoke 返回的是 { ok, data } 包装，
    // 直接取 r.dpi 永远是 undefined（这坑踩过一次，提示一直空着）。
    const r = await call('layout:density-preview');
    if (!r || !r.ok || !r.dpi) { el.textContent = ''; return; }
    el.textContent = '　按手机当前尺寸会自动用 ' + r.dpi + ' dpi（约 ' + r.sw + 'dp）';
  } catch (_) {
    el.textContent = '';
  }
}

async function patchConfig(patch) {
  try {
    const next = await call('store:patch', patch);
    state.config = next;
    syncSettingsUI();
    applyLayoutFromConfig();
    // 右侧那一列（日历与待办）收起/展开：任何改配置的路径都要刷新布局，
    // 不能只在点击处理里调 —— 否则「配置变了、界面没动」，看着像点了没反应。
    if (Object.prototype.hasOwnProperty.call(patch, 'homeCollapsed')) {
      applyHomeLayout();
      // 三个窗口时展开待办：舞台只剩 2/3，放得下的只有两列，第三个会被收进右缘
      // （用户 m33542 定的是「待办展开时最多两个窗口」；用户 m33894 第 1 条要求
      //   窗口尺寸不许因此变化，所以是「收起来」而不是「挤窄」）。
      if (next.homeCollapsed !== true && state.sessions.size > COL_CAP_WITH_SIDE) {
        toast('待办展开了，只放得下两个窗口；多出来的那个已收进右缘（收起待办会自动回来）', 'ok');
      }
    }
    // 主题与壁纸是「立即生效」的，改完要马上反映到 body 上
    if (Object.prototype.hasOwnProperty.call(patch, 'theme')) applyTheme(next.theme);
    if (Object.prototype.hasOwnProperty.call(patch, 'wallpaper')) {
      await applyWallpaper(next.wallpaper);
    }
    if (Object.prototype.hasOwnProperty.call(patch, 'launchAtLogin')) syncAutoLaunchUI();
  } catch (e) {
    toast('保存设置失败：' + e.message, 'err');
  }
}

function applyLayoutFromConfig() {
  // 应用栏始终宽版（带搜索框）；自动收起只在开了开关时生效
  $('appbar').classList.add('wide');
  if (!state.config.hideAppBarAfterIdle) $('appbar').classList.remove('hidden-idle');
  // 底部导航栏开关：改对已开窗口生效
  for (const w of state.sessions.values()) {
    if (state.config.showNavBar && !w.nav) {
      w.nav = buildNav(w.id);
      w.node.appendChild(w.nav);
    } else if (!state.config.showNavBar && w.nav) {
      w.nav.remove();
      w.nav = null;
    }
  }
}

// ---------------------------------------------------------------------------
// 连接对话框
// ---------------------------------------------------------------------------

/**
 * 各家「怎么打开开发者选项」的步骤。
 *
 * 菜单名字各家不同，让用户自己找很费劲 —— CarPlus 也是每台机子一份图文。
 * 这里只写文字步骤，不抄它的配图。内容照 HarmonyOS 6 / MIUI / ColorOS /
 * OriginOS / One UI 的实际菜单层级写，实测这台荣耀（HKMagicOS）就是第一套。
 */
const BRAND_STEPS = {
  honor: {
    name: '荣耀 / 华为（HarmonyOS / MagicOS）',
    steps: [
      '打开「设置」，滑到底部点「关于手机」',
      '连续快点「HarmonyOS 版本」或「MagicOS 版本」7 次，直到提示已进入开发者模式',
      '返回「设置」，进「系统和更新」→「开发人员选项」',
      '打开「开发人员选项」开关',
      '打开「USB 调试」和「仅充电模式下允许 ADB 调试」',
      '在「开发人员选项」里找到「无线调试」并打开',
    ],
    tip: '建议顺手打开「停用 adb 授权超时功能」，否则电脑一段时间不动就要重新授权。',
  },
  xiaomi: {
    name: '小米 / 红米',
    steps: [
      '打开「设置」→「我的设备」→「全部参数与信息」',
      '连续快点「OS 版本」7 次',
      '返回「设置」→「更多设置」→「开发者选项」',
      '打开「开发者选项」开关',
      '打开「USB 调试」和「USB 调试（安全设置）」',
      '在「开发者选项」里找到「无线调试」并打开',
    ],
    tip: '「USB 调试（安全设置）」不开的话，模拟点击类操作会被拦。',
  },
  oppo: {
    name: 'OPPO / 一加 / realme',
    steps: [
      '打开「设置」，滑到底部点「关于手机」→「版本信息」',
      '连续快点「软件版本号」7 次',
      '返回「设置」→「系统管理与升级」→「开发者选项」',
      '打开「开发者选项」开关',
      '打开「USB 调试」',
      '在「开发者选项」里找到「无线调试」并打开',
    ],
    tip: '建议打开「停用 adb 授权超时功能」。',
  },
  vivo: {
    name: 'vivo / iQOO',
    steps: [
      '打开「设置」，滑到底部点「关于手机」→「版本信息」',
      '连续快点「版本号」7 次',
      '返回「设置」→「其他设置」→「开发者选项」',
      '打开「开发者选项」开关',
      '打开「USB 调试」',
      '在「开发者选项」里找到「无线调试」并打开',
    ],
    tip: '',
  },
  samsung: {
    name: '三星',
    steps: [
      '打开「设置」，滑到底部点「关于手机」→「软件信息」',
      '连续快点「编译编号」7 次',
      '返回「设置」，最底部会出现「开发者选项」',
      '打开「开发者选项」开关',
      '打开「USB 调试」',
      '在「开发者选项」里找到「无线调试」并打开',
    ],
    tip: '建议打开「禁用 adb 授权超时」。',
  },
  other: {
    name: '其他品牌',
    steps: [
      '打开「设置」，滑到底部点「关于手机」',
      '连续快点「版本号」或「编译编号」7 次',
      '返回「设置」，找「开发者选项」（有的在「系统」或「更多设置」里）',
      '打开「开发者选项」开关',
      '打开「USB 调试」',
      '在「开发者选项」里找到「无线调试」并打开',
    ],
    tip: '找不到「无线调试」说明系统版本较老，可以改用「USB 插线」那块，再点「一键转无线」。',
  },
};

function renderBrandGuide() {
  const key = ($('cd-brand') && $('cd-brand').value) || 'honor';
  const g = BRAND_STEPS[key] || BRAND_STEPS.other;
  const box = $('cd-guide-steps');
  if (!box) return;
  box.textContent = '';
  for (const s of g.steps) {
    const li = document.createElement('li');
    li.textContent = s;
    box.appendChild(li);
  }
  if ($('cd-guide-tip')) $('cd-guide-tip').textContent = g.tip || '';
}

/**
 * 按手机型号猜品牌，省得用户自己在下拉里找。
 * （`state.conn.model` 是手机上读到的 model，例如「PPG AN00」）
 */
function guessBrand() {
  const m = String((state.conn && state.conn.model) || '').toUpperCase();
  if (!m) return null;
  if (/^(PPG|ANY|ELI|BVL|FCP|CRT|REA|PGT|BRQ|LGE|HBN)/.test(m)) return 'honor';
  if (/(REDMI|POCO|MI |^M2|^2[0-9]{3})/.test(m)) return 'xiaomi';
  if (/^(CPH|PHK|PJZ|PJD|LE21|RMX)/.test(m)) return 'oppo';
  if (/^(V2|V1|I2|PD2)/.test(m)) return 'vivo';
  if (/^SM-/.test(m)) return 'samsung';
  return null;
}

function openConnect() {
  $('mask').classList.add('show');
  $('connect-dialog').classList.add('show');
  $('connect-dialog').setAttribute('aria-hidden', 'false');
  // 上次连过的 IP 直接填进配对块的 IP 框，省得用户再抄一遍
  const lastIp = state.config && state.config.lastPhoneIp;
  if (lastIp && !$('cd-pair-ip').value) $('cd-pair-ip').value = lastIp;
  // USB 那块：只有连着非无线设备时才有意义
  const devs = (state.conn && state.conn.devices) || [];
  const usbDev = devs.find((d) => d.state === 'device' && !d.isWireless && !d.isEmulator);
  const usbBtn = $('cd-usb-to-wifi');
  usbBtn.disabled = !usbDev;
  $('cd-usb-desc').textContent = usbDev
    ? '已检测到 USB 连接的设备。切换前会先检查电脑能不能 ping 通手机，不通就不切（切了会连不回来）。'
    : '还没有检测到 USB 连接的设备。用数据线连上电脑，手机上允许「USB 调试」后回来点刷新。';
  // 配图/步骤：能认出品牌就自动选好，认不出留默认（荣耀）
  const guessed = guessBrand();
  if (guessed && $('cd-brand')) $('cd-brand').value = guessed;
  renderBrandGuide();
  renderDevices();
}

function closeConnect() {
  $('mask').classList.remove('show');
  $('connect-dialog').classList.remove('show');
  $('connect-dialog').setAttribute('aria-hidden', 'true');
}

function renderDevices() {
  const box = $('cd-devices');
  box.textContent = '';
  const list = (state.conn && state.conn.devices) || [];
  if (!list.length) {
    box.appendChild(el('div', 'fd-empty', '没有发现已连接的设备\n可以手工填地址，或先用 USB 线连一次并打开无线调试'));
    return;
  }
  for (const d of list) {
    const item = el('div', 'dev-item');
    item.style.cursor = 'pointer';
    item.style.padding = '8px 10px';
    item.style.border = '1px solid var(--line)';
    item.style.borderRadius = 'var(--radius-sm)';
    item.appendChild(el('span', 'dv-name', d.model || d.serial));
    item.appendChild(el('span', 'dv-meta', (d.state || '') + (d.isEmulator ? ' · 模拟器' : '') + (d.isWireless ? ' · 无线' : '')));
    item.addEventListener('click', () => {
      state.selectedDev = d;
      for (const n of box.children) n.style.borderColor = 'var(--line)';
      item.style.borderColor = 'var(--accent-line)';
      if (d.serial) $('cd-addr').value = d.serial;
    });
    box.appendChild(item);
  }
}

async function doConnect() {
  const addr = $('cd-addr').value.trim();
  if (!addr) {
    toast('填手机地址（IP:端口），或从上面列表选一台设备', 'err');
    return;
  }
  const btn = $('cd-confirm');
  btn.disabled = true;
  btn.textContent = '连接中…';
  try {
    const r = await call('adb:connect', { addr, pair: null });
    await refreshAdbState(true);
    if (r && r.phone) {
      toast('已连接 ' + (r.phone.model || r.phone.serial), 'ok');
      closeConnect();
      loadAppsFromCache();
      startWakePoll();
    } else {
      toast('没有连上设备，检查无线调试是否开着', 'err');
    }
  } catch (e) {
    toast('连接失败：' + e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = '连接';
  }
}

// 引导页第一块：USB 一键转无线（规格 §6.1）
//
// 规格里的安全规则：tcpip 之后线上通道就切走了，ping 不通就会连不回来。
// 主进程已经做了 ping 检查并在不通时直接抛错，这里只负责显示结果。
// 装完手机端 App 后问一句「要不要切到无线」（用户 m34696 第 2 条）。
//
// 只在「刚才真的装过」时问，所以用 before === 'installing' 当调用条件；
// 再加一层内存闸，避免一轮里重复弹（例如装完又重连触发第二次 ok）。
let wifiAskedThisRun = false;
async function afterInstallAskWifi() {
  if (wifiAskedThisRun) return;
  wifiAskedThisRun = true;
  // 让「已就绪」那条 toast 先露一下，别让对话框盖住它
  await new Promise((r) => setTimeout(r, 900));
  try { await refreshAdbState(true); } catch (_) { /* 问不出来也无所谓 */ }
  const ph = state.conn && state.conn.phone;
  if (!ph || ph.isEmulator || ph.isWireless) return;
  const yes = await askConfirm({
    title: '手机端装好了，要不要拔线？',
    desc: '现在用的是数据线。切到无线以后拔掉线也能用（手机和电脑在同一个 Wi-Fi 就行）。\n切之前会先检查电脑能不能连到手机；连不通就不切，保持有线。',
    okText: '切到无线',
    cancelText: '先插着线',
  });
  if (yes) await doUsbToWifi();
}

async function doUsbToWifi() {
  const btn = $('cd-usb-to-wifi');
  const desc = $('cd-usb-desc');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '切换中…';
  desc.textContent = '正在检查网络可达性并切换…';
  try {
    const r = await call('adb:usb-to-wifi', { port: 5555 });
    desc.textContent = '已切到无线：' + (r.target || '');
    toast('已切换到无线连接，现在可以拔掉数据线了', 'ok');
    await refreshAdbState(true);
    renderDevices();
    loadAppsFromCache();
    startWakePoll();
  } catch (e) {
    desc.textContent = e.message;
    toast(e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

// 引导页第二块：无线调试配对码（IP / 配对端口 / 六位码）
async function doPair() {
  const ip = $('cd-pair-ip').value.trim();
  const port = $('cd-pair-port').value.trim();
  const code = $('cd-pair-code').value.trim();
  const note = $('cd-pair-note');
  const btn = $('cd-pair-do');
  note.className = 'cd-note';
  if (!ip) { note.textContent = '请填手机「无线调试」页上显示的 IP'; note.classList.add('err'); return; }
  if (!port) { note.textContent = '请填配对弹窗里的配对端口'; note.classList.add('err'); return; }
  if (!/^\d{6}$/.test(code)) { note.textContent = '配对码是 6 位数字'; note.classList.add('err'); return; }
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '配对中…';
  note.textContent = '正在配对，手机上别关掉那个配对弹窗…';
  try {
    const r = await call('adb:pair', { ip, port, code });
    note.textContent = '配对成功，已连上 ' + ((r.phone && (r.phone.model || r.phone.serial)) || '');
    note.classList.add('ok');
    toast('配对成功，已连上手机', 'ok');
    await refreshAdbState(true);
    loadAppsFromCache();
    startWakePoll();
  } catch (e) {
    note.textContent = e.message;
    note.classList.add('err');
    toast('配对失败：' + e.message, 'err');
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

// 切回有线（规格 §6.1：通道可用时提供「切回有线」按钮，执行 adb usb）
//
// 注意 adb usb 只是让手机上 adbd 回到 USB 模式，电脑这边还需要一根数据线
// 接着才能被认到；所以先提醒用户插好线，再执行。
async function doWifiToUsb() {
  if (!confirm('切回有线需要先用数据线把手机连到电脑。\n线插好了就开始切换，继续吗？')) return;
  const btn = $('set-wifi-to-usb');
  btn.disabled = true;
  const old = btn.textContent;
  btn.textContent = '切换中…';
  try {
    const r = await tryCall('adb:wifi-to-usb', null, '切回有线失败');
    if (r) {
      toast('已切回有线' + (r.serial ? '：' + r.serial : ''), 'ok');
      await refreshAdbState(true);
      loadAppsFromCache();
    }
  } finally {
    btn.disabled = false;
    btn.textContent = old;
  }
}

async function doDisconnect() {
  await tryCall('adb:disconnect', null, '断开失败');
  for (const id of Array.from(state.sessions.keys())) {
    const w = state.sessions.get(id);
    if (w) {
      try { if (w.decoder && w.decoder.state !== 'closed') w.decoder.close(); } catch (_) { /* ignore */ }
      w.node.remove();
    }
    state.sessions.delete(id);
  }
  state.apps = [];
  state.allHidden = false;
  await refreshAdbState(true);
  renderApps();
  stopWakePoll();
  toast('已断开');
}

/**
 * 清理连接缓存并重连（用户 m35564：「断开后面加个重连的按钮 清理缓存 再重连手机这样」）。
 *
 * 与「断开 → 再连接」的区别：主进程那边会 ①关掉所有投屏会话 ②清空 adb 转发
 * ③kill-server + start-server（这台 Honor「devices 显示 device 但 shell 不返回」
 * 只有这步能救）④重新挑设备、重建文件桥。界面这边跟着把窗口/图片清掉，
 * 再按新状态重画。
 */
async function doReconnect() {
  const btn = $('btn-reconnect');
  if (btn) btn.disabled = true;
  toastSticky('reconnect', '正在清理连接缓存并重连…', 'ok');
  try {
    const r = await tryCall('adb:reconnect', null, '重连失败');
    const d = (r && r.data) || r || {};
    for (const id of Array.from(state.sessions.keys())) {
      const w = state.sessions.get(id);
      if (w) {
        try { if (w.decoder && w.decoder.state !== 'closed') w.decoder.close(); } catch (_) { /* ignore */ }
        w.node.remove();
      }
      state.sessions.delete(id);
    }
    state.apps = [];
    state.allHidden = false;
    await refreshAdbState(true);
    if (state.conn.connected) {
      renderApps();
      startWakePoll();
      loadAppsFromCache();
      toast('已重新连接到 ' + (d.phone || state.conn.phone || '手机'), 'ok');
    } else {
      stopWakePoll();
      toast(d.hint || '没找到手机，请检查手机上的无线调试', 'err');
    }
  } finally {
    clearToast('reconnect');
    if (btn) btn.disabled = false;
  }
}

async function loadAppsFromCache() {
  if (!state.conn.connected) return;
  try {
    const r = await call('apps:scan', { force: false });
    state.apps = r.apps || [];
    renderApps();
  } catch (e) {
    renderApps();
  }
}

// ---------------------------------------------------------------------------
// 电源：熄屏 / 休眠遮罩
// ---------------------------------------------------------------------------

let wakeTimer = 0;

function startWakePoll() {
  stopWakePoll();
  wakeTimer = setInterval(async () => {
    if (!state.conn.connected) return;

    // 一次问全：物理屏是否真的黑着 + 手机是否睡着。
    //
    // 用户 m31445 第 6 条：按下熄屏后手机其实亮着，按钮却一直高亮。根因是
    // 以前按钮状态只由「我们下发成功」来改 —— 手机自己亮了/自己灭了都不跟随。
    // 现在每轮按真实 powerMode 校正，按钮、设置页开关一起走。
    const p = await tryCall('power:status');
    if (p && p.available) {
      const off = p.panelOff === true;
      if (off !== !!state.screenOff) {
        state.screenOff = off;
        syncScreenOffUI();
        const sw = $('set-screen-off');
        if (sw) {
          sw.classList.toggle('on', off);
          sw.setAttribute('aria-checked', off ? 'true' : 'false');
        }
      }
      if (state.sessions.size === 0) { hideWakeMask(); return; }
      // 遮罩只给「手机自己睡过去」用。我们自己按的熄屏（bookkeeping.userOff）
      // 会让手机同时进入 Dozing，那不是需要抢救的状态 —— 里面本来就没有画面可看，
      // 弹一层「点击唤醒手机」只会挡住窗口、还诱导用户去点亮（用户 m31445 第 6 条）。
      const byUs = !!(p.bookkeeping && p.bookkeeping.userOff);
      if (p.awake === false && !byUs) showWakeMask();
      else hideWakeMask();
      return;
    }

    // 拿不到合并状态就退回老的单问法，别让遮罩逻辑失效
    if (state.sessions.size === 0) { hideWakeMask(); return; }
    const r = await tryCall('power:wakefulness');
    if (!r) return;
    if (!r.awake) showWakeMask();
    else hideWakeMask();
  }, 5000);
}

function stopWakePoll() {
  clearInterval(wakeTimer);
  wakeTimer = 0;
  hideWakeMask();
}

function showWakeMask() {
  if (state.wakeMask) return;
  // 锁屏时不该弹「手机已休眠」：那层是 fixed + z-index 80 的全屏遮罩，
  // 会盖住窗口自己的「手机锁屏了」黑幕，还给出一个「点击唤醒手机」的按钮 ——
  // 点下去只会把手机点亮、仍然停在锁屏页，等于给了用户一个假的出路。
  // 锁屏是一等状态，优先由 .win-lock 表达。
  if (state.locked) return;
  const m = el('div', '');
  m.style.cssText = 'position:fixed;inset:0;z-index:80;background:rgba(4,8,14,.86);'
    + 'display:grid;place-content:center;justify-items:center;gap:14px;color:#8fa3bd;font-size:14px;cursor:pointer';
  m.appendChild(el('div', '', '手机已休眠，投屏暂停'));
  const b = el('button', 'btn btn-primary btn-sm', '点击唤醒手机');
  m.appendChild(b);
  m.addEventListener('click', async () => {
    await tryCall('device:wake', null, '唤醒失败');
    hideWakeMask();
  });
  document.body.appendChild(m);
  state.wakeMask = m;
}

function hideWakeMask() {
  if (!state.wakeMask) return;
  state.wakeMask.remove();
  state.wakeMask = null;
}

// 连上手机后按设置等 N 秒自动熄屏（用户 m35330 第 4 条：「在设置中加个 连接上
// 工作台 默认 10 秒息屏」）。目的只有一个：投屏时手机屏亮着纯属浪费电。
// 只在「刚连上」排一次，不在每帧/每次交互里重排 —— 用户手动点了亮屏就让它亮着，
// 别跟他抢（那是他自己要看的）。
let autoOffTimer = null;

function disarmAutoOff() {
  if (autoOffTimer) {
    clearTimeout(autoOffTimer);
    autoOffTimer = null;
  }
}

function armAutoOff() {
  disarmAutoOff();
  const sec = Number(state.config && state.config.autoOffSec);
  if (!(sec > 0)) return;
  if (!(state.conn && state.conn.connected)) return;
  if (state.screenOff) return;
  autoOffTimer = setTimeout(() => {
    autoOffTimer = null;
    if (!(state.conn && state.conn.connected)) return;
    if (state.screenOff || state.incomingCall) return;
    // 自动熄屏不弹提示：那是他自己设的，屏幕黑掉就是反馈；每连一次弹一条
    // toast 反而成了打扰（用户 m35338 的原则：别给使用过程加障碍）。
    applyScreenOff(true).catch(() => {});
  }, Math.round(sec * 1000));
}

// 熄屏：真的关掉手机屏幕（`cmd display power-off 0`）。
// 早先的实现是把系统亮度压到 0，但实测面板根本没关、屏幕只是很暗，
// 用户在 m11251 / m11378 两度指出「这不是熄屏」。改回真熄屏后实测：
// 物理屏 powerMode=Off、虚拟屏 powerMode=On 照常出帧、触摸注入可用、
// `cmd display power-reset 0` + KEYCODE_WAKEUP 可完全恢复。
// 注意：用户主动熄屏后，会话保活必须不能再把屏幕点亮（screen.js 里的 _userOff）。
async function applyScreenOff(on, opts) {
  const quiet = !!(opts && opts.quiet);
  const r = await tryCall('power:display', !on, quiet ? null : '切换熄屏失败');
  if (!r) return false;
  const d = (r && r.data) || r || {};
  // 熄屏时主进程会复核物理屏是不是真的黑了（`real`）。有些场景命令下发成功、
  // 屏却还亮着（手机正在锁屏、模拟器没有真实背光、个别品牌限制）。这时绝不能
  // 点亮按钮、更不能弹「手机屏幕已关闭」—— 那正是用户 m31445 第 6 条那种
  // 「按钮按下了，手机屏幕却是亮的」假状态。
  if (on && d && d.real === false) {
    state.screenOff = false;
    syncScreenOffUI();
    const sw0 = $('set-screen-off');
    if (sw0) {
      sw0.classList.remove('on');
      sw0.setAttribute('aria-checked', 'false');
    }
    if (!quiet) toast('这台手机没接受熄屏（屏幕还亮着）。投屏和触摸不受影响', 'warn');
    return false;
  }
  state.screenOff = !!on;
  syncScreenOffUI();
  // 设置页的开关也要跟着动
  const sw = $('set-screen-off');
  if (sw) {
    sw.classList.toggle('on', !!on);
    sw.setAttribute('aria-checked', on ? 'true' : 'false');
  }
  if (!quiet) {
    toast(on ? '手机屏幕已关闭，投屏继续、触摸照常' : '手机屏幕已点亮', 'ok');
  }
  return true;
}

function syncScreenOffUI() {
  const btn = $('btn-screen-off');
  if (btn) {
    const on = !!state.screenOff;
    btn.classList.toggle('active', on);
    btn.title = on ? '点亮手机屏幕' : '熄屏（手机屏幕关闭，投屏继续）';
    btn.setAttribute('aria-pressed', on ? 'true' : 'false');
  }
  // 右列的展开/收起入口（待办按钮）：收起时不高亮。
  // 文件面板开着的时候右列其实被「文件」占着，这时待办按钮不该亮成「已展开」，
  // 否则顶栏同时亮着「文件」和「待办」，看着像两个都开着（用户 m34202 看到的正是这个）。
  const fdOpen = !!($('file-drawer') && $('file-drawer').classList.contains('show'));
  const todoBtn = $('btn-todo');
  if (todoBtn) {
    const open = !!(state.conn && state.conn.connected) && state.config.homeCollapsed !== true && !fdOpen;
    todoBtn.classList.toggle('active', open);
    todoBtn.setAttribute('aria-pressed', open ? 'true' : 'false');
    todoBtn.disabled = !(state.conn && state.conn.connected);
    todoBtn.title = open ? '收起日历与待办（舞台变回整页，多放一列）' : '展开日历与待办（舞台让出一列）';
  }
  // 文件按钮：面板开着时高亮
  const filesBtn = $('btn-files');
  if (filesBtn) {
    filesBtn.classList.toggle('active', fdOpen);
    filesBtn.setAttribute('aria-pressed', fdOpen ? 'true' : 'false');
    filesBtn.title = fdOpen ? '收起文件面板' : '手机文件';
  }
  // 一键隐藏按钮：有窗口才可用，隐藏中高亮
  const hideBtn = $('btn-hide-all');
  if (hideBtn) {
    const n = state.sessions.size;
    hideBtn.disabled = n === 0;
    hideBtn.classList.toggle('active', !!state.allHidden);
    hideBtn.title = state.allHidden
      ? '恢复所有窗口'
      : (n ? '一键隐藏所有窗口（会话不中断）' : '还没有打开的窗口');
    hideBtn.setAttribute('aria-pressed', state.allHidden ? 'true' : 'false');
  }
  // 右缘恢复入口：只要「有窗口看不见」就得露面。
  //
  // 两种情况都算：①一键隐藏（state.allHidden）②某个窗口被单独最小化。
  // 原来只判 ①，于是点了「最小化」之后窗口 display:none、Alt+Tab 也进不去
  // （swappableWindows() 会把它过滤掉），用户再也找不回来 —— 2026-11-27 实测确认。
  const hiddenDock = $('hidden-dock');
  if (hiddenDock) {
    const minCount = [...state.sessions.values()]
      .filter((w) => w && (w.minimized || (w.node && w.node.classList.contains('minimized')))).length;
    const show = state.sessions.size > 0 && (state.allHidden || minCount > 0);
    hiddenDock.classList.toggle('hidden', !show);
    const cnt = $('hidden-count');
    if (cnt && show) cnt.textContent = String(state.allHidden ? state.sessions.size : minCount);
    if (show) {
      hiddenDock.title = state.allHidden
        ? '恢复被隐藏的窗口'
        : '恢复最小化的窗口';
    }
  }
}

async function toggleScreenOff() {
  // 不能只看 state.screenOff 就决定方向：那个值来自 5 秒一次的轮询，
  // 手机自己亮/灭（Dozing、用户按电源键）都会让它滞后最多 5 秒。
  // 点下去的这一刻先问一次真实状态，否则「刚熄屏又点一下」会变成点亮，
  // 看着像「点了没反应」（用户 m31445 第 6 条就是这个）。
  let off = !!state.screenOff;
  const st = await tryCall('power:status', null, null);
  const d = (st && st.data) || st || {};
  if (typeof d.panelOff === 'boolean') off = d.panelOff;
  else if (d.bookkeeping && typeof d.bookkeeping.isOff === 'boolean') off = d.bookkeeping.isOff;
  if (off !== !!state.screenOff) {
    state.screenOff = off;
    syncScreenOffUI();
  }
  await applyScreenOff(!off);
}

// ---------------------------------------------------------------------------
// 绑定
// ---------------------------------------------------------------------------

// 剪贴板同步的小圆点（用户 m27676 第 1 条）
//
// 为什么不再用 toast：手机那边每复制一次就弹一条「已同步手机剪贴板：xxx」，
// 用户连续复制几段文字就能把屏幕底部堆满 —— 而且他此刻根本没在看电脑。
// 剪贴板同步是后台行为，应该只有「旁证」的强度：
//   · 亮一颗小圆点，1.6 秒后自己淡出（连点也只重置计时，不会叠出一堆）
//   · 想看内容就点它（展开 12 个字），点开之后不再自动消失
function showClipDot(sample, full) {
  const el2 = $('clip-dot');
  if (!el2) return;
  el2._last = String(full == null ? '' : full);
  const t = el2.querySelector('.cd-text');
  if (t) t.textContent = sample;
  el2.title = '刚同步了手机剪贴板：' + sample + '\n（点开看全文，再点收起）';
  el2.classList.remove('hidden');
  clearTimeout(el2._t);
  // 已经点开的就别抢用户的注意力了，停在展开态
  if (el2.classList.contains('open')) return;
  el2._t = setTimeout(() => {
    if (!el2.classList.contains('open')) el2.classList.add('hidden');
  }, 1600);
}

// ---------------------------------------------------------------------------
// 主页：日历 + 待办（用户 m29738）
//
// 连上手机之后，上面那块「说明 + 连接按钮」收起来，同一位置换成月历和待办，
// 下面整块留给投屏窗口；没连手机时仍然只有说明。待办数据在主进程
// （%APPDATA%\投屏工作台\data\tasks.json），这里只管画和提交改动。
// ---------------------------------------------------------------------------

// 本地日期键（YYYY-MM-DD）。不能用 toISOString —— 东八区晚上 8 点之后
// 它给的是「昨天」，待办会莫名其妙落到前一天。
function dayKey(d) {
  const t = d instanceof Date ? d : new Date();
  const p2 = (n) => (n < 10 ? '0' + n : '' + n);
  return t.getFullYear() + '-' + p2(t.getMonth() + 1) + '-' + p2(t.getDate());
}

function today() { return dayKey(new Date()); }

function addDaysKey(key, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(key || ''));
  if (!m) return today();
  const d = new Date(Number(m[1]), Number(m[2]) - 1, Number(m[3]));
  d.setDate(d.getDate() + n);
  return dayKey(d);
}

// 把「明天 交电费」这类输入拆成日期 + 标题。
// 只认几个最常用的说法，认不出来就原样当标题、不设日期 —— 猜错日期比不设更烦人。
function parseTaskInput(raw) {
  let s = String(raw || '').trim();
  if (!s) return null;
  let date = null;
  let priority = 0;
  if (/^(紧急|急)[\s:：]+/.test(s)) {
    priority = 2;
    s = s.replace(/^(紧急|急)[\s:：]+/, '').trim();
  }
  const t = today();
  const named = [
    [/^(今天|今日)[\s:：]+/, 0],
    [/^(明天|明日)[\s:：]+/, 1],
    [/^(后天)[\s:：]+/, 2],
    [/^(大后天)[\s:：]+/, 3],
  ];
  for (const [re, n] of named) {
    if (re.test(s)) {
      date = addDaysKey(t, n);
      s = s.replace(re, '').trim();
      break;
    }
  }
  if (!date) {
    // 12-05 / 12/5 / 2026-12-05 这种
    const m = /^(\d{4}[-/])?(\d{1,2})[-/](\d{1,2})[\s:：]+/.exec(s);
    if (m) {
      const y = m[1] ? Number(m[1].replace(/[-/]$/, '')) : new Date().getFullYear();
      const mo = String(Number(m[2])).padStart(2, '0');
      const dd = String(Number(m[3])).padStart(2, '0');
      const key = y + '-' + mo + '-' + dd;
      const mk = /^(\d{4})-(\d{2})-(\d{2})$/.exec(key);
      if (mk) {
        const probe = new Date(Number(mk[1]), Number(mk[2]) - 1, Number(mk[3]));
        // 回填校验：2026-02-30 不能悄悄滚到 3 月 2 日
        if (probe.getMonth() === Number(mk[2]) - 1 && probe.getDate() === Number(mk[3])) {
          date = key;
          s = s.slice(m[0].length).trim();
        }
      }
    }
  }
  if (!s) return null;
  return { title: s, date, priority };
}

function homeState() {
  if (!state.home) {
    state.home = { cal: null, day: today(), data: null, busy: false };
  }
  return state.home;
}

// 日历只建一次。FullCalendar v7 的类名是哈希的，样式只能走 --fc-classic-* 变量
// （在 style.css 的 #home-panel 里改好了），这里只负责喂数据和接点击。
function ensureCalendar() {
  const hs = homeState();
  if (hs.cal) return hs.cal;
  const box = $('hp-calendar');
  if (!box || !window.FullCalendar) return null;
  hs.cal = new FullCalendar.Calendar(box, {
    initialView: 'dayGridMonth',
    locale: 'zh-cn',
    height: '100%',
    firstDay: 1,
    fixedWeekCount: false,
    // 每月最多露 2 条。露 3 条时 6 行月份（比如 2026 年 11 月）会撑出滚动条、
    // 最后一周被切掉半截（实测日高 51px、日历内部溢出 86px）；当天全部任务
    // 右侧清单里都有，网格里露 2 条 + 「+N」足够看。
    dayMaxEvents: 2,
    headerToolbar: { left: 'prev,next', center: 'title', right: 'today' },
    buttonText: { today: '今天' },
    dateClick: (info) => {
      hs.day = info.dateStr;
      renderTodos();
      markCalDay();
    },
    events: (fetchInfo, success) => {
      // 直接把本地待办转成全天事件；日历给了日期区间就算了，任务量很小
      const data = hs.data;
      const items = (data && data.items) || [];
      success(items.filter((x) => x.date && !x.done).map((x) => ({
        id: x.id,
        title: x.title,
        start: x.date,
        allDay: true,
      })));
    },
  });
  hs.cal.render();
  return hs.cal;
}

// 把「选中的那一天」标出来。v7 没有稳定的类名可加，直接用 data-date 属性上色。
function markCalDay() {
  const hs = homeState();
  const box = $('hp-calendar');
  if (!box) return;
  for (const cell of box.querySelectorAll('[data-date]')) {
    const on = cell.getAttribute('data-date') === hs.day;
    cell.style.boxShadow = on ? 'inset 0 0 0 2px var(--accent)' : '';
  }
}

async function refreshTasks() {
  const hs = homeState();
  if (hs.busy) return;
  hs.busy = true;
  try {
    hs.data = await call('tasks:list');
  } catch (e) {
    hs.data = null;
  } finally {
    hs.busy = false;
  }
  renderTodos();
  const cal = ensureCalendar();
  if (cal) {
    cal.refetchEvents();
    markCalDay();
  }
}

// 顶部那句「今天 N 件事」
function renderHomeHead() {
  const hs = homeState();
  const sum = hs.data && hs.data.summary;
  const n = $('hp-summary');
  const sub = $('hp-sub');
  if (n) {
    if (sum && sum.count) {
      n.textContent = '今天 ' + sum.count + ' 件事';
      n.className = '';
    } else if (hs.data && hs.data.items && hs.data.items.length) {
      n.textContent = '今天没有待办';
      n.className = 'is-clear';
    } else {
      n.textContent = '还没有待办';
      n.className = 'is-clear';
    }
  }
  if (sub) {
    const parts = [];
    if (sum && sum.overdue) parts.push(sum.overdue + ' 件逾期');
    const pushed = (hs.data && hs.data.pushedAt) || 0;
    if (pushed) {
      const d = new Date(pushed);
      parts.push('上次发到手机 ' + (d.getMonth() + 1) + '/' + d.getDate() + ' '
        + String(d.getHours()).padStart(2, '0') + ':' + String(d.getMinutes()).padStart(2, '0'));
    }
    sub.textContent = parts.join(' · ');
  }
}

const TD_SECTIONS = [
  ['overdue', '逾期', true],
  ['today', '今天', false],
  ['tomorrow', '明天', false],
  ['week', '未来七天', false],
  ['later', '以后', false],
  ['done', '已完成', false],
];

function todoRow(it, opts = {}) {
  const row = el('div', 'td-row' + (it.done ? ' done' : '') + (it.priority ? ' pri' : ''));
  row.dataset.id = it.id;
  const box = el('div', 'td-box');
  box.title = it.done ? '标记为未完成' : '标记为完成';
  box.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await call('tasks:toggle', it.id);
      await refreshTasks();
    } catch (err) {
      toast('改不动：' + err.message, 'err');
    }
  });
  row.appendChild(box);
  const t = el('div', 'td-t');
  t.appendChild(document.createTextNode(it.title));
  if (it.note) t.appendChild(el('span', 'td-note', it.note));
  row.appendChild(t);
  if (it.date && opts.showDate) {
    const late = !it.done && it.date < today();
    row.appendChild(el('div', 'td-date' + (late ? ' bad' : ''), it.date.slice(5)));
  }
  const del = el('button', 'td-del', '×');
  del.title = '删掉这条';
  del.addEventListener('click', async (e) => {
    e.stopPropagation();
    try {
      await call('tasks:remove', it.id);
      await refreshTasks();
    } catch (err) {
      toast('删不掉：' + err.message, 'err');
    }
  });
  row.appendChild(del);
  // 点标题改内容（日期用「明天 」这种前缀改，跟新增一条一个写法）
  t.addEventListener('dblclick', async () => {
    const v = await askText({ title: '改这条待办', value: it.title });
    if (v == null) return;
    const parsed = parseTaskInput(v);
    if (!parsed) return;
    try {
      await call('tasks:update', {
        id: it.id,
        patch: { title: parsed.title, date: parsed.date || it.date },
      });
      await refreshTasks();
    } catch (err) {
      toast('改不动：' + err.message, 'err');
    }
  });
  return row;
}

function renderTodos() {
  const hs = homeState();
  const list = $('td-list');
  if (!list) return;
  list.textContent = '';
  renderHomeHead();
  const data = hs.data;
  if (!data) {
    list.appendChild(el('div', 'td-empty', '读取待办失败，稍后自动重试'));
    return;
  }
  const grouped = data.grouped || {};
  const isToday = hs.day === today();

  if (isToday) {
    let total = 0;
    for (const [key, label, bad] of TD_SECTIONS) {
      const items = grouped[key] || [];
      if (!items.length) continue;
      // 已完成收在最后，别占着上半屏
      if (key === 'done' && !items.length) continue;
      const sec = el('div', 'td-sec' + (bad ? ' bad' : ''), label + ' · ' + items.length);
      list.appendChild(sec);
      for (const it of items) list.appendChild(todoRow(it, { showDate: key !== 'today' && key !== 'tomorrow' }));
      total += items.length;
    }
    if (!total) {
      list.appendChild(el('div', 'td-empty', '今天没有待办。\n在上面写一句，回车就存下了 ——\n开头写「明天 」「12-05 」可以指定日期。'));
    }
    return;
  }

  // 点日历上别的日子：只列那一天
  const items = (data.items || []).filter((x) => x.date === hs.day);
  list.appendChild(el('div', 'td-sec', hs.day + ' · ' + items.length + ' 件'));
  if (!items.length) {
    list.appendChild(el('div', 'td-empty', '这一天没有待办。\n在上面写一句，会自动记到今天选中的这一天。'));
  } else {
    for (const it of items) list.appendChild(todoRow(it, { showDate: false }));
  }
}

async function addTodoFromInput() {
  const input = $('td-input');
  if (!input) return;
  const raw = input.value.trim();
  if (!raw) return;
  const parsed = parseTaskInput(raw);
  if (!parsed) {
    toast('写点内容再回车', 'warn');
    return;
  }
  // 用户正看着某一天时，没写日期的就记到那一天 —— 否则点了 12-05 再添一条，
  // 它却跑到今天，看着像没加上。
  //
  // 而且**没写日期一律算「今天」**：数据层对无日期的条目归到「以后」桶，
  // 但用户敲一句「交电费」回车，直觉就是今天要办的事 —— 实测不填日期时
  // 三条全落进「以后」、顶部却写「今天没有待办」，看着像没存进去（真踩过）。
  // 想推后的写「明天 」「12-05 」前缀即可。
  const hs = homeState();
  if (!parsed.date) parsed.date = hs.day || today();
  try {
    await call('tasks:add', parsed);
    input.value = '';
    await refreshTasks();
  } catch (e) {
    toast('存不下：' + e.message, 'err');
  }
}

// 布局：说明 / 日历+待办 / 投屏窗口 三块谁显示
//
// 用户 m29738：「链接上来就把那个说明隐藏了显示成为日历和待办事项，
// 下面的那个屏幕就变成投屏界面」。
function applyHomeLayout() {
  const connected = !!(state.conn && state.conn.connected && state.conn.phone);
  const hs = homeState();
  const collapsed = state.config.homeCollapsed === true;
  const hasWin = state.sessions.size > 0;

  // 文件面板占的就是右列那一块（用户 m33894 第 2 条）。没连手机时右列是 0 宽，
  // 面板不能还飘在那儿；收起态也只有 46px，装不下列表 —— 两种情况都直接收掉。
  const fd = $('file-drawer');
  if (fd && fd.classList.contains('show') && (!connected || collapsed)) {
    fd.classList.remove('show');
    fd.setAttribute('aria-hidden', 'true');
    markFileMode(false);
  }

  $('welcome').classList.toggle('hidden', connected);
  $('win-area').classList.toggle('hidden', !connected);
  // 右侧那一列（用户 m33294：日历与待办不在上方，在最右侧）：
  //   没连手机 → 整列收成 0，欢迎页占满宽度
  //   收起     → 列宽 0，右缘浮一条 30px 的「日历与待办」窄条，点「›」展开回来
  //   正常     → 一整列宽（整页/3），上日历下待办
  const side = $('homeside');
  const desk = $('desktop');
  // 右列宽度 = 整页/3，和投屏窗口一列的宽度完全一致（用户 m34202：
  // 「和投屏窗口一致 上面和下面都有间隙 大小也一样」）。写在根上，
  // 因为文件面板的 DOM 在 #desktop 外面，要靠继承拿到同一个宽度。
  // 收起态由 CSS 的 #desktop.side-collapsed 覆盖成 0，会把这里写的值压回去。
  try {
    document.documentElement.style.setProperty('--side-w', pageColumnWidth() + 'px');
  } catch (_) {}
  if (side) side.classList.toggle('hidden', !connected);
  if (desk) {
    desk.classList.toggle('side-off', !connected);
    desk.classList.toggle('side-collapsed', connected && collapsed);
  }
  $('home-panel').classList.toggle('hidden', !connected || collapsed);
  // 收起后不再浮一条窄条在右缘 —— 30px 会压住第三列窗口的那一点边
  // （用户 m33894 第 4 条：别互相遮）。入口改到顶栏的「待办」按钮，
  // 右列就能老老实实收成 0，整页正好放下三列。
  $('home-bar').classList.add('hidden');
  const hint = $('wa-hint');
  if (hint) hint.classList.toggle('hidden', hasWin);

  if (connected && !collapsed) {
    // 日历要等这块真正显示出来才建，否则 FullCalendar 量到 0 尺寸画不出来
    const cal = ensureCalendar();
    if (cal) {
      // 列宽变了（这次从「上方整行」挪成「右侧 352px」）要让 FullCalendar 重新量，
      // 不然它还按旧宽度排版，格子会溢出或者被裁。
      try { cal.updateSize(); } catch (_) {}
    }
    markCalDay();
  }
  // 右侧列展开/收起会改变窗口区的可用宽度，窗口得重新夹一遍，
  // 否则窗口会伸到列底下被裁掉、标题栏上的按钮点不到。
  // 光夹位置不够：可用区变窄时窗口本身还那么宽，右边会被 overflow:hidden 切掉，
  // 所以先按新可用区等比缩一次尺寸，再夹位置。
  if (hs.relayout) clearTimeout(hs.relayout);
  hs.relayout = setTimeout(() => {
    // 收起/展开待办只改变「舞台能放几列」，列宽本身恒定（整页/3）。
    // 所以这里不再缩窗口尺寸 —— 那正是用户 m33894 第 1 条抱怨的「窗口大小会变」。
    // 放不下的窗口收进最小化，右缘有图标能点回来；收起之后腾出的格子再把它们放回来。
    // 收起待办 / 关掉文件面板都会腾出格子，被挤进右缘的窗口要放回来
    // （展开待办时反而该把超出的收起来 —— restoreShelved 只在有空格时才动，安全）。
    const back = connected ? restoreShelved() : 0;
    retileWindows();
    if (back) toast('待办收起了，' + back + ' 个窗口已回到整页的列里', 'ok');
    const b = stageBounds();
    for (const w of state.sessions.values()) {
      if (!w.node || w.node.classList.contains('filled') || w.minimized) continue;
      if (w.node.offsetWidth > b.w + 1) {
        shelfOverflow(w);
        continue;
      }
      clampToStage(w);
    }
    syncScreenOffUI();
  }, 60);
}

async function toggleHomeCollapsed(on) {
  await patchConfig({ homeCollapsed: !!on });
  applyHomeLayout();
}

// ---------------------------------------------------------------------------

function bindUI() {
  $('status-pill').addEventListener('click', openConnect);
  // 剪贴板小圆点：点一下展开那 12 个字，再点收起。
  // 它只在手机那边复制过东西之后才出现（showClipDot 加 .hidden 的移除）。
  $('clip-dot').addEventListener('click', (e) => {
    const el2 = e.currentTarget;
    if (!el2.classList.contains('open')) {
      el2.classList.add('open');
      clearTimeout(el2._t);
      return;
    }
    el2.classList.remove('open');
  });
  $('btn-connect').addEventListener('click', openConnect);
  $('btn-guide').addEventListener('click', () => {
    $('cd-hint').textContent = '手机上依次打开：设置 → 关于手机 → 连点「版本号」7 次 → 返回上一级进「开发者选项」'
      + ' → 打开「USB 调试」和「无线调试」→ 点「无线调试」里的「使用配对码配对设备」，'
      + '把屏幕上的 IP:端口 和 6 位配对码填到下面。连过一次之后，以后打开这里就能直接看到设备。';
    openConnect();
  });

  $('btn-settings').addEventListener('click', openSettings);
  $('set-back').addEventListener('click', closeSettings);
  $('btn-files').addEventListener('click', openDrawer);
  // 顶栏「待办」按钮：右列的展开/收起（收起后舞台是整页，能多放一列）
  $('btn-todo').addEventListener('click', () => {
    if (!(state.conn && state.conn.connected)) {
      toast('还没连上手机，日历与待办要先连上手机', 'err');
      return;
    }
    toggleHomeCollapsed(state.config.homeCollapsed !== true);
  });
  $('fd-close').addEventListener('click', closeDrawer);

  // ---- 日历 / 待办（用户 m29738）----
  $('td-add-btn').addEventListener('click', addTodoFromInput);
  $('td-input').addEventListener('keydown', (e) => {
    if (e.key === 'Enter') {
      e.preventDefault();
      addTodoFromInput();
    }
  });
  $('hp-push').addEventListener('click', async () => {
    try {
      const r = await call('tasks:push');
      if (r && r.ok === false) toast('没发出去：' + (r.reason || '手机没连上'), 'warn');
      else toast('任务清单已发到手机的「下载/投屏工作台」里', 'ok');
      await refreshTasks();
    } catch (e) {
      toast('没发出去：' + e.message, 'warn');
    }
  });
  $('hp-collapse').addEventListener('click', () => toggleHomeCollapsed(true));
  $('hb-expand').addEventListener('click', () => toggleHomeCollapsed(false));
  $('btn-screen-off').addEventListener('click', toggleScreenOff);
  $('btn-hide-all').addEventListener('click', toggleHideAll);
  // 右缘恢复入口（隐藏后才出现）
  const hiddenDock = $('hidden-dock');
  if (hiddenDock) hiddenDock.addEventListener('click', () => restoreAllWindows());
  $('btn-disconnect').addEventListener('click', doDisconnect);
  if ($('btn-reconnect')) $('btn-reconnect').addEventListener('click', doReconnect);

  $('btn-appbar-toggle').addEventListener('click', () => {
    $('appbar').classList.toggle('wide');
  });
  $('btn-apps-refresh').addEventListener('click', () => scanApps(true));
  $('btn-apps-all').addEventListener('click', openLibrary);
  $('al-close').addEventListener('click', closeLibrary);
  // 搜索框在「全部应用」页里（id 是 al-search）。左栏只放常用，不放搜索。
  $('al-search').addEventListener('input', (e) => {
    state.appFilter = e.target.value;
    renderLibrary();
  });

  $('mask').addEventListener('click', () => {
    closeDrawer();
    closeSettings();
    closeConnect();
  });

  // 文件抽屉
  $('fd-refresh').addEventListener('click', () => loadFiles(state.filePath));
  $('fd-upload').addEventListener('click', () => $('fd-input').click());
  $('fd-input').addEventListener('change', (e) => {
    uploadFiles(e.target.files);
    e.target.value = '';
  });
  $('fd-mkdir').addEventListener('click', async () => {
    // 这里原来用 prompt()，但 Electron 的渲染进程没有实现 window.prompt，
    // 一点就抛 "prompt() is not supported."，函数立刻中断 —— 用户看到的就是
    // 「新建文件夹没效果」（m11251 第 2 条）。改成自建输入框。
    const name = await askText({
      title: '新建文件夹',
      label: '文件夹名称',
      placeholder: '例如：合同 2026',
      okText: '创建',
      validate: (v) => (v === '' ? '名称不能为空' : ''),
    });
    if (name === null) return;
    const p = joinPath(state.filePath, name.trim());
    const r = await tryCall('files:mkdir', { path: p }, '新建失败');
    if (r) { toast('已创建', 'ok'); loadFiles(state.filePath); }
  });
  $('fd-zip').addEventListener('click', async () => {
    if (!state.fileSel.size) return;
    toast('正在打包…');
    const r = await tryCall('files:zipSave', { paths: Array.from(state.fileSel) }, '打包失败');
    if (r && r.saved) toast('已保存 ' + r.path, 'ok');
  });

  // 文件抽屉 —— 下半栏（本地电脑目录）
  $('lc-pick').addEventListener('click', pickLocalDir);
  $('lc-pick2').addEventListener('click', pickLocalDir);
  $('lc-refresh').addEventListener('click', () => loadLocal(state.localPath));
  $('lc-foot').classList.add('hidden');

  // 手机侧「换个目录」：手机端 FileBridge.root() 可改（默认 /sdcard/Download），
  // 接口是 GET/POST /api/file/root，值存手机 SharedPreferences，进程重启还在。
  $('fd-phone-dir').addEventListener('click', changePhoneDir);

  // 弹出菜单：点别处、按 Esc、滚动都关掉
  document.addEventListener('click', (e) => {
    const m = $('ctx-menu');
    if (!m || m.classList.contains('hidden')) return;
    if (m.contains(e.target)) return;
    hideCtxMenu();
  });
  document.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') hideCtxMenu();
  });
  window.addEventListener('blur', hideCtxMenu);

  // 主窗口自己改了大小（拖边框、最大化、换显示器）：列宽是「整页 / 3」，
  // 必须重新量一遍并重排列，投屏窗口才会跟着等比放大缩小（用户 m34426）。
  // 防抖 120ms：拖边框时会连发几十次 resize，每来一次都重排会卡。
  let resizeTimer = 0;
  window.addEventListener('resize', () => {
    clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      try { applyHomeLayout(); } catch (_) { /* 没连手机时右列是隐藏的 */ }
      try { retileWindows(); } catch (_) {}
    }, 120);
  });

  // 设置页
  $('set-quality').addEventListener('change', (e) => patchConfig({ quality: e.target.value }));
  $('set-max-windows').addEventListener('change', (e) => patchConfig({ maxWindows: Number(e.target.value) }));
  $('set-adb-port').addEventListener('change', (e) => {
    patchConfig({ adbServerPort: Number(e.target.value) }).then(() => toast('adb 端口已切换，需要重新连接', 'ok'));
  });
  $('set-phone-addr').addEventListener('change', (e) => patchConfig({ lastPhoneIp: e.target.value.trim() || null }));
  $('set-navbar').addEventListener('click', () => patchConfig({ showNavBar: !state.config.showNavBar }));
  $('set-audio').addEventListener('click', async () => {
    const next = !state.config.audio;
    await patchConfig({ audio: next });
    // 音频通道只在服务端启动时建立，必须重开窗口才生效 —— 说清楚，别让人等。
    if (next) toast('声音已开，新开的窗口会带声音（已开的窗口需要关掉重开）', 'ok');
    else toast('声音已关，新开的窗口不再带音频', 'ok');
  });
  $('set-autohide').addEventListener('click', () => {
    patchConfig({ hideAppBarAfterIdle: !state.config.hideAppBarAfterIdle }).then(bumpIdle);
  });
  if ($('set-wheel-flip')) {
    $('set-wheel-flip').addEventListener('click', () => {
      patchConfig({ wheelFlip: state.config.wheelFlip !== true })
        .then(() => toast(state.config.wheelFlip ? '滚轮方向已反转' : '滚轮方向已恢复默认', 'ok'));
    });
  }
  if ($('set-resize-display')) {
    $('set-resize-display').addEventListener('click', () => {
      const next = state.config.resizeDisplay !== true;
      patchConfig({ resizeDisplay: next }).then(() => {
        toast(next
          ? '已打开：拖大拖小窗口会真的改手机屏尺寸（新开的窗口才生效）'
          : '已关闭：窗口只缩放画面，App 布局不变', 'ok');
      });
    });
  }
  $('set-keep-active').addEventListener('click', () => patchConfig({ keepActive: state.config.keepActive === false }));

  // 虚拟屏里的系统栏（状态栏 + 导航条）。用户 m29343 报「桌面端和手机布局不一样」
  // 有一半就是它：虚拟屏上没这两条，App 竖向多占约 100px。
  if ($('set-system-bars')) {
    $('set-system-bars').addEventListener('click', () => {
      const next = state.config.showSystemBars === false;
      patchConfig({ showSystemBars: next }).then(() => {
        toast(next
          ? '已打开：新开的窗口会带状态栏和导航条，排版更接近手机'
          : '已关闭：虚拟屏不再画系统栏，App 会多占一点竖向空间', 'ok');
      });
    });
  }

  // 熄屏：真的关掉手机屏幕（不是把亮度压 0，那只是变暗）
  $('set-screen-off').addEventListener('click', () => {
    applyScreenOff(!state.screenOff);
  });
  $('set-auto-screen-off').addEventListener('click', () => {
    patchConfig({ autoScreenOff: !state.config.autoScreenOff })
      .then(() => toast(state.config.autoScreenOff ? '以后每次开窗都会自动熄屏' : '已关闭自动熄屏', 'ok'));
  });
  // 「连上手机后自动熄屏」的秒数（用户 m35330 第 4 条）。0 = 关闭。
  if ($('set-auto-off-sec')) {
    $('set-auto-off-sec').addEventListener('change', (e) => {
      const sec = Math.max(0, Math.min(600, Math.round(Number(e.target.value) || 0)));
      patchConfig({ autoOffSec: sec }).then(() => {
        if (sec > 0) {
          armAutoOff();
          // 用同一个 key：用户连着试 5 秒/10 秒时不会堆一屏 toast。
          toastSticky('autooff', '连上手机后 ' + sec + ' 秒自动熄屏', 'ok');
        } else {
          disarmAutoOff();
          toastSticky('autooff', '已关闭「连上手机后自动熄屏」', 'ok');
        }
      });
    });
  }

  // 屏幕方向：横屏不是把窗口横过来，而是让 scrcpy 用 capture_orientation=90
  // 采集（真机实测 follow 虚拟屏 + capture-orientation=90 出的是 2800×1264 的
  // 横屏流，而虚拟屏尺寸没变，所以**不会污染主屏手势区** —— 污染是自定义
  // 2800x1264 的 --new-display 造成的）。
  // capture_orientation 只在服务端启动时传，所以换方向必须重开窗口才生效。
  $('set-orientation').addEventListener('change', (e) => {
    // 挂到 state 上：重开是几秒到几十秒的活，用户可能连点横/竖，
    // 也可能有脚本在外面等它做完。前一次的流程没走完不许再起一次，
    // 否则两批 close/create 交错，会开出半套窗口（真机实测撞过）。
    if (state.orientationJob) {
      toast('还在切换画面方向，稍等…');
      $('set-orientation').value = state.config.orientation || 'portrait';
      return;
    }
    state.orientationJob = switchOrientation(e.target.value)
      .catch((err) => toast('切换方向失败：' + err.message, 'err'))
      .finally(() => { state.orientationJob = null; });
  });

  // 界面密度：手机布局 / 平板布局（PC 模式下让 Office、WPS 这类出宽屏界面）
  $('set-density').addEventListener('change', (e) => {
    patchConfig({ layoutDensity: e.target.value });
    updateDensityHint();
    toast(e.target.value === 'tablet'
      ? '已设为平板布局：重开窗口后 App 会换成宽屏界面（Office、WPS 这类）'
      : '已设为手机布局：重开窗口后恢复手机版界面', 'ok');
  });

  // 虚拟屏尺寸
  $('set-vd-size').addEventListener('change', (e) => {
    patchConfig({ vdSizeMode: e.target.value }).then(() => {
      if (e.target.value === 'custom') {
        toast('自定义尺寸可能与手机手势区冲突，关窗后会自动修复', 'ok');
      }
    });
  });
  const commitVdCustom = () => {
    const w = Number($('set-vd-w').value) || 0;
    const h = Number($('set-vd-h').value) || 0;
    const dpi = Number($('set-vd-dpi').value) || 0;
    if (w < 320 || h < 320) { toast('宽高至少 320', 'err'); return; }
    patchConfig({ vdWidth: w, vdHeight: h, vdDpi: dpi }).then(() => toast('已保存，重开窗口后生效', 'ok'));
  };
  for (const id of ['set-vd-w', 'set-vd-h', 'set-vd-dpi']) {
    $(id).addEventListener('change', commitVdCustom);
  }

  // 外观：主题立即生效、壁纸三档或选图片
  $('set-theme').addEventListener('change', (e) => {
    applyTheme(e.target.value);
    patchConfig({ theme: e.target.value });
  });
  $('set-wallpaper').addEventListener('change', (e) => {
    patchConfig({ wallpaper: e.target.value });
  });
  $('set-wall-pick').addEventListener('click', pickWallpaper);

  // 连接方式（规格 §6.7）：切「有线」时提示去插线，切「无线」提示去配对
  $('set-connect-mode').addEventListener('change', (e) => {
    const mode = e.target.value;
    patchConfig({ connectMode: mode }).then(() => {
      toast(mode === 'usb'
        ? '已设为有线：用数据线连上电脑后会自动识别'
        : '已设为无线：可在「管理连接」里用配对码配对', 'ok');
    });
  });
  $('set-fixed-port').addEventListener('click', () => {
    patchConfig({ switchToFixedPort: state.config.switchToFixedPort === false });
  });
  $('set-autolaunch').addEventListener('click', () => {
    patchConfig({ launchAtLogin: !state.config.launchAtLogin });
  });
  $('set-shortcut').addEventListener('click', makeDesktopShortcut);

  $('set-connect').addEventListener('click', openConnect);
  $('set-wifi-to-usb').addEventListener('click', doWifiToUsb);
  $('set-open-logs').addEventListener('click', () => tryCall('app:open-logs', null, '打开失败'));
  $('set-open-data').addEventListener('click', () => tryCall('app:open-data', null, '打开失败'));
  $('set-quit').addEventListener('click', async () => {
    // 有窗口在跑时先确认：退出会把所有投屏一起关掉
    const n = state.sessions.size;
    const msg = n > 0
      ? `还有 ${n} 个投屏窗口开着，退出会一并关闭。确定退出？`
      : '确定退出投屏工作台？';
    if (!confirm(msg)) return;
    await tryCall('app:quit', null, '退出失败');
  });
  $('set-app-install').addEventListener('click', reinstallPhoneApp);
  $('set-reset').addEventListener('click', async () => {
    if (!confirm('恢复默认设置？手机上的文件不受影响。')) return;
    const next = await tryCall('store:reset', null, '恢复失败');
    if (next) {
      state.config = next;
      syncSettingsUI();
      applyLayoutFromConfig();
      toast('已恢复默认设置', 'ok');
    }
  });

  // 连接对话框
  $('cd-scan').addEventListener('click', async () => {
    await refreshAdbState(true);
    renderDevices();
  });
  $('cd-cancel').addEventListener('click', closeConnect);
  $('cd-confirm').addEventListener('click', doConnect);
  $('cd-usb-to-wifi').addEventListener('click', doUsbToWifi);
  $('cd-pair-do').addEventListener('click', doPair);
  // 用户一旦自己改过 IP 框，主进程后面推的自动纠正就不再覆盖它
  if ($('cd-pair-ip')) {
    $('cd-pair-ip').addEventListener('input', (e) => {
      e.target.dataset.touched = '1';
    });
  }
  // 品牌步骤：换品牌就重画步骤（认不出品牌时用户可以自己挑）
  if ($('cd-brand')) $('cd-brand').addEventListener('change', renderBrandGuide);

  // 拖文件进文件抽屉 = 上传
  const drawer = $('file-drawer');
  drawer.addEventListener('dragover', (e) => {
    e.preventDefault();
    drawer.style.outline = '2px dashed var(--accent-line)';
  });
  drawer.addEventListener('dragleave', () => { drawer.style.outline = ''; });
  drawer.addEventListener('drop', (e) => {
    e.preventDefault();
    drawer.style.outline = '';
    uploadFiles(e.dataTransfer.files);
  });

  // 快捷键
  //
  // 桌面级快捷键必须在**捕获阶段**拦（第三个参数 true）：窗口自己的 keydown
  // 在 w.node 上冒泡，Alt+Tab 那种键如果不先截住，就会被 makeKeyboard 当成
  // 「TAB 发给手机」，手机上真的会切走焦点。
  document.addEventListener('keydown', (e) => {
    if (handleDesktopShortcut(e)) {
      e.preventDefault();
      e.stopPropagation();
      return;
    }
    if (e.key === 'Escape') {
      // 全部应用页面开在最上层，Esc 先关它
      if ($('app-library').classList.contains('show')) { closeLibrary(); return; }
      closeDrawer();
      closeSettings();
      closeConnect();
    }
  }, true);
}

// ---------------------------------------------------------------------------
// 启动
// ---------------------------------------------------------------------------

async function boot() {
  $('set-ver').textContent = '版本 1.0.0 · Electron ' + (WB.versions ? WB.versions.electron : '');

  // 隐藏的上传 input
  const fileInput = document.createElement('input');
  fileInput.type = 'file';
  fileInput.id = 'fd-input';
  fileInput.multiple = true;
  fileInput.style.display = 'none';
  document.body.appendChild(fileInput);

  try {
    state.config = await call('store:get');
  } catch (e) {
    toast('读取设置失败：' + e.message, 'err');
    state.config = {};
  }
  syncSettingsUI();
  applyLayoutFromConfig();
  // 主题与壁纸在首屏就要对上，不能等用户点开设置才生效
  applyTheme(state.config.theme);
  applyWallpaper(state.config.wallpaper);

  bindUI();
  syncScreenOffUI();
  syncAutoLaunchUI();
  syncShortcutUI();
  await refreshAdbState(true);
  // 首屏先取一次文件桥状态，之后靠主进程每 5 秒推送的 wb:state 更新
  try {
    const b = await call('bridge:status');
    if (b) state.bridge = b;
  } catch (_) { /* 没有文件桥也不该挡住首屏 */ }
  syncInstallUI();

  if (state.conn.connected) {
    await loadAppsFromCache();
    startWakePoll();
  } else {
    renderApps();
    // 上次连过的手机先试一下（规格 §6.1：启动后自动重连）
    if (state.config.lastPhoneIp) {
      const addr = String(state.config.lastPhoneIp);
      WB.invoke('adb:connect', { addr }).then(async (r) => {
        if (r && r.ok && r.data && r.data.phone) {
          await refreshAdbState(true);
          await loadAppsFromCache();
          startWakePoll();
        }
      }).catch(() => {});
    }
  }
  renderStatus();
  // 待办与日历：首屏就把数据拉下来（不连手机也能用，数据在电脑本地）
  refreshTasks().catch(() => {});
  applyHomeLayout();
  bumpIdle();
}

boot();
