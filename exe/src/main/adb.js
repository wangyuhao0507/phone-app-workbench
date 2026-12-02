'use strict';
// adb 封装：设备发现、forward、服务端拉起
// 规格 §6.1：exe 自带 adb，默认独立服务端口 5038，避免与系统 adb 互踢；设置里可切回 5037。

const { execFile, execFileSync, spawn, spawnSync } = require('child_process');
const path = require('path');
const fs = require('fs');
const { parseMdnsServices } = require('./phone-pick.js');

const DEFAULT_ADB = process.env.ADB_PATH
  || path.join(__dirname, '..', '..', 'vendor', 'adb', 'adb.exe');

const DEFAULT_SERVER_PORT = 5038;
const DEVICE_POLL_MS = 3000;

class AdbError extends Error {
  constructor(message, code, stderr) {
    super(message);
    this.name = 'AdbError';
    this.code = code;
    this.stderr = stderr;
  }
}

class Adb {
  constructor(opts = {}) {
    this.adbPath = opts.adbPath || DEFAULT_ADB;
    this.serverPort = opts.serverPort || DEFAULT_SERVER_PORT;
    this.serial = opts.serial || null;
    this._env = { ...process.env, ANDROID_ADB_SERVER_PORT: String(this.serverPort) };
    // 不要继承别的工具设的 ANDROID_SERIAL，会干扰 -s 的显式指定
    delete this._env.ANDROID_SERIAL;
  }

  exists() {
    return fs.existsSync(this.adbPath);
  }

  _args(args, serial) {
    const s = serial || this.serial;
    return s ? ['-s', s, ...args] : args.slice();
  }

  // 同步执行（短命令）
  sync(args, opts = {}) {
    const finalArgs = this._args(args, opts.serial);
    try {
      return execFileSync(this.adbPath, finalArgs, {
        encoding: 'utf8',
        maxBuffer: opts.maxBuffer || (64 << 20),
        timeout: opts.timeout || 30000,
        stdio: ['ignore', 'pipe', 'pipe'],
        env: this._env,
      });
    } catch (e) {
      throw new AdbError(
        'adb ' + finalArgs.join(' ') + ' failed: ' + (e.stderr || e.message),
        e.status, e.stderr);
    }
  }

  // 异步执行
  exec(args, opts = {}) {
    const finalArgs = this._args(args, opts.serial);
    return new Promise((resolve, reject) => {
      execFile(this.adbPath, finalArgs, {
        encoding: 'utf8',
        maxBuffer: opts.maxBuffer || (192 << 20),
        timeout: opts.timeout || 30000,
        env: this._env,
        windowsHide: true,
      }, (err, stdout, stderr) => {
        if (err) reject(new AdbError('adb ' + finalArgs.join(' ') + ': ' + (stderr || err.message), err.code, stderr));
        else resolve(stdout);
      });
    });
  }

  // spawn 长进程（scrcpy-server / app_process）
  spawnDetached(args, opts = {}) {
    const finalArgs = this._args(args, opts.serial);
    return spawn(this.adbPath, finalArgs, {
      stdio: opts.stdio || ['ignore', 'pipe', 'pipe'],
      env: this._env,
      windowsHide: true,
    });
  }

  // adb devices -l → [{serial, state, model, device, transportId, isWireless, isEmulator}]
  //
  // 同步版：IPC 处理里那句「有没有设备」用它，一次调用几十毫秒、不挡事。
  // 每 3 秒轮询的自动重连**不能**用它 —— execFileSync 会把整个主进程（包括
  // 所有窗口的 IPC 和视频数据转发）按住，adb 一慢就是几百毫秒的卡顿。
  // 轮询走下面的 devicesAsync()。
  devices() {
    const out = this.sync(['devices', '-l'], { timeout: 15000 });
    return Adb.parseDevices(out);
  }

  // 异步版：给轮询用。同一份解析逻辑，只是不阻塞主进程。
  async devicesAsync(opts = {}) {
    const out = await this.exec(['devices', '-l'], { timeout: 15000, ...opts });
    return Adb.parseDevices(out);
  }

  static parseDevices(out) {
    const list = [];
    for (const raw of out.split(/\r?\n/)) {
      const line = raw.trim();
      if (!line || line.startsWith('List of devices')) continue;
      // 注意：serial 里可能带空格 —— 无线调试的 mDNS 名形如
      // "adb-<phone-serial>-fj7pns (2)._adb-tls-connect._tcp"（同一台机器
      // 有两条记录时会带 " (2)"）。按空白切列会把 serial 截断成
      // "adb-<phone-serial>-fj7pns"、把 state 读成 "(2)._adb-tls-connect._tcp"，
      // 于是这台真机被当成"离线"而从列表里筛掉。改为按 state 关键词定位。
      const m = /^(.*?)\s+(device|offline|unauthorized|bootloader|recovery|sideload|host|rescue|no permissions)\b\s*(.*)$/.exec(line);
      let serial;
      let state;
      let rest;
      if (m) {
        serial = m[1].trim();
        state = m[2];
        rest = m[3] || '';
      } else {
        // 兜底：认不出 state 关键词时仍按空白切（例如未来的新状态）
        const cols = line.split(/\s+/);
        serial = cols[0];
        state = cols[1] || '';
        rest = cols.slice(2).join(' ');
      }
      const modelM = /model:(\S+)/.exec(rest);
      const deviceM = /device:(\S+)/.exec(rest);
      const transportM = /transport_id:(\S+)/.exec(rest);
      list.push({
        serial,
        state,
        model: modelM ? modelM[1].replace(/_/g, ' ') : null,
        device: deviceM ? deviceM[1] : null,
        transportId: transportM ? Number(transportM[1]) : null,
        // Android 11+ 无线调试的 mDNS 名里带 _adb-tls-connect
        isWireless: /_adb-tls-connect|_adb-tls-pairing|:\d+$/.test(serial),
        isEmulator: /^emulator-/.test(serial),
        online: state === 'device',
      });
    }
    return list;
  }

  // 规格 §6.1：按 model 去重，同一台手机取第一条
  pickPhone(devices) {
    const seen = new Set();
    const out = [];
    for (const d of devices || this.devices()) {
      if (!d.online) continue;
      const key = d.model || d.serial;
      if (seen.has(key)) continue;
      seen.add(key);
      out.push(d);
    }
    return out;
  }

  // adb forward tcp:0 localabstract:name → 返回实际分配的本地端口
  async forwardTcp0(remote, opts = {}) {
    const out = await this.exec(['forward', 'tcp:0', remote], opts);
    const port = Number(String(out).trim());
    if (!Number.isInteger(port) || port <= 0) {
      throw new AdbError('cannot parse forward port from: ' + JSON.stringify(out));
    }
    return port;
  }

  async forwardList(opts = {}) {
    const out = await this.exec(['forward', '--list'], opts);
    return out.split(/\r?\n/).map((s) => s.trim()).filter(Boolean).map((line) => {
      const [serial, local, remote] = line.split(/\s+/);
      return { serial, local, remote };
    });
  }

  async forwardRemoveLocal(port, opts = {}) {
    await this.exec(['forward', '--remove', 'tcp:' + port], opts);
  }

  async forwardRemoveAll(opts = {}) {
    await this.exec(['forward', '--remove-all'], opts);
  }

  async push(localPath, remotePath, opts = {}) {
    return this.exec(['push', localPath, remotePath], { timeout: 120000, ...opts });
  }

  async install(localApk, opts = {}) {
    return this.exec(['install', '-r', '-t', localApk], { timeout: 180000, ...opts });
  }

  async shell(cmd, opts = {}) {
    return this.exec(['shell', cmd], opts);
  }

  async connect(hostPort, opts = {}) {
    return this.exec(['connect', hostPort], { timeout: 20000, ...opts });
  }

  // 无线调试配对（Android 11+：设置里点「使用配对码配对设备」拿到 ip:port + 6 位码）
  async pair(hostPort, code, opts = {}) {
    return this.exec(['pair', hostPort, String(code)], { timeout: 30000, ...opts });
  }

  async disconnect(hostPort, opts = {}) {
    return this.exec(['disconnect', hostPort], opts);
  }

  /**
   * Android 11+ 的无线调试会在局域网里用 mDNS 广播自己：
   * `_adb._tcp`（直连端口，通常是 5555）和 `_adb-tls-connect._tcp`（无线调试端口）。
   *
   * 手机换 IP 之后记住的旧地址就永久作废了，但 mDNS 名字（adb-AVAY…）不变 ——
   * 这是唯一能自己把手机找回来的途径。实测：手机 DHCP 从 .9 换到 .7，
   * 死磕记住的 .9 永远连不上，`adb mdns services` 立刻就能报出新地址。
   */
  async mdnsServices(opts = {}) {
    const out = await this.exec(['mdns', 'services'], { timeout: 8000, ...opts });
    // 解析放在 phone-pick.js 里（纯函数、有单测）：列之间是制表符，
    // 服务名本身可能带空格（同一台机器的第二条记录形如 "adb-XXX (2)"）。
    return parseMdnsServices(out);
  }

  async tcpip(port, opts = {}) {
    return this.exec(['tcpip', String(port)], { timeout: 20000, ...opts });
  }

  // 切回有线（规格 §6.1「通道可用时提供『切回有线』按钮，执行 adb usb」）
  async usb(opts = {}) {
    return this.exec(['usb'], { timeout: 20000, ...opts });
  }

  // 系统 ping（规格 §6.1 安全规则：只有系统 ping 能连通手机 IP 时才允许切无线）
  //
  // 必须用系统 ping.exe 而不是 adb shell 里 ping —— 切无线之前 adb 通的是 USB，
  // 用 adb shell ping 只能证明「手机自己能通它自己」，证明不了电脑能不能到手机。
  ping(ip, timeoutMs = 2500) {
    try {
      const r = spawnSync('ping.exe', ['-n', '1', '-w', String(timeoutMs), ip], {
        stdio: 'ignore', windowsHide: true, timeout: timeoutMs + 1500,
      });
      return r.status === 0;
    } catch (_) {
      return false;
    }
  }

  // 取手机 WiFi IP（优先 wlan0）
  async wifiIp(opts = {}) {
    try {
      const out = await this.exec(['shell', 'ip -f inet addr show wlan0'], opts);
      const m = /inet\s+(\d+\.\d+\.\d+\.\d+)/.exec(out);
      if (m) return m[1];
    } catch (_) { /* ignore */ }
    try {
      const out = await this.exec(['shell', 'ip route'], opts);
      const m = /src\s+(\d+\.\d+\.\d+\.\d+)/.exec(out);
      if (m) return m[1];
    } catch (_) { /* ignore */ }
    return null;
  }

  async model(opts = {}) {
    try { return (await this.exec(['shell', 'getprop ro.product.model'], opts)).trim(); }
    catch (_) { return null; }
  }

  async sdkLevel(opts = {}) {
    try { return Number((await this.exec(['shell', 'getprop ro.build.version.sdk'], opts)).trim()); }
    catch (_) { return null; }
  }

  async battery(opts = {}) {
    try {
      const out = await this.exec(['shell', 'dumpsys battery'], opts);
      const level = /level:\s*(\d+)/.exec(out);
      const charging = /(?:AC|USB|Wireless) powered:\s*true/.test(out) || /status:\s*2/.test(out);
      return { level: level ? Number(level[1]) : null, charging };
    } catch (_) { return { level: null, charging: false }; }
  }

  killServer() {
    try {
      execFileSync(this.adbPath, ['kill-server'], { stdio: 'ignore', env: this._env, windowsHide: true });
      return true;
    } catch (_) { return false; }
  }

  /**
   * 把 adb 服务端重新拉起来。
   *
   * 这台 Honor 会出现「adb 卡死」：`devices` 里还显示 device，但任何 `shell`
   * 几十秒不返回，只能由用户去手机上把「无线调试」关再开。kill-server 之后
   * 再 `start-server` 能把大部分僵住的状态清掉（用户 m35564 要的「清理缓存
   * 再重连」里最重要的那一步）。
   */
  startServer() {
    try {
      const out = execFileSync(this.adbPath, ['start-server'], {
        encoding: 'utf8', env: this._env, windowsHide: true, timeout: 30000,
      });
      return { ok: true, out: String(out || '').trim() };
    } catch (e) {
      return { ok: false, error: e && e.message };
    }
  }
}

// scrcpy socket 名：scid===-1 → "scrcpy"；否则 scrcpy_%08x（小写）
function scrcpySocketName(scid) {
  if (scid === -1 || scid === null || scid === undefined) return 'scrcpy';
  return 'scrcpy_' + (scid >>> 0).toString(16).padStart(8, '0');
}

// 服务端启动参数（规格 §8.1，顺序与 Java Options.parse 的键名一致）
function serverArgs(opts) {
  const {
    scid, version = '5.0.1', logLevel = 'info',
    video = true, audio = false, control = true,
    tunnelForward = true,
    videoBitRate = 4000000, maxFps = 40,
    // 音频（规格 §R2「可选的单路音频」）
    //
    // 服务端默认 audio=true / audio_codec=opus / audio_source=output，
    // 但我们只在用户显式打开某一路音频时才传 true：多开三四个窗口时
    // 每路都去抢 AudioRecord 会互相打断（AudioPlaybackCapture 的
    // AudioMixingRule 是进程级独占的）。
    audioCodec = 'opus',
    audioSource = 'output',
    audioBitRate = 128000,
    maxSize = 1560, newDisplay = null,
    vdSystemDecorations = false, vdDestroyContent = true,
    displayImePolicy = 'local', keepActive = true,
    sendDeviceMeta = true, sendFrameMeta = true, sendDummyByte = true, sendStreamMeta = true,
    // 建会话时**不要**顺手把手机屏幕点亮（对应 scrcpy 的 --no-power-on）。
    //
    // 2026-11-28 用户 m25023 第 2 条：「你在后台运行修改的时候为什么我的手机
    // 界面也会变动？」—— 就是这一项。服务端默认 power_on=true，会在每次
    // new_display 启动 session 前把物理屏点亮（屏幕黑着时用户会看到手机自己亮）。
    // 我们做虚拟屏投屏，物理屏亮不亮与出帧毫无关系（实测熄屏时虚拟屏照常
    // 合成出帧），所以默认关掉。真要亮屏有两条独立路径：
    //   ①用户点「亮屏」按钮 → handle('power:display', true) → screenOn()
    //   ②keepAliveTick() 发现手机自己睡了且不出帧 → ensureAwake()
    powerOn = false,
    // 横屏 / 旋转（CarPlus 的「横屏」「调整屏幕大小」对应这两项）
    captureOrientation = null,
    angle = null,
    flexDisplay = false,
    // 熄屏时不依赖切断显示电源，这两项保持默认即可
    stayAwake = null,
    screenOffTimeout = null,
  } = opts;

  const args = [version];
  if (scid !== undefined && scid !== null) args.push('scid=' + (scid >>> 0).toString(16));
  args.push('log_level=' + logLevel);
  args.push('tunnel_forward=' + tunnelForward);
  args.push('video=' + video);
  args.push('audio=' + audio);
  if (audio) {
    // 只在开音频时才带这三项。取值见服务端 AudioCodec / AudioSource：
    //   opus|aac|flac|raw ；output|mic|playback|mic-unprocessed|...
    // output = REMOTE_SUBMIX（抓全系统输出，最稳）；
    // playback = Android 13+ 的 AudioPlaybackCapture，能按 App 过滤但需要 API 33。
    args.push('audio_codec=' + audioCodec);
    args.push('audio_source=' + audioSource);
    args.push('audio_bit_rate=' + audioBitRate);
  }
  args.push('control=' + control);
  if (video) {
    args.push('video_codec=h264');
    args.push('video_bit_rate=' + videoBitRate);
    args.push('max_fps=' + maxFps);
    // max_size=0 在服务端表示「不限制」（Size.constrain 里判 maxSize > 0），
    // 也就是按虚拟屏原始分辨率出帧。不传这个参数时服务端默认 0，效果一样，
    // 这里显式写出来便于日志排查。
    args.push('max_size=' + maxSize);
  }
  if (newDisplay) args.push('new_display=' + newDisplay);
  // 采集方向恒为 0（不旋转）。横屏靠 new_display 造一块真横屏虚拟屏，
  // 不能靠这里旋转采集 —— 原因见下方 captureOrientationArg 的实测记录。
  if (captureOrientation) args.push('capture_orientation=' + captureOrientation);
  if (angle !== null && angle !== undefined && angle !== '') args.push('angle=' + angle);
  if (flexDisplay) args.push('flex_display=true');
  if (screenOffTimeout !== null && screenOffTimeout !== undefined) {
    args.push('screen_off_timeout=' + screenOffTimeout);
  }
  if (stayAwake !== null && stayAwake !== undefined) args.push('stay_awake=' + stayAwake);
  args.push('vd_system_decorations=' + vdSystemDecorations);
  args.push('vd_destroy_content=' + vdDestroyContent);
  args.push('display_ime_policy=' + displayImePolicy);
  args.push('keep_active=' + keepActive);
  args.push('power_on=' + powerOn);
  args.push('send_device_meta=' + sendDeviceMeta);
  args.push('send_frame_meta=' + sendFrameMeta);
  args.push('send_dummy_byte=' + sendDummyByte);
  args.push('send_stream_meta=' + sendStreamMeta);
  return args;
}

// 虚拟屏尺寸的 new_display 值。
//
// 关键（实测）：虚拟屏尺寸与物理屏不一致时，SystemUI 会把 displayId=0 的
// GestureNavBottom.touchableRegion 按虚拟屏尺寸重算并写死，关窗后不恢复，
// 用户表现就是「返回手势、上滑回桌面全失效」。
//   物理屏 1264x2800 → 传 720x1560 必坏；传 "" 或 1264x2800 都正常。
// 所以默认 follow：只传 dpi（或什么都不传），宽高由服务端取主屏尺寸。
//
// @param {object} o
//   mode        'follow' | 'custom'
//   width/height/dpi   custom 时的目标值；follow 时只用 dpi（0 表示也跟随）
//   orientation 'portrait' | 'landscape'（landscape 时宽高互换）
function newDisplayArg(o = {}) {
  const mode = o.mode || 'follow';
  const dpi = Number(o.dpi) > 0 ? Number(o.dpi) : 0;
  if (mode !== 'custom') {
    // follow：不指定宽高 = 主屏尺寸；dpi 有值才带
    return dpi ? '/' + dpi : '';
  }
  let w = Number(o.width) || 0;
  let h = Number(o.height) || 0;
  if (w <= 0 || h <= 0) return dpi ? '/' + dpi : '';
  if (o.orientation === 'landscape' && h > w) {
    const t = w; w = h; h = t;
  }
  return dpi ? (w + 'x' + h + '/' + dpi) : (w + 'x' + h);
}

// capture_orientation：恒为 0。
//
// 2026-11-27 真机定论（HONOR PPG-AN00 1264x2800 dpi560，两张画布 PNG 肉眼比对）：
//   横屏要求下，两种实现的差别不在「画面尺寸」而在「App 是按什么布局画的」：
//     A) follow（虚拟屏仍是 1264x2800 竖的）+ capture_orientation=90
//        → 服务端把竖屏画面整体转了 90°，输出 2800x1264。
//          尺寸对了，但**内容是侧躺的**：WPS 仍按竖屏排版，只是被转了个方向。
//          （`.tmp-check/rv-A-follow-cap90.png`，文件菜单与工具栏都在左边竖着）
//     B) custom 2800x1264（虚拟屏本身就是横的）+ capture_orientation=0
//        → App 拿到的是横屏 display，自己按横屏重排版；采集不旋转。
//          （`.tmp-check/rv-B-custom-land.png`，WPS 顶部菜单栏横排、正文正常）
// 所以横屏必须是 B：虚拟屏建成横的，采集方向恒 0。
//
// 为什么不跟着「画面尺寸」判：A 与 B 的输出尺寸完全一样（都 2800x1264），
// 只有内容朝向不同，靠尺寸看不出问题 —— 这也是当初在模拟器上被带偏的原因：
// 模拟器给新建虚拟屏强制 rotation=1，`cmd display get-displays` 里 real 与 modes
// 的宽高互相翻转，看着像「custom 传横的会变竖的」，于是误判 custom 不可用。
// 官方 scrcpy.exe 在同一台模拟器上表现一样，可见那是模拟器的怪癖；
// 而按画布像素看，custom + 0 在模拟器和真机上都是对的。
function captureOrientationArg() {
  return '0';
}

const SCRCPY_SERVER_REMOTE = '/data/local/tmp/scrcpy-server.jar';

module.exports = {
  Adb, AdbError, scrcpySocketName, serverArgs,
  newDisplayArg, captureOrientationArg,
  DEFAULT_ADB, DEFAULT_SERVER_PORT, DEVICE_POLL_MS, SCRCPY_SERVER_REMOTE,
};
