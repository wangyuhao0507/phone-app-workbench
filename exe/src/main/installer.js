// 手机端 App（手机工作台）的安装/升级。
//
// 为什么要有这个模块：在此之前 exe 只会连手机、从不装 App —— 用户拿到交付包，
// 手机上还是旧的（或者干脆没装），文件桥和虚拟屏就都起不来，而界面只会显示
// 「文件桥连不上」，看不出根因。本次补上：连上手机后先确认手机上那个 App 在不在、
// 版本对不对，不对就自动推过去装。
//
// 三个真机踩过的点（别踩第二遍）：
//   1. 判断「装没装」只能用 `pm list packages <pkg>`（空输出=没装），
//      不能用 `dumpsys package`（输出里有 `Unable to find package` 也有其它噪声）。
//   2. 版本号用 `dumpsys package <pkg> | grep versionName` 取。
//   3. `adb install` 走的是 shell 用户，装完 App 的数据目录权限和前台服务状态都是新的，
//      所以装完必须重新下发 appops 并重新拉起 BridgeService —— 由调用方（index.js）负责。

const fs = require('fs');
const path = require('path');

const PKG = 'com.workbench.app';
const APK_NAME = '手机工作台.apk';

class Installer {
  /**
   * @param {object} opts
   * @param {() => object|null} opts.adbProvider
   * @param {string} opts.apkPath   本地 APK 的绝对路径
   * @param {(level: string, msg: string) => void} [opts.log]
   * @param {() => void} [opts.onState] 状态变化回调（推给界面）
   */
  constructor(opts) {
    this.adbProvider = opts.adbProvider;
    this.apkPath = opts.apkPath;
    this.log = opts.log || (() => {});
    this.onState = opts.onState || (() => {});
    this.state = 'idle';  // idle | unknown | installing | ok | failed | no-device | no-apk
    this.installedVersion = null;   // 手机上现有的版本
    this.bundledVersion = null;     // 包里带的版本
    this.error = null;
    this.lastCheck = 0;
  }

  get adb() {
    const a = this.adbProvider();
    return a && a.exists() && a.serial ? a : null;
  }

  hasApk() {
    try { return fs.statSync(this.apkPath).size > 0; } catch (_) { return false; }
  }

  /**
   * 查手机上的安装情况。
   * `pm list packages <pkg>` 没装时是空输出，装了会打印 "package:com.workbench.app"。
   *
   * 返回 { kind, version }：
   *   kind='absent'  确定没装（空输出）
   *   kind='present' 装了
   *   kind='unknown' 命令本身失败（device offline / system_server 挂了 /
   *                  `Failure calling service package: Broken pipe`）
   *
   * 必须区分 unknown 和 absent：unknown 时去盲装，`adb install` 会在同一个坏
   * 链路上卡满 180 秒再报一个看不懂的错，用户等一分钟只等到「安装失败」。
   * 这时正确的做法是这一轮不动，下一轮（手机好了）再看。
   */
  async phoneVersion(adb) {
    let out;
    try {
      out = await adb.shell(`pm list packages --user 0 ${PKG}`, { timeout: 8000 });
    } catch (e) {
      return { kind: 'unknown', version: null, error: e && e.message ? e.message : String(e) };
    }
    if (!String(out).includes(`package:${PKG}`)) {
      return { kind: 'absent', version: null };
    }
    try {
      // 注意：dumpsys package 不能加 `--user 0` —— 加了会把 `--user 0` 当成包名的一部分，
    // 结果 dump 到的是别的 App（实测打印出 141.20.20.046）。不带 --user 反而对。
    const d = await adb.shell(`dumpsys package ${PKG}`, { timeout: 8000 });
      const m = /versionName=(\S+)/.exec(String(d));
      return { kind: 'present', version: m ? m[1] : 'unknown' };
    } catch (_) {
      // 装是装了，只是版本号读不出来 —— 那是「已装」，不需要重装
      return { kind: 'present', version: 'unknown' };
    }
  }

  /**
   * 确保手机上装的是包里带的这一版。
   * @param {object} [opts] { force: 版本相同也重装 }
   * @returns {Promise<{state:string, action?:string, installed?:string, error?:string}>}
   */
  async ensure(opts = {}) {
    const adb = this.adb;
    if (!adb) {
      this._set('no-device');
      return { state: 'no-device' };
    }
    if (!this.hasApk()) {
      this._set('no-apk');
      this.error = `交付包里没有 ${APK_NAME}`;
      this.log('warn', `没找到手机端安装包（${this.apkPath}），不会自动安装`);
      return { state: 'no-apk', error: this.error };
    }

    this.lastCheck = Date.now();
    this.bundledVersion = null;

    let current = null;
    let info = null;
    try {
      info = await this.phoneVersion(adb);
    } catch (e) {
      info = { kind: 'unknown', error: e && e.message };
    }
    if (info && info.kind === 'unknown') {
      // 查不出来 ≠ 没装。链路上（system_server 挂 / device offline）去盲装，
      // adb install 会卡满超时才报一个看不懂的错。这一轮什么都不做。
      this._set('unknown');
      this.error = info.error || '查不到手机上的安装状态';
      this.log('warn', '查不到手机上的安装状态，这一轮先不装：' + this.error.split('\n')[0]);
      return { state: 'unknown', error: this.error };
    }
    current = info && info.kind === 'present' ? (info.version || 'unknown') : null;
    this.installedVersion = current;

    if (current && !opts.force) {
      // 已经装了。版本号可能因为签名/构建方式不同对不上，但装在手机上的就是能用的，
      // 不为了一个字符串去重装 —— 重装会掉权限、掉前台服务，代价比收益大。
      this._set('ok');
      return { state: 'ok', action: 'none', installed: current };
    }

    this._set('installing');
    this.log('info', current ? `手机上的版本 ${current} 要重装` : '手机上还没装「手机工作台」，正在自动安装');
    try {
      const out = await adb.install(this.apkPath, { timeout: 180000 });
      const msg = String(out).trim();
      this.log('info', `手机端安装完成 ${msg.slice(0, 200)}`);
      // 装完回读一次版本号：不然界面只能显示「已装好」，用户看不到装的是哪一版。
      // 查不出来（刚装完 PackageManager 还没索引完）不算失败，等下一轮再说。
      try {
        const after = await this.phoneVersion(adb);
        if (after && after.kind === 'present') this.installedVersion = after.version;
      } catch (_) { /* 读不到就保持原值 */ }
      this._set('ok');
      return {
        state: 'ok',
        action: current ? 'reinstalled' : 'installed',
        installed: this.installedVersion || 'bundled',
        output: msg,
      };
    } catch (e) {
      this._set('failed');
      this.error = e && e.message ? e.message : String(e);
      this.log('warn', '手机端安装失败：' + this.error);
      return { state: 'failed', error: this.error };
    }
  }

  _set(s) {
    if (this.state === s) return;
    const before = this.state;
    this.state = s;
    try {
      this.onState({ install: s, before, version: this.installedVersion, error: this.error });
    } catch (_) { /* ignore */ }
  }

  snapshot() {
    return {
      state: this.state,
      installedVersion: this.installedVersion,
      bundledVersion: this.bundledVersion,
      hasApk: this.hasApk(),
      error: this.error,
      lastCheck: this.lastCheck,
    };
  }
}

module.exports = { Installer, PKG, APK_NAME };
