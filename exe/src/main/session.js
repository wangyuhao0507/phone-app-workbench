'use strict';
// 一个会话 = 一块虚拟屏 = 一路 scrcpy-server（规格 §3、§8）
//
// 生命周期（§3.3）：
//   1) 分配 scid
//   2) adb forward tcp:0 localabstract:scrcpy_<scid>   → 拿到本地端口
//   3) push scrcpy-server 到 /data/local/tmp/scrcpy-server.jar
//   4) adb shell CLASSPATH=... app_process / com.genymobile.scrcpy.Server <ver> ...
//   5) 连视频 socket（先读 1 个哑字节），再连控制 socket
//   6) 发控制消息 START_APP
//   7) 关闭时杀掉服务端进程、移除 forward

const net = require('net');
const path = require('path');
const { EventEmitter } = require('events');

const {
  Adb, scrcpySocketName, serverArgs, newDisplayArg, captureOrientationArg, SCRCPY_SERVER_REMOTE,
} = require('./adb');
const { ByteSource, readDeviceMeta, readVideoHeader, readSessionMeta, readPacket,
  readAudioHeader, audioDescription } = require('./scrcpy/stream');
const control = require('./scrcpy/control');
const { DeviceMessageReader } = require('./scrcpy/device-message');
// 「回桌面」要用哪个 Activity：不能写死品牌，见 secondary-home.js 的文件头注释。
const SH = require('./secondary-home');

const DEFAULT_SERVER_JAR = path.join(__dirname, '..', '..', 'vendor', 'scrcpy-server');
const SERVER_START_TIMEOUT_MS = 15000;
const SOCKET_CONNECT_TIMEOUT_MS = 15000;
// 连上视频 socket 后，等服务器发那 1 个哑字节的最长时间
const READY_BYTE_TIMEOUT_MS = 1200;
// 读到哑字节之后，读设备名/codec/会话元每一段的超时
const HANDSHAKE_TIMEOUT_MS = 8000;

function withTimeout(promise, ms, msg) {
  return new Promise((resolve, reject) => {
    let done = false;
    const to = setTimeout(() => {
      if (done) return;
      done = true;
      reject(new Error(msg));
    }, ms);
    promise.then(
      (v) => { if (!done) { done = true; clearTimeout(to); resolve(v); } },
      (e) => { if (!done) { done = true; clearTimeout(to); reject(e); } },
    );
  });
}

// scid 只需在同一次运行内唯一；但客户端重启后如果还有上次的残留服务端，
// 又从 1 开始编号就会撞上同名的 abstract socket（连到旧进程上，画面错乱或直接失败）。
// 用一个随机起点把碰撞概率压到可忽略，启动时另有清理残留的动作。
let nextScid = 1 + Math.floor(Math.random() * 100000);

function connectTcp(port, host = '127.0.0.1') {
  return new Promise((resolve, reject) => {
    const sock = net.connect({ port, host });
    let done = false;
    const to = setTimeout(() => {
      if (done) return;
      done = true;
      sock.destroy();
      reject(new Error('socket connect timeout ' + host + ':' + port));
    }, SOCKET_CONNECT_TIMEOUT_MS);
    sock.once('connect', () => {
      if (done) return;
      done = true;
      clearTimeout(to);
      sock.setNoDelay(true);
      resolve(sock);
    });
    sock.once('error', (e) => {
      if (done) return;
      done = true;
      clearTimeout(to);
      reject(e);
    });
  });
}

class Session extends EventEmitter {
  /**
   * @param {object} opts
   *   adb       Adb 实例（已指定 serial）
   *   pkg       要启动的 App 包名
   *   width/height/dpi  虚拟屏尺寸
   *   maxFps / videoBitRate  画质
   *   imePolicy  display_ime_policy，默认 local
   *   keepActive 默认 true
   *   serverJar  本地 scrcpy-server 路径
   *   logLevel   服务端日志级别
   *   vdSizeMode 'follow'（跟随物理屏，不污染手势区）| 'custom'
   *   orientation 'portrait' | 'landscape'（横屏，CarPlus 的「横屏」）
   */
  constructor(opts = {}) {
    super();
    if (!opts.adb) throw new Error('session needs an Adb instance');
    if (!opts.pkg) throw new Error('session needs pkg');
    this.adb = opts.adb;
    // 主进程按 id 把帧/状态事件分发到对应窗口；不存下来 sessionPublic()
    // 里的 s.id 就是 undefined，序列化后字段消失，渲染进程永远匹配不上。
    this.id = opts.id;
    this.pkg = opts.pkg;
    this.label = opts.label || opts.pkg;
    this.width = opts.width || 720;
    this.height = opts.height || 1560;
    // 虚拟屏的**真实**尺寸基准（CarPlus 式 resize 的比例分母）。
    //
    // 不能拿握手 meta 当基准：横屏时我们建的是 custom 2800x1264，服务端回来的
    // meta 却是旋转过的 1264x2800（真机实测，见 b239）。按 meta 算出来的目标
    // 尺寸会整体反过来，resize 之后画面比例就乱了。
    // 所以由 index.js 把「我请求建的那块屏」的尺寸传进来；只有在没传的时候
    // （follow 模式）才退回用 meta。
    this.vdBase = opts.vdBase && opts.vdBase.width > 0 && opts.vdBase.height > 0
      ? { width: opts.vdBase.width, height: opts.vdBase.height }
      : null;
    this.dpi = opts.dpi || 320;
    // 虚拟屏几何策略见 adb.js 的 newDisplayArg：follow 才不污染手势区
    this.vdSizeMode = opts.vdSizeMode || 'follow';
    this.orientation = opts.orientation || 'portrait';
    this.maxFps = opts.maxFps || 40;
    this.videoBitRate = opts.videoBitRate || 4000000;
    this.imePolicy = opts.imePolicy || 'local';
    this.keepActive = opts.keepActive !== false;
    // 虚拟屏要不要带系统装饰（状态栏/导航栏）。
    // 默认不带：实测带了以后虚拟屏底部多一条导航栏，但那三个按钮点了
    // 全都没反应（探针 test/probe-vd-navbar.js），反而白占 78px 高度。
    this.vdSystemDecorations = opts.vdSystemDecorations === true;
    // flex 虚拟屏（scrcpy 的 flex_display=true）。
    //
    // 只有 flex 屏才能被 RESIZE_DISPLAY 改尺寸：非 flex 时服务端
    // NewDisplayCapture.requestResize() 直接抛
    // `IllegalStateException: Cannot resize a non-flex display`
    // —— 而且这异常是在 control-recv 线程里抛的，服务端会被直接 Killed，
    // 整路投屏断掉（实测真机，见 test/probe-resize.js）。
    //
    // 开了 flex 之后 resize 走 virtualDisplay.resize(w, h, dpi)，
    // 改的是虚拟屏逻辑尺寸、dpi 不动，所以 App 拿到的 dp 会真的变、
    // 真的重新排版 —— 这就是 CarPlus「调整画面大小」的同一套机制。
    this.flexDisplay = opts.flexDisplay === true;
    // 音频（规格 §R2「可选的单路音频」）。默认关：多窗同时抢 AudioRecord
    // 会互相打断，所以只由界面上的开关单路打开。
    this.audio = opts.audio === true;
    this.audioCodec = opts.audioCodec || 'opus';
    this.audioSource = opts.audioSource || 'output';
    this.audioBitRate = opts.audioBitRate || 128000;
    this.audioInfo = null;      // { codec, codecId, disabled, fatal }
    this._audioSeq = 0;
    this.serverJar = opts.serverJar || DEFAULT_SERVER_JAR;
    this.logLevel = opts.logLevel || 'info';

    this.scid = opts.scid || (nextScid++);
    this.localPort = null;
    // 我们自己这块虚拟屏的 display id，由服务端日志 "New display: ... (id=N)" 解析得到
    this.displayId = null;
    this.videoSock = null;
    this.audioSock = null;
    this.controlSock = null;
    this.serverProc = null;
    this.device = null;
    this.codec = null;
    this.clientResize = false;
    this.state = 'idle'; // idle → starting → streaming → closed → failed
    this._closed = false;
    this._pktSeq = 0;
  }

  async start() {
    if (this.state !== 'idle') throw new Error('session already ' + this.state);
    this.state = 'starting';
    try {
      await this._ensureServerPushed();
      const remote = 'localabstract:' + scrcpySocketName(this.scid);
      this.localPort = await this.adb.forwardTcp0(remote);
      this.emit('forward', { scid: this.scid, remote, port: this.localPort });

      this._spawnServer();

      // 规格 §8.2：先连视频 socket 并读到哑字节，再连控制 socket。
      //
      // 两个坑（都实测踩过）：
      // 1) 不能用「TCP 探活」判断服务端就绪。adb forward 的本地监听会立刻
      //    接受连接（此时手机侧 socket 还没建），探活永远「成功」；而且那条
      //    连接会被真的送进 abstract socket，scrcpy-server 把它当视频连接，
      //    占掉唯一名额后退出，真正要用的连接只剩 EOF
      //    （实测报 `stream ended with 0/1 bytes buffered`）。
      // 2) 因此唯一可靠的判据是「视频 socket 上真的读到了哑字节」。连上后
      //    给读操作设超时，读不到就整条连接作废、重连重试。
      const dbg = (m) => {
        if (process.env.WB_SESSION_DEBUG === '1') console.log('[session] ' + m);
      };
      dbg('forward port=' + this.localPort);
      const t0 = Date.now();
      let lastErr = null;
      let tryNo = 0;
      while (Date.now() - t0 < SERVER_START_TIMEOUT_MS) {
        if (this._closed) throw new Error('session closed while starting');
        tryNo++;
        let sock = null;
        try {
          sock = await connectTcp(this.localPort);
          dbg('try#' + tryNo + ' tcp connected');
          const src = new ByteSource(sock);
          const b = await withTimeout(src.read(1), READY_BYTE_TIMEOUT_MS,
            'server not ready (no dummy byte)');
          dbg('try#' + tryNo + ' got dummy byte 0x' + b[0].toString(16));
          if (b[0] !== 0) this.emit('warn', 'unexpected dummy byte ' + b[0]);
          this.videoSock = sock;
          this._videoSrc = src;
          break;
        } catch (e) {
          lastErr = e;
          dbg('try#' + tryNo + ' failed: ' + e.message);
          if (sock) sock.destroy();
          await new Promise((r) => setTimeout(r, 250));
        }
      }
      if (!this.videoSock) {
        throw new Error('server did not open sockets in time'
          + (lastErr ? '：' + lastErr.message : ''));
      }
      // ★ 关键顺序（依据 scrcpy v5.0.1 服务端源码 DesktopConnection.open()）：
      //   tunnel_forward 时服务端用 LocalServerSocket 依次 accept 视频→音频→控制，
      //   三个都 accept 完才返回，之后才 sendDeviceMeta() 写 64 字节设备名。
      //   所以客户端必须：连视频 → 读哑字节 → 连音频（如果开了音频）→ 连控制
      //   → 才开始读设备名。
      //   少连控制那条，服务端就永远卡在 accept()，表现为「读到哑字节后一直没数据」；
      //   开了 audio=true 却不去连音频那条，是同样的死法。
      if (this.audio) {
        this.audioSock = await connectTcp(this.localPort);
        dbg('audio connected');
      }
      this.controlSock = await connectTcp(this.localPort);
      dbg('control connected');

      dbg('reading device meta…');
      this.device = await withTimeout(readDeviceMeta(this._videoSrc), HANDSHAKE_TIMEOUT_MS,
        'timeout reading device meta');
      dbg('device=' + JSON.stringify(this.device.name));
      const video = await withTimeout(readVideoHeader(this._videoSrc), HANDSHAKE_TIMEOUT_MS,
        'timeout reading video header');
      dbg('codec=' + video.codec);
      if (video.disabled) throw new Error('video stream ' + video.codec);
      this.codec = video.codec;
      const meta = await withTimeout(readSessionMeta(this._videoSrc), HANDSHAKE_TIMEOUT_MS,
        'timeout reading session meta');
      dbg('size=' + meta.width + 'x' + meta.height);
      this.width = meta.width;
      this.height = meta.height;
      // 虚拟屏基准尺寸只有在构造时没指定时才用 meta 兜底（follow 模式）。
      // 指定了就别覆盖：横屏时服务端回来的 meta 是旋转过的，与真实建的屏
      // 宽高正好相反，拿它当分母会把 resize 目标算反。
      if (!this.vdBase) this.vdBase = { width: meta.width, height: meta.height };

      // 这个 App 把我们请求的横屏掰回竖屏了。
      //
      // 2026-11-27 真机定论（用户 m20194「知乎没有横屏选项」）：
      // 同一个请求 2800x1264，WPS 得到 `real 2800x1264 rot 0`（真横屏），
      // 知乎先拿到 2800x1264、随后变成 `real 1264x2800 rot 3`（被它自己锁回竖屏）。
      // `dumpsys package` 里两者的 screenOrientation 都是空（没有显式声明），
      // 所以不是清单里写死，而是 App 在 Activity 层面 requestOrientation ——
      // 系统按 App 的意愿转屏，这不是我们能改的，也不该假装成功。
      // 记下来给界面用：告诉用户「这个 App 不支持横屏」，而不是让他以为功能坏了。
      this._noteOrientation();
      this.clientResize = meta.clientResize;

      // 音频头：只有 4 字节 codec id，没有会话元（采样率/声道是编译期常量
      // 48000Hz 立体声，见服务端 AudioConfig）。放在视频会话元之后读——
      // 服务端两条 Streamer 各自往自己的 socket 写，先后顺序不影响。
      if (this.audio && this.audioSock) {
        const asrc = new ByteSource(this.audioSock);
        this._audioSrc = asrc;
        const ah = await withTimeout(readAudioHeader(asrc), HANDSHAKE_TIMEOUT_MS,
          'timeout reading audio header');
        this.audioInfo = ah;
        dbg('audio codec=' + ah.codec + (ah.disabled ? ' (disabled)' : ''));
        if (ah.fatal) throw new Error('audio stream ' + ah.codec);
        this.audioSock.on('error', (e) => this.emit('audio-error', e));
      }

      // 控制通道是双向的：手机也会沿它往回写（剪贴板、UHID 回执）。必须一直读，
      // 否则内核接收缓冲区堆满会反压到服务端的 controller 线程。
      this._deviceMsgs = new DeviceMessageReader({ log: dbg });
      this.controlSock.on('data', (d) => {
        let msgs = [];
        try {
          msgs = this._deviceMsgs.push(d);
        } catch (e) {
          this.emit('control-error', e);
          return;
        }
        for (const m of msgs) {
          if (m.type === 'clipboard') this.emit('clipboard', m);
          else if (m.type === 'ack-clipboard') this.emit('clipboard-ack', m);
          else if (m.type === 'uhid-output') this.emit('uhid-output', m);
        }
      });
      this.controlSock.on('error', (e) => this.emit('control-error', e));

      // START_APP
      this.sendControl(control.startApp(this.pkg));

      this.state = 'streaming';
      this.emit('ready', {
        scid: this.scid, port: this.localPort, device: this.device.name,
        codec: this.codec, width: this.width, height: this.height,
        clientResize: this.clientResize,
        audio: this.audioInfo,
        orientationRejected: this.orientationRejected === true,
      });
      this._pumpFrames();
      if (this.audio && this._audioSrc && !this.audioInfo.disabled) this._pumpAudio();
      return this;
    } catch (e) {
      this.state = 'failed';
      this.emit('error', e);
      await this.stop().catch(() => {});
      throw e;
    }
  }

  async _ensureServerPushed() {
    // ★ 每次会话都用**唯一文件名**，不复用 /data/local/tmp/scrcpy-server.jar。
    //
    // 实测（HONOR MagicOS / Android 17）：`app_process` 把 CLASSPATH 指向的 jar
    // 加载完之后会**把这个 jar 删掉** —— 这不是 AOSP 的 tmpfiles 清理，是这台机器
    // 自己的行为。实验：同目录放两个内容相同的 jar（`srv2.jar` 和
    // `scrcpy-server.jar`），只用 srv2 起服务端，3 秒后 srv2 消失、scrcpy-server 还在。
    //
    // 后果：如果所有会话共用一个固定路径，前一个会话把 jar 删掉、后一个会话的
    // app_process 就读不到它而静默退出（`ps -A | grep scrcpy` = 0、窗口 0 帧、
    // 而画面尺寸/会话状态全都正常，极难查）。
    // 每次用 scid 命名，各会话互不影响，且被删了下次 push 一个新的就行。
    this.remoteJar = '/data/local/tmp/scrcpy-server-' + this.scid.toString(16) + '.jar';
    await this.adb.push(this.serverJar, this.remoteJar);
    // 顺手把老的无后缀 jar 清掉，免得在手机上留垃圾
    await this.adb.exec(['shell', 'rm -f ' + SCRCPY_SERVER_REMOTE]).catch(() => {});
  }

  _spawnServer() {
    // 虚拟屏几何：follow 时只传 dpi（宽高由服务端取主屏），custom 时才写死宽高。
    // 实测 follow 是唯一不污染 SystemUI 手势区的形态（详见 adb.js newDisplayArg）。
    const nd = newDisplayArg({
      mode: this.vdSizeMode,
      width: this.width,
      height: this.height,
      dpi: this.dpi,
      orientation: this.orientation,
    });
    const args = serverArgs({
      scid: this.scid,
      version: '5.0.1',
      logLevel: this.logLevel,
      video: true, audio: this.audio, control: true,
      tunnelForward: true,
      audioCodec: this.audioCodec,
      audioSource: this.audioSource,
      audioBitRate: this.audioBitRate,
      videoBitRate: this.videoBitRate,
      maxFps: this.maxFps,
      // max_size 是「长边像素上限」，服务端在 Size.constrain 里按
    // `if (maxSize > 0 && ...)` 决定要不要缩放，所以 0 = 不限制。
    //
    // follow 模式必须传 0：虚拟屏尺寸由服务端取主屏（例如 1264x2800），
    // 如果这里还按 store 里的 vdWidth/vdHeight（默认 720x1560）算长边，
    // 就会把 2800 长边压到 1560 —— 横屏时更明显，2800x1264 被压成
    // 1560x704，画质白白损失一半。custom 模式才有确定的宽高可言。
    //
    // flex 屏也必须传 0：那块屏之后会被 RESIZE_DISPLAY 改大（铺满时放大到
    // 1.6 倍），而 max_size 是**建屏时**定死的编码上限，不改就会把放大后的
    // 尺寸再压回初始长边（真机实测：铺满后请求 2022x2800，实际只到 1302x2800）。
    maxSize: (this.vdSizeMode === 'custom' && !this.flexDisplay)
      ? Math.max(this.width, this.height) : 0,
      newDisplay: nd,
      captureOrientation: captureOrientationArg(this.orientation),
      vdSystemDecorations: this.vdSystemDecorations,
      // flex 屏才能被 resize（见构造函数里 flexDisplay 的注释）
      flexDisplay: this.flexDisplay,
      vdDestroyContent: true,
      displayImePolicy: this.imePolicy,
      keepActive: this.keepActive,
    });
    // 用本次会话自己那份 jar（_ensureServerPushed 里按 scid 命名推上去的）。
    // 不能退回 SCRCPY_SERVER_REMOTE：那个路径上的文件会被 app_process 吃掉。
    const jar = this.remoteJar || SCRCPY_SERVER_REMOTE;
    const cmd = 'CLASSPATH=' + jar
      + ' app_process / com.genymobile.scrcpy.Server '
      + args.join(' ');
    this.serverCmd = cmd;
    // 把关键几何参数记进日志：横屏是否真的建成了横的虚拟屏，只有这里看得见。
    // 注意 dbg 是 start() 里的局部函数，这里不能直接用。
    this.emit('server-log', '[geometry] new_display=' + (nd || '(跟随)')
      + ' capture_orientation=' + captureOrientationArg(this.orientation)
      + ' max_size=' + (this.vdSizeMode === 'custom' ? Math.max(this.width, this.height) : 0) + '\n');
    this.serverProc = this.adb.spawnDetached(['shell', cmd], {
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    this.serverLog = [];
    const collect = (buf) => {
      const s = buf.toString('utf8');
      this.serverLog.push(s);
      if (this.serverLog.length > 200) this.serverLog.shift();
      // 服务端会打 "New display: 1264x2800/320 (id=50)" 这类日志，
      // 这是**我们自己**那块虚拟屏的真实 display id —— 比事后去
      // dumpsys 里猜「第一个非 0 的 Display #N」可靠得多（后者会被上一个
      // 窗口没回收干净的残影骗到）。
      if (this.displayId == null) {
        const m = /New display[^\n]*?\(id=(\d+)\)/.exec(s);
        if (m) {
          this.displayId = parseInt(m[1], 10);
          this._scheduleRescue();
        }
      }
      this.emit('server-log', s);
    };
    if (this.serverProc.stdout) this.serverProc.stdout.on('data', collect);
    if (this.serverProc.stderr) this.serverProc.stderr.on('data', collect);
    this.serverProc.on('exit', (code, sig) => {
      if (!this._closed) this.emit('server-exit', { code, sig });
    });
  }

  /**
   * 建窗后校验一次「App 到底落在哪块屏」。
   *
   * 控制通道的 START_APP **不带 display**：手机上如果已经有这个 App 的任务，
   * 安卓会把意图交给那份、我们的虚拟屏退回桌面（一屏壁纸）—— 用户 m35568
   * 「工作台抢手机 app 没有成功 返回到壁纸了」就是这个。拿到真实 display id 后
   * 等 1.5 秒查一次：App 在手机主屏、却不在我们这块屏，就 `am start --display`
   * 把**同一份任务**搬过来（不杀进程、不丢聊天现场）。
   */
  _scheduleRescue(delayMs = 1500) {
    if (this._rescueTimer) return;
    this._rescueTimer = setTimeout(async () => {
      this._rescueTimer = null;
      if (this._closed || !Number.isInteger(this.displayId)) return;
      try {
        const mine = await this.topPackage();
        if (mine === this.pkg) return;
        const phone = await this.phoneTopPackage();
        if (phone !== this.pkg) return;
        const r = await this.launchExplicit();
        this.emit('rescue', r && r.ok
          ? { via: 'am-display', component: r.component }
          : { via: 'failed', reason: (r && r.reason) || 'unknown' });
      } catch (_) { /* 校验失败就按原样看画面 */ }
    }, Math.max(0, delayMs));
    if (this._rescueTimer.unref) this._rescueTimer.unref();
  }

  // 服务端会在所有 socket 上 listen 后才可连；用 TCP 探测重试代替内部握手
  async _waitServerListening() {
    const t0 = Date.now();
    while (Date.now() - t0 < SERVER_START_TIMEOUT_MS) {
      if (this._closed) return false;
      try {
        const s = await connectTcp(this.localPort);
        s.destroy();
        return true;
      } catch (_) {
        await new Promise((r) => setTimeout(r, 250));
      }
    }
    return false;
  }

  // send_dummy_byte=true 时服务端在视频 socket 上先发 1 个 0 字节
  async _readDummyByte() {
    const b = await this._videoSrc.read(1);
    if (b[0] !== 0) this.emit('warn', 'unexpected dummy byte ' + b[0]);
  }

  // 判定「请求了横屏、App 却把自己掰回竖屏」。
  //
  // 两处都调：start() 读完会话元时（有些 App 一上来就拒绝），
  // 以及 _pumpFrames() 收到尺寸变化的会话包时（知乎就是这样 —— 先横后竖）。
  // 一旦判定为真就不再改回去：中途又被拉宽也不算「支持横屏」，
  // 否则提示会一闪而过，用户根本看不到。
  _noteOrientation() {
    if (this.orientationRejected) return;
    const reqLandscape = this.vdBase && this.vdBase.width > this.vdBase.height;
    if (!reqLandscape) return;
    if (this.width < this.height) {
      this.orientationRejected = true;
      // dbg 是 start() 里的局部函数，_pumpFrames 之后调不到，所以只记时间戳。
      this.orientationRejectedAt = Date.now();
      this.emit('server-log', '[orient] app kept portrait, requested '
        + this.vdBase.width + 'x' + this.vdBase.height
        + ' got ' + this.width + 'x' + this.height + '\n');
      // 单独发一条事件：ready 早就发过了（知乎是先横后竖），
      // 只靠 ready 里的字段界面永远收不到这个判定。
      this.emit('orientation-rejected', { requested: { ...this.vdBase }, got: { width: this.width, height: this.height } });
    }
  }

  // 持续读媒体包，emit('packet')。会话包（尺寸变化）单独处理并更新尺寸。
  async _pumpFrames() {
    try {
      while (!this._closed) {
        const pkt = await readPacket(this._videoSrc);
        this._pktSeq++;
        if (pkt.session) {
          // 服务端通知虚拟屏尺寸变了（App 转横屏、分身、折叠屏展开等）。
          // 会话包里是 4B flags + 4B width + 4B height，没有载荷。
          const oldW = this.width; const oldH = this.height;
          this.width = pkt.width;
          this.height = pkt.height;
          // 这里也是「App 拒绝横屏」的真正发生地。
          //
          // 2026-11-27 真机定论：请求 2800x1264 时，start() 读到的会话元
          // 本来就是横的（2800x1264），Wi‑Fi 之后 App 才在 Activity 层
          // requestOrientation 把自己转回竖屏，服务端随即发一个 1264x2800 的
          // 会话包。所以只在 start() 里判会漏掉 —— 知乎那次就漏了
          // （`rejected=false` 而屏幕已经是 1264x2800 rot3）。
          this._noteOrientation();
          if (oldW !== pkt.width || oldH !== pkt.height) {
            this.emit('resize', { width: pkt.width, height: pkt.height, clientResize: pkt.clientResize });
          }
          continue;   // 会话包不是视频帧，不要往上抛
        }
        this.emit('packet', pkt);
      }
    } catch (e) {
      if (!this._closed) this.emit('video-end', e);
    }
  }

  // 持续读音频包，emit('audio-packet')。
  //
  // 音频用和视频完全一样的包元（12 字节 [8B ptsAndFlags][4B size]），
  // 只是量小、没有关键帧概念。CONFIG 包要单独拎出来变成 description
  // （OPUS 是 AOPUSHDR 里那段 OpusHead，见 stream.js parseOpusConfig），
  // 后面每个普通包就是一段可直接喂给 AudioDecoder 的 opus/aac 数据。
  async _pumpAudio() {
    try {
      while (!this._closed) {
        const pkt = await readPacket(this._audioSrc);
        this._audioSeq++;
        if (pkt.session) continue;      // 音频没有尺寸，理论上不会出现
        if (pkt.config) {
          let desc = null;
          try {
            desc = audioDescription(this.audioInfo.codec, pkt.data);
          } catch (e) {
            this.emit('warn', '音频配置包解析失败：' + e.message);
          }
          this.emit('audio-config', {
            codec: this.audioInfo.codec,
            description: desc,
            size: pkt.size,
            // 排查用：解析失败时把原始字节带出去，否则只能看到 desc=null 猜不出原因
            raw: pkt.data ? Buffer.from(pkt.data).toString('hex').slice(0, 400) : null,
          });
          continue;
        }
        this.emit('audio-packet', pkt);
      }
    } catch (e) {
      if (!this._closed) this.emit('audio-end', e);
    }
  }

  sendControl(buf) {
    if (!this.controlSock || this.controlSock.destroyed) return false;
    this.controlSock.write(buf);
    return true;
  }

  // ---- 输入（规格 §6.3）----

  tap(x, y) {
    const sw = this.width, sh = this.height;
    return this.sendControl(control.injectTouch(control.ACTION.DOWN, 0n, x, y, sw, sh, 1.0, 1, 1))
      && this.sendControl(control.injectTouch(control.ACTION.UP, 0n, x, y, sw, sh, 0, 0, 1));
  }

  touch(action, pointerId, x, y, opts = {}) {
    return this.sendControl(control.injectTouch(
      action, BigInt(pointerId || 0), x, y, this.width, this.height,
      opts.pressure === undefined ? 1.0 : opts.pressure,
      opts.actionButton || 0, opts.buttons === undefined ? 1 : opts.buttons));
  }

  swipe(x1, y1, x2, y2, steps = 12) {
    const sw = this.width, sh = this.height;
    const send = (a, x, y, p, ab, bs) => this.sendControl(
      control.injectTouch(a, 0n, Math.round(x), Math.round(y), sw, sh, p, ab, bs));
    send(control.ACTION.DOWN, x1, y1, 1.0, 1, 1);
    for (let i = 1; i <= steps; i++) {
      const k = i / steps;
      send(control.ACTION.MOVE, x1 + (x2 - x1) * k, y1 + (y2 - y1) * k, 1.0, 1, 1);
    }
    return send(control.ACTION.UP, x2, y2, 0, 0, 1);
  }

  scroll(x, y, vScroll) {
    return this.sendControl(control.injectScroll(
      x, y, this.width, this.height, 0, vScroll, 1));
  }

  keycode(action, keycode, metaState = 0) {
    return this.sendControl(control.injectKeycode(action, keycode, 0, metaState));
  }

  typeText(text) {
    return this.sendControl(control.injectText(text));
  }

  /**
   * 非 ASCII 文本（中文等）：先把文本写进手机剪贴板，再发一次粘贴键。
   *
   * scrcpy 的 INJECT_TEXT 走的是 KeyCharacterMap，只覆盖 ASCII；中文直接发
   * 会整个丢掉。官方客户端也是这个做法（set clipboard + KEYCODE_PASTE）。
   * sequence 用单调递增的序号，服务端靠它判断是不是自己刚设的那次。
   *
   * 粘贴键走 adb `input -d <displayId> keyevent`（`pasteKey()`），不是控制通道。
   *
   * ⚠️ 2026-11-28 的更正（别再把上一版注释当真）：我一度以为「控制通道的
   * 粘贴键一定落不到虚拟屏，因为 injectKeyEvent 内部是 injectInputEvent、
   * 没有 displayId 参数」。**这个结论是错的**，A/B 实测出来的：
   *
   *   在系统「设置」搜索框（虚拟屏）里，先推剪贴板再发 KEYCODE_PASTE：
   *     · 走控制通道（keycode 279 DOWN+UP）→ 输入框 你好abc123 → 你好abc123你好abc123  ✓ 生效
   *     · 随后 `adb input -d 225 keyevent 279` → 又插了一次「你好」          ✓ 也生效
   *   两条路都行。上一轮「控制通道没反应」的对照，是因为探针点错了坐标
   *   （点在「设置」大标题 y≈252 而不是搜索框 y≈47/530），根本没聚焦到输入框。
   *
   * 那为什么还留着 adb 这条路：它能**精确指定 displayId**，多窗口同时开着时
   * 不依赖服务端把注入落到哪块屏的实现细节。控制通道作为兜底保留。
   *
   * HOME 键在虚拟屏上确实没反应（见 secondary-home.js），那是另一件事：
   * RecentsActivity/桌面本来就不在这块屏上，跟键怎么注入无关。
   */
  async pasteText(text) {
    const str = String(text == null ? '' : text);
    if (!str) return false;
    this._clipSeq = (this._clipSeq || 0n) + 1n;
    const okSet = this.sendControl(control.setClipboard(this._clipSeq, str, false));
    if (!okSet) return false;
    return this.pasteKey();
  }

  /**
   * 发粘贴键（KEYCODE_PASTE = 279）到**本会话那块虚拟屏**。
   *
   * 优先走 adb，因为它能精确指定 displayId（多窗口并存时不依赖服务端
   * 把注入落到哪块屏的实现细节）。控制通道作为兜底 —— A/B 实测它也能
   * 粘进去（见 pasteText 注释里的更正说明），只是不指定屏。
   */
  async pasteKey() {
    const id = this.displayId;
    if (Number.isInteger(id)) {
      try {
        await this.adb.exec(['shell', 'input -d ' + id + ' keyevent ' + control.KEYCODE.PASTE],
          { timeout: 8000 });
        return true;
      } catch (_) { /* 落到下面的兜底 */ }
    }
    this.keycode(control.KEY_ACTION.DOWN, control.KEYCODE.PASTE);
    this.keycode(control.KEY_ACTION.UP, control.KEYCODE.PASTE);
    return true;
  }

  /**
   * 把电脑剪贴板里的文本推到手机剪贴板（不粘贴，只置位）。
   *
   * 跟 pasteText 的区别：pasteText 是「把这段字打进去」，所以设完立刻发粘贴键；
   * 这个只同步内容，用户在手机 App 里自己长按粘贴。sequence 仍然递增 ——
   * 服务端会回一条 ACK_CLIPBOARD 带上同一个序号，用来确认「我设的那次生效了」，
   * 而不是手机自己改的剪贴板触发的回调。
   */
  setClipboard(text) {
    const str = String(text == null ? '' : text);
    if (!str) return false;
    this._clipSeq = (this._clipSeq || 0n) + 1n;
    this.lastClipSeq = this._clipSeq;
    return this.sendControl(control.setClipboard(this._clipSeq, str, false));
  }

  /**
   * 主动向手机要一次剪贴板内容。
   *
   * 服务端默认开着 clipboard_autosync（Options.java: `clipboardAutosync = true`），
   * 手机剪贴板一变就会沿控制通道推一条 CLIPBOARD 消息过来，所以这个只在
   * 「用户按了同步按钮」时用。copyKey 传 1 会让服务端先发一次 COPY 键
   * （用于拿到输入框里选中的那部分），代价是会把手机上当前的选区复制掉，
   * 所以默认不传。
   */
  getClipboard(copyKey = 0) {
    return this.sendControl(control.getClipboard(copyKey));
  }

  /**
   * 发返回键。
   *
   * 2026-12-01 真机定论（用户 m32319「投屏的时候 偶尔又出现返回键又不能用了」）：
   * 控制通道的 injectKeyEvent **不带 displayId**，落到哪块屏取决于注入那一刻的
   * 焦点/显示状态 —— 用户正在手机上操作时，这条 BACK 会跑到主屏（他自己手机上
   * 退了一页），电脑端虚拟屏毫无变化，表现就是「返回键偶尔失灵」。
   *
   * 修法同 pasteKey：优先 `adb shell input -d <本会话虚拟屏 id> keyevent 4`，
   * 精确作用到这块屏；拿不到 displayId 时才退回控制通道。
   *
   * A/B 实测（`.tmp-check/probe-back-live.js`，微信 476x1054/211dpi，虚拟屏 id=110，
   * 连按三次、每次间隔 1.4 秒、用画布指纹判变化）：
   *   控制通道   → 3 次全部 changed:false（画面一动不动）
   *   input -d 110 → 3 次全部 changed:true
   * 所以这不是「偶尔」的小概率，而是走错了通道；原先偶尔成功是因为那时手机
   * 主屏正好没在收键盘焦点。
   */
  async back() {
    const id = this.displayId;
    if (Number.isInteger(id)) {
      try {
        await this.adb.exec(['shell', 'input -d ' + id + ' keyevent ' + control.KEYCODE.BACK],
          { timeout: 8000 });
        return true;
      } catch (_) { /* 落到下面的兜底 */ }
    }
    return this.keycode(control.KEY_ACTION.DOWN, control.KEYCODE.BACK)
      && this.keycode(control.KEY_ACTION.UP, control.KEYCODE.BACK);
  }

  /**
   * 本会话这块虚拟屏当前最上层的包名。
   *
   * 只用来回答一个问题：按了返回之后，App 是不是**已经退到自己的桌面**了。
   * 虚拟屏的桌面是 `SecondaryDisplayLauncher`，那块屏上没有图标、没有最近任务
   * （§三十四 第 6 节实测），所以一旦退出去，用户就只剩「重启 App」一条路 ——
   * 界面拿到这个信号就能立刻给个「回到 XX」的入口，不至于对着一屏壁纸发呆。
   *
   * 注意 `dumpsys activity activities` 是按 `Display #N (activities from top to bottom):`
   * 分段的，必须按本会话的 displayId 切段再找，否则会读到主屏那一行
   * （`mLastPausedActivity` 还排在 `topResumedActivity=` 前面，别用 grep -m1）。
   */
  async topPackage() {
    if (!Number.isInteger(this.displayId)) return null;
    const out = await this.adb.exec(['shell', 'dumpsys activity activities'], { timeout: 10000 });
    const str = String(out || '');
    const at = str.indexOf('Display #' + this.displayId);
    if (at < 0) return null;
    const seg = str.slice(at, at + 8000);
    const m = /topResumedActivity=[^\n]*?\su\d+\s([A-Za-z0-9_.]+)\//.exec(seg);
    return m ? m[1] : null;
  }

  /**
   * 回桌面（虚拟屏自己的桌面，不是手机主屏的桌面）。
   *
   * ⚠️ **结论已作废（2026-11-27）**：这个方法现在**没有界面入口**了。导航栏第二颗
   * 按钮已从「桌面」改成「全部应用」（详见 `docs/当前状态.md` §十九）。保留下面的
   * 实现只是为了让脚本 / 老调用点不报错，不要再用它去做「回桌面」这个产品功能。
   *
   * 为什么判死（真机实测，量的是画布像素亮度 mean / max / blackPct）：
   *   - 这块虚拟屏上**画不出桌面**。`am start` 确实能把副屏 launcher 拉起来
   *     （该屏 topResumedActivity 真的变成 SecondaryDisplayLauncher、窗口
   *     `isReadyForDisplay=true` / `mDrawState=HAS_DRAWN` / `isOnScreen=true`），
   *     但画布 `mean 0.01 / max 0.8 / blackPct 100` —— 纯黑。
   *     原因：那个窗口是 `fmt=TRANSPARENT` + `FLAG_SHOW_WALLPAPER`，而这块屏的
   *     layer 树里没有任何 wallpaper 层（`dumpsys wallpaper` 只有 display 0 的），
   *     透明背景无处合成。
   *   - `adb shell input -d N keyevent 3`（HOME）在这块屏上**没有任何接收者**：
   *     实测 `frames 1851 → 1851`、画面不变、topResumedActivity 不变。
   *     （对照：`keyevent 4`（BACK）同一条路是通的，说明 `input -d` 本身没问题。）
   *   - 别的候选全试过：magicvoice 的副屏 launcher → `SecurityException`；
   *     `FallbackHome` → 画面完全不动；不带 display 的 `-a MAIN -c HOME` →
   *     打到主屏（display 0），虚拟屏不动。
   *
   * 历史注释（保留作背景，注意其中「substitute 掉 HOME 键」的描述已不成立）：
   * 之所以当初不走 HOME 键：scrcpy 的 injectKeyEvent 走 InputManager 的
   * injectInputEvent，**不带 displayId**，所以 HOME 永远落在 displayId=0 ——
   * 实测点了按钮，手机主屏跳回桌面，虚拟屏一点没动。
   *
   * 下面的实现仍保留四档回退（缓存 → SECONDARY_HOME 查询 → 默认 home → MAIN/HOME），
   * 每一档「am start 返回成功」就算成功 —— 注意这个成功判据只看 adb 的返回文本，
   * **不代表屏幕上真有画面**（上面那个黑屏就是「返回成功但画不出来」）。
   */
  async home(displayId) {
    const id = Number.isInteger(displayId) ? displayId : this.displayId;
    if (!Number.isInteger(id)) return { ok: false, reason: 'no-display-id' };
    let secondary = null;
    let defaultHome = null;
    // 查询本身也走 adb，查不到（老 ROM / 没有这个 category）不算错，继续往下退
    try {
      const q = await this.adb.exec(
        ['shell', 'cmd package query-activities -a android.intent.action.MAIN'
          + ' -c android.intent.category.SECONDARY_HOME'],
        { timeout: 12000 },
      );
      secondary = SH.parseQueryActivities(q);
    } catch (_) { /* 有些 ROM 没这个子命令，忽略 */ }
    if (!secondary || !secondary.length) {
      try {
        const r = await this.adb.exec(
          ['shell', 'cmd package resolve-activity -a android.intent.action.MAIN'
            + ' -c android.intent.category.HOME'],
          { timeout: 12000 },
        );
        defaultHome = SH.parseResolveActivity(r);
      } catch (_) { /* ignore */ }
    }
    const plan = SH.homePlan({
      cached: this._homeComponent || null,
      secondary: secondary || [],
      defaultHome,
    });
    const tried = [];
    for (const step of plan) {
      const args = SH.startArgsFor(step, id);
      if (!args) continue;
      const label = step.kind === 'component' ? step.pkg + '/' + step.cls : 'MAIN/HOME';
      try {
        const out = await this.adb.exec(['shell', args], { timeout: 12000 });
        const s = String(out || '');
        tried.push({ step: label, failed: SH.startFailed(s) });
        if (!SH.startFailed(s)) {
          if (step.kind === 'component') this._homeComponent = { pkg: step.pkg, cls: step.cls };
          return { ok: true, out: s.trim(), display: id, comp: label, tried };
        }
      } catch (e) {
        tried.push({ step: label, error: e.message });
      }
    }
    return { ok: false, reason: 'no-way-to-start-home', display: id, tried };
  }

  /**
   * 最近任务：这块屏上**没有**可用的实现（2026-11-26 真机穷举，别再试了）。
   *
   * 试过并全部无效的路径：
   *   input -d N keyevent 187 / --longpress 187 / MENU(82) / 连按两次
   *   scrcpy 控制通道 injectKeycode(187)
   *   从底部上滑（快滑 / 800ms 慢滑）
   *   am start --display N -n com.android.systemui/.recents.RecentsActivity → Error type 3
   *   am start --display N -n com.hihonor.android.launcher/...quickstep.RecentsActivity → 不存在
   *   系统登记的 mRecentsComponent = com.hihonor.android.launcher/com.hihonor.android.launcher.quickstep.RecentsActivity
   *     —— 这个组件在 pm 里查得到，但 am start 报 does not exist（Honor 用的不是标准 RecentsActivity）
   *   显式 HOME intent（MAIN + category.HOME）→ 「current task has been brought to the front」，屏上不变
   *
   * 结论：虚拟屏没有 RecentsActivity 可起，虚拟屏也不消费 APP_SWITCH。
   * 界面上就不要给这个按钮，免得用户点了以为是坏的。
   */
  recentsUnsupported() {
    return { ok: false, reason: 'virtual-display-has-no-recents' };
  }

  setDisplayPower(on) {
    return this.sendControl(control.setDisplayPower(!!on));
  }

  // App 竖横屏切换后主动改虚拟屏尺寸
  //
  // 只有 flex 屏能改：非 flex 时服务端 NewDisplayCapture.requestResize() 抛
  // `IllegalStateException: Cannot resize a non-flex display`，而且是在
  // control-recv 线程里抛的 —— 服务端直接被 Killed，整路投屏断掉
  // （真机实测，见 test/probe-resize.js 的栈）。所以这里先自己拦住，
  // 返回 false 让上层知道没成，别把会话搞崩。
  resizeDisplay(w, h) {
    if (!this.flexDisplay) return false;
    const nw = Math.round(Number(w));
    const nh = Math.round(Number(h));
    if (!Number.isFinite(nw) || !Number.isFinite(nh) || nw < 160 || nh < 160) return false;
    const ok = this.sendControl(control.resizeDisplay(nw, nh));
    if (ok) { this.width = nw; this.height = nh; }
    return ok;
  }

  /**
   * 在虚拟屏上重新打开本 App。
   *
   * `opts.hard`：先 `am force-stop` 再开。这是用来把「被手机抢走的任务」拉回来的
   * ——安卓默认每个 App 只有一份任务，单纯 START_APP / am start 只会把意图交给
   * 手机上那份（实测提示原文 "Activity not started, intent has been delivered to
   * currently running top-most instance."），窗口里依旧是虚拟桌面。
   * 代价：手机上正在用的那个实例会被关掉，所以界面必须先确认再调。
   */
  async restartApp(opts = {}) {
    if (opts && opts.hard) {
      try {
        await this.adb.shell('am force-stop --user 0 ' + this.pkg, { timeout: 8000 });
      } catch (_) { /* 关不掉也继续试开门 */ }
      await new Promise((r) => setTimeout(r, 300));
    }
    // 优先用 `am start --display <本会话的屏> -n <组件>`：它能**指定落哪块屏**，
    // 而控制通道的 START_APP 不带 display，安卓会把意图交给手机上那份任务，
    // 窗口就退回虚拟桌面（用户 m35568：「工作台抢手机 app 没有成功 返回到壁纸了」）。
    const r = await this.launchExplicit().catch(() => null);
    if (r && r.ok) return { ok: true, via: 'am-display', component: r.component };
    return this.sendControl(control.startApp(this.pkg));
  }

  /**
   * 把 App 明确启动到本会话那块虚拟屏上。
   *
   * `cmd package resolve-activity --brief <pkg>` 拿启动组件（输出第一行是
   * `priority=0 …`，第二行才是 `pkg/.Act`），再
   * `am start --display <id> --user 0 -n pkg/.Act`。
   * 已有任务会被系统搬到这块屏（正是「抢过来」想要的效果），手机上那份随之离开。
   */
  async launchExplicit() {
    const id = this.displayId;
    if (!Number.isInteger(id)) return { ok: false, reason: 'no-display' };
    let comp = null;
    try {
      const raw = await this.adb.shell('cmd package resolve-activity --brief ' + this.pkg, { timeout: 8000 });
      const text = String((raw && raw.stdout) || raw || '');
      const lines = text.split(/\r?\n/).map((s) => s.trim()).filter(Boolean);
      const hit = lines.find((l) => l.includes('/') && !l.startsWith('priority='));
      if (hit) comp = hit;
    } catch (_) { /* 解析失败就退回 START_APP */ }
    if (!comp) return { ok: false, reason: 'no-component' };
    try {
      const out = await this.adb.shell(
        'am start --display ' + id + ' --user 0 -n ' + comp,
        { timeout: 10000 },
      );
      const s = String((out && out.stdout) || out || '');
      const ok = !/Error|Exception|does not exist/i.test(s);
      return { ok, component: comp, out: s.trim().slice(0, 300) };
    } catch (e) {
      return { ok: false, reason: e && e.message };
    }
  }

  /** 手机主屏（display 0）前台是谁。用来判断「App 是不是还在手机上那份」。 */
  async phoneTopPackage() {
    try {
      const raw = await this.adb.shell('dumpsys activity activities', { timeout: 8000 });
      const text = String((raw && raw.stdout) || raw || '');
      const at = text.indexOf('Display #0');
      if (at < 0) return null;
      const next = text.indexOf('Display #', at + 10);
      const body = next > 0 ? text.slice(at, next) : text.slice(at);
      const m = body.match(/topResumedActivity=[^\n]*?\su\d+\s([A-Za-z0-9_.]+)\//);
      return m ? m[1] : null;
    } catch (_) {
      return null;
    }
  }

  async stop() {
    if (this._closed) return;
    this._closed = true;
    const wasState = this.state;
    this.state = 'closed';
    try { this.videoSock && this.videoSock.destroy(); } catch (_) { /* ignore */ }
    try { this.audioSock && this.audioSock.destroy(); } catch (_) { /* ignore */ }
    try { this.controlSock && this.controlSock.destroy(); } catch (_) { /* ignore */ }
    try {
      if (this.serverProc && !this.serverProc.killed) {
        this.serverProc.kill();
      }
    } catch (_) { /* ignore */ }
    // 服务端进程是设备侧的，必须显式杀（app_process 不会随 adb shell 退出）。
    //
    // 只杀自己这一路！早先这里写的是 pkill -f com.genymobile.scrcpy.Server，
    // 会把同设备上其它窗口的服务端一起杀掉 —— 「关一个窗口其余全断流」就是
    // 这么来的。
    //
    // 不用 pkill 的正则：toybox 的 pkill 对 `( |$)` 这类 ERE 支持不可靠，
    // 实测 `pkill -f 'scid=12345( |$)'` 会报 notfound。改成直接读 /proc/<pid>/
    // cmdline 精确比对，再 kill 那个 PID —— 没有正则、没有误伤。
    //
    // 另一个坑：服务端命令行里的 scid 是 **十六进制**（实测 scid=159f7 对应
    // 十进制 88567），因为 scrcpy 服务端用 Integer.toHexString 打印。拿十进制
    // 去比永远匹配不上，所以这里必须 toString(16)。
    if (Number.isInteger(this.scid) && this.scid >= 0) {
      const scidHex = this.scid.toString(16);
      // 一次 adb 调用搞定：grep -l 先筛出含服务端名字的 cmdline 文件（实测
      // 全量扫 /proc 只要 ~60ms），再逐个比对 scid 后 kill。
      //
      // 不要写成「for p in /proc/[0-9]*; do tr ... done」——每条 tr 都起一个
      // 进程，几百个 PID 就是几百次 fork，实测要 8 秒（正好撞上 adb timeout）。
      const cmd = 'for f in $(grep -l "com.genymobile.scrcpy.Server" '
        + '/proc/[0-9]*/cmdline 2>/dev/null); do '
        + 'tid=${f#/proc/}; tid=${tid%/cmdline}; '
        + 'case "$(tr "\\0" " " < $f 2>/dev/null)" in '
        + '*"scid=' + scidHex + ' "*) kill -9 $tid 2>/dev/null ;; '
        + 'esac; done; echo done';
      try {
        await this.adb.exec(['shell', cmd], { timeout: 8000 });
      } catch (_) { /* ignore */ }
    }
    try {
      if (this.localPort) await this.adb.forwardRemoveLocal(this.localPort, { timeout: 8000 });
    } catch (_) { /* ignore */ }
    // 收拾虚拟屏。服务端正常退出时会自己销毁虚拟屏，但我们后面用 kill -9
    // 强杀，DisplayManager 里的 DisplayDevice 经常来不及回收 —— 实测关窗后
    // `cmd display get-displays` 里仍留着一个 type=VIRTUAL 的残影（id 50 那类），
    // 既占内存又会让「读虚拟屏 id」的函数取错。所以这里主动 disable 一次。
    // 用 cmd display disable-display 而不是 logcat 猜测：这是 platform 命令，
    // 实测对残留虚拟屏有效（执行后 get-displays 只剩 0）。
    if (this.displayId) {
      try {
        await this.adb.exec(['shell', 'cmd display disable-display ' + this.displayId], { timeout: 8000 });
      } catch (_) { /* ignore */ }
    }
    // 删掉本次会话自己那份 jar（按 scid 命名，只有自己在用）。
    // 注意：这台机器上的 app_process 加载完就会把 jar 吃掉，所以多数情况下
    // 这里 rm 的对象早就不存在了 —— 加 -f 是为了不因「文件不存在」报错。
    if (this.remoteJar) {
      try {
        await this.adb.exec(['shell', 'rm -f ' + this.remoteJar], { timeout: 8000 });
      } catch (_) { /* ignore */ }
    }
    this.emit('closed', { scid: this.scid, wasState });
  }
}

module.exports = { Session, connectTcp };
