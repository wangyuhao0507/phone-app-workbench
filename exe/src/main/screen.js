'use strict';
// 手机屏幕控制：熄屏 / 亮屏 / 读物理屏几何 / 读虚拟屏 id
//
// 熄屏用 `cmd display power-off 0`（真正切断物理屏电源），不是压亮度。
//
// 曾经走过弯路（已推翻，别再改回去）：
//   早期误判「power-off 会让虚拟屏的 MediaCodec 停止出帧、亮屏后不恢复」，
//   于是照着 CarPlus 反编译出的 setBrightness 把系统亮度压到 0
//   （settings put system screen_brightness_mode 0 + screen_brightness 0）。
//   2026-11-25 真机复测证明那个判断是错的，用户也两次指出「息屏不是亮度为 0」：
//     $ adb shell cmd display power-off 0
//     $ dumpsys SurfaceFlinger | grep powerMode
//         powerMode=Off      ← 物理屏（Display 0）
//         powerMode=On       ← 虚拟屏照常工作
//     5 秒后虚拟屏帧数 22060 → 22281（照常出帧）
//     $ adb shell input -d 11 tap 300 500   ← 熄屏期间触摸注入无报错
//     $ adb shell cmd display power-reset 0; input keyevent KEYCODE_WAKEUP
//         → powerMode=On，完全恢复
//   而压亮度那套的实际效果只是「很暗」，不是全黑：settings 里读到 0，
//   cmd display get-brightness 是 0.015686275（系统钳到 4），屏幕仍然亮着。
//
// 注意：用户主动熄屏之后，会话保活（ensureAwake）不能再把屏幕点亮，
// 否则「我按了熄屏，它自己又亮了」—— 用 _userOff 标记区分。

const SCREEN_OFF_TIMEOUT_KEY = 'screen_off_timeout';

class Screen {
  /**
   * @param {object} opts
   *   adb   Adb 实例（已指定 serial）
   */
  constructor(opts = {}) {
    if (!opts.adb) throw new Error('screen needs an Adb instance');
    this.adb = opts.adb;
    // 熄屏前的原始亮度，用于还原（真实熄屏不需要它了，保留给旧配置迁移）
    this._saved = null;
    this._off = false;
    // 用户主动按的熄屏：保活看到这个标记就绝不点亮屏幕
    this._userOff = false;
    // 通话中不熄屏（来电界面得能看见，用户 m34833）
    this._callActive = false;
  }

  get isOff() {
    return this._off;
  }

  /**
   * 是否为「用户主动熄屏」。会话保活必须尊重它。
   */
  get userOff() {
    return this._userOff;
  }

  /**
   * 只记账：屏幕现在是亮的，清掉「我们让手机黑着 / 用户自己熄的」两个标记。
   *
   * 为什么需要它：熄屏是我们下发的，但「屏什么时候又亮了」我们收不到通知
   * （用户可以按电源键，keeper 也可能为了文件桥把屏点亮）。不清理的话，
   * 界面上的熄屏按钮会一直高亮，而手机其实是亮的 —— 用户 m31445 第 6 条
   * 「息屏按钮按下了，但手机屏幕确实是亮的」有一半就是这么来的。
   * 和 `screenOn()` 的区别：这里**不发任何 adb 命令**，只同步内部状态。
   */
  noteScreenOn() {
    this._off = false;
    this._userOff = false;
    return { isOff: false, userOff: false };
  }

  /**
   * 记「现在在通话」：通话期间不熄屏（来电界面得能看见）。
   * 由 CallWatcher 在响铃/通话结束时调用。
   */
  noteCallActive(on) {
    this._callActive = on === true;
    return { callActive: this._callActive };
  }

  get callActive() {
    return this._callActive === true;
  }

  async _get(key) {
    const out = await this.adb.exec(['shell', 'settings get system ' + key], { timeout: 8000 });
    return String(out || '').trim();
  }

  async _put(key, value) {
    await this.adb.exec(['shell', 'settings put system ' + key + ' ' + value], { timeout: 8000 });
  }

  /**
   * 读物理屏几何。虚拟屏要跟随它才不会污染 SystemUI 手势区
   * （实测：虚拟屏尺寸 ≠ 物理屏时，GestureNavBottom 的 touchableRegion
   *  会被按虚拟屏尺寸重算并写死在 displayId=0 上，关窗后不恢复）。
   * @returns {Promise<{width:number,height:number,dpi:number}>}
   */
  async physicalSize() {
    const out = await this.adb.exec(['shell', 'wm size; wm density'], { timeout: 8000 });
    const text = String(out || '');
    const mSize = /(\d+)x(\d+)/.exec(text);
    const mDpi = /(\d+)/.exec(text.split('\n').filter((l) => /density/i.test(l)).join(''));
    return {
      width: mSize ? parseInt(mSize[1], 10) : 1080,
      height: mSize ? parseInt(mSize[2], 10) : 1920,
      dpi: mDpi ? parseInt(mDpi[1], 10) : 320,
    };
  }

  /**
   * 读当前虚拟屏的逻辑 display id。
   * 必须用 `dumpsys activity activities` 里的 `Display #N`；
   * `dumpsys display` 的 uniqueId 末位（形如 scrcpy,23）和数据投影都**不是**逻辑 id，
   * 拿它去 `input -d N` 会打不到虚拟屏，滑动全落空。
   * @returns {Promise<number|null>}
   */
  async virtualDisplayId() {
    const out = await this.adb.exec(['shell', 'dumpsys activity activities'], { timeout: 8000 });
    const text = String(out || '');
    const ids = [];
    const re = /Display #(\d+)/g;
    let m;
    while ((m = re.exec(text)) !== null) {
      const id = parseInt(m[1], 10);
      if (id !== 0 && ids.indexOf(id) < 0) ids.push(id);
    }
    return ids.length ? ids[0] : null;
  }

  /**
   * 读 SurfaceFlinger 的 powerMode（On / Off / Doze）。
   * 这是唯一可靠的「显示是否真的在工作」判据：
   *   screencap 的 PNG 体积在灭屏后仍有内容（不可信）
   *   dumpsys display 的 mScreenState 恒为 ON（不可信）
   */
  async powerMode() {
    const out = await this.adb.exec(['shell', 'dumpsys SurfaceFlinger 2>/dev/null'], { timeout: 10000 });
    const m = /powerMode=([A-Za-z]+)/.exec(String(out || ''));
    return m ? m[1] : 'unknown';
  }

  /**
   * 读 mWakefulness（Awake / Dozing / Asleep）。
   * 只用来区分「物理屏真灭」和「虚拟屏销毁那一瞬间的 Doze 假象」：
   * 后者 mWakefulness 仍是 Awake，不该因此跳过手势区修复。
   */
  async wakefulness() {
    try {
      const out = await this.adb.exec(['shell', 'dumpsys power'], { timeout: 8000 });
      const m = /mWakefulness=(\w+)/.exec(String(out || ''));
      return m ? m[1] : 'Unknown';
    } catch (_) {
      return 'Unknown';
    }
  }

  /**
   * 手机现在是「锁屏」状态吗？（用户 m27779 的安全要求：锁屏后电脑端必须黑屏、不能操作）
   *
   * 判据选的是 `dumpsys window` 里 KeyguardServiceDelegate 的 **inputRestricted**，
   * 不是 showing。2026-11-30 真机实测（Honor PPG-AN00 / Android 17）：
   *
   *   状态            showing  inputRestricted  occluded  wakefulness
   *   亮屏未锁        false    false            false     Awake
   *   电源键后（灭屏）true     true             false     Dozing
   *   按电源唤醒(锁屏) true     true             false     Awake
   *   上滑解锁后      true     true             false     Awake
   *
   * 两个反直觉的地方：
   *   1) **showing 不能当判据** —— 上滑解锁之后它还是 true（实测），
   *      照它来判会把「已经解锁」当成「还锁着」，电脑端永远黑屏。
   *   2) **inputRestricted 是 inputRestricted 不是 isKeyguardShowing** ——
   *      后者在这台机器上只跟随主屏窗口状态，解锁瞬间就翻成 false。
   *
   * 为什么需要它：锁屏状态下往虚拟屏注入输入照样生效、照样出帧
   * （实测 wakefulness=Dozing、物理屏 powerMode=Off 时注入 BACK，帧 118→129），
   * 等于电脑端绕过了手机锁屏。所以锁屏时必须由我们主动挡掉画面和输入。
   *
   * 读不到（adb 抖、字段改名）时返回 false —— 宁可放行也不要因为一次读失败
   * 把用户正在用的窗口全黑掉。
   *
   * @returns {Promise<boolean>}
   */
  async locked() {
    let out = '';
    try {
      out = await this.adb.exec(['shell', 'dumpsys window 2>/dev/null'], { timeout: 10000 });
    } catch (_) {
      return false;
    }
    // 只认 KeyguardServiceDelegate 那一段里的 inputRestricted，避免撞上别处的同名字段
    const m = /KeyguardServiceDelegate\s*\r?\n\s*showing=\w+\s*\r?\n\s*inputRestricted=(\w+)/.exec(String(out || ''));
    if (!m) return false;
    return m[1] === 'true';
  }

  /**
   * 读「屏幕是怎么睡过去的」—— 用来区分系统超时和用户自己按电源键。
   *
   * 真机实测（Honor PPG-AN00 / Android 17，2026-11-28）：
   *   `cmd display power-off 0` 或超时   → mLastSleepReason=timeout      (2)
   *   `input keyevent 223`（电源键）      → mLastSleepReason=sleep_button (6)
   *
   * 这个判据决定了保活能不能点亮屏幕：用户按了电源键就是他不想看，
   * 点亮就是「我熄了它又自己亮」；而系统超时睡着会把虚拟屏的 MediaCodec
   * 一起掐掉（0 fps），那不是用户要的，必须点回来。
   *
   * @returns {Promise<string>} timeout | sleep_button | go_to_sleep | ... | unknown
   */
  async sleepReason() {
    let out = '';
    try {
      out = await this.adb.exec(['shell', 'dumpsys power 2>/dev/null'], { timeout: 10000 });
    } catch (_) {
      return 'unknown';
    }
    // 有的版本给文字（mLastSleepReason=sleep_button），有的只给数字（=6）
    const m = /mLastSleepReason=([A-Za-z0-9_]+)/.exec(String(out || ''));
    if (!m) return 'unknown';
    const v = m[1];
    const NUM = {
      1: 'unknown', 2: 'timeout', 3: 'go_to_sleep', 4: 'power_button',
      5: 'wireless', 6: 'sleep_button', 7: 'dream', 8: 'shell',
    };
    if (/^\d+$/.test(v)) return NUM[v] || ('code' + v);
    return v;
  }

  /**
   * 用户自己要求熄屏了吗？—— 判据不是我们自己的内存标记，而是系统事实：
   * 屏幕是灭的，且「睡过去的原因」是电源键/主动 sleep，不是超时。
   *
   * 为什么不能只信 `_userOff`：那是进程内内存标记，进程重启、或者用户
   * 直接用手机电源键熄屏，它都是 false，保活就会把屏幕点亮。
   *
   * @returns {Promise<boolean>}
   */
  async userAskedOff() {
    if (this._userOff) return true;
    let pm = 'unknown';
    try { pm = await this.powerMode(); } catch (_) { return false; }
    if (pm === 'On') return false;
    const r = await this.sleepReason();
    return r === 'sleep_button' || r === 'power_button' || r === 'go_to_sleep';
  }

  /**
   * 只记账、不下发：用于「已经由 scrcpy 控制通道关掉了这块屏」的情形。
   *
   * 为什么不复用 screenOff()：它内部会发 `cmd display power-off 0`。
   * 2026-11-28 真机实测（Honor PPG-AN00 / Android 17）：
   *   - 只走控制通道 SET_DISPLAY_POWER → 60 秒全程 powerMode=Off；
   *   - 控制通道 + 再补一条 shell power-off → 第 50 秒自己亮了。
   * 两种覆盖叠加反而把系统的电源策略唤醒回来，所以有控制通道时不要再发 shell。
   */
  async markOff() {
    let powerMode = 'unknown';
    try { powerMode = await this.powerMode(); } catch (_) { powerMode = 'unknown'; }
    this._off = true;
    this._userOff = true;
    return { ok: true, viaControl: true, powerMode, real: powerMode === 'Off' };
  }

  /**
   * 熄屏：真正切断物理屏电源（cmd display power-off 0）。
   *
   * 关键实测结论（2026-11-25 真机）：熄屏后**虚拟屏的 powerMode 仍是 On**，
   * MediaCodec 照常出帧、触摸注入照常生效 —— 这正是规格 D3 要的
   * 「手机黑屏但 App 还在电脑上跑」。
   *
   * 不用 svc power stayon：它会把用户的 stay_on_while_plugged_in 改掉
   * （实测 15 变成别的值），退出还原不回来，违反「不留持久改动」。
   *
   * 两个「不稳定」的真因（用户 m14768 第 2 条「失灵了一次，而且不能稳定息屏」）：
   *   1) _off 是个纯缓存标记，一旦置上就再也不复核。用户在手机上按电源键点亮、
   *      或系统自己醒来之后，再点熄屏会走到 `if (this._off) return already` ——
   *      命令根本不发，表现就是「点了没反应」。所以进入时先复核 powerMode。
   *   2) `cmd display power-off 0` 在部分 ROM 上会被紧接着的 WAKEUP / 系统策略
   *      重新点亮。这里下发后轮询复核，没真灭就重发（最多 3 次），并把最终
   *      powerMode 如实返回给界面，界面据此显示「已熄屏 / 没能熄屏」。
   */
  async screenOff() {
    // 通话中不许熄屏（用户 m34833：电话进来时手机屏是黑的，看不到来电界面）。
    // 来电只能靠 adb 侧轮询发现，发现时屏可能已经被我们关掉了 —— 这里拦住
    // 「发现来电之后又被某条熄屏路径关回去」。
    if (this._callActive) {
      return { ok: false, reason: 'in-call', powerMode: 'unknown', real: false };
    }
    if (this._off) {
      // 复核：不要相信缓存标记。手机可能已经被电源键或系统点亮了。
      let now = 'unknown';
      try { now = await this.powerMode(); } catch (_) { /* ignore */ }
      if (now === 'Off') return { ok: true, already: true, powerMode: now, real: true };
      // 实际是亮着的：把标记清掉，下面照常下发熄屏命令
      this._off = false;
    }

    let powerMode = 'unknown';
    let tries = 0;
    for (; tries < 3; tries++) {
      await this.adb.exec(['shell', 'cmd display power-off 0'], { timeout: 10000 }).catch(() => {});
      // 给 SurfaceFlinger 一点时间落地，再复核
      await new Promise((r) => setTimeout(r, 350));
      try { powerMode = await this.powerMode(); } catch (_) { powerMode = 'unknown'; }
      if (powerMode === 'Off') break;
    }

    this._off = true;
    this._userOff = true;
    return { ok: true, powerMode, real: powerMode === 'Off', tries: tries + 1 };
  }

  /**
   * 亮屏：重新给物理屏上电。
   * power-reset 让 SurfaceFlinger 重新下发显示状态，再补一个 WAKEUP
   * 把 mWakefulness 从 Dozing/Asleep 拉回 Awake。
   */
  async screenOn() {
    await this.adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 10000 }).catch(() => {});
    await this.adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 }).catch(() => {});

    let powerMode = 'unknown';
    try { powerMode = await this.powerMode(); } catch (_) { /* ignore */ }

    this._off = false;
    this._userOff = false;
    this._saved = null;
    return { ok: true, powerMode };
  }

  /**
   * 会话期间的保活：手机自己睡过去时把显示重新点亮。
   *
   * 为什么必须做（2026-11-25 真机定位到的根因）：
   *   手机不充电时会在几分钟内自己进 Dozing（mWakefulness=Dozing、
   *   SurfaceFlinger 的 powerMode=Off）。这时虚拟屏的 MediaCodec 完全不出帧，
   *   客户端表现就是「窗口建出来了、overlay 也消失了，但 0 fps」。
   *   scrcpy 的 keep_active=true 每 4 秒发的是 userActivity，对这套
   *   Honor MagicOS 的自动休眠不起作用 —— 实测 keep_active 全程开着，
   *   手机照样睡。唤醒之后同一条命令立刻就有 42 帧。
   *
   * **用户主动熄屏时必须原样返回，绝不能点亮**（否则「我按熄屏它自己又亮」）。
   *
   * @returns {Promise<{ok:boolean, already?:boolean, userOff?:boolean, was?:string, powerMode?:string}>}
   */
  async ensureAwake() {
    if (this._userOff) {
      return { ok: true, already: true, userOff: true, powerMode: 'user-off' };
    }
    const before = await this.powerMode();
    if (before === 'On') return { ok: true, already: true, powerMode: before };
    // 从这一刻起 userOff 可能被并发打开，读完再判一次
    if (this._userOff) {
      return { ok: true, already: true, userOff: true, powerMode: before };
    }
    await this.adb.exec(['shell', 'input keyevent KEYCODE_WAKEUP'], { timeout: 8000 }).catch(() => {});
    await this.adb.exec(['shell', 'cmd display power-reset 0'], { timeout: 8000 }).catch(() => {});
    let after = before;
    try { after = await this.powerMode(); } catch (_) { /* ignore */ }
    return { ok: after === 'On', was: before, powerMode: after };
  }

  /**
   * 进程退出时无条件还原（避免用户手机黑着屏找不到手机）。
   * 用户主动熄屏也要在退出时点亮 —— 退出后没人能再帮他亮屏。
   */
  async restore() {
    try {
      if (this._off || this._userOff) {
        await this.screenOn();
      }
    } catch (_) { /* 退出路径上不能抛 */ }
  }

  /**
   * 读主屏当前的真实几何（含旋转）。
   *
   * 为什么不能只用 physicalSize()：那个读的是 `wm size`，是**自然方向**的物理像素
   * （1264x2800），不含旋转。用户把手机横过来之后，display 0 报的是
   * `real 2800x1264 ... rotation 1`，SystemUI 算手势区用的也是横屏那套坐标。
   * 拿固定的 1264x2800 去校验横屏下的手势区，必然「对不上」。
   *
   * @returns {Promise<{width:number,height:number,rotation:number}>}
   *   width/height 是**当前方向**下的可见尺寸（已按 rotation 换过），
   *   rotation 是 0..3（0/2 竖、1/3 横）。
   */
  async mainDisplay() {
    const out = await this.adb.exec(['shell', 'cmd display get-displays'], { timeout: 8000 });
    const text = String(out || '');
    // `cmd display get-displays` 每块屏一整行，形状：
    //   Display id 0: DisplayInfo{..., real 1264 x 2800, ..., rotation 0, ...}
    for (const chunk of text.split(/Display id /).slice(1)) {
      const idm = /^(\d+):/.exec(chunk);
      if (!idm || idm[1] !== '0') continue;
      const rm = /real (\d+)\s*x\s*(\d+)/.exec(chunk);
      const rotm = /rotation (\d)/.exec(chunk);
      if (!rm) break;
      return {
        width: parseInt(rm[1], 10),
        height: parseInt(rm[2], 10),
        rotation: rotm ? parseInt(rotm[1], 10) : 0,
      };
    }
    // 读不到就退回自然方向
    const p = await this.physicalSize();
    return { width: p.width, height: p.height, rotation: 0 };
  }

  /**
   * 手势区是否被污染。
   *
   * 2026-11-27 真机重写（用户 m20121「后台的时候还是影响到我手机上的操作了」的根因就在这）。
   *
   * 老实现的两个错，都在同一个函数里：
   *  1) **判据写死 `bottom === physicalSize().height`（2800）**。
   *     用户把手机转成横屏之后，SystemUI 给的手势区底边是 1264，
   *     于是每次关窗都判「被污染」，接着去 `am crash` 一次 SystemUI ——
   *     日志里 20 分钟撞了 11 次（`手势区被虚拟屏尺寸带偏，已重启 SystemUI 修复`）。
   *     用户正在用手机，状态栏/手势就一遍遍被打断，这就是「后台影响我操作」。
   *  2) **正则 `\[\d+,\d+\]` 不认负号**。真正坏掉时的形态恰恰是负坐标
   *     （实测 `[-1536,0][-1396,140]|…`，-1536 = -(2800-1264)，
   *     即按 2800 宽的横屏算出来的区域贴到 1264 宽的竖屏上，整块跑到屏幕外面），
   *     这时一个矩形都匹配不上 → 反而报 found:false（当成健康）。
   *
   * 现在只认一件事：**所有矩形都得落在当前主屏的可见范围内**。
   * 落在外面（负坐标 / 超出宽高）才算污染 —— 这才是用户真的划不到返回的状态。
   *
   * @returns {Promise<{ok:boolean, found:boolean, region:string|null,
   *                    rects:Array, mainWidth:number, mainHeight:number, reason:string|null}>}
   */
  async gestureRegion() {
    const out = await this.adb.exec(['shell', 'dumpsys input 2>/dev/null'], { timeout: 10000 });
    const text = String(out || '');
    // 允许负号与任意空白
    const re = /name=GestureNavBottom[^\n]*?touchableRegion=(\[[^\]]*\]\[[^\]]*\](?:\|\[[^\]]*\]\[[^\]]*\])*|<empty>)/;
    const m = re.exec(text);
    const main = await this.mainDisplay();
    // 读不到 GestureNavBottom 有两种情况：①用的是三键导航（本来就没有底部手势条）
    // ②SystemUI 正在重启 / 屏幕处于灭屏态还没注册 input window（报 <empty>）。
    // 这两种都不该被当成「污染」去重启 SystemUI —— 用 found 区分开。
    if (!m) return {
      ok: true, found: false, region: null, rects: [],
      mainWidth: main.width, mainHeight: main.height, reason: 'no-gesture-window',
    };
    const region = m[1];
    // 2026-12-01 新形态（用户 m32536「手机返回手势还是没有效果」）：
    // `touchableRegion=<empty>` —— 窗口在、但整块手势区是空的，等于底部上滑/侧滑返回
    // 全都收不到。根因是虚拟屏尺寸与物理屏不一致时，SystemUI 把手势区按虚拟屏算过、
    // 之后连"越界的矩形"都算不出来，直接变成空。
    // 老代码把它当 `unparsable-region` 报 found:false（= 健康），于是永远不修。
    if (/<empty>/.test(region)) {
      return {
        ok: false, found: true, region, rects: [],
        mainWidth: main.width, mainHeight: main.height, reason: 'empty-region',
      };
    }
    const raw = region.match(/\[-?\d+,-?\d+\]\[-?\d+,-?\d+\]/g) || [];
    const rects = raw.map((r) => {
      const n = r.match(/-?\d+/g).map(Number);
      return { l: n[0], t: n[1], r: n[2], b: n[3] };
    });
    if (!rects.length) return {
      ok: true, found: false, region, rects: [],
      mainWidth: main.width, mainHeight: main.height, reason: 'unparsable-region',
    };
    // 容差：手势条本来就从边缘外一点点开始算，只要不是整块跑出屏幕就认健康
    const slack = Math.max(40, Math.round(main.width * 0.03));
    let reason = null;
    for (const q of rects) {
      if (q.r <= 0 || q.b <= 0) { reason = 'offscreen-negative'; break; }
      if (q.l < -slack || q.t < -slack) { reason = 'offscreen-negative'; break; }
      if (q.r > main.width + slack || q.b > main.height + slack) { reason = 'beyond-screen'; break; }
    }
    return {
      ok: reason === null, found: true, region, rects,
      mainWidth: main.width, mainHeight: main.height, reason,
    };
  }

  /**
   * 读 SystemUI 的 pid。用来确认「重启」到底有没有真的发生 ——
   * `am crash` 在真机上返回 rc=0 却没有换 pid（Honor MagicOS 拦了），
   * 光看退出码会被骗过去。读不到返回 0。
   * @returns {Promise<number>}
   */
  async systemUiPid() {
    try {
      const out = await this.adb.exec(['shell', 'pidof com.android.systemui'], { timeout: 6000 });
      const n = parseInt(String(out || '').trim(), 10);
      return Number.isInteger(n) ? n : 0;
    } catch (_) {
      return 0;
    }
  }

  /**
   * 手势区被污染时的修复。
   *
   * 2026-11-27 重写（用户 m20121）：**不再用 `am crash`。**
   * 老实现是 crash SystemUI 让它按物理屏重算，实测三个问题：
   *   1) 判据写错时会误触发 —— 用户转成横屏之后每次关窗都判「被污染」，
   *      20 分钟里 crash 了 11 次，用户在用的手机上状态栏一遍遍闪（这就是「影响我操作」）。
   *   2) 在 Honor PPG-AN00 / Android 17 上 `am crash --user 0 com.android.systemui`
   *      返回 rc=0、stderr 空，但 `pidof` 前后都是 4072 —— **MagicOS 把它吞了**，
   *      修不了还白惊一下；`pkill` 又 `Operation not permitted`（shell 无权）。
   *   3) 就算真重启了，用户眼前的状态栏/最近任务也会被清一遍，代价太大。
   *
   * 改成 `wm size` 抖一下再 reset：让 WindowManager 按当前物理屏重新下发一次
   * 显示尺寸，SystemUI 收到 config change 后自己重算手势区。
   * 真机实测（`test/probe-fix1.js`）能把
   *   `[-1536,0][-1396,140]|…`（负坐标、整块在屏幕外）
   * 修回
   *   `[0,2660][140,2723]|[1124,2660][1264,2723]|[0,2723][1264,2800]`，
   * 且不重启任何进程、不闪状态栏。
   *
   * @returns {Promise<{ok:boolean, found?:boolean, region?:string|null, restarted:boolean,
   *                    method:string, pidBefore:number, pidAfter:number}>}
   *   restarted 保留字段名（老调用方在用），含义改为「这次修复有没有真的改变手势区」。
   */
  async repairGesture() {
    const before = await this.gestureRegion();
    if (before.found === false || before.ok) {
      // 本来就没问题（或没有手势条），什么都不做 —— 尤其别去动 SystemUI
      return { ...before, restarted: false, method: 'none', pidBefore: 0, pidAfter: 0 };
    }

    // `<empty>` 有两种来源：①灭屏 / SystemUI 正在重启（正常，别动它）
    // ②虚拟屏尺寸污染之后 SystemUI 把手势区算空（真坏，得重启 SystemUI）。
    // 只用「现在的电源状态」区分：灭屏/休眠态一律不动。
    if (before.reason === 'empty-region') {
      let dark = false;
      try {
        const pm = await this.powerMode();
        // 只认「物理屏灭了 **而且** 系统自己不是醒着的」才算正常熄灭态。
        // 只看 powerMode 会踩一个竞态：虚拟屏刚销毁的那一瞬间 SurfaceFlinger 会报
        // Off/Doze（实测 09:57:26 那次就是这样被跳过），而用户明明在用手机。
        // 那时 mWakefulness 仍是 Awake，据此就能区分。
        if (pm === 'Off' || pm === 'Doze') {
          const wk = await this.wakefulness();
          dark = wk !== 'Awake';
        }
      } catch (_) { /* 读不到就按亮屏处理 */ }
      if (dark) {
        return { ...before, restarted: false, method: 'skipped-dark', pidBefore: 0, pidAfter: 0 };
      }
      // SystemUI 反复重启会打断用户，10 分钟内只允许修一次
      const now = Date.now();
      if (this._lastUiRestart && now - this._lastUiRestart < 600_000) {
        return { ...before, restarted: false, method: 'skipped-cooldown', pidBefore: 0, pidAfter: 0 };
      }
      this._lastUiRestart = now;
    }

    const pidBefore = await this.systemUiPid();

    // `<empty>` 只能靠重启 SystemUI 修（2026-12-01 用户 m32536 实测）：
    //   `cmd activity crash --user 0 com.android.systemui` 真能换 pid（4288 → 17667），
    //   SystemUI 重启后导航栏按当前 display 0 重新布局，手势区约 8~10 秒后恢复成
    //   [0,2660][140,2723]|[1124,2660][1264,2723]|[0,2723][1264,2800]；
    //   而 `wm size` 抖一下对这种形态连试三次都毫无变化。
    // 注意用 `cmd activity crash` 而不是 `am crash` —— 后者在 Honor 上 rc=0 但 pid 不变。
    if (before.reason === 'empty-region') {
      try {
        await this.adb.exec(['shell', 'cmd activity crash --user 0 com.android.systemui'], { timeout: 8000 });
      } catch (_) { /* 下面靠 pid + 复检判断有没有真重启 */ }
      for (let i = 0; i < 12; i++) {
        await new Promise((r) => setTimeout(r, 1000));
        const pidNow = await this.systemUiPid();
        if (pidNow && pidNow !== pidBefore) break;
      }
      // 光重启还不够：真机实测重启后 8~10 秒里区域仍是 `<empty>`，
      // 必须再让 WindowManager 下发一次显示尺寸（`wm size` 抖一下）才重算得出来。
      // 2026-12-01 实测：crash → 等 9 秒 → 抖一下 → 3 秒 → 恢复成
      //   [0,2660][140,2723]|[1124,2660][1264,2723]|[0,2723][1264,2800]
      await new Promise((r) => setTimeout(r, 8000));
      const p0 = await this.physicalSize();
      try {
        await this.adb.exec(['shell', 'wm size ' + (p0.width - 64) + 'x' + p0.height], { timeout: 8000 });
        await new Promise((r) => setTimeout(r, 1400));
        await this.adb.exec(['shell', 'wm size reset'], { timeout: 8000 });
      } catch (_) { /* 下一轮再试 */ }
      await new Promise((r) => setTimeout(r, 3000));
      const afterUi = await this.gestureRegion();
      return {
        ...afterUi, restarted: afterUi.ok, method: 'systemui+jiggle',
        pidBefore, pidAfter: await this.systemUiPid(),
      };
    }

    // 越界矩形那种形态：老办法 `wm size` 抖一下（不重启任何进程、不闪状态栏）
    const p = await this.physicalSize();
    try {
      await this.adb.exec(['shell', 'wm size ' + (p.width - 64) + 'x' + p.height], { timeout: 8000 });
      await new Promise((r) => setTimeout(r, 1200));
      await this.adb.exec(['shell', 'wm size reset'], { timeout: 8000 });
    } catch (_) { /* 下一轮再试 */ }
    await new Promise((r) => setTimeout(r, 2500));
    const after = await this.gestureRegion();
    const pidAfter = await this.systemUiPid();
    return { ...after, restarted: before.ok !== after.ok, method: 'wm-size', pidBefore, pidAfter };
  }

  /**
   * 收尾：若手势区真的越界了才修。
   * 每次关掉最后一个窗都该调一次。
   *
   * 2026-11-27：只有 `reason` 明确指出「整块跑到屏幕外」时才修。
   * 读不到窗口（三键导航 / SystemUI 重启中 / 灭屏）一律不动。
   *
   * 2026-11-28：**不再无条件 restore()**。
   * 老实现第一行是 `await this.restore()`，而 restore() 只要 `_off || _userOff`
   * 就调 screenOn() —— `_userOff` 恰恰是「用户自己按了熄屏」才会置上的标记。
   * 于是「点熄屏 → 关窗口 → 屏幕自己亮了」，正是用户 m25023 第 3 条。
   * 用户按了熄屏就是他要的，关窗不该替他撤销；要还屏的场合（退出程序）
   * 走 before-quit 里那条独立路径，那边本来就该点回来。
   *
   * @param {{restore?: boolean}} [opts] 传 restore:true 才还屏（默认不还）
   */
  async settleAfterClose(opts = {}) {
    // 只有明确要求还屏时才点亮。默认保持用户的熄屏状态原样。
    if (opts && opts.restore === true) await this.restore();
    const g = await this.gestureRegion();
    if (g.found === false || g.ok) return { ok: true, gesture: g, repaired: false };
    const fixed = await this.repairGesture();
    return { ok: fixed.ok, gesture: fixed, repaired: true, restarted: fixed.restarted };
  }
}

module.exports = { Screen, SCREEN_OFF_TIMEOUT_KEY };
