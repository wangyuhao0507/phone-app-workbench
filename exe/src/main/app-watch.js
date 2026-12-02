'use strict';
// 判断「我们正在投的那个 App 是不是被手机抢走了」。
//
// 实测（2026-12-02，Honor PPG-AN00 / Android 17）：
// 同一个 App 默认只有一份任务。从手机桌面启动它时，系统会把那份任务整个搬到
// display 0（`am start` 的提示原文就是
// "Activity not started, intent has been delivered to currently running
//  top-most instance."），我们那块虚拟屏随即退回 SecondaryDisplayLauncher，
// 窗口里的帧数停住、画面停在静止壁纸。用户看到的是「投屏坏了」，其实是安卓
// 的「一个 App 一份任务」在起作用。
//
// 判据不能只看「本会话的 top 不是这个包」——用户完全可以在这个窗口里点链接
// 跳去浏览器，那也是「top 不是它」但与他无关。真正说明「被手机抢走」的是：
// **手机上（display 0）前台正是这个包，而本会话那块屏上已经不是它。**

/**
 * 解析 `dumpsys activity activities`，返回 Map<displayId, 顶层包名>。
 *
 * 输出按 `Display #N (activities from top to bottom):` 分段；每段的
 * `topResumedActivity=ActivityRecord{... u0 com.foo/.Bar t123}` 才是当前
 * 前台（`mLastPausedActivity` 排在它前面，别用正则抓第一处 ActivityRecord）。
 */
function parseTops(raw) {
  const out = new Map();
  const str = String(raw || '');
  const re = /Display #(\d+)[^\n]*\n([\s\S]*?)(?=\nDisplay #|\n*$)/g;
  let m;
  while ((m = re.exec(str))) {
    const id = Number(m[1]);
    const seg = m[2];
    const t = /topResumedActivity=[^\n]*?\su\d+\s([A-Za-z0-9_.]+)\//.exec(seg);
    if (t) out.set(id, t[1]);
  }
  return out;
}

/** 手机上（display 0）此刻前台是不是这个包。 */
function onPhoneMain(tops, pkg) {
  if (!pkg) return false;
  return tops.get(0) === pkg;
}

class AppWatcher {
  /**
   * @param {{adb: object, sessions: () => Array, intervalMs?: number,
   *          onTaken?: (info: {id: string, pkg: string, taken: boolean}) => void,
   *          isLocked?: () => boolean, log?: Function}} opts
   */
  constructor(opts = {}) {
    this.adb = opts.adb;
    this.sessions = typeof opts.sessions === 'function' ? opts.sessions : () => [];
    this.intervalMs = Number(opts.intervalMs) || 8000;
    this.onTaken = typeof opts.onTaken === 'function' ? opts.onTaken : () => {};
    this.isLocked = typeof opts.isLocked === 'function' ? opts.isLocked : () => false;
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.timer = null;
    this.busy = false;
    this.state = new Map(); // id -> taken
    this.lastTops = new Map();
  }

  start() {
    if (this.timer) return;
    this.timer = setInterval(() => { this.tick().catch(() => {}); }, this.intervalMs);
    if (this.timer.unref) this.timer.unref();
  }

  stop() {
    if (this.timer) { clearInterval(this.timer); this.timer = null; }
  }

  reset() {
    this.state.clear();
    this.lastTops.clear();
  }

  /**
   * 这个包现在是不是在手机主屏上。
   *
   * 用户 m35338 的规则：「哪里点击 app 哪里就运行」。所以在电脑上点一个
   * App 时，如果它正占着手机主屏，就先把手机上那份关掉（force-stop），
   * 再在虚拟屏上启动 —— 否则 `am start` 只会把意图交给手机上那份，
   * 我们窗口里开出来是空的。
   *
   * 拿不到数据时返回 false（宁可不动，也不乱杀用户手机上的 App）。
   */
  isOnPhoneMain(pkg) {
    if (!pkg || !this.lastTops || !this.lastTops.size) return false;
    return this.lastTops.get(0) === pkg;
  }

  /** 同步查一次（给「点 App 就开」那条路径用，最多等 timeoutMs）。 */
  async topsNow(timeoutMs = 4000) {
    if (this.busy) return this.lastTops;
    this.busy = true;
    try {
      const raw = await this.adb.shell('dumpsys activity activities', { timeout: timeoutMs });
      const str = raw && typeof raw === 'object' && 'stdout' in raw ? raw.stdout : raw;
      this.lastTops = parseTops(str);
      return this.lastTops;
    } catch (_) {
      return this.lastTops;
    } finally {
      this.busy = false;
    }
  }

  /**
   * 查一次。手机锁着屏时**不查**：实测这台 Honor 锁屏后 `dumpsys activity`
   * 会一直挂住不返回（180 秒都没出结果），轮询会把主进程拖住。
   */
  async tick() {
    if (this.busy) return null;
    try { if (this.isLocked() === true) return null; } catch (_) { /* 查不到就继续 */ }
    if (!this.adb || !this.adb.serial) return null;
    const list = this.sessions() || [];
    if (!list.length) return null;

    this.busy = true;
    try {
      const raw = await this.adb.shell('dumpsys activity activities', { timeout: 5000 });
      const str = raw && typeof raw === 'object' && 'stdout' in raw ? raw.stdout : raw;
      const tops = parseTops(str);
      this.lastTops = tops;
      const out = [];
      for (const s of list) {
        if (!s || !Number.isInteger(s.displayId) || !s.pkg) continue;
        const taken = onPhoneMain(tops, s.pkg) && tops.get(s.displayId) !== s.pkg;
        const was = this.state.get(s.id) === true;
        if (taken && !was) {
          this.state.set(s.id, true);
          this.onTaken({ id: s.id, pkg: s.pkg, taken: true });
          out.push({ id: s.id, taken: true });
        } else if (!taken && was) {
          this.state.set(s.id, false);
          this.onTaken({ id: s.id, pkg: s.pkg, taken: false });
          out.push({ id: s.id, taken: false });
        }
      }
      return { tops: [...tops.entries()], changed: out };
    } finally {
      this.busy = false;
    }
  }
}

module.exports = { parseTops, onPhoneMain, AppWatcher };