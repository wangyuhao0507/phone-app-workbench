// 文件桥保活：让电脑端能一直连得上手机的 7788。
//
// 背景（全部真机实测，2026-11-25）：
//   1. 手机侧 BridgeService 是前台服务（foregroundServiceType=dataSync），
//      但它仍然会被 MagicOS 冻结 —— 打开过界面再按 HOME 约 20 秒冻，
//      完全不打开界面、只用 `am start-foreground-service` 拉起约 45 秒冻。
//      冻结时 cgroup.freeze=1：端口还在 LISTEN、TCP 能建连，但服务端线程
//      不调度，电脑端表现为「连得上、永远收不到响应」，curl 会挂到超时。
//   2. 解冻只要再发一次 `am start-foreground-service -n
//      com.workbench.app/.BridgeService` —— 实测 195ms 就恢复 200 OK。
//      所以不要试图用白名单/豁免去「防冻」（实测 deviceidle whitelist、
//      RUN_IN_BACKGROUND appops 全部无效），冻了就点醒它，代价低得多。
//   3. MANAGE_EXTERNAL_STORAGE 只能用 appops 授，`pm grant` 会报
//      「Permission ... is not a changeable permission type」。重装 App 会掉，
//      所以每次连上都要补一次（幂等，重复下发无副作用）。
//
// 这个模块只做两件事：定时探活、探不通就点醒手机。它不关心有没有投屏窗口
// —— 用户只传文件、一个窗口都不开的时候，也照样要能连上。

const SERVICE = 'com.workbench.app/.BridgeService';
const PKG = 'com.workbench.app';
// 解冻用的界面组件。冻结态下 `am start-foreground-service` 无效，
// 只有把 App 拉到前台能真正解冻（真机实测，见 wakeService 注释）。
const APP_ACTIVITY = 'com.workbench.app/.MainActivity';
// 拉界面会抢用户手机的当前界面，所以单独节流：3 分钟最多一次。
const UI_WAKE_MIN_MS = 180_000;
// 但用户正在用（文件抽屉开着 / 有投屏窗口）时不能干等 3 分钟 —— 那时他马上就要
// 列目录，等到超时就是一次「转圈」。这种「有活跃需求」的状态下把节流压到 20 秒。
const UI_WAKE_DEMAND_MS = 20_000;
// 保活轮询用的探活超时。`files.health()` 默认 8 秒是给「用户手动点」的场景；
// 轮询等 8 秒会把一次两三秒的冻结拖成很长一段，后面还要接「等一拍 + 重做
// forward + 发服务命令」，一轮下来 25 秒、刷三条日志。2.5 秒够用：
// 正常的 /api/health 在这台机器上 14~20ms 返回。
const PROBE_TIMEOUT_MS = 2500;

// 手机刚开机时，adbd 比 PackageManager 先就绪：adb 已经能连上手机了，但
// `am start-foreground-service` 会短暂返回
//   Error: Not found; no service started.
// 实测开机后约 15～20 秒才消失，之后同一条命令就能正常拉起服务。
// 这是时序，不是故障 —— 所以只记一次 info，不当成警告刷日志。
//
// ⚠️ 但同一句话在「手机上压根没装 App」时也会出现。所以进 NOT_READY 分支前
// 必须先确认包在不在（PKG_INSTALLED_RE 查 `pm list packages`），否则新用户
// 第一次用会永远卡在「刚开机，正在等它」，还被明确告知「不用管」。
const NOT_READY_RE = /Not found; no service started|does not exist|Unable to start service/i;
const NOT_INSTALLED_RE = /Unable to find package|Unknown package/i;

// 状态码：
//   ok       正常
//   no-device 没有手机
//   starting 手机刚开机/刚装完，服务还拉不起来，正在等它就绪
//   not-installed 手机上没装「手机工作台」，文件桥不可能起来
//   frozen   手机被冻了，已经点醒，正在等它恢复
//   unreachable 点醒了也连不上（App 崩了 / forward 掉了）
class BridgeKeeper {
  /**
   * @param {object} opts
   * @param {() => object|null} opts.adbProvider 返回 adb 实例
   * @param {() => object|null} opts.filesProvider 返回 Files 实例
   * @param {() => Promise<object>} opts.refreshForward 重做 adb forward
   * @param {(level: string, msg: string) => void} [opts.log]
   * @param {() => void} [opts.onState] 状态变化回调（推给界面）
   */
  constructor(opts) {
    this.adbProvider = opts.adbProvider;
    this.filesProvider = opts.filesProvider;
    this.refreshForward = opts.refreshForward;
    this.log = opts.log || (() => {});
    this.onState = opts.onState || (() => {});
    // 发现「手机上没装 App」时回调，由主进程去装（本模块不管安装）。
    // 之所以要这条路：启动瞬间 adb 可能刚重启，installer 查不出安装状态
    // （unknown 不盲装），之后才查出来没装 —— 那时只剩这里能发现。
    this.onNeedInstall = opts.onNeedInstall || (() => {});
    // 心跳里带上的电脑名（手机设置向导上显示「电脑已连上 DESKTOP-XXX」）
    this.pcName = opts.pcName || '';
    // 「现在有人在等文件桥」的判据，由主进程给（文件抽屉开着 / 有投屏窗口）。
    // 有需求时把拉界面的节流从 3 分钟压到 20 秒，别让用户干等一次超时。
    //
    // 默认 `true`：拿不到这个信号时按「有需求」处理 —— 宁可多试一次，也别让
    // 文件桥一直死着。只有主进程明确说「没人用」时才收敛（不点亮屏）。
    this.demand = opts.demand || (() => true);

    // 「手机是不是被用户自己熄的屏」。这个判断要由主进程给（它持有 Screen
    // 的记账），keeper 自己去读 powerMode 分不清「系统睡着」和「用户按了熄屏」。
    // 熄屏期间文件桥天然不通，keeper 不能把它当故障去点亮屏幕（用户 m31445 第 6 条）。
    this.isUserOff = opts.isUserOff || (() => false);

    // 「手机现在锁着屏」。锁屏时文件桥不通是正常的 —— 用户把手机放下了，
    // 这时候还去 `input keyevent 224` 点亮屏幕就是「他自己没在用，屏却时不时
    // 亮一下」（用户 m34426 报的现象）。所以锁屏时一律不点亮屏。
    this.isLocked = opts.isLocked || (() => false);

    // 等待的出口，单测里会被替换成「不等」—— 一次失败探活要真等 1.2+2+1.5 秒，
    // 二十多条用例叠起来就是一两分钟的测试时长。
    this._sleep = (ms) => new Promise((r) => setTimeout(r, ms));

    this.timer = null;
    this.busy = false;
    this.granted = false;        // appops 是否已经下发过（每个进程生命周期只需成功一次）
    this.lastOk = 0;             // 上次健康检查成功时刻
    this.lastWake = 0;           // 上次点醒手机的时刻（防止太频繁）
    this.lastUiWake = 0;         // 上次「拉界面解冻」的时刻（会抢前台，单独节流）
    // 上次「点亮屏幕」的时刻。和拉界面分开计：点亮屏不抢前台、代价小，
    // 但它确实是让用户手机亮一下，所以仍然要节流，只是不必跟拉界面共用。
    this.lastScreenWake = 0;
    // 「刚有人真的在等文件桥」的时刻。只有在这种时刻才允许把手机上的 App 界面
    // 拉到前台 —— 用户 m35338 报「手机页面一直在跳转到工作台 App」，根因就是
    // 保活每 45 秒自己拉一次界面解冻。
    this._userAsk = 0;
    this.failStreak = 0;
      // 连续失败次数
    // 「没人在等」时，连续两轮探不通先不动手机，攒够 2 次才真的去点醒。
    // 见 probe() 里那段的实测依据（健康状态下约 11% 的轮次会撞进短时冻结）。
    this.state = 'idle';         // idle | ok | frozen | starting | not-installed | unreachable
    this.lastHealth = null;      // 最近一次 health 返回体
    this._notReadyLogged = false;     // 「刚开机还没就绪」是否已提示过
    this._notInstalledLogged = false; // 「手机上没装 App」是否已提示过
    this._installAskedAt = 0;         // 上次请主进程去装的时刻（防止每 5 秒请一次）
    this._installBusy = false;        // 主进程正在装，装完前不要重复请
  }

  /**
   * 请主进程去装手机端 App。30 秒内最多请一次，且不并发。
   * 装完（不论成败）主进程会调 clearInstallPending 放开。
   */
  async _askInstall() {
    if (this._installBusy) return;
    if (Date.now() - this._installAskedAt < 30_000) return;
    this._installAskedAt = Date.now();
    this._installBusy = true;
    try {
      await this.onNeedInstall();
    } catch (_) {
      /* 装失败下一轮还会再试 */
    } finally {
      this._installBusy = false;
    }
  }

  /** 装好了：清掉「没装」的提示记录，下一轮探活会重新判断。 */
  clearInstallPending() {
    this._notInstalledLogged = false;
    this._installAskedAt = 0;
    this.granted = false; // 重装后 appops 掉了，要重新授
  }

  get adb() {
    const a = this.adbProvider();
    return a && a.exists() && a.serial ? a : null;
  }

  get filesClient() {
    return this.filesProvider();
  }

  /**
   * 探活用的文件桥端口（只给日志用，拿不到就返回 `?`）。
   * 端口号是排查这类问题最要紧的一条线索：它变一次，就说明有人重建过转发。
   */
  _portHint() {
    try {
      const f = this.filesClient;
      const p = f && (f.port || f._port);
      return p ? String(p) : '?';
    } catch (_) {
      return '?';
    }
  }

  /**
   * 手机现在还在不在 adb 设备表里（`device` 态）。
   * @returns {Promise<boolean|null>} true 在线 / false 不在线 / null 查不出来
   *
   * 为什么探活前要先问这一句：手机 WiFi 一断，adb 会把这个 transport 名下的
   * 所有 forward 一并删掉，`fileForwardPort` 直接变成黑洞。这时探活必然失败，
   * 而失败信号会被当成「App 被冻」→ 每 50 秒点醒一次、刷一条误导性日志。
   * 掉线该走重连循环，不该在这里折腾 App。
   */
  async _onlinePhone() {
    const adb = this.adb;
    if (!adb) return false;
    try {
      const list = typeof adb.devicesAsync === 'function' ? await adb.devicesAsync() : adb.devices();
      if (!Array.isArray(list) || !list.length) return false;
      return list.some((d) => d && d.state === 'device' && !d.isEmulator);
    } catch (_) {
      return null; // 查不到就当在线，别因为一次 adb 抖动就停掉保活
    }
  }

  /**
   * 首次连上时为 App 补两样东西（都是幂等的，失败不影响后续）：
   *   - MANAGE_EXTERNAL_STORAGE：重装 App 就掉，只能用 appops 授
   *   - 拉起 BridgeService：保证前台服务在跑
   */
  async ensureApp() {
    const adb = this.adb;
    if (!adb) return { ok: false, reason: 'no-device' };
    const out = { appops: null, service: null };

    if (!this.granted) {
      try {
        // 同样要带 --user 0：这台手机开着隐私空间（User 10）和分身应用（User 128），
        // 不带 --user 的 cmd appops 有时会落到别的用户上，等于没授。
        await adb.shell(`cmd appops set --user 0 ${PKG} MANAGE_EXTERNAL_STORAGE allow`, { timeout: 8000 });
        this.granted = true;
        out.appops = 'ok';
        this.log('info', '已为手机 App 授予所有文件访问权限');
      } catch (e) {
        out.appops = e.message;
      }
    }

    // 拉起是幂等的：服务已在跑时这条命令只是把它重新绑到前台组，
    // 因为我们每次拉起的真实目的往往是「解冻」，所以不做「已经在跑就跳过」。
    out.service = await this.wakeService(adb);
    return { ok: true, ...out };
  }

  /**
   * 点醒 App，让它从 MagicOS 的冻结态里出来。
   *
   * **必须带 `--user 0`**：这台手机开着「隐私空间（User 10）」和「分身应用
   * （User 128）」，`am` 不带 --user 时会解析到错误的用户上，报
   * `Error: Not found; no service started.` —— 看着像「没装 App」，其实装得好好的。
   *
   * ⚠️ 2026-11-30 真机实测修正：**App 已被冻住时 `am start-foreground-service`
   * 是无效的**。它返回
   *     Starting service: Intent { cmp=com.workbench.app/.BridgeService }
   *     Error: Not found; no service started.          (rc=255)
   * 而且 health 一直是 000。注意这个报错跟「刚开机没就绪」是**同一句话**，
   * 所以以前会被误判成「手机刚开机，正在等它」。
   * 而 `am start -n com.workbench.app/.MainActivity` 能立刻解冻：
   *     freeze 1 -> 0、health 000 -> 200
   * 所以这里用「先拉服务、拉不动就拉界面」两级兜底。
   *
   * 为什么要先试服务再试界面：拉界面会把 App 顶到手机前台，用户正在刷别的
   * App 时会被打断。服务的命令不抢前台，能成就不打扰用户。真被冻死了才退到
   * 界面（那是唯一实测有效的手段），并且由调用方节流，别频繁抢。
   *
   * @returns {Promise<'ok'|'ok-ui'|'starting'|'not-installed'|string>}
   *          'ok' 服务拉起；'ok-ui' 靠拉界面解冻（会抢前台）；
   *          'starting' 开机时序还没就绪；'not-installed' 手机上没装这个 App；
   *          其它字符串是真实失败原因
   */
  async wakeService(adb, opts = {}) {
    const allowUi = opts.allowUi === true;
    try {
      await adb.shell(`am start-foreground-service --user 0 -n ${SERVICE}`, { timeout: 8000 });
      return 'ok';
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      if (NOT_READY_RE.test(msg) || NOT_INSTALLED_RE.test(msg)) {
        // 同一句话可能是三种情况：刚开机没就绪 / 压根没装 / App 被冻住。
        // 先查包在不在，再决定是「等」还是「换个办法点醒」。
        const installed = await this.isInstalled(adb);
        if (!installed) {
          this._notReadyLogged = false;
          // 同一条提示只出一次，否则每 5 秒刷一条「还没装」
          if (!this._notInstalledLogged) {
            this._notInstalledLogged = true;
            this.log('warn', '手机上还没装「手机工作台」，文件桥起不来');
          }
          return 'not-installed';
        }
        this._notInstalledLogged = false;
        // 装着的还报 Not found，最常见的就是被冻住了 -> 拉界面解冻
        if (allowUi) {
          const ui = await this.wakeViaUi(adb);
          if (ui === 'ok') return 'ok-ui';
          // 拉界面也失败才回到「可能刚开机」的判断
          this._logNotReady();
          return 'starting';
        }
        this._logNotReady();
        return 'starting';
      }
      this._notReadyLogged = false;
      this.log('warn', '点醒手机服务失败：' + msg);
      return msg;
    }
  }

  /**
   * 把 App 拉到前台来解冻 —— 这是这台 Honor 上**唯一实测有效的**解冻手段
   * （`am start-foreground-service` 在冻结态下无效，见 wakeService 注释）。
   *
   * 代价是会抢用户手机的当前界面，所以调用方要节流（默认 3 分钟一次）。
   * 用 `am start` 而不是 `am start -W`：不需要等它画完，只要进程被调度起来。
   *
   * @returns {Promise<'ok'|'not-ready'|string>} 'not-ready' 表示连 Activity 都
   *          解析不到（开机那十几秒就是这个样子），属于预期内，不记 warn。
   */
  /**
   * 有人正在等文件桥（刚点了文件面板/上传下载）时调一下。
   * 允许接下来一小段时间内把手机上的 App 界面拉到前台解冻；没人要就不许拉。
   */
  requestForegroundWake() {
    this._userAsk = Date.now();
  }

  async wakeViaUi(adb) {
    // 先把屏点亮 —— 熄屏时拉界面是无效的（见 wakeScreenIfAsleep 的注释）。
    const woken = await this.wakeScreenIfAsleep(adb);
    // 锁屏时连界面也不拉：屏亮不了、App 也到不了前台，白让用户看到
    // 「微信/工作台」闪一下（用户 m34426 第 3 条）。
    if (woken === 'locked') return 'locked';
    try {
      await adb.shell(`am start --user 0 -n ${APP_ACTIVITY}`, { timeout: 10000 });
      return 'ok';
    } catch (e) {
      const msg = e && e.message ? e.message : String(e);
      // 开机那十几秒连 Activity 都解析不到，报的是同一句话 —— 别当故障刷日志
      if (NOT_READY_RE.test(msg) || NOT_INSTALLED_RE.test(msg)) return 'not-ready';
      this.log('warn', '拉起手机界面解冻失败：' + msg);
      return msg;
    }
  }

  /**
   * 手机屏灭了（Dozing / Asleep）就把屏点亮。
   *
   * 2026-12-01 真机实测（决定性，改了以前的判断）：文件桥不通的直接原因
   * 往往不是「App 被冻」本身，而是「手机屏灭了」。熄屏时 MagicOS 把 App
   * 冻得更彻底（`oom_score_adj=200`、`cgroup.freeze=1`），这种状态下
   * `am start -n .MainActivity` 会把 Activity 拉到 top，但**屏幕不亮、
   * 进程也不解冻**，health 仍是 000：
   *     am start -> "Warning: Activity not started, intent has been delivered
   *                 to currently running top-most instance."
   *     health   -> 000
   * 而 `input keyevent 224`（WAKEUP）之后同一秒 health 立刻变 200。
   * 所以拉界面前必须先点亮屏，否则那条兜底永远救不回来。
   *
   * 只在确实不是 Awake 时才发 WAKEUP：用户自己按了「熄屏但继续投屏」时
   * 屏是灭的、控制通道却通，那种情况不该把屏点亮。
   *
   * @returns {Promise<'awake'|'woke'|'failed'>}
   */
  async wakeScreenIfAsleep(adb) {
    // 锁着屏就别点亮（用户 m34426：没在用工作台时屏会自己亮一下）。
    // 这个判断放在最前面：连 `dumpsys power` 都不必跑，省一条 adb 命令。
    try {
      if (this.isLocked() === true) return 'locked';
    } catch (_) { /* 判不出来就按没锁处理 */ }
    let wake = '';
    try {
      // exec() 正常回字符串；单测里的假 adb 回 { stdout }，两种都吃
      const raw = await adb.shell('dumpsys power | grep -m1 mWakefulness=', { timeout: 6000 });
      wake = typeof raw === 'string' ? raw : ((raw && raw.stdout) || '');
    } catch (_) {
      // 读不到状态时当作「可能睡着」：宁可多点一次屏，也别让文件桥一直死着
      wake = '';
    }
    if (/mWakefulness=Awake/.test(wake)) return 'awake';
    try {
      await adb.shell('input keyevent 224', { timeout: 8000 });
      return 'woke';
    } catch (e) {
      this.log('debug', '点亮屏幕失败：' + ((e && e.message) || e));
      return 'failed';
    }
  }

  _logNotReady() {
    // 开机时序：这是预期内的，只提示一次，别每 5 秒刷一条警告
    if (!this._notReadyLogged) {
      this._notReadyLogged = true;
      this.log('info', '手机刚开机，文件桥服务还没就绪，正在等它（这是正常的，不用管）');
    }
  }

  /**
   * 手机上装没装本 App。`pm list packages <pkg>` 没装时输出为空，
   * 装了会打印 "package:com.workbench.app"。
   *
   * 查不出来时返回 true（当作「装了」）：这样会走「刚开机还没就绪」的温和分支，
   * 下一轮再试。反过来说成「没装」会误导用户去卸载重装 —— 而 system_server 刚挂、
   * 设备刚 offline 的几秒里，`pm` 就是查不出东西的。
   */
  async isInstalled(adb) {
    try {
      // --user 0 不能少：这台手机有 User 10 隐私空间 / User 128 分身应用，
      // 不带 --user 时 `pm` 会去查多用户、还可能报
      // `SecurityException: Shell does not have permission to access user 10`。
      const out = await adb.shell(`pm list packages --user 0 ${PKG}`, { timeout: 8000 });
      return String(out).includes(`package:${PKG}`);
    } catch (_) {
      return true;
    }
  }

  /**
   * 报一次心跳。手机端 `/api/health` 的 `pcOnline` 判据是「最近 10 秒内收到过
   * 心跳」，所以每轮探活成功都要发一次（本类 5 秒一轮）。
   * 心跳失败不影响探活结论 —— 它只是给手机界面看的，不是链路健康的判据。
   * 用 fire-and-forget，不 await，不阻塞下一轮。
   */
  _beat(files) {
    try {
      const name = this.pcName || '';
      Promise.resolve(files.heartbeat(name)).catch(() => {});
    } catch (_) { /* 没有 heartbeat 方法也不必崩 */ }
  }

  /**
   * 探一次活。连不上就点醒手机，再探一次。
   * @returns {Promise<{state: string, health?: object, woke?: boolean, error?: string}>}
   */
  async probe() {
    const adb = this.adb;
    if (!adb) {
      this._setState('no-device');
      return { state: 'no-device' };
    }
    const files = this.filesClient;
    if (!files) {
      this._setState('no-device');
      return { state: 'no-device' };
    }

    // 先确认手机还在线。手机 WiFi 一掉，adb 会把这个 transport 的所有转发
    // 一起删掉，文件桥必然连不上 —— 那是「手机掉线」，不是「App 被冻」，
    // 不该去点醒、更不该每 50 秒刷一条「文件桥没响应」（2026-11-30 实测：
    // 无线调试反复掉线时，日志里每 50 秒一条误导性 info，看着像天天出故障）。
    const online = await this._onlinePhone();
    if (online === false) {
      this.failStreak++;
      this._setState('no-device');
      return { state: 'no-device', offline: true };
    }

    // 用户自己按了「熄屏」，别去点亮 —— 那是他的意图，不是故障。
    //
    // 2026-12-01 用户 m31445 第 6 条：「息屏按钮是按下去了，但手机屏幕确实亮的」。
    // 真因就在这里：熄屏后文件桥必然连不上（熄屏 → MagicOS 把 App 冻到
    // oom_score_adj=200 + cgroup.freeze=1 → /api/health 000），keeper 于是判定
    // 「被冻住了」→ 调 `input keyevent 224` 把屏幕点亮 → 熄屏按钮几十秒后自己失效。
    // 熄屏期间文件桥不通是**预期行为**，不该当故障去修。
    // 唯一的例外：用户主动用文件桥（`demand()` 为真，抽屉开着/有活跃操作），
    // 那时点亮是合理的，交给下面的正常路径。
    let userOff = false;
    try { userOff = this.isUserOff() === true; } catch (_) { userOff = false; }
    if (userOff && !this.demand()) {
      if (this.state !== 'screen-off') {
        this._setState('screen-off');
        this.log('info', '手机是你自己熄的屏，文件桥连不上是正常的（用文件时我会自动点亮）');
      }
      return { state: 'screen-off', screenOff: true };
    }

    // 第一探。超时给短一点（2.5 秒）：
    // 8 秒的默认值是给「用户手动点」用的，保活轮询用不着等那么久 ——
    // 这台 Honor 的冻结常常只有两三秒，8 秒超时会把一次小卡顿拖成整整 8 秒，
    // 之后还要接「等一拍 + 重做 forward + 发服务命令」，一轮 25 秒、刷三条日志。
    try {
      const h = await files.health(PROBE_TIMEOUT_MS);
      this.lastHealth = h;
      this.lastOk = Date.now();
      this.failStreak = 0;
      this._notReadyLogged = false;
      this._notInstalledLogged = false;
      this._setState('ok', h);
      this._beat(files);
      return { state: 'ok', health: h };
    } catch (e) {
      this.failStreak++;
      // 第一探失败要记下来，但只在**连续两轮都失败**时记。
      //
      // 2026-12-01 实测（`probe-health-timing.js`，18 轮 / 5 秒）：
      // 健康状态下也有 2 轮撞进 MagicOS 的短时冻结（2.5 秒超时，约 11%），
      // 而下一轮就自己好了。这种单轮抖动如果也记日志，就是「每 45 秒
      // 凭空刷两条 debug、产品却一切正常」—— 日志一旦这样，真出故障时
      // 就没人看得出区别了。所以抖动轮静默，连续失败才开口。
      if (this.failStreak > 1) {
        this.log('debug', '文件桥第一探失败（连续 ' + this.failStreak + ' 轮，端口 ' + this._portHint() + '）：' + ((e && e.message) || e));
      }
    }

    // 第一探失败后**先原地等一下再探**，别急着拆 forward、更别急着点醒手机。
    //
    // 2026-12-01 两次实测：
    //   ① `probe-freeze-vs-tunnel.js` 24 轮里坏 2 轮，每轮 3 秒内自己就恢复
    //      （手机侧 curl 同时刻也是 000，所以确实是被冻住，不是隧道问题）；
    //   ② `probe-health-timing.js` 18 轮 / 5 秒里坏 2 轮，超时都落在 2.5 秒档。
    // 也就是说这台 Honor 的冻结是**短时**的，但能到 2.5 秒以上 —— 只等 1.2 秒
    // 再探一次是不够的（1.2 秒后往往还在冻着，于是白白去拆 forward、发服务命令）。
    // 这里改成退避两档（1.2 秒、2 秒），总代价最多 3.2 秒、且只在失败的路径上付，
    // 换来的是「健康状态下不再每 45 秒凭空刷日志、也不再拆掉好用的转发」。
    for (const waitMs of [1200, 2000]) {
      // 走 _sleep 而不是裸 setTimeout：单测把等待打成 0，不然一个失败用例要真等 3.2 秒。
      await this._sleep(waitMs);
      try {
        const h = await files.health(PROBE_TIMEOUT_MS);
        this.lastHealth = h;
        this.lastOk = Date.now();
        this.failStreak = 0;
        this._notReadyLogged = false;
        this._notInstalledLogged = false;
        this._setState('ok', h);
        this._beat(files);
        return { state: 'ok', health: h, retried: true, woke: false, forwarded: false };
      } catch (_) { /* 还冻着，再等一档 */ }
    }

    // 探不通，分两步走，别一上来就动手机：
    //
    // 第一步：**先重做 forward 再探一次**。
    //   这一条是 2026-11-30 真机自查出来的：以前的第一探用的是主进程记着的
    //   旧端口，adb server 一重启/手机一换 IP，旧端口就成了黑洞，于是第一探
    //   必失败、点醒后二探才成功 —— 结果是**健康状态下每 45 秒刷一条
    //   「文件桥没响应，已点醒手机上的服务」**，日志看着像天天出故障。
    //   重做 forward 不动手机、不抢用户界面，还便宜，所以放在最前面。
    let forwarded = false;
    try {
      const f = await this.refreshForward();
      // 只有明确说 ok:false 才算失败；没返回结构的老实现按成功算
      forwarded = !(f && f.ok === false);
    } catch (_) { /* forward 重做失败也要接着探 */ }
    if (forwarded) {
      try {
        const h = await files.health(PROBE_TIMEOUT_MS);
        this.lastHealth = h;
        this.lastOk = Date.now();
        this.failStreak = 0;
      this._notReadyLogged = false;
        this._notInstalledLogged = false;
        this._setState('ok', h);
        this._beat(files);
        return { state: 'ok', health: h, woke: false, forwarded: true };
      } catch (_) { /* 还是不通，说明不只是 forward 的事 */ }
    }

    // 第二步：才是点醒手机。可能被冻了，也可能服务没起来。
    //
    // 这里**先只发服务命令**（`allowUi: false`），不顺手把界面拉起来 ——
    // 2026-12-01 真机验出来的教训：以前 wakeService 内部在 allowUi 时也会去拉界面，
    // 一旦它返回 'starting'，下面「二探失败就当场拉界面」的兜底就被 triedUi 挡掉了，
    // 结果是**真正有效的那条路一次都没走**，日志里只剩「已重发服务启动命令」刷屏。
    // 现在分工清楚：这一轮先发服务命令；二探还失败，才在本轮末尾无条件拉一次界面。
    let woke = false;
    let uiWoke = false;
    let notInstalled = false;
    // 锁着屏：连「点醒」都不做。服务命令在锁屏态本来就起不来，界面也拉不到前台，
    // 做了只是白花钱；而且这正是用户 m34426 说的「没在用、屏却老是被唤醒」。
    let kwLocked = false;
    try { kwLocked = this.isLocked() === true; } catch (_) { kwLocked = false; }
    if (kwLocked) {
      if (this.state !== 'screen-off') {
        this._setState('screen-off');
        this.log('info', '手机锁着屏，文件桥先不叫它（你用文件时会自动唤醒）');
      }
      return { state: 'screen-off', screenOff: true, locked: true };
    }
    const now = Date.now();
    const uiMin = this.demand() ? UI_WAKE_DEMAND_MS : UI_WAKE_MIN_MS;
    // 10 秒内最多点一次，避免和用户操作抢
    if (now - this.lastWake > 10_000) {
      this.lastWake = now;
      const r = await this.wakeService(adb, { allowUi: false });
      woke = r === 'ok' || r === 'ok-ui' || r === 'starting';
      uiWoke = r === 'ok-ui';
      notInstalled = r === 'not-installed';
      if (r === 'ok-ui') {
        this.lastUiWake = now;
        this.log('info', '手机把 App 冻住了，已把它拉到前台解冻');
      } else if (r === 'ok') {
        // 这条命令在冻结态下**也会返回成功**，但解不了冻（真机实测：
        // 返回 rc=0 之后 health 仍然 000）。所以只能记 debug，
        // 不能像以前那样打 info「已点醒手机上的服务」——
        // 那正是「日志每 50 秒说一次点醒了、文件桥却一直没响应」的来源。
        this.log('debug', '已重发服务启动命令（App 被冻住时这条路解不开，下面会兜底）');
      }
      // 手机上根本没装这个 App：光提示没用，得去装。
      if (r === 'not-installed') await this._askInstall();
      // 点醒之后 forward 可能也需要重建（解冻会重开监听端口）
      if (!forwarded) {
        try {
          await this.refreshForward();
        } catch (_) { /* ignore */ }
      }
    }

    // 二探：给手机 1.5 秒从冻结态恢复线程调度
    await this._sleep(1500);
    try {
      const h = await files.health(PROBE_TIMEOUT_MS);
      this.lastHealth = h;
      this.lastOk = Date.now();
      this.failStreak = 0;
      this._notReadyLogged = false;
      this._notInstalledLogged = false;
      this._setState('ok', h);
      this._beat(files);
      return { state: 'ok', health: h, woke };
    } catch (e) {
      // 二探还失败，而上面只发了「启动服务」的命令 —— 说明真正的病因是冻结，
      // 那条命令对它无效。此时**不要再等下一轮**（一轮 50 秒），当场升级到
      // 「拉界面解冻」这条唯一有效的手段。
      //
      // 这里不再受 lastWake 的 10 秒闸限制：那一闸是为了防止和用户操作抢，
      // 而走到这里说明手机已经连续三次探不通了，再客气就是让用户对着
      // 「转圈」等一整个超时。只有 UI 解冻本身受 uiMin 节流。
      const t2 = Date.now();
      // 第一优先：**如果只是手机屏灭着，点亮屏就够了**。
      //
      // 2026-12-01 真机实验（决定性，比拉界面前一步知道得很值）：
      //   熄屏 Dozing + health 000 → 只发 `input keyevent 224` → health 立刻 200
      //   熄屏 25 秒（冻得更深）+ health 000 → 点亮 + `am start` → 也是 200
      // 也就是说「屏灭」本身就足以让文件桥叫不醒，而点亮屏是比拉界面前台
      // 温和得多的手段（不抢用户界面）。所以先试它，成了就不去抢前台。
      //
      // 判据用的是 `mWakefulness`，不是 `powerMode` —— 这一点很关键：
      // 用户自己按了「熄屏但继续投屏」时，物理屏 powerMode=Off 而
      // mWakefulness 仍是 Awake（屏是系统层面关的，人没睡），那种情况这里
      // 不会去点亮，不会把用户主动熄掉的屏又弄亮。
      let screenWoke = false;
      // 先问两个「该不该叫醒手机」的前置条件（用户 m34426 第 3 条：
      // 「没使用工作台时屏幕锁屏了却一直不熄灭、过一会就唤醒」）。
      //   · 锁屏 —— 他把手机放下了，点亮屏幕只会让屏时不时亮一下，必须不叫；
      //   · 没人用工作台（没开窗口、也没在动文件）—— 同理，不值得为保活点亮屏。
      // 这两种情况都只把状态记成「手机休眠」，等真的有需求（开窗/用文件）时，
      // 下一轮 probe 就会照常点亮并恢复。
      let locked = false;
      let demand = false;
      try { locked = this.isLocked() === true; } catch (_) { locked = false; }
      try { demand = this.demand() === true; } catch (_) { demand = false; }
      if (locked || !demand) {
        if (this.state !== 'screen-off') {
          this._setState('screen-off');
          this.log('info', locked
            ? '手机锁着屏，文件桥先不叫它（你用文件时会自动唤醒）'
            : '没人用工作台，先不叫醒手机（打开文件面板或投屏窗口时会自动唤醒）');
        }
        return { state: 'screen-off', screenOff: true, locked };
      }
      if (t2 - this.lastScreenWake > uiMin) {
        const w = await this.wakeScreenIfAsleep(adb);
        if (w === 'locked') {
          if (this.state !== 'screen-off') {
            this._setState('screen-off');
            this.log('info', '手机锁着屏，文件桥先不叫它（你用文件时会自动唤醒）');
          }
          return { state: 'screen-off', screenOff: true, locked: true };
        }
        if (w === 'woke') {
          this.lastScreenWake = t2;
          screenWoke = true;
          this.log('info', '手机屏灭着，文件桥叫不醒 —— 已点亮屏幕');
          try { await this.refreshForward(); } catch (_) { /* ignore */ }
          await this._sleep(1500);
          try {
            const h1 = await files.health(4000);
            this.lastHealth = h1;
            this.lastOk = Date.now();
            this.failStreak = 0;
            this._notReadyLogged = false;
            this._notInstalledLogged = false;
            this._setState('ok', h1);
            this._beat(files);
            return { state: 'ok', health: h1, woke: false, viaScreen: true };
          } catch (_) { /* 点亮了还是不通 → 继续走拉界面兜底 */ }
        }
      }
      // 只有「用户此刻真的在等文件桥」才允许拉界面：平时（比如只开着投屏窗口）
      // 拉界面会让手机屏幕上突然跳出工作台 App，用户看到的就是「一直在跳转桌面」。
      const userAsking = Date.now() - this._userAsk < 8000;
      if (!notInstalled && userAsking && t2 - this.lastUiWake > uiMin) {
        const ui = await this.wakeViaUi(adb);
        this.log('debug', '冻结兜底：拉界面解冻结果 ' + ui);
        if (ui === 'ok') {
          this.lastUiWake = t2;
          uiWoke = true;
          this.log('info', '手机把 App 冻住了，已把它拉到前台解冻');
          try { await this.refreshForward(); } catch (_) { /* ignore */ }
          await this._sleep(1500);
          try {
            const h2 = await files.health(8000);
            this.lastHealth = h2;
            this.lastOk = Date.now();
            this.failStreak = 0;
      this._notReadyLogged = false;
            this._notInstalledLogged = false;
            this._setState('ok', h2);
            this._beat(files);
            return { state: 'ok', health: h2, woke: true, viaUi: true };
          } catch (_) { /* 掉到下面的失败分支 */ }
        }
      }
      // 服务还拉不起来（开机时序）时不要报 unreachable 去吓用户，
      // 单列一个 starting 状态，界面显示「手机正在启动」。
      // 「没装 App」要单独一个状态，否则界面会让人一直等。
      // 刚靠拉界面解冻起来的也要给个 starting：进程刚从冻结态恢复，
      // 监听端口/线程调度要一两轮才正常，报 unreachable 会吓人。
      if (uiWoke) this._notReadyLogged = true;
      const notReady = this._notReadyLogged && this.failStreak < 12;
      const state = notInstalled ? 'not-installed' : (notReady ? 'starting' : 'unreachable');
      this._setState(state);
      return {
        state,
        woke,
        error: e.message,
        failStreak: this.failStreak,
      };
    }
  }

  _setState(s, health) {
    if (this.state === s) return;
    const before = this.state;
    this.state = s;
    try { this.onState({ bridge: s, before, health: health || this.lastHealth }); } catch (_) { /* ignore */ }
  }

  start(intervalMs = 5000) {
    if (this.timer) return;
    this.timer = setInterval(() => {
      if (this.busy) return;
      this.busy = true;
      this.probe().catch(() => {}).finally(() => { this.busy = false; });
    }, intervalMs);
    if (this.timer.unref) this.timer.unref();
    // 立刻探一次，不等第一个 5 秒
    this.busy = true;
    this.probe().catch(() => {}).finally(() => { this.busy = false; });
  }

  stop() {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  /** 给渲染进程看的状态快照 */
  snapshot() {
    return {
      state: this.state,
      lastOk: this.lastOk,
      failStreak: this.failStreak,
      health: this.lastHealth,
    };
  }
}

module.exports = { BridgeKeeper, SERVICE, PKG, APP_ACTIVITY, UI_WAKE_MIN_MS, UI_WAKE_DEMAND_MS };
