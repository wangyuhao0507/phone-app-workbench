'use strict';
// Electron 主进程：单实例、托盘、会话管理、文件桥、设置持久化。
//
// 规格 §6.8：所有跨进程调用都走 preload 暴露的 wbBridge / wbInvoke 白名单，
// 渲染进程不直接 require('fs')，也不直接连 adb。

const {
  app, BrowserWindow, ipcMain, Tray, Menu, nativeImage, screen, dialog, protocol, net, shell,
  clipboard: electronClipboard, Notification,
} = require('electron');
const path = require('path');
const fs = require('fs');
const os = require('os');
const { spawnSync } = require('child_process');

const { Adb, DEFAULT_ADB, DEFAULT_SERVER_PORT } = require('./adb.js');
const { Session } = require('./session.js');
const { Store, QUALITY_PRESETS } = require('./store.js');
const { Apps } = require('./apps.js');
const { Files } = require('./files.js');
const localFiles = require('./local-files.js');
const { BridgeKeeper } = require('./bridge-keeper.js');
const { Installer, APK_NAME } = require('./installer.js');
const { Screen } = require('./screen.js');
const { CallWatcher } = require('./call-watch.js');
const { AppWatcher } = require('./app-watch.js');
const phonePick = require('./phone-pick.js');
const { withFileBridge } = require('./file-bridge-retry.js');
const layoutDensity = require('./layout-density.js');
// 虚拟屏尺寸规划（CarPlus 式改尺寸时用，纯函数见 test/display-size.test.js）
const { planVdResize } = require('./display-size.js');
// 待办（用户 m29668/m29713/m29738）：数据存电脑、手机只同步一份只读的 Markdown
const { Tasks } = require('./tasks.js');
const taskReminder = require('./task-reminder.js');

const APP_ID = 'com.workbench.touping';
const TITLE = '投屏工作台';

// 图标走自定义协议：图标文件在 userData/state/icons，渲染进程只拿到 wbicon://<pkg> 这样的地址。
// 必须最先注册 privileged scheme，否则在页面里会被当成不安全来源拦掉。
protocol.registerSchemesAsPrivileged([
  { scheme: 'wbicon', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: false } },
  { scheme: 'wbwall', privileges: { standard: true, secure: true, supportFetchAPI: true, bypassCSP: false } },
]);

// 单实例：第二个实例直接把已有窗口拉到前台
if (!app.requestSingleInstanceLock()) {
  app.exit(0);
}

let win = null;
let tray = null;
let store = null;
let adb = null;
let apps = null;
let files = null;
let screenCtl = null;
let fileForwardPort = 0;
let quitting = false;

/** @type {Map<string, Session>} */
const sessions = new Map();

// ---------------- 路径 ----------------

// 数据目录统一到 %APPDATA%\投屏工作台\（规格 §6.8）。
//
// Electron 默认按 package.json 的 name 建 userData（%APPDATA%\touping-workbench），
// 而 store.js 按规格把配置写在 %APPDATA%\投屏工作台，结果一个程序两处数据目录
// （验收清单 B5）。这里把 userData 直接指过去，日志/图标/配置就都在一处了。
// 必须在下面 paths 求值之前调用。
const HOME_DIR = path.join(app.getPath('appData'), '投屏工作台');
app.setPath('userData', HOME_DIR);

const APP_ROOT = path.join(__dirname, '..', '..');

// 打包后 __dirname 在 asar 内部，adb.exe / scrcpy-server / wbicons.dex 不能再从
// asar 里取（外部进程无法执行 asar 内的文件），所以被 electron-builder 放到了
// resources/vendor 下；开发态仍从仓库里的 exe/vendor 取。
const VENDOR_DIR = app.isPackaged
  ? path.join(process.resourcesPath, 'vendor')
  : path.join(APP_ROOT, 'vendor');

const paths = {
  vendor: VENDOR_DIR,
  renderer: path.join(__dirname, '..', 'renderer'),
  preload: path.join(__dirname, '..', 'renderer', 'preload.js'),
  state: path.join(app.getPath('userData'), 'state'),
  logs: path.join(app.getPath('userData'), 'logs'),
  data: app.getPath('userData'),
  // 待办数据单独一个目录：*_state 里放的是图标/壁纸这类可再生的缓存，
  // 用户的待办丢了没法重生，所以分开存，备份/搬家时一眼能认出。
  tasksDir: path.join(app.getPath('userData'), 'data'),
  tmp: path.join(os.tmpdir(), 'touping-workbench'),
};

function ensureDirs() {
  for (const d of [paths.state, paths.tmp, paths.logs, paths.tasksDir,
    path.join(paths.state, 'icons'), path.join(paths.state, 'wallpapers')]) {
    try { fs.mkdirSync(d, { recursive: true }); } catch (_) { /* ignore */ }
  }
}

// ---------------- 日志（规格 §6.8 按大小轮转） ----------------

const LOG_MAX_BYTES = 2 << 20;

function logLine(level, msg) {
  try {
    const file = path.join(paths.logs, 'app.log');
    let size = 0;
    try { size = fs.statSync(file).size; } catch (_) { /* 首次 */ }
    if (size > LOG_MAX_BYTES) {
      try { fs.renameSync(file, path.join(paths.logs, 'app.1.log')); } catch (_) { /* ignore */ }
    }
    fs.appendFileSync(file, new Date().toISOString() + ' [' + level + '] ' + msg + '\n');
  } catch (_) { /* 日志失败不影响主流程 */ }
}

// ---------------- 服务实例 ----------------

// 给渲染进程推一条状态事件。id 为 null 表示「全局」事件（连接状态变化），
// 不是某个投屏窗口的错误 —— 早期代码拿 id:null 只发 fatal，容易和窗口报错混淆。
function pushState(payload) {
  try {
    if (win && !win.isDestroyed()) win.webContents.send('wb:state', payload);
  } catch (_) { /* ignore */ }
}

function makeAdb() {
  const port = (store && store.get('adbServerPort')) || DEFAULT_SERVER_PORT;
  // adb.js 的 DEFAULT_ADB 是用它自己的 __dirname 拼的，打包后那是 asar 内部路径，
  // 外部进程执行不了 → 这里显式给 paths.vendor 下的真实路径。
  return new Adb({
    adbPath: process.env.ADB_PATH || path.join(paths.vendor, 'adb', 'adb.exe'),
    serverPort: port,
  });
}

function makeApps() {
  return new Apps({
    adb,
    // 图标与应用名由手机上的 wbicons.dex 用系统 PackageManager 直接给
    // （见 tools/icondex/IconDump.java）。不再需要 aapt2.exe。
    dexPath: path.join(paths.vendor, 'wbicons.dex'),
    stateDir: paths.state,
    tmpDir: paths.tmp,
    // 图标提取逻辑升级时会清掉旧图标重抽，这一句要进日志 ——
    // 否则用户只会看到「重新扫描很慢」，不知道图标为什么全变了
    log: (msg) => logLine('info', msg),
  });
}

function makeFiles() {
  return new Files({ portProvider: () => (fileForwardPort || 7788) });
}

// 本地工作目录没选过就直说 —— 让用户去点「选一个文件夹」，
// 而不是收到一个莫名其妙的 ENOENT。
function requireLocalDir() {
  const dir = store.get('localDir');
  if (!dir) throw new Error('还没选本地工作目录，先点「选择文件夹」');
  if (!fs.existsSync(dir)) throw new Error('本地工作目录不见了：' + dir);
  return dir;
}

// ---------------- 文件桥保活 ----------------
// 手机侧 BridgeService 虽然是前台服务，仍会被 MagicOS 冻结（20–45 秒），
// 冻结时端口能连但线程不调度 → 电脑端「连得上、没响应」。解冻只要重发一次
// am start-foreground-service（195ms）。所以这里是「探活 + 点醒」，不是「防冻」。
// 注意它跟投屏窗口无关：用户只传文件、不开窗口时也要能连上。
let bridgeKeeper = null;

// 「现在有人在等文件桥」的判据，给 keeper 决定要不要提前拉界面解冻用。
// 两种算有需求：①最近一分钟动过文件（抽屉在看/上传下载）②开着投屏窗口。
// 有需求时 keeper 把「拉界面解冻」的节流从 3 分钟压到 20 秒 —— 用户正盯着
// 转圈的时候，让他等一次 30 秒超时是不可接受的。
let lastFileUse = 0;
function fileBridgeInDemand() {
  // 只认「刚动过文件」，**不再算上「开着投屏窗口」**（用户 m35990 第 3 条）。
  //
  // 2026-12-02 日志实证：`13:19:54 [info] 手机把 App 冻住了，已把它拉到前台解冻`
  // —— 那条命令是 `am start .MainActivity`，会把他手机上正在用的 App 顶掉。
  // 触发条件是 demand 为真，而旧实现里「只要开着一个投屏窗口」就算有人用。
  // 可投屏窗口根本不需要文件桥：用户开着窗口看微信，手机屏一睡，keeper 就
  // 每 20 秒去拉一次手机界面 —— 表现就是「过一会手机跳回桌面/跳到我们的 App」。
  // 文件面板才是真的要文件桥的东西，所以只让它算需求。
  return Date.now() - lastFileUse < 60_000;
}

// 「手机现在是不是被用户自己熄的屏」。熄屏期间文件桥天然连不上
// （熄屏 → MagicOS 把 App 冻到 oom_score_adj=200 → /api/health 000），
// keeper 不能把它当故障去点亮屏幕 —— 否则用户按下「熄屏」几十秒后
// 屏幕自己又亮了（用户 m31445 第 6 条的真因）。
function phoneUserTurnedOff() {
  try {
    if (screenCtl) return !!screenCtl.userOff;
    // screenCtl 是懒建的（第一个碰屏幕的 IPC 才 new 出来），而 keeper 自己
    // 每 5 秒就跑一轮 —— 启动后那一小段里它是 null，光看它就等于「没有熄屏」，
    // 于是把用户刚熄的屏又点亮（2026-12-01 实测抓到这一刻）。
    // 落到持久化的 screenOff 上兜底：那个标记是「我们确认物理屏真的 Off」才写的。
    return !!(store && store.get('screenOff') === true);
  } catch (_) { return false; }
}

// 「手机现在锁着屏」。锁屏时文件桥不通是正常的，keeper 不该去点亮屏幕
// —— 否则用户放下手机、屏自己灭了，过一会又被点亮（用户 m34426 第 3 条）。
// 判据用主进程 2 秒轮询的 `phoneLocked`（`dumpsys window` 里
// KeyguardServiceDelegate 段的 inputRestricted），读不到就当没锁。
function phoneLockedNow() {
  try { return phoneLocked === true; } catch (_) { return false; }
}

function makeBridgeKeeper() {
  return new BridgeKeeper({
    adbProvider: () => adb,
    filesProvider: () => files,
    refreshForward: () => refreshFileForward(),
    demand: fileBridgeInDemand,
    isUserOff: phoneUserTurnedOff,
    isLocked: phoneLockedNow,
    log: (level, msg) => logLine(level, msg),
    onState: (s) => pushState({ bridge: s.bridge, bridgeBefore: s.before, health: s.health }),
    // 探活时发现手机上根本没装 App：光提示没用，装上。
    // 这条路的必要性：启动瞬间 adb 可能刚重启，installer 查不出安装状态
    // 只能报 unknown 跳过安装，等 adb 稳定后才发现「其实没装」。
    onNeedInstall: () => installApp('bridge-keeper'),
    // 心跳里带上电脑名，手机设置向导会显示「电脑已连上 <这个名字>」。
    // 取 os.hostname() 而不是用户名，重名概率低一点。
    pcName: (() => { try { return os.hostname(); } catch (_) { return ''; } })(),
  });
}

// 手机端 App 的安装/升级。以前 exe 只会连手机、从不装 App，用户拿到交付包
// 手机上可能还是旧的甚至没装，界面只显示「文件桥连不上」，看不出根因。
let installer = null;

function makeInstaller() {
  return new Installer({
    adbProvider: () => adb,
    apkPath: path.join(VENDOR_DIR, APK_NAME),
    log: (level, msg) => logLine(level, msg),
    onState: (s) => pushState({ install: s.install, installBefore: s.before, installError: s.error }),
  });
}

// ---------------- 待办（用户 m29668 / m29713 / m29738） ----------------
//
// 数据只存电脑（%APPDATA%\投屏工作台\data\tasks.json），手机侧只同步一份
// 只读的 `任务清单.md`。理由：手机经常离线，操作必须在电脑端；手机端只做「看」。
let tasks = null;

function makeTasks() {
  return new Tasks({
    file: path.join(paths.tasksDir, 'tasks.json'),
    log: (level, msg) => logLine(level, msg),
  });
}

// 每天早上提醒一次今天的待办。
// 60 秒轮一次而不是定死一个时刻 —— 电脑可能休眠/待机错过整点，
// 轮询才能「开机后第一次撞上就该响」。该不该响由 task-reminder.js 判（有单测）。
const REMIND_POLL_MS = 60 * 1000;
let remindTimer = null;

function taskRemindTick() {
  try {
    if (!tasks) return;
    const r = taskReminder.shouldRemind({
      now: new Date(),
      enabled: store.get('taskRemind') !== false,
      time: store.get('taskRemindTime') || '09:00',
      lastDay: store.get('taskRemindDay') || '',
      // 没有活要干就别弹。summary 为 null 说明今天+逾期都是空的。
      hasTask: !!tasks.summary(),
    });
    if (!r.fire) return;
    const s = tasks.summary();
    const txt = taskReminder.remindText(s);
    // 先记账再弹：弹窗失败（系统通知被关）也不该一分钟重试一次。
    store.set('taskRemindDay', r.day);
    if (!Notification.isSupported()) return;
    const n = new Notification({
      title: txt.title,
      body: txt.body,
      silent: false,
    });
    n.on('click', () => {
      try { if (win) { win.show(); win.focus(); } } catch (_) { /* ignore */ }
      pushState({ openTasks: true });
    });
    n.show();
    logLine('info', '今天待办提醒：' + txt.title);
  } catch (_) { /* 提醒失败不影响主流程 */ }
}

function startRemindLoop() {
  if (remindTimer) return;
  taskRemindTick();
  remindTimer = setInterval(taskRemindTick, REMIND_POLL_MS);
  if (remindTimer.unref) remindTimer.unref();
}

function stopRemindLoop() {
  if (remindTimer) { clearInterval(remindTimer); remindTimer = null; }
}

// 把今天的任务清单推一份 Markdown 到手机上（用户 m29713：手机只能看不能改）。
// 走已有的文件桥，不新增手机端代码；手机离线就安静跳过，下次改动再推。
async function pushTasksToPhone(opts = {}) {
  if (!tasks || !files) return { ok: false, reason: 'not-ready' };
  try {
    const md = tasks.toMarkdown();
    const dir = '投屏工作台';
    // 目录不存在就建（手机侧自己会忽略已存在的）
    await files.mkdir(dir).catch(() => {});
    await files.upload(dir, '任务清单.md', Buffer.from(md, 'utf8'));
    store.set('tasksPushedAt', Date.now());
    if (!opts.quiet) logLine('info', '已把任务清单推送到手机：' + dir + '/任务清单.md');
    return { ok: true, bytes: Buffer.byteLength(md, 'utf8') };
  } catch (e) {
    if (!opts.quiet) logLine('debug', '推送任务清单失败（手机可能离线）：' + ((e && e.message) || e));
    return { ok: false, reason: (e && e.message) || String(e) };
  }
}

// 改动后延迟推一次到手机。连续改（打一行字、勾一个勾）不该每次都写一遍手机，
// 攒 1.5 秒；手机离线时 pushTasksToPhone 自己会安静失败，不重试也不报错。
let pushTasksTimer = null;
function schedulePushTasks() {
  if (pushTasksTimer) clearTimeout(pushTasksTimer);
  pushTasksTimer = setTimeout(() => {
    pushTasksTimer = null;
    pushTasksToPhone({ quiet: true }).catch(() => {});
  }, 1500);
  if (pushTasksTimer.unref) pushTasksTimer.unref();
}

// 连上手机后的固定动作：先确认手机端 App 在不在（不在/旧了就自动装），
// 再补 appops、拉起前台服务、开始 5 秒探活。
//
// 顺序不能换：没装 App 时 `am start-foreground-service` 会返回
//   Error: Not found; no service started.
// —— 跟「手机刚开机还没就绪」是同一句话，先装完再拉才不会把「没装」
// 误报成「正在等它启动」。
async function ensurePhoneApp() {
  if (!installer || !bridgeKeeper) return;
  await installer.ensure().catch(() => {});
  await bridgeKeeper.ensureApp().catch(() => {});
  bridgeKeeper.start(5000);
}

// 撑起手机端 App：装（若需要）→ 补权限 → 重拉服务 → 放开 keeper 的重试闸。
// from 只用于日志，方便回看是哪条路径触发的。
async function installApp(from, force) {
  if (!installer || !bridgeKeeper) return { state: 'idle' };
  const r = await installer.ensure({ force: !!force }).catch((e) => ({ state: 'failed', error: e.message }));
  if (r && (r.state === 'ok' || r.action === 'installed' || r.action === 'reinstalled')) {
    logLine('info', `手机端已就绪（来自 ${from}）`);
    await bridgeKeeper.ensureApp().catch(() => {});
    bridgeKeeper.clearInstallPending();
    bridgeKeeper.start(5000);
  }
  return r;
}

// 选定一台手机，并把它固定到 adb 实例上。
// 有多台设备（真机 + 模拟器，或两台手机）时，不带 -s 的 adb 命令会直接报
// "more than one device/emulator"，所以一旦选好就必须钉住 serial。
function selectPhone(allow) {
  if (!adb || !adb.exists()) return null;
  let list;
  try { list = adb.devices(); } catch (_) { return null; }
  const target = pickBest(list, allow);
  const prev = adb.serial;
  adb.serial = target ? target.serial : null;
  return { phone: target, changed: prev !== adb.serial, all: list };
}

// 记住的手机 IP 只该是 IP 字面量。
//
// adb connect 的地址可能是三种形态：①真 IP ②无线调试的 mDNS 名
// `adb-XXXX._adb-tls-connect._tcp` ③USB/模拟器的裸 serial（`emulator-5558`）。
// 早先直接把 addr 去端口就当 IP 存，结果 `rememberPhone` 把「PPG-AN00」的 ip
// 记成了 `emulator-5558`，下次启动拿它去 `adb connect` 会白等 3 秒。
// 所以这里先试 addr，不像 IP 就改问手机自己（`ip -f inet addr show wlan0`）。
async function bestIp(addr, phone) {
  const stripPort = (s) => String(s || '').replace(/:\d+$/, '').trim();
  const isIpv4 = (s) => /^\d{1,3}(\.\d{1,3}){3}$/.test(s);
  const fromAddr = stripPort(addr);
  if (isIpv4(fromAddr)) return fromAddr;
  if (phone && isIpv4(stripPort(phone.serial))) return stripPort(phone.serial);
  try {
    const ip = await adb.wifiIp();
    if (isIpv4(ip)) return ip;
  } catch (_) { /* 读不到就算了 */ }
  return '';
}

// ---------------- 开机自启（规格 §6.7「开机自启（默认关）」） ----------------

// 规格要求「退出时不留下持久改动」，但开机自启本身就是持久设置 ——
// 它只在用户明确打开时才写注册表，关掉时删干净。
// 绿色免安装版没有安装器，所以用当前用户级的 Run 键（不需要管理员权限）。
const AUTOLAUNCH_KEY = 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Run';
const AUTOLAUNCH_NAME = '投屏工作台';

function applyAutoLaunch(on, persist) {
  if (process.platform !== 'win32') return { ok: false, reason: 'only-windows' };
  // 开发态（electron.exe 直接跑）不该写注册表，否则用户卸载后残留一个打不开的项
  if (!app.isPackaged) return { ok: false, reason: 'dev-mode' };
  const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  try {
    if (on) {
      spawnSync('reg', [
        'add', AUTOLAUNCH_KEY, '/v', AUTOLAUNCH_NAME, '/t', 'REG_SZ',
        '/d', '"' + exe + '"', '/f',
      ], { stdio: 'ignore', windowsHide: true });
    } else {
      spawnSync('reg', ['delete', AUTOLAUNCH_KEY, '/v', AUTOLAUNCH_NAME, '/f'],
        { stdio: 'ignore', windowsHide: true });
    }
    if (persist) store.patch({ launchAtLogin: !!on });
    logLine('info', 'autolaunch ' + (on ? 'on' : 'off') + ' ' + exe);
    return { ok: true, on: !!on };
  } catch (e) {
    logLine('warn', 'autolaunch failed: ' + e.message);
    return { ok: false, reason: e.message };
  }
}

function autoLaunchStatus() {
  if (process.platform !== 'win32') return { supported: false, enabled: false };
  if (!app.isPackaged) return { supported: false, enabled: false, reason: '开发态不写注册表' };
  try {
    const r = spawnSync('reg', ['query', AUTOLAUNCH_KEY, '/v', AUTOLAUNCH_NAME],
      { encoding: 'utf8', windowsHide: true });
    return { supported: true, enabled: r.status === 0 };
  } catch (_) {
    return { supported: true, enabled: false };
  }
}

// ---------------- 桌面快捷方式（2026-11-28 用户 m25023 第 4 条） ----------------
//
// 「我在电脑桌面上没有看见启动快捷键啊」—— 绿色免安装版没有安装器，
// electron-builder 的 `dir` 目标也不会建快捷方式，所以确实是空的。
//
// 做法参考 Escrcpy 的 `create-desktop-shortcuts.vbs`（WScript.Shell.CreateShortcut），
// 但不额外带一个 .vbs：直接让 PowerShell 调 COM 建 .lnk，和用 vbs 是同一套 API，
// 少一个需要签名/被杀软盯上的脚本文件。
// 参数里的双引号在 vbs 那边用 __DOUBLEQUOTE__ 占位绕开，这里用 PowerShell 的
// 单引号字符串 + 把路径里的 ' 转义成 '' 来处理（Windows 盘符路径不含单引号，
// 但用户目录名可能含）。
const SHORTCUT_NAME = '投屏工作台.lnk';

function desktopDirs() {
  // 只建「用户桌面」。公共桌面（C:\Users\Public\Desktop）要管理员权限，
  // 绿色免安装版不该提权，实测写那里报 UnauthorizedAccessException ——
  // 所以不去碰它，用户桌面上有一个就够了。
  const dirs = [];
  try {
    const d = app.getPath('desktop');
    if (d && fs.existsSync(d)) dirs.push(d);
  } catch (_) { /* ignore */ }
  return dirs;
}

function makeShortcut() {
  if (process.platform !== 'win32') return { ok: false, reason: 'only-windows' };
  if (!app.isPackaged) return { ok: false, reason: 'dev-mode' };
  const exe = process.env.PORTABLE_EXECUTABLE_FILE || process.execPath;
  const dirs = desktopDirs();
  if (!dirs.length) return { ok: false, reason: 'no-desktop' };
  const made = [];
  const failed = [];
  // 用临时 .ps1（UTF-8 带 BOM）而不是 -Command：
  // 中文路径经 -Command 传参会被 PowerShell 按 OEM 代码页解码，
  // 公共桌面那条实测报「无法用快捷方式『C:\Users\Public\Desktop\投屏工作台.lnk』」。
  // 与项目里 .ps1 必须带 BOM 的老坑同源（PS 5.1 默认按 GBK 解析无 BOM 文件）。
  const q = (s) => "'" + String(s).replace(/'/g, "''") + "'";
  for (const dir of dirs) {
    const lnk = path.join(dir, SHORTCUT_NAME);
    const script = [
      '$ErrorActionPreference = "Stop"',
      '$ws = New-Object -ComObject WScript.Shell',
      '$sc = $ws.CreateShortcut(' + q(lnk) + ')',
      '$sc.TargetPath = ' + q(exe),
      '$sc.WorkingDirectory = ' + q(path.dirname(exe)),
      '$sc.IconLocation = ' + q(exe + ',0'),
      '$sc.Description = ' + q('手机留在手里，App 开在电脑上'),
      '$sc.WindowStyle = 1',
      '$sc.Save()',
    ].join('\r\n');
    const tmp = path.join(paths.tmp, 'shortcut-' + Date.now() + '-' + Math.random().toString(16).slice(2, 6) + '.ps1');
    try {
      try { fs.mkdirSync(paths.tmp, { recursive: true }); } catch (_) { /* ignore */ }
      // UTF-8 带 BOM：PowerShell 5.1 靠 BOM 才认 UTF-8
      const bom = Buffer.from([0xef, 0xbb, 0xbf]);
      fs.writeFileSync(tmp, Buffer.concat([bom, Buffer.from(script, 'utf8')]));
      const r = spawnSync('powershell.exe',
        ['-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File', tmp],
        { encoding: 'utf8', windowsHide: true, timeout: 25000 });
      if (r.status === 0 && fs.existsSync(lnk)) made.push(lnk);
      else failed.push({ lnk, err: String((r.stderr || r.stdout || '')).trim().slice(0, 300) });
    } catch (e) {
      failed.push({ lnk, err: e.message });
    } finally {
      try { fs.unlinkSync(tmp); } catch (_) { /* ignore */ }
    }
  }
  if (made.length) {
    logLine('info', 'desktop shortcut: ' + made.join(' | '));
    return { ok: true, made, failed };
  }
  logLine('warn', 'desktop shortcut failed: ' + JSON.stringify(failed));
  return { ok: false, reason: 'create-failed', failed };
}

function shortcutExists() {
  if (process.platform !== 'win32') return { supported: false, exists: false };
  if (!app.isPackaged) return { supported: false, exists: false, reason: '开发态不建快捷方式' };
  const dirs = desktopDirs();
  const found = dirs.filter((d) => fs.existsSync(path.join(d, SHORTCUT_NAME)));
  return { supported: true, exists: found.length > 0, paths: found.map((d) => path.join(d, SHORTCUT_NAME)) };
}

/**
 * 便携版第一次启动，自动在桌面放一个图标。
 *
 * 为什么要有这个（用户 m27370「桌面上没有启动方式了」/ m27427「不用安装的 exe
 * 就可以了，所有东西都在里面最好，一键启动」）：
 * 便携版的进程跑在 `%TEMP%\投屏工作台-<版本>\投屏工作台.exe` 里，那是个临时目录，
 * 用户根本找不到、也不该去点它。真正的启动入口就是原始那个便携 exe
 * （`PORTABLE_EXECUTABLE_FILE`），所以快捷方式必须指它，不是指 process.execPath。
 *
 * 失败不打扰用户：只有真的建成功了才记日志，建不出来就静静算了 ——
 * 设置页里那个「创建桌面快捷方式」按钮还可以手动补。
 */
function ensureDesktopShortcut() {
  try {
    if (process.platform !== 'win32') return;
    if (!app.isPackaged) return;
    if (store.get('shortcutState') !== 'pending') return;
    // 已经有一个了（用户手动建过，或者别的版本建过）—— 别重复，直接记账。
    if (shortcutExists().exists) { store.patch({ shortcutState: 'done' }); return; }
    const r = makeShortcut();
    if (r.ok) {
      store.patch({ shortcutState: 'done' });
      logLine('info', '首次启动：桌面快捷方式已创建');
    } else {
      // 没建成也不重试太多次：标成 off，免得每次启动都去跑一遍 PowerShell。
      // 用户想要的话设置页里手动点，那条路径不受这个标记影响。
      store.patch({ shortcutState: 'off' });
      logLine('warn', '首次启动：桌面快捷方式没建成（' + (r.reason || '未知') + '），可在设置页手动创建');
    }
  } catch (e) {
    logLine('warn', '首次启动：桌面快捷方式出错 ' + e.message);
  }
}

// 把 adb pair 的原始报错翻译成用户能照做的提示。
//
// adb 的原文有好几种形态，实测见过的：
//   `adb -s <serial> pair 127.0.0.1:1 123456: <popen>...` —— 端口没人监听
//   `Failed: Unable to start pairing client.` —— 配对端口不对/弹窗已关
//   `Failed: Wrong password or connection was dropped.` —— 配对码错或超时
// 直接把命令串贴在界面上没用，用户看不懂也不知道下一步做什么。
function pairHint(raw, target) {
  const s = String(raw || '');
  if (/Wrong password|wrong pairing code/i.test(s)) {
    return '配对码不对，或者配对弹窗已经超时失效了。请在手机上重新点一次「使用配对码配对设备」，用新弹出来的六位码再试。';
  }
  if (/Unable to start pairing client|unable to pair/i.test(s)) {
    return '没能连上手机的配对端口 ' + target + '。确认手机和电脑在同一个 Wi-Fi、屏幕上那个配对弹窗还开着，端口填的是弹窗里显示的那个。';
  }
  if (/protocol fault|Connection refused|ECONNREFUSED|timed out|timeout/i.test(s)) {
    return '连不上手机的配对端口 ' + target + '。检查：①电脑和手机是否同一个 Wi-Fi ②手机上那个「使用配对码配对设备」的弹窗是否还开着 ③端口和六位码是否照弹窗原样填的。';
  }
  return '配对失败：' + tailOf(s) + '。可以重新点一次手机上的「使用配对码配对设备」再试，或改用 USB 插线方式。';
}

// 从 adb 的多层报错里抽出最有用的一行，去掉 `adb -s xxx pair ...:` 前缀与 `error:` 噪声
function tailOf(raw) {
  const line = String(raw || '')
    .split('\n')
    .map((x) => x.trim())
    .filter(Boolean)[0] || '';
  const s = line
    .replace(/^adb\b[^:]*:\s*/, '')
    .replace(/^error:\s*/i, '')
    .trim();
  if (!s) return '未知原因';
  return s.length > 60 ? s.slice(0, 58) + '…' : s;
}

// ---------------- 自动重连（规格 §6.1 每 3 秒） ----------------

// 无线调试的连接会掉：手机锁屏久了、切飞行模式、路由器换频段、手机重启都会。
// 规格 §6.1 要求「启动后每 3 秒重试」，不要求用户每次手动点连接。
const RECONNECT_INTERVAL_MS = 3000;
let reconnectTimer = null;
let reconnectBusy = false;
let connectedSerial = null;
// 用户自己点了「断开」之后，别每 3 秒又自动接回去。
//
// 2026-12-01 全面检查时发现：顶部那颗「断开」按钮形同虚设 —— 它只做了
//   stopAllSessions + 清 forward + adb.serial = null + pushState({filePort:0})，
// 既没通知界面「已断开」，下一轮 reconnectTick() 看到设备还在表里，3 秒后
// 又把它接回来了（界面因此永远停在「已连接」）。
// 规则：断开后一直保持断开，直到用户自己点「连接 / 配对 / 一键转无线」，
// 或者下次启动程序（重启后自动重连是规格要求的，那是另一回事）。
let userDisconnected = false;

// 用户在连接框里点名连过的设备（含模拟器）。这次会话内它就一直算「可选」，
// 但不会被记进 `phones`（记了就会在真机掉线时顶替真机）。
let explicitSerial = null;

/**
 * 记录过的手机（型号 / serial / IP）。
 * 用来判断「这次看到的设备还是不是上次那台」。
 */
function knownPhones() {
  try { return (store && store.get('phones')) || []; } catch (_) { return []; }
}

/**
 * 从设备表里挑一台该用的。
 * 规则见 phone-pick.js（有真机绝不选模拟器；只剩不认识的模拟器时宁可返回 null）。
 *
 * `allow` 是「用户这次点名要连的设备」：他自己在连接框里填了 emulator-5558，
 * 那就该连它 —— 那条「不顶替」的规则是给自动重连用的，不该挡住手动连接。
 */
function pickBest(list, allow) {
  const known = knownPhones();
  // 用户手动点名的设备（比如连接框里填 emulator-5558）在**这次会话内**一直算「认识」：
  // 它不会被自动重连顶替成手机，但也不能因为我们不记模拟器就拒绝它。
  const extra = [];
  // explicit 标记只给「用户这次点名」的记录，历史记住的模拟器不算数
  //（否则真机一离线就又顶替成已连接，见 phone-pick.js 的 kReal）。
  if (allow && allow.serial) extra.push({ serial: allow.serial, model: allow.model || '', explicit: true });
  if (explicitSerial) extra.push({ serial: explicitSerial, model: '', explicit: true });
  const k = extra.length ? known.concat(extra) : known;
  return phonePick.pickBest(list, k);
}

/**
 * 有没有一台可用的设备（异步）。
 *
 * 为什么轮询必须用异步：`adb.devices()` 走 `execFileSync`，会把整个主进程按住
 * （窗口 IPC、视频数据转发全部排队）。adb 命令偶尔要几十到几百毫秒（刚重启
 * server、无线调试在重新协商），每 3 秒卡一次就是用户能感觉到的顿。
 * 探针实测（test/probe-devices-async.js，同一台真机 5 次）：
 *   同步版一次 29ms，期间 50ms 心跳定时器一次都没跑起来（ticks=0）；
 *   异步版一次 86ms，但心跳正常跑了 7 次、最大延迟 13ms。
 * 端到端对照（`.tmp-check/ipc-lag.js`，每 100ms 一次 IPC 往返、40 秒）：
 *   同步版 p99=96ms / max=177ms / 3 次超 100ms；
 *   异步版 p99=1ms / max=13ms / 0 次超 100ms。
 * 同步版留给 IPC 里那些「点一下才发生」的地方（selectPhone）。
 */
async function peekPhoneAsync() {
  if (!adb || !adb.exists()) return null;
  try {
    const list = adb.devicesAsync ? await adb.devicesAsync() : adb.devices();
    // 必须把「认识的那几台手机」传进去：`pickBest` 靠它判断「只剩模拟器时该不该接手」。
    // 2026-12-02 实测踩过：这里漏传 → known 为空 → 真机一掉线就抓 emulator-5558
    // 当手机接上（日志「自动重连：emulator-5558（原 adb-AVAY…）」），界面显示连上了
    // 其实连的是模拟器，用户看到的画面根本是他手机上的 App。
    const known = (store && store.get('phones')) || [];
    return pickBest(list, known);
  } catch (_) {
    return null;
  }
}

/**
 * 把「记住的 IP」对齐到手机现在的真实地址。
 *
 * 手机换网后 DHCP 会换地址（实测 192.168.1.10 → .7）。如果只在 mDNS 兜底时
 * 才更新，那么 adb 客户端自己通过 mDNS 连上的情况下（现代 adb 默认就会这么干），
 * lastPhoneIp 会一直停在旧值 —— 下次冷启动第一轮必然拿旧地址白等一次超时。
 */
async function refreshRememberedIp(phone) {
  if (!phone || !phone.serial) return;
  try {
    const ip = await adb.wifiIp();
    if (!/^\d{1,3}(\.\d{1,3}){3}$/.test(String(ip || ''))) return;
    if (store.get('lastPhoneIp') === ip) return;
    store.patch({ lastPhoneIp: ip });
    store.rememberPhone({ model: phone.model, serial: phone.serial, ip });
    // 必须推给界面：引导页「配对码」那块会拿 lastPhoneIp 预填 IP。不推的话
    // 界面手里还是启动时读到的旧值（实测是模拟器的 10.0.2.15），用户照着填
    // 永远配对不上 —— 和 filePort 那次是同一类漏推。
    pushState({ lastPhoneIp: ip });
    logLine('info', `手机地址已更新：${ip}`);
  } catch (_) { /* 读不到就算了，不影响重连 */ }
}

/**
 * 从 mDNS 里把手机找回来。
 *
 * 为什么必须做：手机重启/换网后 DHCP 会发新地址（实测从 192.168.1.10 变成
 * .7），而 store 里记的是旧 IP，`adb connect` 那个旧地址永远失败 —— 界面就
 * 一直停在「没连上」，除非用户自己进设置重填。mDNS 名（adb-AVAY…）是跟着
 * 手机走的，换 IP 不变，所以这是唯一能自愈的路。
 */
async function mdnsReconnect() {
  // 排序 + 逐个 connect + 回查设备表都在 phone-pick.mdnsRecover 里（纯逻辑、有单测）
  const r = await phonePick.mdnsRecover(adb, knownPhones(), { log: logLine }).catch(() => ({ ok: false }));
  if (!r || !r.ok) return false;
  connectedSerial = r.serial;
  adb.serial = r.serial;
  await refreshFileForward();
  const ip = String(r.addr).replace(/:\d+$/, '');
  if (/^\d{1,3}(\.\d{1,3}){3}$/.test(ip)) {
    store.patch({ lastPhoneIp: ip });
    pushState({ lastPhoneIp: ip });
    try {
      // 异步版：mdnsReconnect 在轮询里跑，同步调用会按住主进程
      const list = adb.devicesAsync ? await adb.devicesAsync() : adb.devices();
      const dev = (list || []).find((d) => d.serial === r.serial);
      store.rememberPhone({ model: dev && dev.model, serial: r.serial, ip });
    } catch (_) { /* ignore */ }
  }
  logLine('info', `靠 mDNS 找回手机：${r.addr}（记住的 IP 更新为 ${ip}）`);
  pushState({ reconnected: true, serial: r.serial });
  await ensurePhoneApp();
  return true;
}

/**
 * 一轮重连检查：
 *   1. 已经连着 → 什么都不做（只记住 serial）
 *   2. 掉线了 → 先用记住的 IP 发起 adb connect，成功就重做文件桥转发
 *   3. 掉线原因是手机根本没插/不在网 → 静默等下一轮
 */
async function reconnectTick() {
  if (reconnectBusy || !adb || !adb.exists()) return;
  // 用户自己点了「断开」：尊重这个决定，别再每 3 秒把它接回来。
  // 他在界面上点「连接 / 配对 / 一键转无线」时会把这块牌子摘掉。
  if (userDisconnected) return;
  // 这一轮只查一次设备表：原来开头查一次、掉线分支里还要再查两次，
  // 一次轮询最多跑三遍同步 adb devices。现在开头查一次（异步），后面全用这份结果。
  const phone = await peekPhoneAsync();
  if (phone) {
    if (connectedSerial !== phone.serial) {
      const was = connectedSerial;
      connectedSerial = phone.serial;
      adb.serial = phone.serial;
      // 后连上的手机也可能是上次被强杀时留着黑屏的，同样先还回去。
      await restorePhoneIfWeLeftItDark().catch(() => {});
      await refreshFileForward();
      logLine('info', `自动重连：${phone.serial}${was ? '（原 ' + was + '）' : ''}`);
      pushState({ reconnected: true, serial: phone.serial });
      // 后连上的手机（启动时没插、后来插上/重连）同样要补权限并开始探活
      await ensurePhoneApp();
      // 刷新记住的 IP：手机换网后 DHCP 会换地址（实测 .9 → .7），这里连上了
      // 但 lastPhoneIp 还停在旧值的话，下次启动第一轮必然白等 3 秒超时。
      refreshRememberedIp(phone).catch(() => {});
    }
    return;
  }
  // 掉线了：先通知界面（否则工具栏还显示「已连接」，用户以为手机还在）
  if (connectedSerial) {
    logLine('warn', `掉线：${connectedSerial}`);
    connectedSerial = null;
    pushState({ disconnected: true });
  }
  // 只有记住过 IP 才值得尝试（有线掉的场景连 IP 也没用）
  const ip = (store && store.get('lastPhoneIp')) || '';
  reconnectBusy = true;
  try {
    let back = false;
    if (ip) {
      const out = await adb.connect(ip);
      if (!/failed|unable|cannot/i.test(String(out))) {
        // 异步版：这条路径在每 3 秒的轮询里，同步调会把主进程按住
        const again = await peekPhoneAsync();
        if (again) {
          connectedSerial = again.serial;
          adb.serial = again.serial;
          // 掉线这段时间里手机侧可能留下了上次没清干净的 scrcpy 服务端和虚拟屏，
          // 它们会一直占着硬件编码器 —— 别的投屏软件（比如 CarPlus）这时只拿到
          // 黑屏。没有窗口在跑才清，避免误杀自己正在用的那一路。
          if (sessions.size === 0) await cleanupStale().catch(() => {});
          await restorePhoneIfWeLeftItDark().catch(() => {});
          await refreshFileForward();
          pushState({ reconnected: true, serial: again.serial });
          await ensurePhoneApp();
          back = true;
        }
      }
    }
    // 记住的 IP 连不上（DHCP 换了地址）→ 用 mDNS 名再找一遍。
    // 这一步是手机换网后的唯一自愈途径，不能省。
    if (!back) await mdnsReconnect();
  } catch (_) {
    /* 下一轮再试 */
  } finally {
    reconnectBusy = false;
  }
}

function startReconnectLoop() {
  if (reconnectTimer) return;
  reconnectTimer = setInterval(() => { reconnectTick().catch(() => {}); }, RECONNECT_INTERVAL_MS);
  if (reconnectTimer.unref) reconnectTimer.unref();
}

function stopReconnectLoop() {
  if (reconnectTimer) {
    clearInterval(reconnectTimer);
    reconnectTimer = null;
  }
}

// ---------------- 会话期间保活（防止手机自己睡着导致 0 帧） ----------------
//
// 真机实测（Honor PPG-AN00 / Android 17，不充电）：
//   手机静置几分钟就进 Dozing，SurfaceFlinger 的 powerMode 变 Off，
//   虚拟屏的 MediaCodec 立刻停止出帧 —— 用户看到的是「窗口开了但黑屏/0 fps」。
//   scrcpy 的 keep_active=true 每 4 秒发 userActivity，对这套系统的自动休眠
//   不起作用（实测 keep_active 一直开着，手机照样睡）。
// 所以只要还有投屏窗口，就每 5 秒看一次 powerMode，掉了就把它点醒。
// 用户主动熄屏（真熄屏，powerMode=Off）时由 Screen.userOff 短路，不会被这里点亮。
const KEEPALIVE_INTERVAL_MS = 5000;
let keepAliveTimer = null;
let keepAliveBusy = false;
// 最近一次收到视频帧的时刻。保活的判据是「帧停了」而不是「powerMode=Off」：
// 用户可能自己按电源键锁屏（那本来就该停），只有明明 powerMode 已经 Off、
// 却还指望画面在动的情况才需要点醒。所以必须同时看这两个信号。
let lastFrameAt = 0;

async function keepAliveTick() {
  if (keepAliveBusy || sessions.size === 0) return;
  if (!adb || !adb.exists() || !adb.serial) return;
  keepAliveBusy = true;
  try {
    if (!screenCtl) screenCtl = new Screen({ adb });
    // 锁屏了就别点醒：用户锁屏是他不想让人看，这时候把屏幕点亮
    // 既违背他的意思，也和「锁屏后电脑端黑屏」这条安全要求打架。
    if (phoneLocked) return;
    // 用户自己按了熄屏：这条保活绝对不能把屏幕点亮。
    // 判据用系统事实（mLastSleepReason），不用内存标记 —— 进程重启后
    // _userOff 是 false，只看它就会把用户主动熄的屏点亮（用户 m25023 第 3 条）。
    if (await screenCtl.userAskedOff()) return;
    const pm = await screenCtl.powerMode();
    if (pm === 'On') return;
    // 屏已经灭了。帧还在流就说明不影响使用（有些机型 powerMode 报 Off 但照常出帧），
    // 不动它；帧也停了才是「手机自己睡死」。
    if (lastFrameAt && Date.now() - lastFrameAt < KEEPALIVE_INTERVAL_MS * 2) return;
    const r = await screenCtl.ensureAwake();
    if (r && r.ok && !r.userOff) {
      logLine('warn', `手机自己休眠了（${r.was}）且没有出帧，已重新点亮，投屏继续`);
      pushState({ rewoke: true, was: r.was });
    }
  } catch (_) {
    /* 下一轮再试 */
  } finally {
    keepAliveBusy = false;
  }
}

function startKeepAlive() {
  if (keepAliveTimer) return;
  keepAliveTimer = setInterval(() => { keepAliveTick().catch(() => {}); }, KEEPALIVE_INTERVAL_MS);
  if (keepAliveTimer.unref) keepAliveTimer.unref();
}

function stopKeepAlive() {
  if (keepAliveTimer) {
    clearInterval(keepAliveTimer);
    keepAliveTimer = null;
  }
}

// ---------------- 锁屏门禁（用户 m27779 的安全要求） ----------------
//
// 需求原文：「锁屏后就黑屏 不显示内容也不能操作 必须是息屏状态才可以操作」。
//
// 为什么必须做：实测（2026-11-30）手机锁屏后（wakefulness=Dozing、物理屏
// powerMode=Off），往虚拟屏注入输入照样生效、照样出帧（帧 118→129）。
// 也就是说电脑端能看见锁屏后的画面、还能点，等于绕过了手机锁屏。
//
// 做法：每 2 秒问一次手机锁没锁，状态一变就推给界面；界面据此
// 盖住画布（黑屏）并拒收输入，主进程这边也把 session:input 挡掉 ——
// 光靠界面挡不住脚本，两层都要。
//
// 判据为什么是 inputRestricted 见 Screen.locked() 的注释。
const LOCK_POLL_MS = 2000;
let phoneLocked = false;
let lockTimer = null;
let lockBusy = false;

async function lockWatchTick() {
  if (lockBusy || sessions.size === 0) return;
  if (!adb || !adb.exists() || !adb.serial) return;
  lockBusy = true;
  try {
    if (!screenCtl) screenCtl = new Screen({ adb });
    const now = await screenCtl.locked();
    if (now === phoneLocked) return;
    phoneLocked = now;
    pushState({ locked: now });
    if (now) {
      // 锁屏瞬间要把画面也一起藏掉：只推状态的话，界面在下一帧之前
      // 还会画着上一帧的内容。
      logLine('info', '手机锁屏了：电脑端已挡住画面与操作');
    } else {
      logLine('info', '手机解锁了：电脑端恢复');
    }
  } catch (_) {
    /* 下一轮再试，读失败不改状态 */
  } finally {
    lockBusy = false;
  }
}

function startLockWatch() {
  if (lockTimer) return;
  // 先立刻问一次，别让用户开着窗口看两秒锁屏画面
  lockWatchTick().catch(() => {});
  lockTimer = setInterval(() => { lockWatchTick().catch(() => {}); }, LOCK_POLL_MS);
  if (lockTimer.unref) lockTimer.unref();
}

function stopLockWatch() {
  if (lockTimer) {
    clearInterval(lockTimer);
    lockTimer = null;
  }
  if (phoneLocked) {
    phoneLocked = false;
    pushState({ locked: false });
  }
}

// ── 来电监听（用户 m34833：电话进来时手机屏是黑的、工作台也没提醒）─────────
//
// 判据是 `dumpsys telephony.registry` 里的 mCallState（0 空闲 / 1 响铃 / 2 通话），
// 不需要给手机端 App 加任何权限，也不改 APK —— 解析与状态机在 call-watch.js。
// 5 秒一次：一次 dumpsys 在手机上约 40~80ms CPU，一小时不到 1 秒，可以忽略。
const CALL_POLL_MS = 5000;
let callWatcher = null;
let callTimer = null;
let incomingCall = null;

// 来电时把手机屏点亮。有窗口就走控制通道（SET_DISPLAY_POWER Normal），
// 没窗口才走 shell —— 两条同时下会把屏拉来拉去（见 §四十二 那次教训）。
async function wakePhoneForCall() {
  let viaControl = 0;
  for (const s of sessions.values()) {
    try {
      const ok = await s.setDisplayPower(true);
      if (ok) viaControl++;
    } catch (_) { /* 这条会话可能已经断了 */ }
  }
  try {
    if (!screenCtl) screenCtl = new Screen({ adb });
    if (viaControl > 0) screenCtl.noteScreenOn();
    else await screenCtl.screenOn();
  } catch (_) { /* 熄屏状态读不到也不影响提醒 */ }
  return viaControl;
}

function makeCallWatcher() {
  return new CallWatcher({
    adb,
    log: logLine,
    onRinging: async (st) => {
      incomingCall = { state: st.state, number: st.number || '', at: Date.now() };
      const via = await wakePhoneForCall();
      try { if (screenCtl) screenCtl.noteCallActive(true); } catch (_) {}
      pushState({ incomingCall });
      logLine('info', '来电' + (st.number ? '：' + st.number : '') + ' —— 已点亮手机屏（'
        + (via > 0 ? '控制通道' : 'shell') + '），电脑端已提醒');
      try {
        if (Notification.isSupported()) {
          const n = new Notification({
            title: '手机来电话了',
            body: (st.number ? st.number + ' · ' : '') + '已自动点亮手机屏',
            silent: false,
            timeoutType: 'never',
          });
          n.show();
        }
      } catch (_) { /* 通知不可用也不能影响点亮屏 */ }
    },
    onEnded: async () => {
      incomingCall = null;
      try { if (screenCtl) screenCtl.noteCallActive(false); } catch (_) {}
      pushState({ incomingCall: null });
      logLine('info', '通话结束');
      // 通话前是熄屏状态的话，结束再关回去，否则屏会一直亮着。
      if (store.get('screenOff') === true) {
        try {
          if (!screenCtl) screenCtl = new Screen({ adb });
          await screenCtl.screenOff();
        } catch (_) { /* 关不回去也别抛 */ }
      }
    },
  });
}

async function callWatchTick() {
  if (!callWatcher) return;
  await callWatcher.tick();
}

function startCallWatch() {
  if (callTimer) return;
  if (!callWatcher) callWatcher = makeCallWatcher();
  callWatcher.adb = adb;
  callWatchTick().catch(() => {});
  callTimer = setInterval(() => { callWatchTick().catch(() => {}); }, CALL_POLL_MS);
  if (callTimer.unref) callTimer.unref();
}

function stopCallWatch() {
  if (callTimer) {
    clearInterval(callTimer);
    callTimer = null;
  }
  if (incomingCall) {
    incomingCall = null;
    pushState({ incomingCall: null });
  }
  if (callWatcher) callWatcher.reset();
  try { if (screenCtl) screenCtl.noteCallActive(false); } catch (_) {}
}

// ---------------- 「这个 App 被手机抢走了」检测 ----------------
//
// 安卓默认每个 App 只有一份任务：从手机桌面启动同一个 App 时，系统会把那份
// 任务整个搬到 display 0（实测提示 "Activity not started, intent has been
// delivered to currently running top-most instance."），我们那块虚拟屏退回
// SecondaryDisplayLauncher —— 窗口里帧数停住、画面停在静止壁纸，用户会以为
// 投屏坏了。这里定期查一次两块屏的前台包名，被抢走时直接关掉那一列 ——
// 用户 m35330 明确要「不要提示，直接关闭」：留着只会占一列，而壁纸窗口没有任何用。
// （早先做成「窗口里压一条提示 + 一键拉回」，被这条要求推翻，见 §五十一。）
//
// 不查的情况：手机锁屏（实测这台 Honor 锁屏后 dumpsys activity 会挂住不返回）、
// 没有窗口（查了也没人用）。一次查询要 100~300ms，8 秒一次只占 1%~4%。
const APP_POLL_MS = 8000;
let appWatcher = null;

function makeAppWatcher() {
  return new AppWatcher({
    adb,
    log: logLine,
    intervalMs: APP_POLL_MS,
    isLocked: () => phoneLocked === true,
    sessions: () => Array.from(sessions.values()).map((s) => ({
      id: s.id, pkg: s.pkg, displayId: s.displayId,
    })),
    onTaken: (info) => {
      // 用户 m35330 的第 3/4/5 条：不要提示、不要横幅 —— 手机把 App 抢回去之后，
      // 我们这块虚拟屏只剩一张静止壁纸，留着占位置没用，**直接把窗口关掉**。
      // 之后想再用，就在左边点那个 App（见 createSession 里的「先关手机上那份」）。
      if (info.taken) {
        logLine('info', '「' + info.pkg + '」被手机切走了，窗口已关闭（要在这里用就再点一下它）');
        stopSession(info.id).catch(() => {});
        return;
      }
      pushState({ taken: info });
    },
  });
}

function startAppWatch() {
  if (!appWatcher) appWatcher = makeAppWatcher();
  appWatcher.adb = adb;
  appWatcher.start();
}

function stopAppWatch() {
  if (appWatcher) { appWatcher.stop(); appWatcher.reset(); }
}

// ---------------- 文件桥端口 ----------------

// 手机侧 BridgeService 只监听回环 7788，电脑侧用 adb forward 随机端口接进来。
// 连上手机 / 重连后都要重做（forward 会随 adb server 重启消失）。
//
// 重做前要清掉**所有**指向 tcp:7788 的转发，不能只清我们记着的那一个：
// 保活模块每次点醒手机也会调这里，一旦 fileForwardPort 记丢了（或上一次删除
// 失败），旧端口就会越堆越多 —— 实测堆到 3 条，其中还夹着已经连不上的死端口。
//
// 这个函数会被重连循环和桥保活同时调到，必须串行：并发出两个请求时，
// 两边都在「先清空再新建」的窗口里，结果是留下两条都指向 tcp:7788 的转发
// （实测 adb kill-server 后恢复时出现过 tcp:49692 与 tcp:49697 并存）。
let forwardChain = Promise.resolve();
function refreshFileForward() {
  const run = () => refreshFileForwardInner();
  forwardChain = forwardChain.then(run, run);
  return forwardChain;
}

async function refreshFileForwardInner() {
  if (!adb || !adb.exists()) return { ok: false, port: 0, reason: 'no-adb' };
  const sel = selectPhone();
  const device = sel && sel.phone;
  if (!device) return { ok: false, port: 0, reason: 'no-device' };
  try {
    // 清掉所有指向手机 7788 的转发（含我们自己的和残留的）
    try {
      const list = await adb.forwardList();
      for (const f of list) {
        if (!f.remote || !/tcp:7788$/i.test(f.remote)) continue;
        const local = String(f.local || '').replace(/^tcp:/i, '');
        if (!local) continue;
        try { await adb.forwardRemoveLocal(local); } catch (_) { /* ignore */ }
      }
    } catch (_) { /* 列表拿不到就按老办法清自己那条 */ }
    if (fileForwardPort) {
      try { await adb.forwardRemoveLocal(fileForwardPort); } catch (_) { /* ignore */ }
    }
    const port = await adb.forwardTcp0('tcp:7788');
    fileForwardPort = port;
    // 通知界面：这个端口是 refreshFileForward 里现建的，而界面启动时问的
    // adb:state 往往比它早一步（首次启动实测拿到 filePort:0、主进程实际是 60178），
    // 之后没人再通知，渲染进程就一直缓存着 0。这里主动推一次，两边就不会再对不上。
    pushState({ filePort: port });
    return { ok: true, port, serial: device.serial };
  } catch (e) {
    pushState({ filePort: 0 });
    return { ok: false, port: 0, reason: e.message };
  }
}

// ---------------- 窗口 ----------------

function createWindow() {
  const saved = store.get('windowBounds') || {};
  const display = screen.getPrimaryDisplay().workAreaSize;
  win = new BrowserWindow({
    width: saved.width || Math.min(1440, display.width),
    height: saved.height || Math.min(900, display.height),
    x: saved.x,
    y: saved.y,
    minWidth: 1024,
    minHeight: 640,
    title: TITLE,
    backgroundColor: '#0b0f14',
    show: false,
    autoHideMenuBar: true,
    webPreferences: {
      preload: paths.preload,
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: false,
      backgroundThrottling: false,
    },
  });

  win.loadFile(path.join(paths.renderer, 'index.html'));
  win.once('ready-to-show', () => {
    win.show();
    if (saved.maximized) win.maximize();
  });

  // 记住窗口位置（规格 §6.2 保持窗口位置）
  const saveBounds = () => {
    if (!win || win.isDestroyed()) return;
    const b = win.getNormalBounds();
    store.patch({ windowBounds: { ...b, maximized: win.isMaximized() } });
  };
  win.on('resize', saveBounds);
  win.on('move', saveBounds);
  win.on('maximize', saveBounds);
  win.on('unmaximize', saveBounds);

  // 外部链接走系统浏览器（规格 §6.8 不联网，仅用于内置说明页）
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^https?:/.test(url)) require('electron').shell.openExternal(url);
    return { action: 'deny' };
  });

  win.on('close', (e) => {
    if (!quitting) {
      // 关闭即最小化到托盘，避免误杀正在投的窗口
      e.preventDefault();
      win.hide();
      maybeShowTrayHint();
    }
  });
}

let trayHintShown = false;
function maybeShowTrayHint() {
  if (trayHintShown) return;
  trayHintShown = true;
  if (tray && process.platform === 'win32') {
    try { tray.displayBalloon({ title: TITLE, content: '已最小化到托盘，投屏继续运行。右键托盘可退出。' }); } catch (_) { /* ignore */ }
  }
}

function createTray() {
  // 托盘图标必须真的存在，否则 nativeImage.createEmpty() 得到的托盘在 Windows
  // 上是一片透明（用户看不见、也点不到），窗口一旦关进托盘就再也找不回来。
  // 依次尝试：多尺寸 ico → 按 DPI 选尺寸的 png → exe 自带图标 → 1x1 兜底。
  const assetDir = path.join(paths.renderer, 'assets');
  const candidates = [
    path.join(assetDir, 'tray.ico'),
    path.join(assetDir, 'tray.png'),
    path.join(paths.renderer, '..', '..', 'build', 'icon.ico'),
  ];
  let img = nativeImage.createEmpty();
  for (const p of candidates) {
    if (!p || !fs.existsSync(p)) continue;
    try {
      const im = nativeImage.createFromPath(p);
      if (im && !im.isEmpty()) { img = im; break; }
    } catch (_) { /* 试下一个 */ }
  }
  if (process.platform === 'win32') {
    // Windows 托盘按 DPI 缩放，多尺寸 ico 交给系统自动挑；png 情况手动给 16/32 两种
    const prefer = path.join(assetDir, screen && screen.getPrimaryDisplay
      ? (screen.getPrimaryDisplay().scaleFactor >= 1.5 ? 'tray-32.png' : 'tray-16.png')
      : 'tray-16.png');
    if (fs.existsSync(prefer)) {
      try {
        const im = nativeImage.createFromPath(prefer);
        if (im && !im.isEmpty()) img = im;
      } catch (_) { /* ignore */ }
    }
  }
  if (img.isEmpty()) {
    logLine('warn', 'tray icon missing, fall back to empty image: ' + candidates.join(' | '));
  }
  tray = new Tray(img);
  tray.setToolTip(TITLE);
  if (process.platform === 'win32' && !img.isEmpty()) {
    const pm = img.getSize();
    logLine('info', `tray icon ok ${pm.width}x${pm.height}`);
  }
  tray.setContextMenu(Menu.buildFromTemplate([
    { label: '显示窗口', click: () => { if (win) { win.show(); win.focus(); } } },
    { type: 'separator' },
    { label: '退出', click: () => { quitting = true; app.quit(); } },
  ]));
  tray.on('click', () => { if (win) { win.isVisible() ? win.hide() : win.show(); } });
}

// ---------------- 会话 ----------------

function sessionPublic(s) {
  return {
    id: s.id,
    pkg: s.pkg,
    label: s.label,
    icon: s.icon,
    width: s.width,
    height: s.height,
    state: s.state,
    createdAt: s.createdAt,
    // 这块屏能不能改尺寸（flex 屏才行，见 session.js 的 flexDisplay）。
    // 界面据此决定拖拽结束时要不要发 resize。
    canResize: s.flexDisplay === true,
    // 请求了横屏、App 却把自己掰回竖屏（真机定论见 session.js 里
    // orientationRejected 的注释）。界面据此提示「这个 App 不支持横屏」，
    // 而不是让用户以为功能坏了。
    orientationRejected: s.orientationRejected === true,
    // 虚拟屏基准尺寸：界面拿它算「窗口变了多少倍」，也用来画比例提示
    vdBase: s.vdBase || { width: s.width, height: s.height },
    dpi: s.dpi,
    error: s.lastError || null,
  };
}

function newSessionId() {
  return 'w' + Date.now().toString(36) + Math.random().toString(36).slice(2, 6);
}

// 「窗口尺寸跟着虚拟屏走」开关（CarPlus 式调整画面大小）。
// store 里可能没有这个键（老配置），所以统一走这里读，别到处 store.get。
function resizeDisplayOn() {
  return store.get('resizeDisplay') === true;
}

async function createSession(opts) {
  const q = QUALITY_PRESETS[store.get('quality')] || QUALITY_PRESETS.balanced;
  const max = store.get('maxWindows') || 3;
  if (sessions.size >= max) {
    throw new Error(`最多同时开 ${max} 个悬浮窗（可在设置里调高）`);
  }
  if (!adb) adb = makeAdb();
  // 多设备时钉住 serial，否则 adb forward/shell 会报 more than one device/emulator
  if (!adb.serial) {
    const sel = selectPhone();
    if (!sel || !sel.phone) throw new Error('没有找到已连接的手机');
  }

  // 锁屏状态必须在这一刻就问准（用户 m27779 的安全要求）。
  // 轮询只在有窗口时跑（sessions.size === 0 直接 return，省一次 dumpsys），
  // 所以「没窗口 → 用户锁屏 → 点图标开窗」这条路上 phoneLocked 会停在旧值，
  // 新窗口会先露出两秒画面才被盖住。这里先问一次，判错了也要问。
  try {
    if (!screenCtl) screenCtl = new Screen({ adb });
    const nowLocked = await screenCtl.locked();
    if (nowLocked !== phoneLocked) {
      phoneLocked = nowLocked;
      pushState({ locked: nowLocked });
    }
  } catch (_) {
    /* 读不到就按上一次的判，宁可不黑也别误黑 */
  }

  // 窗口几何按 App 记忆（规格 §6.2 保持窗口位置）。
  // 注意 remember.w/h 是**屏幕上的像素尺寸**（渲染进程 rememberGeometry 存的是
  // offsetWidth/offsetHeight），绝对不能拿来当虚拟屏分辨率传进 Session —— 早先
  // 就是这里导致「调过窗口大小后，重开这个 App 画面被拉成错误的宽高比」。
  // 虚拟屏分辨率由 vdSizeMode 决定：默认 follow（跟随物理屏，实测唯一不污染
  // 手势区），custom 时才用 vdWidth/vdHeight。
  //
  // 用户 m35990 第 1 条之后渲染进程会自己算「窗口多大就开多大的虚拟屏」并传
  // opts.vdSizeMode='custom' + width/height/dpi（画面 1:1 上屏，见 app.js 的
  // plannedFrame）：所以选项里的模式要优先，不能被存储值盖掉。
  const remember = store.windowState(opts.pkg) || {};
  const id = newSessionId();
  const orientation = opts.orientation || store.get('orientation') || 'portrait';
  let vdMode = opts.vdSizeMode || store.get('vdSizeMode') || 'follow';
  let vdW = opts.width || store.get('vdWidth') || q.width;
  let vdH = opts.height || store.get('vdHeight') || q.height;
  const storedDpi = Number(store.get('vdDpi')) || 0;
  let vdDpi = Number(opts.dpi) || storedDpi || q.dpi;
  // 界面密度（规格：PC 模式跑 Office 唯一可行的路子）。
  // 我们虚拟屏里跑的就是手机上那个 APK，App 切不切平板布局只看它拿到的
  // smallestWidth = min(宽,高)像素 / (dpi/160)。Android 门槛是 sw>=600dp。
  // 所以「不改分辨率、只降 dpi」就能让 WPS/Office 这类 App 拿出宽屏布局。
  // 用户选「平板布局」时自动算一个刚好过门槛的 dpi；选「跟随手机」用原值。
  if (store.get('layoutDensity') === 'tablet') {
    const auto = layoutDensity.dpiForTablet(vdW, vdH);
    if (auto) vdDpi = auto;
  }

  // 横屏：让虚拟屏本身就是横的（custom 物理屏宽高互换 + 采集方向恒 0）。
  //
  // 2026-11-27 真机定论（HONOR PPG-AN00 1264x2800 dpi560，两张画布 PNG 肉眼比对）：
  //   A) follow + capture 90 → 输出 2800x1264，但**画面侧躺**（内容被整体转了 90°，
  //      WPS 仍按竖屏排版，只是转了个方向）。`.tmp-check/rv-A-follow-cap90.png`
  //   B) custom 2800x1264 + capture 0 → 输出 2800x1264，**画面正、App 真按横屏重排版**。
  //      `.tmp-check/rv-B-custom-land.png`
  // 两者输出尺寸完全一样，所以「看尺寸」判不出对错 —— 当初在模拟器上就是这么被带偏的
  // （模拟器给新建虚拟屏强制 rotation=1，`cmd display get-displays` 里 real 与 modes
  // 的宽高互相翻转，看着像 custom 传横的会变竖的；官方 scrcpy.exe 同款表现）。
  // 结论：横屏必须走 B。物理屏尺寸现取现用，用户改过 custom 尺寸时保留用户的选择。
  if (orientation === 'landscape' && vdMode !== 'custom') {
    try {
      if (!screenCtl) screenCtl = new Screen({ adb });
      const phys = await screenCtl.physicalSize();
      if (phys && phys.width > 0 && phys.height > 0) {
        vdW = Math.max(phys.width, phys.height);
        vdH = Math.min(phys.width, phys.height);
        vdMode = 'custom';
        // dpi 没被显式指定时跟物理屏，避免横屏顺带改了界面密度
        if (!Number(opts.dpi) && !storedDpi && phys.dpi) vdDpi = phys.dpi;
      }
    } catch (e) {
      // 读不到物理屏尺寸就老实退回 follow（画面会侧躺，但至少能出图）
      logLine('warn', '横屏时读不到物理屏尺寸，退回跟随模式：' + e.message);
    }
  }

  // flex 屏（窗口改尺寸时虚拟屏跟着变）必须给显式宽高：
  // 不给的话服务端 NewDisplayCapture.init() 硬编码成 1280x960/160，不是主屏尺寸。
  // 所以 follow 要在这里折算成「物理屏宽高」的 custom —— 等于把 follow 的效果
  // 用 custom 表达出来。竖屏还没定 custom 时补这一步（横屏上面已经定了）。
  const wantFlex = resizeDisplayOn();
  if (wantFlex && vdMode !== 'custom') {
    try {
      if (!screenCtl) screenCtl = new Screen({ adb });
      const phys = await screenCtl.physicalSize();
      if (phys && phys.width > 0 && phys.height > 0) {
        vdW = phys.width;
        vdH = phys.height;
        vdMode = 'custom';
        if (!Number(opts.dpi) && !storedDpi && phys.dpi) vdDpi = phys.dpi;
      } else {
        // 读不到就退回 720p 竖屏，至少别让服务端用 1280x960 横屏
        logLine('warn', '读不到物理屏尺寸，flex 屏退回 ' + vdW + 'x' + vdH);
      }
    } catch (e) {
      logLine('warn', 'flex 屏读不到物理屏尺寸，退回默认尺寸：' + e.message);
    }
  }

  // 「点哪儿就在哪儿运行」（用户 m35338）：安卓一个 App 只有一份任务，
  // 如果它正占着手机主屏，直接 START_APP 只会把意图交给手机上那份，我们这块
  // 虚拟屏开出来是空的。
  //
  // 但**不能靠 force-stop 解决**（用户 m35990 第 3 条「手机 App 过一会跳回桌面」）：
  // 把他手机上正开着的 App kill 掉，系统立刻回桌面 —— 看起来就是我们的程序
  // 把它弄跳的。日志实证 13:35:58「微信正在手机上用，先关掉手机上那份」。
  // 现在不杀：只记一条日志，然后靠 Session 建屏后的「搬家」（launchExplicit，
  // 把任务挪到虚拟屏、不销毁状态）和 app-watch 的「被手机切走就关窗」来收场。
  try {
    const aw = makeAppWatcher();
    const tops = await aw.topsNow(4000);
    if (tops && tops.get(0) === opts.pkg) {
      logLine('info', '「' + (opts.label || opts.pkg) + '」正在手机上用，会把它挪到窗口里（不动手机上的数据）');
    }
  } catch (_) { /* 查不到就按老路走 */ }

  const sess = new Session({
    id,
    adb,
    pkg: opts.pkg,
    label: opts.label || opts.pkg,
    icon: opts.icon || null,
    width: vdW,
    height: vdH,
    dpi: vdDpi,
    vdSizeMode: vdMode,
    // 窗口尺寸跟着虚拟屏走（CarPlus 式「调整画面大小」）。
    //
    // 服务端只允许 flex 屏被 RESIZE_DISPLAY 改尺寸：非 flex 时
    // NewDisplayCapture.requestResize() 抛 IllegalStateException 并把服务端
    // 直接 Killed（真机实测，整路投屏断掉）。开了 flex 之后 resize 走
    // virtualDisplay.resize(w, h, dpi) —— 改的是虚拟屏逻辑尺寸、dpi 不动，
    // 所以 App 拿到的 dp 会真的变、真的重新排版。
    //
    // flex 必须给显式尺寸：不给的话服务端 NewDisplayCapture.init() 里
    // 硬编码成 1280x960/160（`if (displaySize == null) displaySize = new Size(1280, 960)`），
    // 不是主屏尺寸。所以这里 follow 要折算成「物理屏宽高」的 custom。
    flexDisplay: wantFlex,
    // 虚拟屏的真实基准尺寸 —— 就是上面算出来、准备写进 new_display 的那对宽高。
    // 不能等握手 meta：横屏时 meta 是旋转过的（请求 2800x1264、回来 1264x2800），
    // 拿它当 resize 的分母会把目标尺寸算反（真机实测画面比例全乱）。
    vdBase: { width: vdW, height: vdH },
    orientation,
    maxFps: opts.fps || q.fps,
    videoBitRate: opts.bitRate || q.bitRate,
    serverJar: path.join(paths.vendor, 'scrcpy-server'),
    keepActive: store.get('keepActive') !== false,
    // 虚拟屏里画不画状态栏 + 导航条（scrcpy 的 vd_system_decorations）。
    //
    // 早先这里压根没传，Session 只认 opts.vdSystemDecorations === true，于是
    // 永远 false —— 虚拟屏上一片干净：手机顶部状态栏和底部手势条都不在，
    // App 竖向多出约 100px，底部标签栏上移、内容多露一截。用户 m29343 说
    // 「桌面端显示和手机上不一样、布局变了」有一半就是这个（另一半是窗口
    // 只有手机画面四成，那是缩放不是重排版，见 §三十一）。
    //
    // 仍然是「新窗口才生效」：改动要重启会话，不能热改一块已经在跑的屏。
    vdSystemDecorations: store.get('showSystemBars') !== false,
    // 单路音频（规格 §R2）。全局总开关默认关：多路抢 REMOTE_SUBMIX、
    // 而且服务端所有会话默认 audio=true，不开就得多传 audio_source 之类。
    audio: store.get('audio') === true,
    audioSource: store.get('audioSource') || 'output',
    audioCodec: opts.audioCodec || 'opus',
  });
  sess.icon = opts.icon || null;
  sess.createdAt = Date.now();
  logLine('info', '[session ' + id + '] 建会话 ' + opts.pkg
    + ' 方向=' + orientation + ' 虚拟屏模式=' + vdMode
    + ' 请求=' + vdW + 'x' + vdH + '/' + vdDpi);

  // 帧与会话事件统统转给渲染进程（按 id 分发）
  sess.on('packet', (p) => {
    if (!win || win.isDestroyed()) return;
    lastFrameAt = Date.now();
    win.webContents.send('wb:frame', { id, size: p.size, type: p.config ? 2 : 1, keyFrame: p.keyFrame, data: p.data });
  });
  // scrcpy-server 的日志里有关键信息（App 起不来、编码器回退等）。
  // 这里把含 Cannot/failed/error/warn 的行挑出来转发，正常 DEBUG 噪音不往界面上推。
  sess.on('server-log', (s) => {
    const text = String(s || '');
    for (const line of text.split(/\r?\n/)) {
      if (!line.trim()) continue;
      if (/\b(Cannot|Failed|failed|Error|ERROR|WARN|warning)\b/.test(line)) {
        logLine('warn', '[scrcpy ' + id + '] ' + line.trim());
        if (win && !win.isDestroyed()) {
          win.webContents.send('wb:state', { id, state: 'warn', error: line.trim() });
        }
      }
    }
  });
  sess.on('ready', (m) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:session', {
      id, width: m.width, height: m.height, codec: m.codec, deviceName: m.device,
      // 音频头（只有 4 字节 codec id + disabled/fatal）。带下去，界面才能立刻
      // 知道「这一路有没有声音」，而不是等 CONFIG 包到了才显示小喇叭。
      audio: m.audio || null,
    });
    win.webContents.send('wb:state', { id, state: 'streaming', error: null });
  });
  // EventEmitter 的 'error' 没有监听器会直接抛出崩主进程，必须接住
  sess.on('error', (e) => {
    sess.lastError = e.message;
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:state', { id, state: 'error', error: e.message });
  });
  sess.on('closed', () => {
    sessions.delete(id);
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:state', { id, state: 'closed', error: null });
  });
  sess.on('video-end', (e) => {
    sess.lastError = e.message;
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:state', { id, state: 'error', error: '视频流中断：' + e.message });
  });
  // 服务端的非致命告警（例如「Cannot create launch intent」表示这个 App
  // 没有可启动的 Activity，虚拟屏里会是空的）。不转发的话用户只看到一个
  // 永远 0 fps 的窗口，完全不知道为什么。
  sess.on('warn', (w) => {
    const msg = typeof w === 'string' ? w : (w && w.message) || String(w);
    sess.lastWarn = msg;
    logLine('warn', '[session ' + id + '] ' + msg);
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:state', { id, state: 'warn', error: msg });
  });

  // 音频（规格 §R2「可选的单路音频」）。只在会话开了音频时才会有这些事件。
  //
  // CONFIG 包单独发一条 'wb:audio-config'：里面已经拆好 description
  // （OPUS 是 AOPUSHDR 里那段 OpusHead，见 stream.js parseOpusConfig），
  // 渲染进程直接拿去 AudioDecoder.configure()。
  sess.on('audio-config', (c) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:audio-config', {
      id, codec: c.codec, description: c.description, size: c.size,
    });
  });
  sess.on('audio-packet', (p) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:audio-packet', {
      id, type: p.config ? 2 : 1, pts: String(p.ptsRaw || p.pts || 0), data: p.data,
    });
  });
  sess.on('audio-end', (e) => {
    logLine('warn', '[session ' + id + '] 音频流结束：' + e.message);
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:audio-end', { id, error: e.message });
  });

  // 控制通道回传：手机侧剪贴板变了，或者我们自己设的那次粘贴被确认了。
  //
  // 只转发剪贴板，不转发 UHID 回执 —— 我们没用 UHID（docs/PC模式-对照与借鉴.md
  // §4.3 明确不走 UHID 键鼠），服务端不会往这里写。
  sess.on('clipboard', (m) => {
    // 手机剪贴板变了 → 写进电脑剪贴板。这是「手机上复制、电脑上粘贴」这条路。
    //
    // 只写、不读回来：写的时候不触发我们自己的监听（我们没有监听电脑剪贴板），
    // 所以不会形成回环。用户说的是要「双向」，这里的反向（电脑→手机）由界面上
    // 的「同步到手机」按钮触发，走 session:input 的 clipboard-set。
    try {
      electronClipboard.writeText(String(m.text || ''));
    } catch (e) {
      logLine('warn', '[session ' + id + '] 写电脑剪贴板失败：' + e.message);
    }
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:clipboard', { id, text: m.text });
    logLine('info', '[session ' + id + '] 手机剪贴板已同步到电脑（' + String(m.text).length + ' 字）');
  });
  sess.on('clipboard-ack', (m) => {
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:clipboard-ack', { id, sequence: String(m.sequence) });
  });
  sess.on('control-error', (e) => {
    logLine('warn', '[session ' + id + '] 控制通道异常：' + e.message);
  });

  // 服务端通知虚拟屏尺寸变了（App 转横屏、折叠屏展开等）。渲染进程据此改
  // canvas 分辨率并重配解码器，否则画面会被拉变形、或者一直停在旧尺寸上。
  sess.on('resize', (m) => {
    const pub = sessionPublic(sess);
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:resize', { id, width: m.width, height: m.height, session: pub });
    logLine('info', `[session ${id}] resize ${m.width}x${m.height}`);
  });

  // 请求了横屏、App 却把自己掰回竖屏（真机定论见 session.js 的 _noteOrientation）。
  // 知乎是「先横后竖」（ready 时还是横的），所以不能只靠 ready 带下来，
  // 这条事件是后到的真实判定。
  sess.on('orientation-rejected', (m) => {
    logLine('info', '[session ' + id + '] 这个 App 自己锁定了竖屏，横屏设置对它无效'
      + '（请求 ' + m.requested.width + 'x' + m.requested.height
      + '，实际 ' + m.got.width + 'x' + m.got.height + '）');
    if (!win || win.isDestroyed()) return;
    win.webContents.send('wb:orientation-rejected', { id, ...m });
  });

  sessions.set(id, sess);
  try {
    await sess.start();
  } catch (e) {
    sessions.delete(id);
    throw e;
  }
  // 有窗口了就开始盯着手机别自己睡（真机上这是 0 帧的头号原因），
  // 同时开始盯锁屏（用户 m27779：锁屏后电脑端必须黑屏、不能操作）
  startKeepAlive();
  startLockWatch();
  // 来电提醒与有没有窗口无关（电话进来时手机屏可能是我们关的），连上就盯着
  startCallWatch();
  // 盯「这个 App 是不是被手机抢走了」（同一个 App 在手机上打开会整份搬回主屏）
  startAppWatch();
  return sessionPublic(sess);
}

async function stopSession(id) {
  const s = sessions.get(id);
  if (!s) return { ok: false, reason: 'no-session' };
  try {
    await s.stop();
  } catch (_) { /* ignore */ }
  sessions.delete(id);
  // 关掉最后一个窗口时做收尾：还原亮度、并把被虚拟屏尺寸带偏的
  // SystemUI 手势区修回来（用户表现为「返回手势、上滑回桌面失效」）。
  let settle = null;
  if (sessions.size === 0) {
    stopKeepAlive();
    stopLockWatch();
    settle = await settleAfterLastClose();
  }
  return { ok: true, settle };
}

async function settleAfterLastClose() {
  if (!adb || !adb.exists()) return null;
  if (!screenCtl) screenCtl = new Screen({ adb });
  try {
    const r = await screenCtl.settleAfterClose();
    // 2026-11-27：只有真的「整块跑到屏幕外」才记 warn。
    // 老判据写死「手势区底边 == 2800」，用户转成横屏之后每次关窗都误判成污染，
    // 于是每分钟 crash 一次 SystemUI（日志里 20 分钟 11 次），
    // 用户在用的手机上状态栏一遍遍闪 —— 这就是用户 m20121 说的「后台影响我操作」。
    if (r && r.repaired) {
      const g = r.gesture || {};
      if (r.ok) {
        logLine('info', '手势区坏了（' + (g.reason || '?') + '），已修好（' + (g.method || '?') + '）');
      } else {
        logLine('warn', '手势区坏了（' + (g.reason || '?') + '），自动修没成功（' + (g.method || '?') + '）；可以手动 `wm size reset`，或者重启一次手机');
      }
    }
    return r;
  } catch (e) {
    logLine('warn', '关窗收尾失败：' + (e && e.message));
    return { ok: false, error: e && e.message };
  }
}

async function stopAllSessions() {
  for (const id of Array.from(sessions.keys())) {
    try { await sessions.get(id).stop(); } catch (_) { /* ignore */ }
  }
  sessions.clear();
  stopKeepAlive();
  stopLockWatch();
  // 断开连接（含用户按「断开」）就不再盯来电了；重连时会重新起
  stopCallWatch();
  stopAppWatch();
  await settleAfterLastClose();
}

/**
 * 把「上次是我们把手机屏幕关掉的」这种情况收回来。
 *
 * 为什么需要：熄屏是真的断电（`cmd display power-off 0`）。如果程序在上一次
 * 运行中被强制结束（任务管理器、断电、电脑休眠后网络断了），退出流程根本没
 * 跑到，手机屏幕就一直停在全黑。用户把手机拿走以后会以为手机坏了；而且别的
 * 抓屏类软件（CarPlus）此时只抓到黑帧 —— 表现就是「能连上、窗口全黑」。
 *
 * 判据用配置里的 screenOff 标记：只有我们主动关的才恢复，用户自己按电源键
 * 关屏不会被这里点亮（那种情况 screenOff 是 false）。
 */
async function restorePhoneIfWeLeftItDark() {
  if (!adb || !adb.exists() || !adb.serial) return { skipped: 'no-adb' };
  if (store.get('screenOff') !== true) return { skipped: 'not-ours' };
  if (!screenCtl) screenCtl = new Screen({ adb });
  // 用户此刻是「主动熄屏」状态：那是他要的，绝不能因为一个陈旧的 screenOff
  // 标记就点回来（他会觉得「我熄了它又自己亮了」）。userOff 只要还在，
  // 说明这次运行里是我们关的、且用户没要求亮屏。
  if (screenCtl.userOff) return { skipped: 'user-off' };
  try {
    const pm = await screenCtl.powerMode();
    // 屏幕已经亮着：什么都不做，只把标记清掉。
    //
    // 这里曾经无条件调 screenOn()，2026-11-28 真机日志抓到现行：
    //   08:08:08 掉线
    //   08:08:15 上次退出时没把手机屏幕还原（powerMode=On），已点亮
    //   08:08:16 上次退出时没把手机屏幕还原（powerMode=On），已点亮
    // 明明 powerMode=On 还是发了 KEYCODE_WAKEUP + `cmd display power-reset 0`。
    // 后果两个：①用户正看着手机，被这一下打断（重连每失败一次就来一遍）
    // ②power-reset 会让 SurfaceFlinger 重新下发显示状态，正在跑的虚拟屏
    // 也跟着抖一下 —— 用户 m25023 第 3 条「息屏几十秒后自己亮」就是这个。
    if (pm === 'On') {
      store.patch({ screenOff: false });
      return { ok: true, already: true, was: pm };
    }
    const r = await screenCtl.screenOn();
    store.patch({ screenOff: false });
    logLine('warn', `上次退出时没把手机屏幕还原（powerMode=${pm}），已点亮`);
    return { ok: true, was: pm, now: r && r.powerMode };
  } catch (e) {
    logLine('warn', '恢复手机屏幕失败：' + (e && e.message));
    return { ok: false, error: e && e.message };
  }
}

// ---------------- IPC ----------------

function wireIpc() {
  const handle = (channel, fn) => ipcMain.handle(channel, async (_ev, arg) => {
    try {
      return { ok: true, data: await fn(arg) };
    } catch (e) {
      return { ok: false, error: e.message || String(e), code: e.code || null, status: e.status || null };
    }
  });

  // --- 把手机上的文件拖到电脑 ---
  //
  // startDrag 必须拿到真实存在的本地文件，而它又会一直阻塞到用户松手，
  // 所以不能「拖起来再下载」—— 那样鼠标松开时 startDrag 才开始，手感全废。
  // 做法：鼠标移到文件行上就偷偷下好（stageDrag），dragstart 命中缓存即刻开拖。
  const dragStaged = new Map();   // remotePath → { file, size, at }
  const STAGE_TTL_MS = 5 * 60 * 1000;

  async function stageDragFile(remote) {
    const hit = dragStaged.get(remote);
    if (hit && Date.now() - hit.at < STAGE_TTL_MS && fs.existsSync(hit.file)) return hit;
    if (!files) files = makeFiles();
    const r = await files.download(remote);
    const dir = path.join(paths.tmp, 'drag');
    fs.mkdirSync(dir, { recursive: true });
    // 只取基名：远程路径里的目录部分不能被拼进本地文件名
    const name = path.basename(String(r.name || remote)) || 'file';
    const out = path.join(dir, name);
    fs.writeFileSync(out, r.buf);
    const rec = { file: out, size: r.size, at: Date.now() };
    dragStaged.set(remote, rec);
    return rec;
  }

  handle('files:stageDrag', async (args) => {
    const r = await stageDragFile(String(args.path || ''));
    return { ok: true, name: path.basename(r.file), size: r.size };
  });

  let dragging = false;
  ipcMain.on('drag:start', async (ev, remotePath) => {
    if (dragging) return;
    dragging = true;
    try {
      const remote = String(remotePath || '');
      if (!remote) throw new Error('没有文件名');
      const r = await stageDragFile(remote);
      let icon = nativeImage.createEmpty();
      try { icon = await app.getFileIcon(r.file, { size: 'normal' }); } catch (_) { /* 没图标也能拖 */ }
      ev.sender.startDrag({ file: r.file, icon });
    } catch (e) {
      logLine('warn', '拖出失败：' + (e && e.message));
      if (win && !win.isDestroyed()) {
        win.webContents.send('wb:drag-error', { error: (e && e.message) || String(e) });
      }
    } finally {
      dragging = false;
    }
  });

  // --- 环境 / 连接 ---
  handle('adb:state', async () => {
    const has = adb.exists();
    const sel = selectPhone();
    const devices = (sel && sel.all) || [];
    // 用户点了「断开」就当作没连上：设备表里还有这台手机，但界面不该
    // 继续显示「已连接」—— 那份状态是我们自己主动放弃的，不是它掉线。
    const phone = userDisconnected ? null : (sel ? sel.phone : null);
    return {
      adbExists: has,
      adbPath: (adb && adb.adbPath) || DEFAULT_ADB,
      serverPort: store.get('adbServerPort'),
      devices,
      phone,
      connected: !!phone,
      filePort: fileForwardPort,
      // 锁屏门禁的当前状态。界面启动时靠这个拿到初值 ——
      // 只等 pushState 的话，窗口刚建好那两秒是不知道锁没锁的。
      locked: phoneLocked,
      // 来电状态（用户 m34833）：界面刷新/重开时也能看到「正在响铃」
      incomingCall: incomingCall
        ? { state: incomingCall.state, number: incomingCall.number || '', at: incomingCall.at }
        : null,
    };
  });
  // 电量：顶栏那颗电池图标用。单独一个频道，不塞进 adb:state ——
  // adb:state 是高频调用（每次刷新状态都走），而 dumpsys battery 要真的
  // 往手机发一次 shell 命令，塞在一起会拖慢整个状态刷新。
  handle('device:battery', async () => {
    if (!adb || !adb.exists() || !adb.serial) return { level: null, charging: false };
    try {
      return await adb.battery();
    } catch (_) {
      return { level: null, charging: false };
    }
  });

  handle('adb:connect', async (arg) => {
    if (!adb) adb = makeAdb();
    // 用户主动连了：摘掉「断开」那块牌子，自动重连恢复工作。
    userDisconnected = false;
    const addr = typeof arg === 'string' ? arg : (arg && arg.addr) || '';
    const pair = typeof arg === 'object' && arg ? String(arg.pair || '').trim() : '';
    // 先看这台设备是不是本来就在列表里（USB/模拟器）；注意必须在 killServer 之前问，
    // 刚杀过 adb server 时 devices() 会返回空表，会让已连着的模拟器误走 adb connect。
    const alreadyAttached = (() => {
      if (!addr) return false;
      try { return adb.devices().some((d) => d.serial === addr); } catch (_) { return false; }
    })();
    if (!alreadyAttached) {
      // 换过服务端口时旧 server 还在，先杀掉自己的。
      //
      // 但如果用户把端口设成系统默认 5037（设置里「跟随系统 adb」），这个
      // server 就是别人（Android Studio、其它工具）正在用的，杀掉会连带
      // 把它们的连接全断掉。所以 5037 下不碰 server，只发起 connect。
      const port = (adb && adb.serverPort) || store.get('adbServerPort') || 5038;
      if (port !== 5037) {
        adb.killServer();
      } else {
        logLine('info', 'adb:connect 使用系统端口 5037，不 kill-server');
      }
    }
    if (pair) {
      // 配对码形式：先 pair 再 connect。用户填 "ip:port 123456" 或分开写都认。
      const m = /^(\S+?)\s*[\/,，\s]\s*(\d{6})$/.exec(pair) || /^(\S+)$/.exec(pair);
      const pairAddr = m ? m[1] : '';
      const code = m && m[2] ? m[2] : '';
      if (!pairAddr || !code) throw new Error('配对信息格式应为「192.168.1.10:41234 123456」');
      const out = await adb.pair(pairAddr, code);
      if (/fail|unable|cannot|error/i.test(String(out))) {
        throw new Error('配对失败：' + String(out).trim());
      }
    }
    if (addr && !alreadyAttached) {
      const out = await adb.connect(addr);
      if (/failed|unable|cannot/i.test(String(out))) {
        throw new Error('连接 ' + addr + ' 失败：' + String(out).trim());
      }
    }
    // 等设备真的从 offline 变 device（无线调试首次连接要 1~3 秒）
    //
    // `allow`：用户点名连的那台（比如他自己填了 emulator-5558）。不传的话
    // `pickBest` 会按「不顶替」规则把只剩模拟器的场景判成没设备，手动连接也连不上。
    const allow = addr ? { serial: addr, model: '' } : null;
    if (addr) explicitSerial = addr;
    let sel = selectPhone(allow);
    for (let i = 0; i < 20 && !(sel && sel.phone); i++) {
      await new Promise((r) => setTimeout(r, 300));
      sel = selectPhone(allow);
    }
    const devices = (sel && sel.all) || [];
    const phone = sel ? sel.phone : null;
    if (phone) {
      const fwd = await refreshFileForward();
      // 记住这台手机（下次启动可以先试连）。
      // 模拟器不记：记下来它就变成「认识的那台」，以后真机掉线时会拿它顶替，
      // 界面显示已连接、画面却是模拟器（2026-12-02 实测踩到，config 里留了
      // emulator-5558 和 lastPhoneIp=10.0.2.15，导致真机回来也被抢先）。
      if (!phone.isEmulator) {
        try {
          const model = await adb.model();
          store.rememberPhone({ model: model || phone.model, serial: phone.serial, ip: await bestIp(addr, phone) });
        } catch (_) { /* 记不住不影响连接 */ }
      }
      logLine('info', 'connected ' + phone.serial + ' filePort=' + fwd.port);
      return { devices, phone, file: fwd };
    }
    return { devices, phone: null, file: { ok: false, port: 0 } };
  });

  // --- 无线调试配对（规格 §6.1 引导页第二块：IP / 配对端口 / 六位配对码）---
  //
  // 配对（adb pair）和连接（adb connect）用的是**两个不同端口**：配对端口是
  // 无线调试页「使用配对码配对设备」弹窗里那个临时端口，连上之后正常连接
  // 走的是 mDNS 广播出来的端口（通常是 5555 那种），不是配对端口。
  // 所以这里配对完必须自己去 devices() 里找这台手机，不能拿配对端口去 connect。
  handle('adb:pair', async (arg) => {
    if (!adb) adb = makeAdb();
    // 配对也是一次主动连接 → 摘掉「断开」那块牌子。
    userDisconnected = false;
    const a = arg || {};
    const ip = String(a.ip || '').trim();
    const port = String(a.port || '').trim();
    const code = String(a.code || '').trim();
    if (!ip) throw new Error('请填手机上显示的 IP');
    if (!port) throw new Error('请填手机上显示的配对端口');
    if (!/^\d{6}$/.test(code)) throw new Error('配对码是 6 位数字，请对照手机屏幕再填一次');

    const port5173 = ip + ':' + port;
    let out;
    try {
      out = await adb.pair(port5173, code);
    } catch (e) {
      // AdbError 的 message 形如 `adb -s <serial> pair ip:port code: <stderr>`，
      // 直接把这一长串甩给用户没意义，翻译成人话。
      const raw = String((e && (e.stderr || e.message)) || e);
      throw new Error(pairHint(raw, port5173));
    }
    if (/fail|unable|cannot|error/i.test(String(out))) {
      throw new Error(pairHint(String(out), port5173));
    }
    logLine('info', 'adb:pair ok ' + port5173);

    // 配对成功后 adb 会自动认领这台设备的 mDNS 服务；等它出现在 devices 里
    let sel = null;
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 400));
      sel = selectPhone();
      if (sel && sel.phone) break;
    }
    if (!(sel && sel.phone)) {
      // 兜底：直接用 IP:5555 试一次（有些机型配对完不广播 mDNS）
      try { await adb.connect(ip + ':5555'); } catch (_) { /* 忽略 */ }
      for (let i = 0; i < 10; i++) {
        await new Promise((r) => setTimeout(r, 400));
        sel = selectPhone();
        if (sel && sel.phone) break;
      }
    }
    const phone = sel ? sel.phone : null;
    if (!phone) {
      throw new Error('配对成功，但没有自动连上。请在「手动输入地址」里填 ' + ip + ':5555 再点连接（端口以手机无线调试页显示的为准）');
    }
    const fwd = await refreshFileForward();
    try {
      const model = await adb.model();
      store.rememberPhone({ model: model || phone.model, serial: phone.serial, ip });
    } catch (_) { /* 记不住不影响连接 */ }
    store.patch({ lastPhoneIp: ip, useWifi: true });
    pushState({ lastPhoneIp: ip });
    logLine('info', 'adb:pair connected ' + phone.serial + ' filePort=' + fwd.port);
    return { ok: true, ip, phone, devices: (sel && sel.all) || [], file: fwd, output: String(out || '').trim() };
  });

  handle('adb:disconnect', async () => {
    // 先立好「是用户自己要断的」这块牌子，再把连接拆掉 ——
    // 否则下一轮 reconnectTick（3 秒）看到设备还在表里，又把它接回来，
    // 界面永远停在「已连接」，这颗按钮等于没用。
    userDisconnected = true;
    explicitSerial = null;
    connectedSerial = null;
    await stopAllSessions();
    if (fileForwardPort) {
      try { await adb.forwardRemoveLocal(fileForwardPort); } catch (_) { /* ignore */ }
      fileForwardPort = 0;
    }
    if (bridgeKeeper) {
      try { bridgeKeeper.stop(); } catch (_) { /* ignore */ }
    }
    if (adb) adb.serial = null;
    pushState({ disconnected: true, byUser: true, filePort: 0, phone: null });
    logLine('info', '按用户要求断开连接（不会再自动重连，直到你再点连接）');
    return { ok: true };
  });

  // --- 清理连接缓存并重连（用户 m35564：「断开后面加个重连的按钮 清理缓存 再重连手机」）---
  //
  // 比「断开 → 再连接」多做四件事，专门治 AdbReconnect 治不好的僵住状态：
  // ①关掉所有投屏会话（虚拟屏一起销毁，手机上不留残影）
  // ②删掉所有 adb 转发（旧端口成黑洞时，界面会一直「文件桥连不上」）
  // ③kill-server → start-server（清掉僵死的 adb daemon；这台 Honor 的
  //   「devices 显示 device 但 shell 不返回」只能靠这一步救）
  // ④重选手机并重建文件桥转发
  handle('adb:reconnect', async () => {
    userDisconnected = false;
    explicitSerial = null;
    if (!adb) adb = makeAdb();
    const steps = [];
    try {
      await stopAllSessions();
      steps.push('已关闭投屏窗口');
    } catch (e) { steps.push('关窗口失败：' + (e && e.message)); }
    try { stopAppWatch(); } catch (_) { /* ignore */ }
    try { stopCallWatch(); } catch (_) { /* ignore */ }
    if (bridgeKeeper) { try { bridgeKeeper.stop(); } catch (_) { /* ignore */ } }
    try {
      await adb.forwardRemoveAll();
      fileForwardPort = 0;
      steps.push('已清理转发');
    } catch (_) { steps.push('清转发失败（可能本来就没有）'); }
    try {
      adb.killServer();
      await new Promise((r) => setTimeout(r, 600));
      const s = adb.startServer();
      steps.push(s.ok ? '已重启 adb 服务' : '重启 adb 服务失败');
    } catch (_) { steps.push('重启 adb 服务异常'); }
    // kill-server 之后 serial 一定失效，重新挑一次设备（mDNS / 记住的 IP 都在 pickBest 里）
    connectedSerial = null;
    adb.serial = null;
    await new Promise((r) => setTimeout(r, 800));
    let phone = null;
    for (let i = 0; i < 12 && !phone; i++) {
      phone = await peekPhoneAsync().catch(() => null);
      if (!phone) await new Promise((r) => setTimeout(r, 500));
    }
    if (!phone) {
      // 只查设备表不够：kill-server 之后无线调试那条 mDNS 连接会被丢掉，
      // 重新发现要等，而 `adb connect <ip:port>` 是当场就能通的路
      // （2026-12-02 实测：重连 30 秒都没等到设备表自己长出来）。
      steps.push('设备表里没有手机，改用 mDNS 直接连');
      const ok = await mdnsReconnect().catch(() => false);
      if (ok) phone = await peekPhoneAsync().catch(() => null);
      steps.push(ok ? 'mDNS 连上了' : 'mDNS 也没连上');
    }
    if (phone) {
      steps.push('重连到 ' + (phone.model || phone.serial));
      try { await refreshFileForward(); } catch (_) { /* ignore */ }
      try { startAppWatch(); startCallWatch(); ensurePhoneApp().catch(() => {}); } catch (_) { /* ignore */ }
      pushState({ disconnected: false, filePort: fileForwardPort, phone: phone.phone || null });
      logLine('info', '清理并重连完成：' + steps.join(' / '));
      return { ok: true, connected: true, phone: phone.model || phone.serial, steps };
    }
    pushState({ disconnected: true, byUser: false, filePort: 0, phone: null });
    logLine('warn', '清理并重连失败（没找到手机）：' + steps.join(' / '));
    return {
      ok: true, connected: false, steps,
      hint: '没找到手机。请确认手机上「开发者选项 → 无线调试」是开着的；实在连不上就把它关一次再打开。',
    };
  });

  // --- USB → 无线 一键切换（规格 §6.1）---
  //
  // 安全规则（规格原文）：手机执行 adb tcpip 5555 之后，线上的 adb 通道就关了，
  // 直到手机重启。所以**只有系统 ping 能连通手机 IP 时才允许切换**；连不通就
  // 保持有线，并提示「电脑和手机不在同一个网络」。
  handle('adb:usb-to-wifi', async (arg) => {
    if (!adb) adb = makeAdb();
    // 一键转无线也是用户主动要连 → 摘掉「断开」那块牌子。
    userDisconnected = false;
    const port = String((arg && arg.port) || 5555);
    const dev = (() => {
      try { return adb.devices().find((d) => d.serial === adb.serial) || null; } catch (_) { return null; }
    })();
    if (!dev) throw new Error('没有已连接的设备');
    if (dev.isWireless) throw new Error('当前已经是无线连接，不需要切换');
    if (dev.isEmulator) throw new Error('模拟器不支持无线切换');

    const ip = await adb.wifiIp();
    if (!ip) throw new Error('读不到手机的 WiFi IP，确认手机已连上 Wi-Fi');
    // 安全规则：系统 ping 必须通，否则切过去就回不来了
    const reachable = adb.ping(ip);
    if (!reachable) {
      throw new Error(`电脑 ping 不通手机 ${ip}，可能不在同一个网络。为安全起见没有切换，请先确认手机和电脑连的是同一个 Wi-Fi`);
    }
    const out = await adb.tcpip(port);
    if (!/restarting in TCP mode|tcp mode port/i.test(String(out))) {
      throw new Error('手机没有进入无线调试模式：' + String(out || '').trim());
    }
    // tcpip 之后 adb server 会短暂失联，等它把 usb 通道换成 tcp
    await new Promise((r) => setTimeout(r, 1500));
    const target = ip + ':' + port;
    const conn = await adb.connect(target);
    if (/failed|unable|cannot/i.test(String(conn))) {
      throw new Error('切换后连接失败：' + String(conn).trim() + '（可以用 USB 线重插一次，或改用配对码方式）');
    }
    // 切到新 serial
    let sel = null;
    for (let i = 0; i < 15; i++) {
      await new Promise((r) => setTimeout(r, 400));
      sel = selectPhone();
      if (sel && sel.phone && sel.phone.isWireless) break;
    }
    store.patch({ lastPhoneIp: ip, useWifi: true });
    pushState({ lastPhoneIp: ip });
    await refreshFileForward();
    logLine('info', `usb-to-wifi ok ${target} serial=${adb.serial}`);
    return { ok: true, ip, port: Number(port), target, serial: adb.serial, devices: (sel && sel.all) || [] };
  });

  // 切回有线（规格 §6.1「通道可用时提供『切回有线』按钮，执行 adb usb」）
  handle('adb:wifi-to-usb', async () => {
    if (!adb) adb = makeAdb();
    const out = await adb.usb();
    await new Promise((r) => setTimeout(r, 1500));
    selectPhone();
    await refreshFileForward();
    store.patch({ useWifi: false });
    logLine('info', 'wifi-to-usb ' + String(out || '').trim());
    return { ok: true, serial: adb.serial, output: String(out || '').trim() };
  });

  // --- App 清单 ---
  handle('apps:scan', async (opts) => {
    if (!apps) apps = makeApps();
    const push = (p) => {
      if (!win || win.isDestroyed()) return;
      win.webContents.send('wb:scan-progress', { done: p.done, total: p.total, label: p.app && p.app.label });
    };
    const r = await apps.scan(push, opts || {});
    // 扫完发一条收尾信号，渲染进程据此把那条单例进度提示撤掉。
    // （早先渲染进程每条进度都新建一个 toast 且从不清理，167 个 App 扫完
    //   底部堆成一长列，用户 m11251 说「把全屏都占满了」。）
    if (win && !win.isDestroyed()) {
      win.webContents.send('wb:scan-progress', { done: r.total, total: r.total, last: true });
    }
    return {
      cached: r.cached,
      total: r.total,
      apps: r.apps.map((a) => ({
        pkg: a.pkg,
        label: a.label,
        // 只给文件名，渲染进程拼 wbicon://app/<file>
        icon: a.icon || null,
        activity: a.activity || '',
        ok: a.ok,
        // 兼容性标记要一路带到界面：没有桌面入口的 App 点开只会是空窗口，
        // 必须在这里就说清楚（标在左栏、开窗前拦一道）。
        compat: a.compat || '-',
        noLauncher: !!a.noLauncher,
        fixedOrientation: !!a.fixedOrientation,
        notResizeable: !!a.notResizeable,
        forcedResize: !!a.forcedResize,
      })),
    };
  });

  // --- 会话 ---
  handle('session:create', (opts) => createSession(opts || {}));
  handle('session:list', () => Array.from(sessions.values()).map(sessionPublic));
  handle('session:stop', (id) => stopSession(id));
  handle('session:stopAll', () => stopAllSessions());

  // --- 输入 ---
  handle('session:input', async ({ id, op, arg }) => {
    const s = sessions.get(id);
    if (!s) throw new Error('会话不存在');
    // 锁屏门禁（用户 m27779）：界面那边已经盖住画布了，这里再挡一道 ——
    // 光靠界面挡不住脚本、也挡不住状态同步之前的那几帧。
    // 放行 displayPower（锁屏时用户仍可能想亮屏/熄屏）和 restartApp（它只是在
    // 虚拟屏上开门，不产生任何会泄露画面的输入；被手机抢走的窗口要靠它拉回来，
    // 锁屏时把这条路也挡住，用户就只能干等解锁）。
    if (phoneLocked && op !== 'displayPower' && op !== 'restartApp') {
      throw new Error('手机已锁屏，先解锁再用');
    }
    const a = arg || {};
    switch (op) {
      case 'tap':
        return s.tap(a.x, a.y);
      case 'touch':
        // Session.touch(action, pointerId, x, y, opts)
        return s.touch(a.action, a.pointerId || 0, a.x, a.y, {
          pressure: a.pressure, actionButton: a.actionButton, buttons: a.buttons,
        });
      case 'swipe':
        return s.swipe(a.x1, a.y1, a.x2, a.y2, a.steps);
      case 'keycode':
        // Session.keycode(action, keycode, metaState)
        return s.keycode(a.action === undefined ? 0 : a.action, a.keycode, a.metaState || 0);
      case 'text':
        return s.typeText(a.text);
      case 'paste':
        // 中文等非 ASCII 字符：scrcpy 的 INJECT_TEXT 只支持 ASCII，
        // 走「设剪贴板 + 发 KEYCODE_PASTE」这条路径（规格 §6.3）。
        // 注意要 await：粘贴键改走 adb `input -d <displayId>` 了（见 Session.pasteText 注释，
        // 控制通道没有 displayId，键会落到主屏）。
        return await s.pasteText(a.text);
      case 'back': {
        // 必须 await：现在走的是 adb `input -d <displayId>`（Session.back 注释里有
        // A/B 实测），控制通道的 injectKeyEvent 不带 displayId，会落到主屏。
        const ok = await s.back();
        // 再问一句「App 还在不在前台」：退到虚拟屏桌面就等于把用户丢到一屏壁纸里
        // （那块桌面没有图标也没有最近任务），界面要立刻给个「回到 XX」的出口。
        let leftApp = false;
        try {
          await new Promise((r) => setTimeout(r, 600));
          const top = await s.topPackage();
          leftApp = !!(top && top !== s.pkg);
        } catch (_) { /* 读不到就当还在前台，别凭空弹提示 */ }
        return { ok: true, leftApp };
      }
      case 'scroll':
        // Session.scroll(x, y, vScroll)
        return s.scroll(a.x, a.y, a.v);
      case 'restartApp':
        // a.hard = 先 force-stop 再开：把「被手机抢走」的任务拉回这块虚拟屏
        // （安卓一个 App 只有一份任务，不杀进程的话 am start 只会交给手机上那份）。
        return s.restartApp({ hard: a.hard === true });
      case 'displayPower':
        // 走 scrcpy 控制通道改显示电源（SET_DISPLAY_POWER），不是 shell 命令。
        //
        // 为什么要有这条路（2026-11-28 参考 Escrcpy 与真机对照）：
        //   `cmd display power-off 0` 是 shell 命令，直接改系统显示状态；
        //   在这台 Honor（MagicOS / Android 17）上实测 10~40 秒后会被系统
        //   自己点亮（纯 adb、完全没有我们进程时也照样发生），用户表现为
        //   「我熄了它又自己亮」。
        //   而 scrcpy 服务端的 SET_DISPLAY_POWER 是对显示控制器说的，连接结束
        //   时服务端自己还回去，不经过 shell 策略层 —— Escrcpy 的 turnScreenOff
        //   正是这么做的（`controller.setScreenPowerMode(Ih.Off)` / 断开时 Normal）。
        // 注意它只作用于当前会话那块屏，不改主屏电源，所以不会替用户撤销
        // 手机自己的熄屏。
        return s.setDisplayPower(!!a.on);
      case 'home':
        // 回桌面：这块虚拟屏上没有可用的桌面，两条路都死（2026-11-27 真机实测，
        // 详见 app.js buildNav 的注释）：am start 拉起副屏 launcher 会画纯黑
        // （透明背景 + 没有 wallpaper 层），input -d N keyevent 3 连按键都送不进去。
        // 界面上的「桌面」按钮已改成打开应用库，这里保留 op 只为兼容老界面/脚本。
        return s.home(a.displayId);
      case 'resize':
        // 改虚拟屏尺寸（CarPlus 式「调整画面大小」）。
        //
        // 渲染进程传过来的是**窗口画布的当前像素**，这里要换算成虚拟屏该多大。
        // 关键是不能 1:1 映射：scrcpy 的 resize 消息不带 dpi，改了像素就等于
        // 改了 App 拿到的 dp。实测 1264x2800@560dpi 时 sw=361dp（正常手机），
        // 缩到 480x1064 就只剩 137dp —— 布局被压烂。换算规则见
        // display-size.js 的 planVdResize（按比例跟随 + dp 下限 + 倍率上下限）。
        {
          if (!s.flexDisplay) return { ok: false, reason: 'not-flex' };
          let phys = null;
          try {
            if (!screenCtl) screenCtl = new Screen({ adb });
            phys = await screenCtl.physicalSize();
          } catch (_) { /* 读不到就按 4096 兜底 */ }
          const plan = planVdResize({
            baseW: s.vdBase.width || s.width,
            baseH: s.vdBase.height || s.height,
            baseWinW: a.baseWinW,
            baseWinH: a.baseWinH,
            winW: a.winW,
            winH: a.winH,
            dpi: s.dpi,
            phys,
          });
          if (!plan) throw new Error('尺寸参数不完整');
          const sent = s.resizeDisplay(plan.width, plan.height);
          logLine('info', '[session ' + id + '] resize 窗口 ' + a.winW + 'x' + a.winH
            + ' → 虚拟屏 ' + plan.width + 'x' + plan.height
            + '（×' + plan.factor + (plan.clamped ? ' 夹过' : '') + '，约 ' + plan.swDp + 'dp）');
          return { ok: sent, width: plan.width, height: plan.height, factor: plan.factor,
            clamped: plan.clamped, swDp: plan.swDp };
        }
      case 'clipboard-set':
        // 电脑 → 手机：只置位，不粘贴（用户在手机上自己粘）
        return s.setClipboard(a.text);
      case 'clipboard-get':
        // 手机 → 电脑：主动要一次。平时不用调 —— 服务端默认开着
        // clipboard_autosync，手机剪贴板一变就会自己推过来（见 wb:clipboard）。
        return s.getClipboard(a.copyKey || 0);
      default:
        throw new Error('未知输入操作 ' + op);
    }
  });

  // --- 电源 ---
  //
  // 熄屏走真熄屏（物理屏真的断电），不是把亮度压到 0。
  // 早先认为 power-off 会断流，真机复测推翻了：物理屏 powerMode=Off 的同时
  // 虚拟屏仍是 powerMode=On，帧数照常涨、`input -d N tap` 也照常生效。
  // 而亮度压 0 只是变暗（get-brightness 停在 0.015686275，面板没关），
  // 用户 m11251 / m11378 两度指出「这不是熄屏」。
  //
  // 2026-11-28 换主路径（用户 m25023 第 3 条「息屏几十秒后为什么会亮屏」）：
  //   ①优先走 scrcpy 控制通道的 SET_DISPLAY_POWER（`session.setDisplayPower`）
  //     —— 这是 Escrcpy 的做法（`controller.setScreenPowerMode(Ih.Off)`）。
  //     真机对照：走这条路 60 秒全程 powerMode=Off、帧数照涨（33→77）；
  //     而纯 shell `cmd display power-off 0` 在 10~40 秒内会被系统自己点亮
  //     （纯 adb、不带我们任何进程时也一样）—— 那是 Honor 的电源策略在管。
  //   ②没有会话（控制通道不存在）时才退回 shell 命令。
  handle('power:display', async (on) => {
    if (!adb || !adb.exists()) throw new Error('adb 不可用');
    if (!screenCtl) screenCtl = new Screen({ adb });
    if (on) {
      // 亮屏：控制通道和 shell 都发一遍。控制通道还的是「服务端替我们关的那块」，
      // shell 还的是「我们让物理屏断的电」，两条都发才算彻底还给用户。
      let viaControl = 0;
      for (const s of sessions.values()) {
        try { await s.setDisplayPower(true); viaControl++; } catch (_) { /* 该路没控制通道 */ }
      }
      const r = await screenCtl.screenOn();
      store.patch({ screenOff: false });
      return { ...r, viaControl };
    }
    // 熄屏：优先控制通道。**有控制通道时不再补 shell 命令** ——
    // 2026-11-28 真机实测：只走控制通道 60 秒全程 Off；
    // 控制通道 + 补一条 `cmd display power-off 0` 反而在第 50 秒被系统点亮。
    // 两套覆盖叠加会把 Honor 的电源策略唤醒回来，所以二选一。
    let viaControl = 0;
    for (const s of sessions.values()) {
      try { await s.setDisplayPower(false); viaControl++; } catch (_) { /* 略过 */ }
    }
    const r = viaControl > 0 ? await screenCtl.markOff() : await screenCtl.screenOff();
    // 只在下发成功、并且复核到物理屏真的 Off 时才记成「我们让手机黑着」。
    // 记错的后果是退出时的还屏判断（restorePhoneIfWeLeftItDark）跟着错。
    store.patch({ screenOff: r.real === true });
    return { ...r, viaControl };
  });

  // 熄屏状态一次性问全：物理屏是不是真的黑了 + 手机是不是睡着了。
  //
  // 渲染进程每 5 秒轮询一次，用来同步「熄屏」按钮的亮灭（用户 m31445 第 6 条：
  // 按下熄屏后手机其实是亮的，按钮却一直亮着）。分开问两次 dumpsys 太浪费，
  // 这里合并成一条 IPC。
  //
  // 两个判据必须分开看，它们回答的是两个不同的问题：
  //   · powerMode=Off + mWakefulness=Awake —— 用户按了我们的「熄屏」按钮，
  //     物理屏断电但手机没睡（屏幕是系统层面关的），这时按钮该亮、不该弹
  //     「手机已休眠」。
  //   · mWakefulness=Dozing —— 手机自己睡过去了（电源键/超时），这时该弹
  //     休眠遮罩提示用户唤醒。
  handle('power:status', async () => {
    if (!adb || !adb.exists()) return { available: false, reason: 'no-adb' };
    if (!screenCtl) screenCtl = new Screen({ adb });
    const out = { available: true, powerMode: '', panelOff: false, awake: true, wakefulness: 'Unknown' };
    try {
      out.powerMode = await screenCtl.powerMode();
      // Off 与 Doze 都算「屏黑着」：熄屏后手机会先进入 Doze 再落 Off
      // （2026-12-01 实测：power:display false 之后 powerMode 依次是
      //  Off → Doze(约 8 秒那一段) → Off）。只认 Off 的话，按钮会在
      //  中间那一小段忽然掉高亮，看着像「熄屏失败了」。
      out.panelOff = out.powerMode === 'Off' || out.powerMode === 'Doze';
      out.bookkeeping = { isOff: screenCtl.isOff, userOff: screenCtl.userOff };
    } catch (e) { out.powerErr = e.message; }
    try {
      const t = await adb.exec(['shell', 'dumpsys power'], { timeout: 8000 });
      const m = /mWakefulness=(\w+)/.exec(t || '');
      if (m) { out.wakefulness = m[1]; out.awake = m[1] === 'Awake'; }
      // 只有「屏 On **且** 手机 Awake」两个判据同时成立，才认定用户/系统把屏
      // 亮回来了、清掉我们的记账（按钮不再高亮）。
      //
      // 不能只判 powerMode === 'On'：熄屏过程中 SurfaceFlinger 会短暂报一次
      // On/Doze（2026-12-01 实测：熄屏后 33 秒内读到过一次 On），单次读数就清账
      // 会让 keeper 以为「用户不想要熄屏了」，下一轮就把屏幕点亮 —— 正是
      // 「按了熄屏，几十秒后手机自己亮了」这个毛病的另一半。
      if (out.powerMode === 'On' && out.awake === true && screenCtl && screenCtl.isOff) {
        screenCtl.noteScreenOn();
        out.bookkeeping = { isOff: screenCtl.isOff, userOff: screenCtl.userOff };
      }
    } catch (e) { out.wakeErr = e.message; }
    return out;
  });

  handle('power:screen-state', async () => {
    if (!adb || !adb.exists()) return { available: false, reason: 'no-adb' };
    if (!screenCtl) screenCtl = new Screen({ adb });
    try {
      const size = await screenCtl.physicalSize();
      const powerMode = await screenCtl.powerMode();
      return {
        available: true,
        off: screenCtl.isOff,
        userOff: screenCtl.userOff,
        powerMode,
        physical: size,
        // 物理屏确实断电（powerMode=Off）而虚拟屏照常出帧 —— 这才是熄屏态。
        // 旧实现判的是「powerMode=On 且亮度压 0」（darkButAlive），
        // 用户 m11251/m11378 指出那不是熄屏，已改为真熄屏。
        panelOff: screenCtl.isOff && powerMode === 'Off',
      };
    } catch (e) {
      return { available: false, reason: e.message };
    }
  });

  handle('power:wakefulness', async () => {
    if (!adb || !adb.exists()) return { awake: false, reason: 'no-adb' };    try {
      // 必须用异步 exec！这个 IPC 由渲染进程每 5 秒轮询一次，
      // 用 adb.sync（execFileSync）会把主进程整个卡住 —— adb 一次往返
      // 几十到几百毫秒，期间窗口拖动、投屏解码全都会顿。
      const out = await adb.exec(['shell', 'dumpsys power'], { timeout: 8000 });
      const m = /mWakefulness=(\w+)/.exec(out || '');
      return { awake: !!m && m[1] === 'Awake', wakefulness: m ? m[1] : 'Unknown' };
    } catch (e) {
      return { awake: false, reason: e.message };
    }
  });

  // 手势区检查与修复：虚拟屏尺寸 ≠ 物理屏时 SystemUI 会把手势区按虚拟屏
  // 尺寸重算并写死，关窗后「返回 / 上滑回桌面」永久失效。
  handle('device:gesture-check', async () => {
    if (!adb || !adb.exists()) throw new Error('adb 不可用');
    if (!screenCtl) screenCtl = new Screen({ adb });
    return screenCtl.gestureRegion();
  });

  handle('device:gesture-repair', async () => {
    if (!adb || !adb.exists()) throw new Error('adb 不可用');
    if (!screenCtl) screenCtl = new Screen({ adb });
    return screenCtl.repairGesture();
  });

  handle('device:wake', async () => {
    if (!adb || !adb.exists()) throw new Error('adb 不可用');
    await adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 });
    return { ok: true };
  });

  // 当前前台 Activity：验收「点击/按键真的生效」时的判据。
  // （用截图体积或帧数判断都不可靠 —— 静止画面本来就不出新帧。）
  handle('device:top-activity', async () => {
    if (!adb || !adb.exists()) throw new Error('adb 不可用');
    const out = await adb.exec(['shell', 'dumpsys activity activities'], { timeout: 10000 });
    const m = /topResumedActivity[^\n]*?u0\s+([^\s/]+)\/([^\s}]+)/.exec(String(out));
    return m ? { package: m[1], activity: m[2], full: m[1] + '/' + m[2] } : { package: null, activity: null, full: null };
  });

  // --- 文件桥 ---
  //
  // 一条统一的入口：先确认 forward 存在，跑一次；**失败了再重建 forward 重跑一次**。
  //
  // 这段逻辑抽在 file-bridge-retry.js 里，好写单测（index.js 里有 electron 跑不了）。
  // 事故背景见那个文件顶部的注释。「端口号非 0」不等于「转发还活着」。
  //
  // 回调收一个 `attempt`（0 = 第一次，1 = 重建转发后的重试），
  // 让调用方对第一次用更短的超时 —— 手机不在线时界面不该干等 30 秒。
  function bridgeCall(fn) {
    if (!files) files = makeFiles();
    // 记一笔「有人在用文件桥」，keeper 靠它判断要不要提前拉界面解冻。
    // 只有这条路径（用户真的在等文件）才允许把手机上 App 的界面拉到前台，
    // 否则保活自己拉界面会让手机屏幕一直跳回工作台（用户 m35338）。
    lastFileUse = Date.now();
    if (bridgeKeeper) bridgeKeeper.requestForegroundWake();
    return withFileBridge(
      { refreshForward: () => refreshFileForward(), log: logLine, currentPort: () => fileForwardPort },
      fn,
    );
  }

  // 第一次试探 8 秒（等于手机侧 health 的超时），重建转发后给满 30 秒。
  handle('files:list', (sub) => bridgeCall((a) => files.list(sub, a === 0 ? 8000 : undefined)));

  // 手机侧工作目录：读一次给界面显示，改一次记到手机那边。
  //
  // 值以手机为准 —— 手机端把它存在 SharedPreferences 里（进程重启也还在），
  // 而且用户可能直接在手机上改过。PC 侧 store 里的 phoneDir 只是上次的缓存，
  // 只用来给输入框做个默认值，不能拿来当真相。
  handle('files:root', async () => {
    const r = await bridgeCall(() => files.getRoot());
    store.patch({ phoneDir: r.root });
    return { root: r.root, legacy: r.legacy };
  });

  handle('files:set-root', async (p) => {
    const r = await bridgeCall(() => files.setRoot(String(p || '')));
    store.patch({ phoneDir: r.root });
    pushState({ phoneDir: r.root });
    logLine('info', '手机工作目录：' + r.root);
    return { root: r.root };
  });

  handle('files:download', async (args) => {
    const r = await bridgeCall(() => files.download(args.path));
    return { name: r.name, size: r.size, contentType: r.contentType, data: r.buf.toString('base64') };
  });

  // 文件桥当前状态（给设置页显示「已连接 / 被冻过 / 连不上」）
  handle('bridge:status', async () => {
    if (!bridgeKeeper) return { state: 'idle', lastOk: 0, failStreak: 0, health: null };
    return bridgeKeeper.snapshot();
  });

  // 立刻探一次（用户点了「重试」）
  handle('bridge:probe', async () => {
    if (!bridgeKeeper) return { state: 'idle' };
    return bridgeKeeper.probe();
  });

  // 手机端 App 的安装状态 / 手动重装（用户点了「重新安装手机端」）
  handle('app:install-state', async () => {
    if (!installer) return { state: 'idle', hasApk: false };
    return installer.snapshot();
  });

  handle('app:install-phone', async (arg) => {
    if (!installer) return { state: 'idle' };
    // 用户点的按钮：force 重装。走 installApp 统一收尾（补权限、重拉服务、
    // 放开 keeper 的重试闸），避免和探活那条路各写一份。
    return await installApp(arg && arg.force ? 'user-force' : 'user', arg && arg.force);
  });

  // 渲染进程把文件读成 base64 传过来（沙箱里不让它直接写盘）
  handle('files:upload', async (args) => {
    const buf = Buffer.from(args.data, 'base64');
    return bridgeCall(() => files.upload(args.path || '.', args.name, buf));
  });

  // 拖文件进来时走这条：渲染进程只给本地绝对路径，主进程自己读盘上传。
  // 不把文件内容经 IPC 传一遍（几百 MB 的 base64 会把渲染进程和主进程都拖死）。
  handle('files:uploadLocal', async (args) => {
    const localPath = String(args.localPath || '');
    let st;
    try {
      st = fs.statSync(localPath);
    } catch (_) {
      throw new Error('文件不见了：' + localPath);
    }
    if (!st.isFile()) throw new Error('只能拖文件，不能拖文件夹：' + path.basename(localPath));
    if (st.size > 512 * 1024 * 1024) throw new Error('单个文件超过 512MB，改用「上传文件」按钮分次传');
    const r = await bridgeCall(() => files.uploadFile(args.path || '.', localPath));
    return { ...r, name: path.basename(localPath), size: st.size };
  });

  handle('files:zip', async (args) => {
    const r = await bridgeCall(() => files.zip(args.paths));
    return { name: r.name, size: r.size, data: r.buf.toString('base64') };
  });

  // 打包后直接落盘（走系统保存框），不把 zip 的 base64 传到渲染进程
  handle('files:zipSave', async (args) => {
    const r = await bridgeCall(() => files.zip(args.paths));
    const out = await dialog.showSaveDialog(win, { defaultPath: r.name });
    if (out.canceled || !out.filePath) return { saved: false };
    fs.writeFileSync(out.filePath, r.buf);
    return { saved: true, path: out.filePath, size: r.size };
  });

  handle('files:mkdir', (args) => bridgeCall(() => files.mkdir(args.path)));

  handle('files:remove', (args) => bridgeCall(() => files.remove(args.path)));

  handle('files:saveAs', async (args) => {
    // 把手机侧文件直接落到电脑（走系统保存框）
    const r = await bridgeCall(() => files.download(args.path));
    const out = await dialog.showSaveDialog(win, { defaultPath: r.name });
    if (out.canceled || !out.filePath) return { saved: false };
    fs.writeFileSync(out.filePath, r.buf);
    return { saved: true, path: out.filePath, size: r.size };
  });

  // --- 本地工作目录（文件抽屉下半栏）---

  // 选一个电脑上的文件夹当本地工作目录。选完记住，之后下载直接落进去。
  handle('local:pick-dir', async () => {
    const cur = store.get('localDir');
    const out = await dialog.showOpenDialog(win, {
      title: '选一个本地文件夹当工作目录',
      defaultPath: cur && fs.existsSync(cur) ? cur : app.getPath('documents'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (out.canceled || !out.filePaths || !out.filePaths.length) return { ok: false, canceled: true };
    const dir = out.filePaths[0];
    if (!localFiles.status(dir).exists) throw new Error('这个路径用不了：' + dir);
    store.patch({ localDir: dir });
    pushState({ localDir: dir });
    logLine('info', '本地工作目录：' + dir);
    return { ok: true, dir };
  });

  // 本地目录当前状态 + 磁盘剩余空间（空间不够时界面上要能提前喊一声）
  handle('local:status', async () => localFiles.status(store.get('localDir')));

  // 列本地目录。sub 是相对 localDir 的子路径，越界由 local-files 统一挡。
  handle('local:list', async (sub) => {
    const base = requireLocalDir();
    return localFiles.list(base, sub);
  });

  // 手机 → 本地工作目录。跟 files:saveAs 的区别：不弹框，直接落进 localDir。
  // 重名自动加 (1)(2)，不覆盖用户已有文件（见 local-files.freeName）。
  handle('local:download', async (args) => {
    const base = requireLocalDir();
    if (!files) files = makeFiles();
    const r = await files.download(args.path);
    const saved = localFiles.writeDownload(base, args.sub || '.', r.name, r.buf);
    pushState({ localDirty: Date.now() });
    logLine('info', '下载到本地：' + saved.path + ' (' + saved.size + 'B)');
    return { ok: true, ...saved };
  });

  // 本地 → 手机。渲染进程只给相对路径，主进程自己读盘（不走 base64）。
  handle('local:upload', async (args) => {
    const base = requireLocalDir();
    if (!files) files = makeFiles();
    const src = localFiles.readForUpload(base, args.localSub || '.', 512 * 1024 * 1024);
    const r = await files.uploadFile(args.phonePath || '.', src.path);
    logLine('info', '上传到手机：' + src.path + ' -> ' + (args.phonePath || '.'));
    return { ...r, name: src.name, size: src.size };
  });

  // 删本地文件（只删电脑上的那份）。走 recycle 而不是直接 unlink：
  // 误删一个从手机拉下来的文件，用户还能从回收站捞回来。
  handle('local:remove', async (args) => {
    const base = requireLocalDir();
    const full = localFiles.resolveInside(base, args.sub);
    const st = fs.statSync(full);
    if (st.isDirectory()) throw new Error('这里只删文件；删文件夹请到资源管理器');
    await shell.trashItem(full);
    pushState({ localDirty: Date.now() });
    logLine('info', '删除本地文件：' + full);
    return { ok: true };
  });

  // 在资源管理器里定位到这一项（用户点了「在资源管理器中显示」）
  handle('local:reveal', async (args) => {
    const base = requireLocalDir();
    const full = localFiles.resolveInside(base, args.sub || '.');
    if (!fs.existsSync(full)) return { ok: false, reason: '这个文件已经不在那个位置了' };
    shell.showItemInFolder(full);
    return { ok: true };
  });

  // --- 设置 ---
  handle('store:get', () => store.all());
  handle('store:patch', (patch) => {
    // 注意：store.patch() 返回的是「有没有改动」（boolean），不是新配置。
    // 渲染进程的 patchConfig 会把返回值直接赋给 state.config，所以这里必须
    // 明明白白回整份配置 —— 否则 state.config 会变成 true/false，
    // 之后所有读设置的地方（画质、窗口上限、熄屏开关…）全部读到 undefined。
    store.patch(patch || {});
    // 改 adb 服务端口时重建 adb（避免与用户自己的 adb 互踢）
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'adbServerPort')) {
      adb = makeAdb();
    }
    // 开机自启 / 壁纸这类要落到系统或主进程的项，改完立刻同步
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'launchAtLogin')) {
      applyAutoLaunch(!!patch.launchAtLogin, true);
    }
    // 记住的手机 IP 变了就通知界面：引导页「配对码」那块拿它预填 IP。
    // 自动纠正（refreshRememberedIp / mdnsReconnect / adb:pair / usb-to-wifi）
    // 各自也推一次，但设置页手动改、以及以后新加的写入路径走这里就够。
    if (patch && Object.prototype.hasOwnProperty.call(patch, 'lastPhoneIp')) {
      pushState({ lastPhoneIp: patch.lastPhoneIp });
    }
    return store.all();
  });
  handle('store:reset', () => {
    store.reset();
    applyAutoLaunch(false, true);
    return store.all();
  });

  // --- 待办（用户 m29668 / m29713 / m29738）---
  //
  // 一次回齐：全部条目 + 按时间桶分好的组 + 今天的摘要。
  // 界面每次改动后重新拉一遍就行，不必自己维护增量状态。
  handle('tasks:list', () => {
    if (!tasks) tasks = makeTasks();
    return {
      items: tasks.alive(),
      grouped: tasks.grouped(),
      summary: tasks.summary(),
      remind: {
        enabled: store.get('taskRemind') !== false,
        time: store.get('taskRemindTime') || '09:00',
      },
      pushedAt: store.get('tasksPushedAt') || 0,
    };
  });

  handle('tasks:add', async (input) => {
    if (!tasks) tasks = makeTasks();
    const it = tasks.add(input);
    schedulePushTasks();
    return { item: it };
  });

  handle('tasks:update', async (args) => {
    if (!tasks) tasks = makeTasks();
    const it = tasks.update(args && args.id, args && args.patch);
    schedulePushTasks();
    return { item: it };
  });

  handle('tasks:remove', async (id) => {
    if (!tasks) tasks = makeTasks();
    const r = tasks.remove(id);
    schedulePushTasks();
    return r;
  });

  handle('tasks:toggle', async (id) => {
    if (!tasks) tasks = makeTasks();
    const it = tasks.toggle(id);
    schedulePushTasks();
    return { item: it };
  });

  // 手动推一次到手机（界面上的「发到手机」按钮）
  handle('tasks:push', () => pushTasksToPhone());

  // 导出成 Markdown 文本，界面可以「复制」或「另存」
  handle('tasks:markdown', () => {
    if (!tasks) tasks = makeTasks();
    return { text: tasks.toMarkdown() };
  });

  // 剪贴板（电脑 → 手机）。手机 → 电脑是自动的：服务端默认开着 clipboard_autosync，
  // 手机剪贴板一变就沿控制通道推过来，主进程直接写进电脑剪贴板（见 sess.on('clipboard')）。
  //
  // 这里只处理反向：用户点了「同步到手机」，把电脑当前剪贴板内容推过去。
  handle('clipboard:push-to-phone', (id) => {
    const s = sessions.get(id);
    if (!s) throw new Error('会话不存在');
    const text = electronClipboard.readText() || '';
    if (!text) throw new Error('电脑剪贴板里没有文字');
    return { ok: s.setClipboard(text), length: text.length };
  });
  handle('clipboard:read-local', () => electronClipboard.readText() || '');

  // 界面密度提示用：拿手机真实像素，算「平板布局」会自动用多少 dpi。
  // 不能拿窗口舞台尺寸反推 —— 那和手机屏幕两回事，提示会说谎（实测差 10 dpi）。
  handle('layout:density-preview', async () => {
    if (!screenCtl) {
      const adb0 = makeAdb();
      const dev = adb0.devices().find((d) => d.state === 'device') || null;
      if (!dev) return { ok: false, reason: 'no-phone' };
      adb0.serial = dev.serial;
      screenCtl = new Screen({ adb: adb0 });
    }
    const phys = await screenCtl.physicalSize();
    if (!phys || !phys.width || !phys.height) return { ok: false, reason: 'no-size' };
    const vdMode = store.get('vdSizeMode') || 'follow';
    let w = phys.width;
    let h = phys.height;
    if (vdMode === 'custom') {
      w = Number(store.get('vdWidth')) || w;
      h = Number(store.get('vdHeight')) || h;
    }
    if ((store.get('orientation') || 'portrait') === 'landscape' && w < h) {
      const t = w; w = h; h = t;
    }
    const dpi = layoutDensity.dpiForTablet(w, h);
    return { ok: true, width: w, height: h, dpi, sw: layoutDensity.swDpFor(w, h, dpi) };
  });

  // 打开日志 / 数据目录（设置页左栏两个按钮）
  handle('app:open-logs', () => {
    shell.openPath(paths.logs);
    return { ok: true, path: paths.logs };
  });
  handle('app:open-data', () => {
    shell.openPath(paths.data);
    return { ok: true, path: paths.data };
  });

  // 开机自启：状态查询 + 切换（规格 §6.7）
  handle('app:autolaunch', (on) => {
    if (on === undefined || on === null) return autoLaunchStatus();
    const r = applyAutoLaunch(!!on, true);
    return { ...autoLaunchStatus(), ...r };
  });

  // 桌面快捷方式（用户 m25023 第 4 条：「我在电脑桌面上没有看见启动快捷键啊」）
  handle('app:shortcut', (op) => {
    if (op === 'status') return shortcutExists();
    return makeShortcut();
  });

  // 壁纸（规格 §6.2「默认壁纸自带一张简单的渐变图，用户可换」）
  //
  // 选中的图片复制进 userData/state/wallpapers，配置里只存「用自定义」这个
  // 标记 —— 用户之后挪走或删掉源文件，壁纸不会跟着失效。
  handle('app:pick-wallpaper', async () => {
    const r = await dialog.showOpenDialog(win, {
      title: '选一张壁纸',
      properties: ['openFile'],
      filters: [{ name: '图片', extensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'] }],
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
    const src = r.filePaths[0];
    const ext = (path.extname(src) || '.png').toLowerCase();
    const dir = path.join(paths.state, 'wallpapers');
    try { fs.mkdirSync(dir, { recursive: true }); } catch (_) { /* ignore */ }
    // 只保留一张自定义壁纸，配置文件与目录都不膨胀
    try {
      for (const f of fs.readdirSync(dir)) {
        if (f.startsWith('wall')) { try { fs.unlinkSync(path.join(dir, f)); } catch (_) { /* ignore */ } }
      }
    } catch (_) { /* ignore */ }
    const name = 'wall' + ext;
    fs.copyFileSync(src, path.join(dir, name));
    store.patch({ wallpaper: 'custom' });
    logLine('info', 'wallpaper set ' + src);
    return { ok: true, name, url: 'wbwall://wall/' + encodeURIComponent(name) };
  });

  // 当前壁纸的可用地址（渲染进程启动与切换时问一次，避免自己拼路径）
  handle('app:wallpaper-url', () => {
    const w = store.get('wallpaper') || 'gradient';
    if (w === 'custom') {
      const dir = path.join(paths.state, 'wallpapers');
      let file = null;
      try {
        file = fs.readdirSync(dir).find((f) => f.startsWith('wall')) || null;
      } catch (_) { file = null; }
      if (file) return { kind: 'custom', url: 'wbwall://wall/' + encodeURIComponent(file) };
      return { kind: 'gradient', url: null };
    }
    return { kind: w, url: null };
  });

  // 设置页的「退出程序」。
  //
  // 之前退出的入口只有托盘右键菜单和 Alt 菜单栏，托盘图标一旦不显示就彻底
  // 没法退出（验收清单 A2）。界面上必须有看得见的出口。
  handle('app:quit', () => {
    quitting = true;
    logLine('info', 'quit from settings');
    setImmediate(() => app.quit());
    return { ok: true };
  });

  // 按 App 记住窗口几何（规格 §6.2 保持窗口位置）
  handle('store:window-get', (pkg) => store.windowState(pkg));
  handle('store:window-set', ({ pkg, state }) => {
    store.setWindowState(pkg, state || {});
    return { ok: true };
  });
}

// ---------------- 生命周期 ----------------

app.whenReady().then(() => {
  ensureDirs();
  store = new Store();
  adb = makeAdb();
  apps = makeApps();
  files = makeFiles();
  bridgeKeeper = makeBridgeKeeper();
  installer = makeInstaller();
  tasks = makeTasks();
  // 每天一次的待办提醒：与手机在不在线无关（数据在电脑上）
  startRemindLoop();
  // 来电监听：连上手机才有效，没连时 tick 自己返回，不会刷日志。
  // 放在这里而不是只挂在建窗口上 —— 没有投屏窗口时电话进来也要提醒
  // （用户 m34833：电话进来手机屏是黑的，工作台也没有任何反应）。
  startCallWatch();
  // 「App 被手机抢走」检测：没窗口时不查，锁屏时也不查（这台 Honor 锁屏后
  // dumpsys activity 会挂住不返回）
  startAppWatch();

  // 图标：wbicon://app/<pkg>.<ext> → userData/state/icons/<file>
  // 只按文件名取，不做任何路径拼接，避免目录穿越。
  protocol.handle('wbicon', (req) => {
    try {
      const u = new URL(req.url);
      const name = decodeURIComponent((u.pathname || '').replace(/^\/+/, ''));
      const base = path.basename(name);
      if (!base || base.includes('..') || base.includes('/') || base.includes('\\')) {
        return new Response('bad icon path', { status: 400 });
      }
      const full = path.join(paths.state, 'icons', base);
      if (!fs.existsSync(full)) return new Response('not found', { status: 404 });

      // 这里曾经有一段「是 .svg 就把里面第一张内嵌位图解出来返回」的临时补丁
      // （当初以为 Chromium 不渲染 <svg><image href=data:…></svg>）。实测是错的：
      // 整张合成 SVG 当 <img> 加载，Chromium 画得完全正确（淘宝/微信/WPS/知乎都验过）。
      // 而那个补丁是有害的 —— adaptive 图标的第一层常常只是一张几十字节的空白底图
      // （淘宝就是 48 字节的空 webp），抽出来等于让图标变成一片空白。
      // 所以直接交给 Chromium 渲染整张 SVG。
      return net.fetch('file:///' + full.replace(/\\/g, '/'));
    } catch (e) {
      return new Response('icon error: ' + e.message, { status: 500 });
    }
  });

  // 自定义壁纸：用户选的图片存在 userData/state 下，渲染进程只能拿 wbicon 那样的
  // 受限地址。这里单独开一个 wbwall 协议，避免把 file:// 直接暴露给页面。
  protocol.handle('wbwall', (req) => {
    try {
      const u = new URL(req.url);
      const name = decodeURIComponent((u.pathname || '').replace(/^\/+/, ''));
      const base = path.basename(name);
      if (!base || base.includes('..') || base.includes('/') || base.includes('\\')) {
        return new Response('bad wallpaper path', { status: 400 });
      }
      const full = path.join(paths.state, 'wallpapers', base);
      if (!fs.existsSync(full)) return new Response('not found', { status: 404 });
      return net.fetch('file:///' + full.replace(/\\/g, '/'));
    } catch (e) {
      return new Response('wallpaper error: ' + e.message, { status: 500 });
    }
  });

  wireIpc();
  createWindow();
  createTray();
  // 便携版第一次启动：在桌面放一个指向原始 exe 的图标。
  // 放在 createWindow 之后 —— 界面先出来，图标晚一两秒不影响使用。
  ensureDesktopShortcut();

  // 启动即尝试连一次（有线/无线同一套：只认 adb 通道能不能用）
  (async () => {
    try {
      if (!adb.exists()) return;
      // 上次异常退出（断电、任务管理器强杀）会在设备侧留下服务端进程，
      // 也会在本机留下 localabstract:scrcpy_* 的转发。残留的转发会让下次
      // 连接串到旧 socket 上（画面全黑 / 尺寸错乱），所以启动时清一次。
      await cleanupStale();
      const devices = adb.devices();
      const phone = pickBest(devices);
      if (phone) {
        connectedSerial = phone.serial;
        adb.serial = phone.serial;
        // 上一次可能是被强杀的，屏幕还黑着 —— 先还给用户（见函数注释）。
        await restorePhoneIfWeLeftItDark().catch(() => {});
        await refreshFileForward();
        // 首次连上：确认手机端 App 装好了（没装/旧了就自动装），再补
        // 所有文件访问权限、拉起前台服务，然后开始每 5 秒探活。
        // 手机被冻就点醒 —— 与有没有投屏窗口无关。
        await ensurePhoneApp();
        // 启动时就连上了也要对齐记住的 IP：手机换网后这里还留着旧地址，
        // 下次冷启动第一轮会拿旧地址白等一次超时。
        refreshRememberedIp(phone).catch(() => {});
      }
    } catch (_) { /* 连不上就等用户点连接 */ }
    // 之后每 3 秒检查一次（规格 §6.1）：掉线自动拉回，重新插上自动接上
    startReconnectLoop();
  })();
});

/**
 * 清启动前的残留：
 *   - 本机：localabstract:scrcpy_* 的 forward、localabstract:scrcpy 转发
 *   - 设备侧：上次没收掉的 scrcpy 服务端进程
 * 只动 scrcpy 相关的，不碰用户自己建的其他转发。
 */
async function cleanupStale() {
  if (!adb || !adb.exists()) return { forwards: 0, procs: 0 };
  let forwards = 0;
  try {
    const list = await adb.forwardList();
    for (const f of list || []) {
      const remote = String(f.remote || '');
      if (remote.startsWith('localabstract:scrcpy')) {
        try {
          await adb.exec(['forward', '--remove', 'tcp:' + f.local.replace(/^tcp:/, '')]);
          forwards++;
        } catch (_) { /* ignore */ }
      }
    }
  } catch (_) { /* ignore */ }
  let procs = 0;
  try {
    // 跟随系统端口（5037）时，设备上可能还有别的工具（scrcpy.exe、Android
    // Studio）正在跑的 scrcpy-server，按名字全杀会把它们一起干掉。只在我们
    // 独占自己的 adb server（5038）时才清。
    const port = (adb && adb.serverPort) || store.get('adbServerPort') || 5038;
    if (port !== 5037) {
      const out = await adb.exec(['shell', 'pkill -f com.genymobile.scrcpy.Server >/dev/null 2>&1; echo done'], { timeout: 8000 });
      procs = /done/.test(String(out)) ? 1 : 0;
    }
  } catch (_) { /* ignore */ }
  // 先把残留的服务端杀掉（上面那步），再收拾它们留下的虚拟屏。
  // 强杀 app_process 时 DisplayManager 收不到正常销毁通知，虚拟屏会留在
  // `cmd display get-displays` 里（type=VIRTUAL、owner=com.android.shell），
  // 越积越多，还会让「读第一个非 0 的 Display #N」取错 id。
  let displays = 0;
  try {
    const port = (adb && adb.serverPort) || store.get('adbServerPort') || 5038;
    if (port !== 5037) {
      const out = await adb.exec(['shell', 'cmd display get-displays'], { timeout: 8000 });
      // 只认 scrcpy 创建的：DisplayInfo 里有 displayId N 且这一段提到 scrcpy
      // （uniqueId 形如 virtual:com.android.shell,2000,scrcpy,48）且不是 0。
      const text = String(out || '');
      const blocks = text.split(/Display id /).slice(1);
      for (const b of blocks) {
        const mId = /^(\d+)/.exec(b);
        if (!mId) continue;
        const id = parseInt(mId[1], 10);
        if (id === 0) continue;
        if (!/scrcpy/.test(b)) continue;
        try {
          await adb.exec(['shell', 'cmd display disable-display ' + id], { timeout: 8000 });
          displays++;
        } catch (_) { /* ignore */ }
      }
    }
  } catch (_) { /* ignore */ }
  if (forwards || procs || displays) {
    logLine('info', `cleanup stale: forwards=${forwards} server=${procs} displays=${displays}`);
  }
  return { forwards, procs, displays };
}

app.on('second-instance', () => {
  if (win) {
    if (win.isMinimized()) win.restore();
    win.show();
    win.focus();
  }
});

app.on('window-all-closed', () => {
  // Windows 上关窗即退到托盘，不退出（规格 §6.8）
  if (process.platform !== 'darwin' && quitting) app.quit();
});

app.on('before-quit', async (e) => {
  if (quitting) return;
  quitting = true;
  e.preventDefault();
  stopReconnectLoop();
  stopKeepAlive();
  stopLockWatch();
  stopCallWatch();
  stopAppWatch();
  stopRemindLoop();
  if (pushTasksTimer) { clearTimeout(pushTasksTimer); pushTasksTimer = null; }
  if (bridgeKeeper) bridgeKeeper.stop();
  // 退出时关所有会话并移除 forward（规格 §6.8 / §12 不留手机侧残留）。
  //
  // 只移除**自己建的那几条** forward，不要 forward --remove-all：系统端口
  // 5037 下那会把 Android Studio / scrcpy 等其它工具的转发一起清掉。
  try { await stopAllSessions(); } catch (_) { /* ignore */ }
  // 无论走哪条退出路径，都必须把屏幕还给用户：熄屏是真断电，漏掉这一步
  // 手机就会一直黑着（用户表现为「拿走手机发现屏幕是黑的 / 别的投屏软件全黑」）。
  try {
    if (adb && adb.exists() && adb.serial && screenCtl && (screenCtl.isOff || screenCtl.userOff)) {
      await screenCtl.screenOn();
      store.patch({ screenOff: false });
      logLine('info', '退出：已把手机屏幕点亮');
    }
  } catch (_) { /* ignore */ }
  try {
    if (adb) {
      if (fileForwardPort) await adb.forwardRemoveLocal(fileForwardPort);
      // 同理：5037 是系统端口，那个 server 是别人（Android Studio / scrcpy）
      // 的进程，退出时杀它会连带把他们的连接全断掉。
      const port = (adb && adb.serverPort) || store.get('adbServerPort') || 5038;
      if (port !== 5037) {
        await adb.killServer();   // 只杀我们自己的 server（5038）
      } else {
        logLine('info', '退出：使用系统端口 5037，不 kill-server');
      }
    }
  } catch (_) { /* ignore */ }
  app.quit();
});

process.on('uncaughtException', (err) => {
  try {
    if (win && !win.isDestroyed()) {
      win.webContents.send('wb:state', { id: null, state: 'error', error: '主进程异常：' + err.message });
    }
  } catch (_) { /* ignore */ }
  console.error('[main] uncaught', err);
});
