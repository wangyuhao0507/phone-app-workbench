'use strict';
// App 清单：包名 → 中文名 + 图标。
//
// 做法：把一小段 Java 代码（tools/icondex/IconDump.java 编成的 wbicons.dex）用
// app_process 跑到手机上，让它**用系统自己的 PackageManager** 取应用名和图标，
// 画成 192×192 的 PNG 再拉回电脑。
//
// 为什么不再自己解析 APK（2026-11-26 重写）：
//   ADB 没有任何命令能直接列出已装 App 的图标。图标是 APK 里的 drawable，自己解析
//   要处理 density 分桶、adaptive icon 两层、vector drawable、颜色资源互相引用、
//   各家 ROM 的私货。上一版为此手写了约一千行 AXML/矢量/颜色解析（apps/icons.js
//   与 apps/vectors.js），虽然最终 168/168 都出了图，但每个新 App 都可能踩到新的
//   边缘情况，非常脆。让系统自己解，这些全部不用管 —— 代价只有一次性把 dex 推上去。
//
// 与上一版的差别：
//   1) 不再需要 aapt2.exe，也不再拼 mini.apk / 抽 resources.arsc；
//   2) 全量扫描从 556 秒降到约 4 秒（dex 在手机上 2.8 秒出完 168 张图 + 拉回 1.6 秒）；
//   3) 清单与图标一次性由系统给出，名字跟着系统语言走（中文就中文）。

const fs = require('fs');
const os = require('os');
const path = require('path');

// 手机侧的固定路径（每次扫描前重建目录，扫完清掉）
const DEX_REMOTE = '/data/local/tmp/wbicons.dex';
const OUT_REMOTE = '/data/local/tmp/wbicons';
const PKGS_REMOTE = '/data/local/tmp/wbicons.pkgs';
const DEX_MAIN = 'IconDump';

// 图标提取逻辑的版本号。改了「怎么取图标 / 怎么命名」之后必须 +1：
// 图标是「一包一文件」缓存的，不清掉的话老用户升级完看到的还是旧图。
//   v2：adaptive 的两层都是位图时也合成（此前直接判失败、只存前景层）
//   v3：前景按「层的最后一张」定，不再按类型挑
//   v4：前景是矢量却转不出 path 时退化成「只画背景层」，不再抛异常
//   v5：颜色归一（#AARRGGBB → #RRGGBB）+ 颜色可以指向颜色 + Android 框架色表
//   v6：改用 app_process + PackageManager 取图（v1~v5 那套手写 AXML 解析全部删除）
//   v7：index.txt 加第五列「兼容性标记」（X/S/N/F），供界面预判能不能装进虚拟屏
const ICON_VERSION = 7;

class AppsError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'AppsError';
    this.code = code;
  }
}

class Apps {
  /**
   * @param {object} opts
   * @param {import('./adb.js').Adb} opts.adb
   * @param {string} [opts.dexPath]    wbicons.dex 路径（默认 vendor/wbicons.dex）
   * @param {string} [opts.stateDir]   缓存目录（默认 exe/state）
   * @param {string} [opts.tmpDir]     临时目录（放包名清单、拉回来的图标）
   * @param {(msg:string)=>void} [opts.log]
   */
  constructor(opts = {}) {
    if (!opts.adb) throw new AppsError('Apps requires an Adb instance', 'no-adb');
    this.adb = opts.adb;
    this.dexPath = opts.dexPath || path.join(__dirname, '..', '..', 'vendor', 'wbicons.dex');
    this.stateDir = opts.stateDir || path.join(__dirname, '..', '..', 'state');
    this.tmpDir = opts.tmpDir || path.join(os.tmpdir(), 'toupping-apps');
    this.iconsDir = path.join(this.stateDir, 'icons');
    this.cachePath = path.join(this.stateDir, 'apps.json');
    // 可选日志回调（主进程传 logLine 进来，单测不传就是空操作）
    this.log = typeof opts.log === 'function' ? opts.log : () => {};

    fs.mkdirSync(this.iconsDir, { recursive: true });
    fs.mkdirSync(this.tmpDir, { recursive: true });

    this._scanning = false;
  }

  // 图标缓存是「一包一文件」，文件名只跟包名有关、跟提取逻辑无关。
  // 改了提取逻辑（ICON_VERSION +1）之后必须把旧的清掉，否则读到旧文件当新图用。
  purgeIcons() {
    let n = 0;
    try {
      for (const f of fs.readdirSync(this.iconsDir)) {
        try { fs.unlinkSync(path.join(this.iconsDir, f)); n++; } catch (_) { /* ignore */ }
      }
    } catch (_) { /* ignore */ }
    return n;
  }

  // ---------------- 手机侧：跑 dex ----------------

  /**
   * 把 dex 与包名清单推上去，跑一遍 IconDump，把结果目录整个拉回本地。
   * @returns {{index:Array<{pkg:string,label:string,version:string,bytes:number}>, dir:string, log:string}}
   */
  async dumpIcons(pkgs, opts = {}) {
    if (!fs.existsSync(this.dexPath)) {
      throw new AppsError('缺少 wbicons.dex：' + this.dexPath
        + '（先跑 exe/tools/icondex/build.bat，或 scripts/准备依赖.ps1）', 'no-dex');
    }

    await this.adb.push(this.dexPath, DEX_REMOTE, { timeout: 60000 });

    // 包名清单：dex 只导这里列出的包。空清单会让它导全部应用，
    // 所以真没包时直接返回，不推空文件。
    if (!pkgs.length) return { index: [], dir: '', log: '' };
    const listFile = path.join(this.tmpDir, 'wbicons.pkgs');
    fs.writeFileSync(listFile, pkgs.join('\n') + '\n');
    await this.adb.push(listFile, PKGS_REMOTE, { timeout: 60000 });

    await this.adb.shell(`rm -rf ${OUT_REMOTE}; mkdir -p ${OUT_REMOTE}`, { timeout: 20000 });

    // app_process + CLASSPATH 是 scrcpy-server 同一条通道，shell(uid 2000) 权限足够
    // 调 PackageManager 读别的包的资源（这也是为什么不用普通 App 去做）。
    const log = await this.adb.shell(
      `CLASSPATH=${DEX_REMOTE} app_process /system/bin ${DEX_MAIN} ${OUT_REMOTE} ${PKGS_REMOTE}`,
      { timeout: opts.timeout || 180000, maxBuffer: 64 << 20 });

    // 整目录拉回本地（168 张 192×192 PNG 约 2.6MB，实测 1.5 秒）
    const stamp = Date.now() + '-' + Math.floor(Math.random() * 1e6);
    const localDir = path.join(this.tmpDir, 'icons-' + stamp);
    fs.mkdirSync(localDir, { recursive: true });
    await this.adb.exec(['pull', OUT_REMOTE, localDir], { timeout: 180000, maxBuffer: 64 << 20 });

    const root = path.join(localDir, path.basename(OUT_REMOTE));
    const indexTxt = path.join(root, 'index.txt');
    const index = fs.existsSync(indexTxt) ? Apps.parseIndex(fs.readFileSync(indexTxt, 'utf8')) : [];
    return { index, dir: root, log: String(log || '') };
  }

  // index.txt 是 TSV 五列：包名 \t 名称 \t 版本名 \t 字节数 \t 兼容性标记
  // （v6 之前只有四列；兼容性标记是后加的，所以按字段数兼容两种写法。）
  //
  // 标记含义（dex 侧 compatFlags 产出）：
  //   X 没有 launcher 入口（点开是空窗口）  S 锁定方向  N 不能缩放  F 强制缩放
  //   - 没问题
  static parseIndex(txt) {
    const out = [];
    for (const raw of String(txt || '').split(/\r?\n/)) {
      if (!raw.trim()) continue;
      const p = raw.split('\t');
      if (p.length < 4) continue;
      const pkg = p[0].trim();
      if (!pkg) continue;
      // 五列时最后一列是标记、倒数第二列是字节数；四列时最后一列就是字节数
      const hasCompat = p.length >= 5;
      const compat = hasCompat ? String(p[p.length - 1] || '').trim() : '-';
      const bytesIdx = hasCompat ? p.length - 2 : p.length - 1;
      const bytes = Number(p[bytesIdx]);
      out.push({
        pkg,
        label: p[1] || '',
        version: p[2] || '',
        bytes: Number.isFinite(bytes) ? bytes : 0,
        compat: compat === '' ? '-' : compat,
        // 拆成布尔量，界面不用再认识那套字母
        noLauncher: compat.includes('X'),
        fixedOrientation: compat.includes('S'),
        notResizeable: compat.includes('N'),
        forcedResize: compat.includes('F'),
      });
    }
    return out;
  }

  // 把拉回来的 PNG 搬到 icons 目录，返回 { [pkg]: 文件名 }
  ingestIcons(dir, index) {
    const map = {};
    if (!dir) return map;
    for (const it of index) {
      // 包名已经过 dex 侧白名单过滤（[A-Za-z0-9._]+），这里再挡一次路径穿越
      if (!/^[A-Za-z0-9._]+$/.test(it.pkg)) continue;
      const src = path.join(dir, it.pkg + '.png');
      if (!fs.existsSync(src)) continue;
      const name = it.pkg + '.png';
      try {
        fs.copyFileSync(src, path.join(this.iconsDir, name));
        map[it.pkg] = name;
      } catch (_) { /* 单张失败不影响整批 */ }
    }
    return map;
  }

  // ---------------- 全量扫描 ----------------

  /**
   * 扫全部第三方 App。扫完写缓存。
   * @param {(p:{done:number,total:number,app:object}) => void} [onProgress]
   * @param {object} [opts] { force: 重扫 }
   */
  async scan(onProgress, opts = {}) {
    if (this._scanning) throw new AppsError('scan already running', 'busy');
    if (!opts.force && this.loadCache()) {
      const cached = this._cache.apps;
      if (cached && cached.length) {
        // 缓存命中不再逐条回调：168 条进度打到界面上没有意义。
        return { apps: cached, total: cached.length, cached: true };
      }
    }

    this._scanning = true;
    try {
      // 图标提取逻辑升级过（ICON_VERSION 变了）就必须把旧图标一起清掉 ——
      // 注意这里**不能只依赖 loadCache() 设的 _staleIcons**：手动「重新扫描」
      // 走的是 force 分支，根本不会读缓存，于是 purge 不发生，读到的还是旧图，
      // 这次重扫就白跑了（v1~v5 时代实测踩过）。
      if (this._staleIcons || this.cacheVersionOnDisk() !== ICON_VERSION) {
        const n = this.purgeIcons();
        if (n) this.log(`图标提取逻辑升级过，已清掉 ${n} 个旧图标并重抽`);
        this._staleIcons = false;
      }

      let pkgs = [];
      try {
        const out = await this.adb.shell('pm list packages -3 --user 0');
        pkgs = String(out).split(/\r?\n/).map((l) => l.replace(/^package:/, '').trim()).filter(Boolean);
      } catch (_) { /* 设备掉线 → 空结果 */ }

      if (!pkgs.length) {
        this._cache = { at: Date.now(), baseVersion: ICON_VERSION, apps: [] };
        fs.writeFileSync(this.cachePath, JSON.stringify(this._cache, null, 2));
        return { apps: [], total: 0, cached: false };
      }

      const { index, dir } = await this.dumpIcons(pkgs);
      const iconMap = this.ingestIcons(dir, index);

      // 清单以 index.txt 为准（它带系统给的名称）；dex 漏掉的包用包名兜底
      const byPkg = new Map();
      for (const it of index) byPkg.set(it.pkg, it);

      const apps = [];
      let done = 0;
      for (const pkg of pkgs) {
        const it = byPkg.get(pkg);
        const app = {
          pkg,
          label: (it && it.label) || pkg,
          icon: iconMap[pkg] || null,
          version: (it && it.version) || '',
          // 保留字段：旧版从 badging 拿启动 Activity，现在 dex 不提供，
          // 渲染进程也没用到它（虚拟屏起 App 走 START_APP 控制消息）。
          activity: '',
          ok: !!(it && it.bytes > 0),
          reason: it && it.bytes > 0 ? undefined : 'no-icon',
          // 兼容性标记（docs/PC模式-对照与借鉴.md §2.5「三档 App 兼容降级」）。
          // 界面据此在开窗前给一句准话，而不是让用户对着空窗口猜。
          compat: (it && it.compat) || '-',
          noLauncher: !!(it && it.noLauncher),
          fixedOrientation: !!(it && it.fixedOrientation),
          notResizeable: !!(it && it.notResizeable),
          forcedResize: !!(it && it.forcedResize),
        };
        apps.push(app);
        done++;
        if (onProgress) onProgress({ done, total: pkgs.length, app });
      }

      // 拉回来的临时目录用完就删（里面是另一份 168 张图）
      try { fs.rmSync(path.dirname(dir), { recursive: true, force: true }); } catch (_) { /* ignore */ }

      this._cache = { at: Date.now(), baseVersion: ICON_VERSION, apps };
      fs.writeFileSync(this.cachePath, JSON.stringify(this._cache, null, 2));
      return { apps, total: apps.length, cached: false };
    } finally {
      this._scanning = false;
      // 手机侧那份用完删掉：dex 留着下次直接用，导出目录 2.6MB 不留
      try { await this.adb.shell(`rm -rf ${OUT_REMOTE}`, { timeout: 15000 }); } catch (_) { /* ignore */ }
    }
  }

  loadCache() {
    this._staleIcons = false;
    try {
      this._cache = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
      // 图标提取逻辑升级过：cache 里记的版本对不上就当成没缓存，
      // 让下一次扫描重抽图标 —— 否则老用户升级完看到的还是旧图。
      if ((this._cache.baseVersion || 0) !== ICON_VERSION) {
        this._staleIcons = true;
        return false;
      }
      return true;
    } catch (_) {
      return false;
    }
  }

  listCached() {
    if (!this._cache) this.loadCache();
    return (this._cache && this._cache.apps) || [];
  }

  // 磁盘上那份缓存记的图标版本（读不到 / 没有这个字段都算 0）
  cacheVersionOnDisk() {
    try {
      const j = JSON.parse(fs.readFileSync(this.cachePath, 'utf8'));
      return j.baseVersion || 0;
    } catch (_) {
      return 0;
    }
  }

  iconUrl(pkg, app) {
    if (!app || !app.icon) return null;
    return path.join(this.iconsDir, app.icon);
  }
}

module.exports = { Apps, AppsError, ICON_VERSION };
