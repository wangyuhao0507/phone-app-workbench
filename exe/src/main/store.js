'use strict';
// 配置读写：放 %APPDATA%\投屏工作台\（规格 §6.8）
// 不用第三方库，纯 fs + JSON，写坏了下一次启动回落默认值。

const fs = require('fs');
const path = require('path');

const APP_DIR_NAME = '投屏工作台';
const CONFIG_FILE = 'config.json';

function appDataDir() {
  const base = process.env.APPDATA
    || (process.env.HOME ? path.join(process.env.HOME, '.config') : process.cwd());
  return path.join(base, APP_DIR_NAME);
}

const DEFAULTS = {
  // 配置版本号。改默认值/改语义时把它 +1，并在 load() 的迁移表里补一段 ——
  // 光改 DEFAULTS 是没用的：老用户 config.json 里已经写死了旧值，会被原样读回来。
  version: 19,
  // §6.1 连接
  adbServerPort: 5038,          // true = 自带 5038；false = 系统 5037
  useSystemAdbPort: false,
  lastPhoneIp: null,
  switchToFixedPort: true,      // 「切到固定端口」默认开
  // §6.2 桌面
  wallpaper: 'gradient',        // gradient | aurora | plain | 文件路径（file:// 或本地绝对路径）
  // 默认深色（用户 m30506：「可以可以 感觉黑色好看一点」）。
  // 早先是浅色（m12290 选的「专业科技」方向），这次整体重看布局后用户明确要黑色，
  // 浅色仍可在设置里切。
  theme: 'dark',                // light | dark（规格 §6.7「主题（白天、夜间）」）
  hideAppBarAfterIdle: false,   // 「无操作 10 秒自动隐藏」默认关
  // 滚轮方向。默认 false = 发 -notches（跟着滚轮方向走，源码推导的结论）；
  // 但这条一直没能在真机上实测确认（模拟器只有噪声级位移），
  // 所以留一个开关让用户自己翻 —— 别让人去猜代码里哪一行要改。
  wheelFlip: false,
  // 窗口尺寸跟着虚拟屏走（CarPlus 那种「调整画面大小」）。
  //
  // 开：窗口改大小时，把新尺寸发 RESIZE_DISPLAY 给服务端，虚拟屏真的跟着变
  //     —— App 会按新尺寸重新排版（更像桌面），代价是每次拖拽结束要重编码。
  // 关：窗口只缩放画面（像素拉伸），虚拟屏尺寸不变，App 布局不动。
  //
  // 默认关：resize 会触发一次编码器重配，画面会抖一下；而且拖动时频繁发
  // resize 很浪费。用户明确要「像 CarPlus 那样改尺寸」时再开。
  // 服务端必须是 flex 屏才允许 resize（见 session.js 的 flexDisplay）。
  resizeDisplay: false,
  showNavBar: true,             // 「显示底部导航栏」默认开（虚拟屏里没有最近任务与手势返回，
                                // 「返回/桌面/重启 App」是唯一稳定的导航入口，见 version 4 迁移）
  // 规格 §6.7「开机自启（默认关）」
  launchAtLogin: false,
  // 规格 §6.7「使用方式（有线、无线）」—— 只影响引导页默认展开哪块与切端口策略
  connectMode: 'wifi',          // wifi | usb
  // CarPlus 默认值
  oneKeyZoom: true,
  autoMinimize: true,
  keepWindowPosition: true,
  oneKeyHide: false,
  defaultFullscreen: false,
  autoScreenOff: false,         // 一开窗就熄屏
  // 连上手机后多少秒自动熄屏（0 = 不自动）。用户 m35330：「在设置中加个 连接上
  // 工作台 默认 10 秒息屏」—— 投屏时手机屏亮着纯属浪费电。
  autoOffSec: 10,
  // §6.4 电源
  autoWakeOnSleep: false,       // 「发现休眠立即自动唤醒」默认关
  // §6.5 画质
  quality: 'balanced',          // smooth | balanced | high
  maxWindows: 3,                // 3 | 5
  // 音频（规格 §R2「可选的单路音频」）。默认关：
  //   ① 手机侧用 REMOTE_SUBMIX 抓全系统输出，多开几路会互相打断；
  //   ② 静音工作（对着手机看通知、找文件）时声音反而吵。
  // 单路：只给用户点开的那一个窗口出声，其他窗口即使开了也自动静音。
  audio: false,                 // 全局总开关（设置页「声音」）
  audioSource: 'output',        // output（REMOTE_SUBMIX，最稳）| playback（Android 13+）| mic
  // 虚拟屏几何（参考 CarPlus 画面设置）
  // follow = 跟随手机物理屏（实测唯一不会污染 SystemUI 手势区的模式）
  // custom = 自定义宽高（关窗后需重启 SystemUI 恢复手势区，已自动处理）
  vdSizeMode: 'follow',         // follow | custom
  vdWidth: 720,
  vdHeight: 1560,
  vdDpi: 0,                     // 0 = 跟随物理屏 dpi
  // 界面密度：决定 App 拿到多少 dp，从而决定它用手机版布局还是平板/桌面版布局。
  // phone  = 跟随手机（App 认为自己在手机上，布局跟手机一致）
  // tablet = 自动把 dpi 调到刚好让 smallestWidth>=600dp（Android 平板门槛），
  //          App 会拿出宽屏/多栏布局。Office、WPS 这类在 PC 模式下就靠这个变宽。
  // 2026-11-26 实测（.tmp-check/dpi-shots/）：同一 App、同一 2340x1080 像素，
  // dpi 440 是手机布局，dpi 160 变成三栏并排。
  layoutDensity: 'phone',       // phone | tablet
  orientation: 'portrait',      // portrait | landscape
  // 虚拟屏里画不画系统栏（状态栏 + 导航条）—— scrcpy 的 vd_system_decorations。
  //
  // 默认开：用户 m29343 报「桌面端显示和手机上不一样、布局变了」，查下来尺寸和
  // dpi 都没变（虚拟屏 follow 主屏 1264x2800 @560dpi，两边 sw 同为 361dp），
  // 真正差的是手机上有状态栏和手势条、虚拟屏上什么都没有 —— App 竖向多出约
  // 100px，底部标签栏上移、内容多露一截，看着就像换了布局。
  //
  // CarPlus 看起来「和手机完全一样」是因为它走 MediaProjection 复制主屏（镜像），
  // 系统栏天然在画面里；我们是 --new-display 另开一块屏，必须显式要装饰
  // （.tmp-check/dexgrep.js 扫它两边 dex：scrcpy / vd_system_decorations 全为 0）。
  //
  // 代价：两个栏会占掉 78~100px 可用高度；而且历史实测
  // （.tmp-check/probe-vd-decorations.js）装饰条上那三个位置点了没反应 ——
  // 能看不能点（导航另有窗口底部自绘的那排按钮）。所以留开关，随时可关。
  showSystemBars: true,
  // 熄屏：真的关掉手机屏幕（cmd display power-off 0），虚拟屏照常出帧。
  // 早先是压亮度到 0，实测面板没关只是变暗，用户 m11251 指出后改掉。
  screenOff: false,
  // 按 App 记住窗口几何
  windows: {},                  // { [pkg]: {x,y,w,h,hidden,fullscreen} }
  // 左栏「常用」里钉住的 App（按 pkg）。用户 m12791：为了常用的这几个钉着，
  // 168 个全摊在侧栏上又长又难找，全部应用改成一个独立页面。
  pinned: [],                   // [pkg, ...]
  // 最近连接的手机
  phones: [],                   // [{model, serial, ip, lastSeen}]（只记真机，不记模拟器）
  // 本地工作目录（用户 m26394：「能不能设置个本地工作目录这样方便文件传输」）。
  // 文件抽屉下半栏就是它：手机上点「下载到这个目录」直接落进来，不再每次弹保存框。
  // 空字符串 = 还没选过，界面上提示用户选一个。
  localDir: '',
  // 手机侧工作目录（用户 m26394：「手机文件目录能不能自己修改」）。
  // 默认 Download：这是手机上下载类文件最自然的落点，用户 m26498 指定的。
  // 真正生效要靠 APK 侧的 /api/file/root 接口，这里只是界面记住的那个值。
  phoneDir: '/storage/emulated/0/Download',
  // 桌面快捷方式：「便携版第一次启动自动建一个」（用户 m27370/m27427：
  // 「桌面上没有启动方式了」「不用安装的 exe 就可以了，一键启动」）。
  // 三态，不能用布尔 —— false 表示「用户自己关掉了，别再建」，
  // 而「还没建过」和它必须能区分开，否则关掉一次以后永远不再问。
  shortcutState: 'pending',     // pending | done | off
  // ---- 日历 / 待办（用户 m29668/m29713/m29738）----
  // 主页连上手机后，说明区收起来换成「月历 + 待办」，下面整块留给投屏窗口。
  // 数据落在 %APPDATA%\投屏工作台\data\tasks.json，手机侧只同步一份只读的
  // 任务清单.md（不碰 APK，手机上只看不改）。
  taskRemind: true,             // 每天早上提醒一次今天的待办
  taskRemindTime: '09:00',      // HH:MM，本地时间
  taskRemindDay: '',            // 上次提醒的日期（YYYY-MM-DD），保证一天只响一次
  tasksPushedAt: 0,             // 上次把任务清单.md 推到手机的时间（0 = 从没推过）
  // 「收起」日历与待办，把整块让给投屏窗口（用户 m29738）。记住选择，
  // 否则每次启动又自己弹回来，等于白点一次。
  homeCollapsed: false,
  // 用户 m32820：「算了 不要清晰度有限这个选项了 这明显就是有bug吧 清晰度没有提升
  // 多少 但是bug太多了」→ v14 直接把这个功能整套删掉（字段、界面开关、建屏分支）。
  // 相关历史见 docs/当前状态.md §三十七/§三十九：它把虚拟屏建成 476x1054/211dpi 后，
  // ①系统输入法按主屏 560dpi 画 → 键盘铺满全屏；②SystemUI 用虚拟屏尺寸重算
  // display 0 的手势区 → `touchableRegion=<empty>`，手机手势返回失效；
  // ③被拉进低 dpi 虚拟屏的 App 会把密度缓存进进程，回到手机主屏也按错的尺寸排版。
};

class Store {
  constructor(dir) {
    this.dir = dir || appDataDir();
    this.file = path.join(this.dir, CONFIG_FILE);
    this.data = null;
  }

  load() {
    if (this.data) return this.data;
    let raw = null;
    try { raw = fs.readFileSync(this.file, 'utf8'); } catch (_) { /* 首次运行 */ }
    let parsed = {};
    if (raw) {
      // 先剥掉 UTF-8 BOM。记事本、PowerShell 的 `Set-Content -Encoding UTF8`、
      // 部分同步工具都会在文件头写 BOM（EF BB BF），而 JSON.parse 见到它直接抛
      // —— 一旦抛就被当成「没有配置」，接着 save() 用默认值把用户原来的窗口位置、
      // 记住的手机、主题壁纸全部覆盖掉。这是真的丢数据，不是理论风险。
      const text = raw.replace(/^\uFEFF/, '');
      try {
        parsed = JSON.parse(text);
      } catch (_) {
        // 真的坏了（不是 BOM 的问题）：留一份 .bad 备份，别让下一次 save 直接抹掉
        try {
          fs.copyFileSync(this.file, this.file + '.bad');
        } catch (_) { /* 备份失败也不能挡住启动 */ }
        parsed = {};
      }
    }
    // 版本迁移：先按旧配置跑一遍，再覆盖成新语义。
    // 之所以不能只改 DEFAULTS：老用户的 config.json 里明明白白写着 "theme":"dark"，
    // 读取时它会盖掉 DEFAULTS，界面就还是深色，看起来像「新版没生效」。
    if ((parsed.version || 1) < 2) {
      // v2：界面默认浅色（用户 m12290 定的「专业科技」方向就是浅底）。
      // 只在旧版是「跟随默认的深色」时切过去；用户之后自己切深色会写入 version 2，
      // 不会再被这条迁移扳回来。
      parsed.theme = 'light';
      parsed.version = 2;
    }
    if ((parsed.version || 1) < 3) {
      // v3：左栏只放「常用」，用户 m12791 说常用的就那几个，全部应用改成独立页面。
      // 老配置没有 pinned 字段，先给一份常见的默认钉子，用户随时可在「全部应用」里改。
      if (!Array.isArray(parsed.pinned)) {
        parsed.pinned = ['com.tencent.mm', 'com.zhihu.android', 'cn.wps.moffice_eng', 'com.alibaba.android.rimet'];
      }
      parsed.version = 3;
    }
    if ((parsed.version || 1) < 4) {
      // v4：确定「虚拟屏没有手势导航浮层」之后，底部导航栏改成「返回/桌面/重启 App」，
      // 它已经不再是可有可无的装饰，而是唯一稳定的返回入口 —— 默认打开。
      // 老配置里 showNavBar 是 false（v3 的默认），这里一并扳到 true。
      parsed.showNavBar = true;
      parsed.version = 4;
    }
    if ((parsed.version || 1) < 5) {
      // v5：文件抽屉改成上下双栏，需要「本地工作目录」和「手机工作目录」两个字段。
      // localDir 故意留空：不能替用户瞎猜一个目录（下载落到他自己都不知道的地方
      // 比让他选一次更糟）。phoneDir 给 Download —— 手机上下载类文件的自然落点。
      if (typeof parsed.localDir !== 'string') parsed.localDir = '';
      if (typeof parsed.phoneDir !== 'string' || !parsed.phoneDir) {
        parsed.phoneDir = '/storage/emulated/0/Download';
      }
      parsed.version = 5;
    }
    if ((parsed.version || 1) < 6) {
      // v6：便携版第一次启动自动建桌面快捷方式（用户 m27427「不用安装的 exe
      // 就可以了，所有东西都在里面最好，一键启动」）。
      // 老用户已经装过用着的，不该被凭空塞一个图标 —— 所以迁移时如果是
      // 「升级上来的」，直接标 off；只有全新配置（raw 为空）才留 pending。
      // 判断依据就是 raw：读过文件说明不是第一次运行。
      parsed.shortcutState = raw ? 'off' : 'pending';
      parsed.version = 6;
    }
    if ((parsed.version || 1) < 7) {
      // v7：虚拟屏默认带上状态栏和导航条（更贴近手机，用户 m29343）。
      // 升级上来的老用户也一并打开 —— 这是「看起来和手机一样」的关键一环，
      // 默认关着等于让所有人继续觉得两边布局对不上。觉得占高度的可以在设置里关。
      parsed.showSystemBars = true;
      parsed.version = 7;
    }
    if ((parsed.version || 1) < 8) {
      // v8：主页加了「月历 + 待办」（用户 m29738：连上手机就把说明收起来，
      // 同一块地方换成日历和待办，下面整块留给投屏窗口）。
      // 提醒默认开、每天 09:00 一次 —— 待办不提醒就等于没写。
      // 升级上来的用户也一并打开；不想被提醒的去设置里关。
      if (typeof parsed.taskRemind !== 'boolean') parsed.taskRemind = true;
      if (typeof parsed.taskRemindTime !== 'string' || !parsed.taskRemindTime) {
        parsed.taskRemindTime = '09:00';
      }
      if (typeof parsed.taskRemindDay !== 'string') parsed.taskRemindDay = '';
      if (!Number.isFinite(Number(parsed.tasksPushedAt))) parsed.tasksPushedAt = 0;
      parsed.version = 8;
    }
    if ((parsed.version || 1) < 9) {
      // v9：「收起」日历与待办（用户 m29738 的布局里，这块可以整块让给投屏窗口）。
      // 记住这个选择，否则每次启动又自己弹回来，等于白点。
      if (typeof parsed.homeCollapsed !== 'boolean') parsed.homeCollapsed = false;
      parsed.version = 9;
    }
    if ((parsed.version || 1) < 10) {
      // v10：默认主题改深色（用户 m30506「可以可以 感觉黑色好看一点」）。
      // 和 v2 一样的道理：只改 DEFAULTS 对老配置无效，他 config.json 里写着
      // "theme":"light"，读回来就还是浅色，看起来像「说了没改」。
      // 这里覆盖一次浅色；想回浅色的去设置里切，切完 version 已是 10 不会再动。
      parsed.theme = 'dark';
      parsed.version = 10;
    }
    if ((parsed.version || 1) < 11) {
      // v11：曾在这里加过「清晰度优先」开关（v14 已整套删除，见下）。
      parsed.version = 11;
    }
    if ((parsed.version || 1) < 12) {
      // v12：曾把「清晰度优先」改成默认开，并强制关掉「窗口尺寸跟着手机走」
      // （RESIZE_DISPLAY 不带 dpi，在 dpi 固定时改像素就是改 dp，窗口一缩小
      // App 就掉进 320dp 以下 —— 用户 m32144「排版错完了」的成因）。
      // 「清晰度优先」那半套已随 v14 删除；「两者不能同时开」这条结论仍然有效，
      // 只是现在只剩 resizeDisplay 一个开关了。
      parsed.resizeDisplay = false;
      parsed.version = 12;
    }
    if ((parsed.version || 1) < 13) {
      // v13：曾把「清晰度优先」关回去（用户 m32536「键盘铺满全屏了 然后手机返回手势
      // 还是没有效果」，要求回滚）：输入法按主屏 560dpi 画在 476px 宽屏上会铺满，
      // SystemUI 又用最近虚拟屏尺寸重算 display 0 的手势区（`touchableRegion=<empty>`）。
      // v14 已把功能删掉，这段只留版本号推进。
      parsed.version = 13;
    }
    if ((parsed.version || 1) < 14) {
      // v14：整套删掉「清晰度优先」（用户 m32820「算了 不要清晰度有限这个选项了
      // 这明显就是有bug吧 清晰度没有提升多少 但是bug太多了」）。
      // 它换来的清晰度不值那三条副作用：键盘铺满全屏、手机手势区失效、
      // 被投屏的 App 进程污染密度缓存后回主屏也排版错乱。
      // 老配置里的字段一并抹掉，免得以后又被谁读出来。
      delete parsed.crispDisplay;
      parsed.version = 14;
    }
    if ((parsed.version || 1) < 16) {
      // v15 曾经加过「窗口固定布局」（用户 m32979「要不就把这个窗口页面固定了，
      // 不能随意拖动，应该有一个最佳比例」）：窗口按虚拟屏比例自动排进舞台格子、
      // 不能拖、不能拉角。用了半天用户 m33294 直接否掉：「退回吧 不固定窗口 我发现不对」
      // —— 想看大一点得走「更多 → 铺满」，想把两个窗口错开一点也不行，比自由拖动更堵。
      // v16 把字段、界面开关、强制平铺的几何分支整套删掉，回到自由拖动 + 记忆位置。
      // 老配置里的字段一并抹掉，免得以后又被谁读出来。
      delete parsed.fixedWindows;
      parsed.version = 16;
    }
    if ((parsed.version || 1) < 17) {
      // v17：窗口改成「打开就按 1/3 页、从左到右依次排列」（用户 m33542：
      // 「投屏窗口打开的时候默认按照 1/3 页面铺满 从左到右依次排列 如果待办事项
      // 展开的话就最多两个页面 再打开就隐藏待办事项窗口」）。
      // 位置记忆不再参与摆放 —— 记忆值会让第一个窗口停在 x=278 这种旧坐标上，
      // 看起来就是「没按 1/3 排」。所以清掉历史记忆、也停止再记（rememberGeometry
      // 只在 keepWindowPosition 为真时写）。
      parsed.windows = {};
      parsed.keepWindowPosition = false;
      parsed.version = 17;
    }
    if ((parsed.version || 1) < 18) {
      // v18：连上手机后默认 10 秒自动熄屏（用户 m35330 第 4 条：
      // 「在设置中加个 连接上工作台 默认 10 秒息屏」）。
      // 老配置也一并打开 —— 默认关着等于所有人继续亮着屏跑，和这条需求相反。
      parsed.autoOffSec = 10;
      parsed.version = 18;
    }
    if ((parsed.version || 1) < 19) {
      // v19：把「模拟器」从记住的手机列表里清掉（用户 m35564 之后实测到的坑）。
      //
      // 2026-12-02：`config.phones` 里混进了 `emulator-5558`，于是真机一掉线，
      // `pickBest()` 认为「这台模拟器本来就认识」，直接顶替成「已连接」——
      // 界面显示连上了，实际连的是模拟器。模拟器只该在用户手动点名连接时用，
      // 永远不该成为「自动重连的目标」。
      const wasPhones = Array.isArray(parsed.phones) ? parsed.phones : [];
      const emuIps = new Set(
        wasPhones
          .filter((p) => /^emulator-/i.test(String((p && p.serial) || '')))
          .map((p) => String((p && p.ip) || ''))
          .filter(Boolean),
      );
      parsed.phones = wasPhones.filter((p) => !/^emulator-/i.test(String((p && p.serial) || '')));
      if (parsed.lastPhoneIp && emuIps.has(String(parsed.lastPhoneIp))) parsed.lastPhoneIp = '';
      parsed.version = 19;
    }
    this.data = { ...DEFAULTS, ...parsed, windows: { ...(parsed.windows || {}) } };
    return this.data;
  }

  save() {
    const data = this.load();
    try {
      fs.mkdirSync(this.dir, { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, JSON.stringify(data, null, 2), 'utf8');
      fs.renameSync(tmp, this.file);
      return true;
    } catch (e) {
      return false;
    }
  }

  get(key) { return this.load()[key]; }

  // 整份配置（渲染进程初始化时读一次）
  all() { return { ...this.load() }; }

  set(key, value) {
    const d = this.load();
    if (d[key] === value) return false;
    d[key] = value;
    this.save();
    return true;
  }

  patch(obj) {
    const d = this.load();
    let changed = false;
    for (const [k, v] of Object.entries(obj || {})) {
      if (JSON.stringify(d[k]) !== JSON.stringify(v)) { d[k] = v; changed = true; }
    }
    if (changed) this.save();
    return changed;
  }

  rememberPhone({ model, serial, ip }) {
    const d = this.load();
    const list = (d.phones || []).filter((p) => p.serial !== serial);
    list.unshift({ model, serial, ip, lastSeen: Date.now() });
    d.phones = list.slice(0, 5);
    if (ip) d.lastPhoneIp = ip;
    this.save();
  }

  windowState(pkg) {
    return this.load().windows[pkg] || null;
  }

  setWindowState(pkg, state) {
    const d = this.load();
    d.windows[pkg] = { ...(d.windows[pkg] || {}), ...state };
    this.save();
  }

  reset() {
    this.data = { ...DEFAULTS, windows: {} };
    this.save();
    return this.data;
  }
}

const QUALITY_PRESETS = {
  smooth: { width: 480, height: 1040, dpi: 240, fps: 30, bitRate: 2000000, label: '流畅' },
  balanced: { width: 720, height: 1560, dpi: 320, fps: 40, bitRate: 4000000, label: '均衡' },
  high: { width: 1080, height: 2340, dpi: 480, fps: 60, bitRate: 8000000, label: '高清' },
};

module.exports = { Store, DEFAULTS, QUALITY_PRESETS, appDataDir, APP_DIR_NAME };
