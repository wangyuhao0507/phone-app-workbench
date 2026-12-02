'use strict';
// 会话层离线单测：用一个假的 scrcpy 服务端（自建 TCP）验证 session.js 的完整握手/取帧/输入链路
// 不依赖手机。真机上的 R0-1 见 test/r0-1.js。

const net = require('net');
const assert = require('assert');
const { Session } = require('../src/main/session');
const C = require('../src/main/scrcpy/control');
const DM = require('../src/main/scrcpy/device-message');

const PACKET_FLAG_CONFIG = 1n << 62n;
const PACKET_FLAG_KEY_FRAME = 1n << 61n;

// 造一个 konwn 的 H.264 假流：config 包 + IDR + P 帧
function makeFrames(w, h) {
  const out = [];
  const cfg = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x67, 0x42, 0x00, 0x1e]);
  out.push({ pts: 0n, flags: PACKET_FLAG_CONFIG, data: cfg });
  const idr = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x65, 0x88, 0x84]);
  out.push({ pts: 1000000n, flags: PACKET_FLAG_KEY_FRAME, data: idr });
  const p = Buffer.from([0x00, 0x00, 0x00, 0x01, 0x41, 0x9a]);
  out.push({ pts: 1050000n, flags: 0n, data: p });
  return out;
}

function packetHeader(pts, flags, size) {
  const b = Buffer.allocUnsafe(12);
  b.writeBigUInt64BE(pts | flags, 0);
  b.writeUInt32BE(size, 8);
  return b;
}

// 假服务端：按 scrcpy 服务端顺序发数据，并收集客户端发来的控制消息
function startFakeServer(port, opts = {}) {
  const w = opts.width || 720;
  const h = opts.height || 1560;
  const state = { controls: [], conns: 0, closed: false };
  const server = net.createServer((sock) => {
    state.conns++;
    const idx = state.conns;
    if (idx === 1) {
      // 视频 socket：哑字节 → 设备名 64B → codec → 会话元 → 帧
      const devName = Buffer.alloc(64);
      devName.write('FAKE-PHONE', 0, 'utf8');
      const codec = Buffer.allocUnsafe(4);
      codec.writeUInt32BE(0x68323634, 0);
      const meta = Buffer.allocUnsafe(12);
      meta.writeUInt32BE(0x80000000, 0);
      meta.writeUInt32BE(w, 4);
      meta.writeUInt32BE(h, 8);
      sock.write(Buffer.from([0]));
      sock.write(devName);
      sock.write(codec);
      sock.write(meta);
      const frames = makeFrames(w, h);
      let i = 0;
      const timer = setInterval(() => {
        if (sock.destroyed) { clearInterval(timer); return; }
        if (i >= frames.length) { clearInterval(timer); return; }
        const f = frames[i++];
        sock.write(Buffer.concat([packetHeader(f.pts, f.flags, f.data.length), f.data]));
      }, 40);
      sock.on('close', () => clearInterval(timer));
    } else if (idx === 2) {
      // 控制 socket：收客户端发来的 1 类型消息
      state.controlSock = sock;
      sock.on('data', (d) => {
        let off = 0;
        while (off < d.length) {
          const type = d[off];
          state.controls.push({ type, raw: d.subarray(off) });
          if (type === C.TYPE.INJECT_TOUCH_EVENT) off += 32;
          else if (type === C.TYPE.INJECT_KEYCODE) off += 14;
          else if (type === C.TYPE.INJECT_SCROLL_EVENT) off += 21;
          else if (type === C.TYPE.SET_DISPLAY_POWER) off += 2;
          else if (type === C.TYPE.BACK_OR_SCREEN_ON) off += 2;
          else if (type === C.TYPE.RESIZE_DISPLAY) off += 5;
          else if (type === C.TYPE.START_APP) off += 1 + d[off + 1];
          else if (type === C.TYPE.INJECT_TEXT) off += 5 + d.readUInt32BE(off + 1);
          // GET_CLIPBOARD: [type][copyKey]
          else if (type === C.TYPE.GET_CLIPBOARD) off += 2;
          // SET_CLIPBOARD: [type][8B seq][1B paste][4B len][UTF-8]
          // 必须按长度跳过正文，否则正文里的字节会被当成下一条消息的类型
          else if (type === C.TYPE.SET_CLIPBOARD) off += 14 + d.readInt32BE(off + 10);
          else off += 1;
        }
      });
    } else {
      // _waitServerListening 的探测连接
      sock.destroy();
    }
  });
  state.server = server;
  state.close = () => { try { server.close(); } catch (_) { /* ignore */ } };
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      state.port = server.address().port;
      resolve(state);
    });
  });
}

// 假服务端（带音频）：连接顺序 video → audio → control，
// 音频头 4 字节 codec id，之后是 CONFIG 包（AOPUSHDR...）+ 两个数据包。
function startFakeAudioServer(port) {
  const state = { audioPkts: [], audioCfgs: [], conns: 0, connOrder: [], closed: false };
  const head = () => {
    const b = Buffer.alloc(4); b.writeUInt32BE(0x6f707573, 0); return b;
  };
  // 造一个符合服务端 fixOpusConfigPacket 的 CSD：
  //   AOPUSHDR + 8B 小端长度 + OpusHead(19B) + AOPUSDLY(8B) + AOPUSPRL(4B)
  const mkSeg = (tag, body) => {
    const h = Buffer.alloc(16);
    h.write(tag, 0, 'latin1');
    h.writeUInt32LE(body.length, 8);
    return Buffer.concat([h, body]);
  };
  const opusHead = Buffer.from('OpusHead\x01\x02\x38\x01\x80\xbb\x00\x00\x00\x00\x00', 'latin1');
  const csd = Buffer.concat([
    mkSeg('AOPUSHDR', opusHead),
    mkSeg('AOPUSDLY', Buffer.alloc(8)),
    mkSeg('AOPUSPRL', Buffer.alloc(4)),
  ]);
  const frames = [
    { pts: 0n, flags: PACKET_FLAG_CONFIG, data: csd },
    { pts: 1000n, flags: 0n, data: Buffer.from([0xfc, 0xff, 0xfe]) },
    { pts: 2000n, flags: 0n, data: Buffer.from([0xfc, 0xff, 0xfd]) },
  ];
  const server = net.createServer((sock) => {
    state.conns++;
    const idx = state.conns;
    state.connOrder.push(idx);
    if (idx === 1) {
      const devName = Buffer.alloc(64);
      devName.write('FAKE-PHONE', 0, 'utf8');
      const codec = Buffer.allocUnsafe(4); codec.writeUInt32BE(0x68323634, 0);
      const meta = Buffer.allocUnsafe(12);
      meta.writeUInt32BE(0x80000000, 0); meta.writeUInt32BE(720, 4); meta.writeUInt32BE(1560, 8);
      sock.write(Buffer.from([0]));
      sock.write(devName); sock.write(codec); sock.write(meta);
      sock.on('error', () => {});
    } else if (idx === 2) {
      // 音频 socket
      sock.write(head());
      let i = 0;
      const timer = setInterval(() => {
        if (sock.destroyed || i >= frames.length) { clearInterval(timer); return; }
        const f = frames[i++];
        sock.write(Buffer.concat([packetHeader(f.pts, f.flags, f.data.length), f.data]));
      }, 40);
      sock.on('close', () => clearInterval(timer));
      sock.on('error', () => {});
    } else {
      // 控制 socket
      sock.on('data', () => {});
      sock.on('error', () => {});
    }
  });
  state.close = () => { try { server.close(); } catch (_) { /* ignore */ } };
  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(port, '127.0.0.1', () => {
      state.port = server.address().port;
      resolve(state);
    });
  });
}

// 假 Adb：不碰真机
function makeFakeAdb(port) {
  return {
    adbPath: 'fake', serial: 'fake-serial',
    async exec(args) {
      const cmd = (args || []).join(' ');
      if (cmd.startsWith('shell test -f')) return 'no\n';
      return '';
    },
    async push() { return ''; },
    async forwardTcp0() { return port; },
    async forwardRemoveLocal() { return ''; },
    spawnDetached() {
      // 返回一个假进程，只带 EventEmitter 接口
      const { EventEmitter } = require('events');
      const p = new EventEmitter();
      p.killed = false;
      p.kill = () => { p.killed = true; p.emit('exit', 0, null); };
      p.stdout = new EventEmitter();
      p.stderr = new EventEmitter();
      return p;
    },
  };
}

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  ok   ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' :: ' + (e && e.message)); fail++; }
}
async function ta(name, fn) {
  try { await fn(); console.log('  ok   ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' :: ' + (e && e.message)); fail++; }
}

async function main() {
  console.log('== session.js（假服务端）==');

  // 先起服务端拿端口，再用它构造 Session
  const port0 = 0;
  let state = null;
  await ta('完整生命周期：握手 → 取帧 → 点击 → 熄屏 → 关闭', async () => {
    // 先占一个空闲端口
    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));

    state = await startFakeServer(port, { width: 720, height: 1560 });
    const adb = makeFakeAdb(state.port);
    // flexDisplay: true —— 只有 flex 屏才能被 RESIZE_DISPLAY 改尺寸，
    // 非 flex 时服务端会抛 IllegalStateException 并把自己 Killed（真机实测）。
    const sess = new Session({ adb, pkg: 'com.zhihu.android', width: 720, height: 1560, dpi: 320, flexDisplay: true });

    const packets = [];
    let readyInfo = null;
    sess.on('packet', (p) => packets.push(p));
    sess.on('ready', (info) => { readyInfo = info; });
    sess.on('error', () => { /* 真机路径才需要，这里吞掉避免 EventEmitter 抛 */ });
    // 假服务端不实现 scrcpy 的内部握手，跳过「TCP 探测等 listen」这一步
    sess._waitServerListening = async () => true;

    await sess.start();
    assert.ok(readyInfo, 'ready 事件没触发');
    assert.strictEqual(readyInfo.device, 'FAKE-PHONE');
    assert.strictEqual(readyInfo.codec, 'h264');
    assert.strictEqual(readyInfo.width, 720);
    assert.strictEqual(readyInfo.height, 1560);
    assert.strictEqual(readyInfo.clientResize, false);

    // START_APP 是启动后第一条控制消息
    await new Promise((r) => setTimeout(r, 300));
    const startApp = state.controls.find((c) => c.type === C.TYPE.START_APP);
    assert.ok(startApp, '没有发出 START_APP');
    assert.strictEqual(startApp.raw[1], 'com.zhihu.android'.length);
    assert.strictEqual(startApp.raw.subarray(2, 2 + startApp.raw[1]).toString(), 'com.zhihu.android');

    // 收到帧
    assert.ok(packets.length >= 2, '只收到 ' + packets.length + ' 帧');
    const cfgPkt = packets.find((p) => p.config);
    assert.ok(cfgPkt, '没有 config 包');
    assert.strictEqual(cfgPkt.pts, 0);
    const idr = packets.find((p) => p.keyFrame);
    assert.ok(idr, '没有关键帧');
    assert.strictEqual(String(idr.ptsRaw), '1000000');

    // 输入：点击 = DOWN + UP 两条触摸
    const before = state.controls.length;
    sess.tap(100, 200);
    await new Promise((r) => setTimeout(r, 200));
    const touches = state.controls.slice(before).filter((c) => c.type === C.TYPE.INJECT_TOUCH_EVENT);
    assert.strictEqual(touches.length, 2);
    assert.strictEqual(touches[0].raw[1], C.ACTION.DOWN);
    assert.strictEqual(touches[1].raw[1], C.ACTION.UP);
    // pointerId 8 字节
    assert.strictEqual(Number(touches[0].raw.readBigUInt64BE(2)), 0);
    // 坐标与屏幕尺寸
    assert.strictEqual(touches[0].raw.readInt32BE(10), 100);
    assert.strictEqual(touches[0].raw.readInt32BE(14), 200);
    assert.strictEqual(touches[0].raw.readUInt16BE(18), 720);
    assert.strictEqual(touches[0].raw.readUInt16BE(20), 1560);

    // 滚动 / 按键 / 文本 / 熄屏 / 尺寸
    sess.scroll(10, 20, 0.5);
    sess.keycode(C.KEY_ACTION.DOWN, C.KEYCODE.BACK);
    sess.typeText('你好');
    sess.setDisplayPower(false);
    sess.resizeDisplay(1560, 720);
    await new Promise((r) => setTimeout(r, 300));
    const types = state.controls.map((c) => c.type);
    assert.ok(types.includes(C.TYPE.INJECT_SCROLL_EVENT), '没有滚动');
    assert.ok(types.includes(C.TYPE.INJECT_KEYCODE), '没有按键');
    assert.ok(types.includes(C.TYPE.INJECT_TEXT), '没有文本');
    assert.ok(types.includes(C.TYPE.SET_DISPLAY_POWER), '没有熄屏');
    assert.ok(types.includes(C.TYPE.RESIZE_DISPLAY), '没有尺寸');
    assert.strictEqual(sess.width, 1560);
    assert.strictEqual(sess.height, 720);

    await sess.stop();
    assert.strictEqual(sess.state, 'closed');
  });

  // ---- 每块屏一份自己的 jar ----
  // 真机实测（HONOR MagicOS / Android 17）：`app_process` 把 CLASSPATH 指向的 jar
  // 加载完之后会把这个 jar 删掉。如果所有会话共用一个固定路径，前一个会话删掉、
  // 后一个会话的 app_process 就读不到它而静默退出 —— 表现为「窗口 0 帧、
  // 会话状态却全是 streaming」，极难查（2026-11-26 真机踩到）。
  // 因此每个会话必须按 scid 用自己的文件名，且 stop 时清掉自己那份。
  await ta('每个会话用自己那份 jar（按 scid 命名），互不共用', async () => {
    // 这条只验「推哪份、命令行用哪份、退出时清哪份」，不碰网络：
    // 直接调 _ensureServerPushed + _spawnServer，避开假服务端只能接两路连接的限制。
    const pushed = [];   // push 到的远端路径
    const execs = [];    // 跑过的 shell 命令
    const adb = {
      adbPath: 'fake', serial: 'fake-serial',
      async exec(args) {
        const cmd = (args || []).join(' ');
        execs.push(cmd);
        return '';
      },
      async push(local, remote) { pushed.push(remote); return ''; },
      async forwardTcp0() { return 1; },
      async forwardRemoveLocal() { return ''; },
      spawnDetached() {
        const { EventEmitter } = require('events');
        const p = new EventEmitter();
        p.killed = false;
        p.kill = () => { p.killed = true; p.emit('exit', 0, null); };
        p.stdout = new EventEmitter();
        p.stderr = new EventEmitter();
        return p;
      },
    };

    const mk = (scid) => new Session({ adb, pkg: 'x', scid, width: 720, height: 1560, dpi: 320 });
    const a = mk(0x11);
    const b = mk(0x22);
    await a._ensureServerPushed();
    a._spawnServer();
    await b._ensureServerPushed();
    b._spawnServer();

    const aJar = a.remoteJar;
    const bJar = b.remoteJar;
    assert.ok(/^\/data\/local\/tmp\/scrcpy-server-[0-9a-f]+\.jar$/.test(aJar), 'jar 名应带 scid：' + aJar);
    assert.notStrictEqual(aJar, bJar, '两个会话不能共用同一个 jar 路径');
    assert.deepStrictEqual(pushed, [aJar, bJar], 'push 的路径应各是自己的：' + pushed.join(','));
    // 命令行里必须用自己那份，而不是固定的 /data/local/tmp/scrcpy-server.jar
    assert.ok(a.serverCmd.includes('CLASSPATH=' + aJar), '命令行没用自己那份 jar：' + a.serverCmd);
    assert.ok(b.serverCmd.includes('CLASSPATH=' + bJar), '命令行没用自己那份 jar：' + b.serverCmd);

    await a.stop();
    await b.stop();
    // stop 时把自己那份删掉（-f 容忍已被 app_process 吃掉）
    assert.ok(execs.some((c) => c.includes('rm -f ' + aJar)), 'stop 没清掉自己那份 jar');
    assert.ok(execs.some((c) => c.includes('rm -f ' + bJar)), 'stop 没清掉自己那份 jar');
  });

  // ---- 音频通道 ----
  // 服务端 DesktopConnection.open() 里 socket 是按 video→audio→control 顺序
  // accept 的，三个都 accept 完才发设备名。所以开了 audio=true 却不去连
  // audio socket，服务端会永远卡在第二个 accept()，客户端表现为「读到哑字节
  // 之后一直没有设备名」（超时报 timeout reading device meta）。
  await ta('开音频时按 video→audio→control 的顺序连，且能读到音频包', async () => {
    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));

    const astate = await startFakeAudioServer(port);
    const adb = makeFakeAdb(astate.port);
    const sess = new Session({
      adb, pkg: 'com.zhihu.android', width: 720, height: 1560, dpi: 320,
      audio: true, audioCodec: 'opus', audioSource: 'output',
    });
    const cfgs = [];
    const pkts = [];
    let ready = null;
    sess.on('audio-config', (c) => cfgs.push(c));
    sess.on('audio-packet', (p) => pkts.push(p));
    sess.on('ready', (i) => { ready = i; });
    sess.on('error', () => {});
    sess._waitServerListening = async () => true;

    await sess.start();
    assert.ok(ready, 'ready 没触发（说明握手卡住了）');
    assert.strictEqual(ready.audio.codec, 'opus');
    assert.strictEqual(ready.audio.disabled, false);
    // 服务端启动参数里必须真的带上了音频
    assert.ok(sess.serverCmd.includes('audio=true'), '命令行没开音频：' + sess.serverCmd);
    assert.ok(sess.serverCmd.includes('audio_source=output'), '命令行没带 audio_source');
    assert.ok(sess.serverCmd.includes('audio_codec=opus'), '命令行没带 audio_codec');

    await new Promise((r) => setTimeout(r, 400));
    // CONFIG 包要拆出 OpusHead 当 description
    assert.strictEqual(cfgs.length, 1, 'audio-config 事件数量不对：' + cfgs.length);
    assert.strictEqual(cfgs[0].codec, 'opus');
    assert.ok(Buffer.isBuffer(cfgs[0].description), 'description 不是 Buffer');
    assert.strictEqual(cfgs[0].description.toString('latin1', 0, 8), 'OpusHead');
    assert.strictEqual(cfgs[0].description.length, 19);
    // 后面两个数据包要作为 audio-packet 上来（不能把 CONFIG 混进去）
    assert.strictEqual(pkts.length, 2, 'audio-packet 数量不对：' + pkts.length);
    assert.ok(pkts.every((p) => !p.config));

    await sess.stop();
    astate.close();
  });

  await ta('不开音频时不多连一条 socket（顺序仍是 video→control）', async () => {
    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));

    const state2 = await startFakeServer(port, { width: 720, height: 1560 });
    const adb = makeFakeAdb(state2.port);
    const sess = new Session({ adb, pkg: 'x', width: 720, height: 1560, dpi: 320 });
    sess.on('error', () => {});
    sess._waitServerListening = async () => true;
    await sess.start();
    assert.ok(sess.serverCmd.includes('audio=false'), '没开音频却发了 audio=true');
    assert.ok(!sess.serverCmd.includes('audio_codec='), '没开音频不该带 audio_codec');
    assert.strictEqual(sess.audioSock, null, '没开音频却连了 audio socket');
    await sess.stop();
    state2.close();
  });

  // 剪贴板双向：客户端能把文本推上去，服务端推过来的也能解出来。
  // 控制通道是双向的 —— 手机剪贴板一变，服务端会沿同一条 socket 往回写。
  await ta('剪贴板：推上去的消息格式正确，手机推过来的能解成事件', async () => {
    const probe = net.createServer();
    await new Promise((r) => probe.listen(0, '127.0.0.1', r));
    const port = probe.address().port;
    await new Promise((r) => probe.close(r));

    const st = await startFakeServer(port, { width: 720, height: 1560 });
    const adb = makeFakeAdb(st.port);
    const sess = new Session({ adb, pkg: 'com.zhihu.android', width: 720, height: 1560, dpi: 320 });
    sess.on('error', () => {});
    sess._waitServerListening = async () => true;
    try {
      await sess.start();

    const clips = [];
    let ack = null;
    sess.on('clipboard', (m) => clips.push(m));
    sess.on('clipboard-ack', (m) => { ack = m; });

    // 1) 电脑 → 手机：只置位、不粘贴，所以后面不该跟 KEYCODE_PASTE
    const before = st.controls.length;
    const okPush = sess.setClipboard('电脑上的文字');
    assert.strictEqual(okPush, true, 'setClipboard 应返回 true');
    await new Promise((r) => setTimeout(r, 200));
    const sent = st.controls.slice(before);
    const set = sent.find((c) => c.type === C.TYPE.SET_CLIPBOARD);
    assert.ok(set, '没发出 SET_CLIPBOARD');
    // 结构：[1B type][8B sequence][1B paste][4B len][UTF-8]
    const seq = set.raw.readBigUInt64BE(1);
    assert.ok(seq > 0n, 'sequence 应该是递增的正数，实际 ' + seq);
    assert.strictEqual(set.raw[9], 0, 'paste 标志应为 0（只置位不粘贴）');
    const len = set.raw.readInt32BE(10);
    const text = set.raw.subarray(14, 14 + len).toString('utf8');
    assert.strictEqual(text, '电脑上的文字');
    assert.ok(!sent.some((c) => c.type === C.TYPE.INJECT_KEYCODE), '只置位不该顺带发按键');
    assert.strictEqual(sess.lastClipSeq, seq, 'lastClipSeq 没记下这次序号');

    // 2) 手机 → 电脑：服务端沿控制 socket 推一条 CLIPBOARD
    const raw = Buffer.from('手机上的文字', 'utf8');
    const buf = Buffer.alloc(5 + raw.length);
    buf[0] = DM.TYPE.CLIPBOARD;
    buf.writeUInt32BE(raw.length, 1);
    raw.copy(buf, 5);
    st.controlSock.write(buf);
    await new Promise((r) => setTimeout(r, 200));
    assert.strictEqual(clips.length, 1, 'clipboard 事件数量不对：' + clips.length);
    assert.strictEqual(clips[0].text, '手机上的文字');

    // 3) 服务端回 ACK 也要能解出来
    const ab = Buffer.alloc(9);
    ab[0] = DM.TYPE.ACK_CLIPBOARD;
    ab.writeBigUInt64BE(seq, 1);
    st.controlSock.write(ab);
    await new Promise((r) => setTimeout(r, 200));
    assert.ok(ack, '没收到 clipboard-ack');
    assert.strictEqual(ack.sequence, seq);
    } finally {
      // 断言失败也要收尾，否则假服务端一直挂着、整个测试进程退不出去
      try { await sess.stop(); } catch (_) { /* 已断 */ }
      st.close();
    }
  });

  // 建窗后「App 落在手机主屏」的自愈（用户 m35568：「抢手机 app 没有成功 返回到壁纸了」）
  const makeRescueAdb = (calls) => ({
    adbPath: 'fake', serial: 'fake-serial',
    async shell(cmd) {
      calls.push(cmd);
      if (cmd.startsWith('cmd package resolve-activity')) {
        return 'priority=0\n  com.tencent.mm/.ui.LauncherUI\n';
      }
      if (cmd.startsWith('am start --display')) return 'Starting: Intent { ... }';
      return '';
    },
    async exec() { return ''; },
  });

  await ta('_scheduleRescue：App 在手机主屏时用 am start --display 搬过来', async () => {
    const calls = [];
    const sess = new Session({ adb: makeRescueAdb(calls), pkg: 'com.tencent.mm', width: 720, height: 1560, dpi: 320 });
    sess.displayId = 221;
    sess.topPackage = async () => 'com.android.launcher3';
    sess.phoneTopPackage = async () => 'com.tencent.mm';
    const got = [];
    sess.on('rescue', (e) => got.push(e));
    sess._scheduleRescue(5);
    await new Promise((r) => setTimeout(r, 150));
    assert.strictEqual(got.length, 1, '应该发一次 rescue，实际：' + JSON.stringify(got));
    assert.strictEqual(got[0].via, 'am-display');
    assert.ok(
      calls.some((c) => c.includes('am start --display 221 --user 0 -n com.tencent.mm/.ui.LauncherUI')),
      '没发显式落屏命令：' + calls.join(' | '),
    );
  });

  await ta('_scheduleRescue：窗口里已经是它 → 什么都不做', async () => {
    const calls = [];
    const sess = new Session({ adb: makeRescueAdb(calls), pkg: 'com.tencent.mm', width: 720, height: 1560, dpi: 320 });
    sess.displayId = 221;
    sess.topPackage = async () => 'com.tencent.mm';
    sess.phoneTopPackage = async () => 'com.tencent.mm';
    const got = [];
    sess.on('rescue', (e) => got.push(e));
    sess._scheduleRescue(5);
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(got.length, 0);
    assert.ok(!calls.some((c) => c.includes('am start --display')), calls.join(' | '));
  });

  await ta('_scheduleRescue：手机上也不是它 → 不抢（画面自己在动）', async () => {
    const calls = [];
    const sess = new Session({ adb: makeRescueAdb(calls), pkg: 'com.tencent.mm', width: 720, height: 1560, dpi: 320 });
    sess.displayId = 221;
    sess.topPackage = async () => 'com.android.launcher3';
    sess.phoneTopPackage = async () => 'com.android.settings';
    const got = [];
    sess.on('rescue', (e) => got.push(e));
    sess._scheduleRescue(5);
    await new Promise((r) => setTimeout(r, 120));
    assert.strictEqual(got.length, 0);
  });

  await ta('restartApp(hard)：优先 am start --display，而不是控制通道 START_APP', async () => {
    const calls = [];
    const adb = makeRescueAdb(calls);
    adb.shell = async (cmd) => {
      calls.push(cmd);
      if (cmd.startsWith('cmd package resolve-activity')) return 'com.tencent.mm/.ui.LauncherUI\n';
      if (cmd.startsWith('am start --display')) return 'Starting';
      return '';
    };
    const sess = new Session({ adb, pkg: 'com.tencent.mm', width: 720, height: 1560, dpi: 320 });
    sess.displayId = 221;
    sess.sendControl = (msg) => { calls.push('CONTROL-start-app'); return true; };
    const r = await sess.restartApp({ hard: true });
    assert.strictEqual(r.via, 'am-display');
    assert.ok(calls.some((c) => c.startsWith('am force-stop --user 0 com.tencent.mm')), '硬重启要先 force-stop');
    assert.ok(!calls.includes('CONTROL-start-app'), '不该退回控制通道');
  });

  if (state) state.close();
  await new Promise((r) => setTimeout(r, 100));

  console.log('----------------------------------------');
  console.log('pass=' + pass + ' fail=' + fail);
  // 不要用 process.exit()：Windows 上在还有正在关闭的 libuv 句柄时强退会撞
  // `Assertion failed: !(handle->flags & UV_HANDLE_CLOSING), file src\win\async.c, line 76`，
  // 退出码变成 1，把「全绿」报成失败（实测约 1/3 概率，见 run.js 的 FAILED 1）。
  // 改成置退出码让事件循环自然结束。
  process.exitCode = fail ? 1 : 0;
}

main().catch((e) => { console.error('EXCEPTION', e); process.exit(9); });
