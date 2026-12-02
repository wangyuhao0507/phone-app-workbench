'use strict';
// scrcpy 5.0.1 视频流解析（对照 server Streamer.java / DesktopConnection.java / SurfaceEncoder.java）
//
// 服务端写视频 socket 的顺序（Options 默认全为 true）：
//   1) DesktopConnection.sendDeviceMeta → 64 字节（UTF-8 设备名，尾部 0 填充）
//   2) SurfaceEncoder: streamer.writeVideoHeader()     → 4 字节 int codec id（大端 ASCII，如 0x68323634 = "h264"）
//   3) SurfaceEncoder: streamer.writeSessionMeta(w,h,isClientResize) → 4 字节 flags + 4 字节 width + 4 字节 height
//      flags 等于 (PACKET_FLAG_SESSION >> 32) = 0x80000000，客户端 resize 时 |= 1
//   4) 之后每帧：12 字节包头 [8 字节 ptsAndFlags][4 字节 packetSize]，再跟 packetSize 字节数据
//      ptsAndFlags 位：SESSION=1<<63, CONFIG=1<<62, KEY_FRAME=1<<61
//      注意：CONFIG 包（SPS/PPS）时 ptsAndFlags 整值等于 1<<62（不含时间戳）

const PACKET_FLAG_SESSION = 1n << 63n;
const PACKET_FLAG_CONFIG = 1n << 62n;
const PACKET_FLAG_KEY_FRAME = 1n << 61n;
const PTS_MASK = (1n << 61n) - 1n;

const DEVICE_NAME_FIELD_LENGTH = 64;
const VIDEO_HEADER_SIZE = 4;
const SESSION_META_SIZE = 12;
const PACKET_HEADER_SIZE = 12;

// codec id → 名字（VideoCodec.java: H264=0x68323634, H265=0x68323635, AV1=0x00617631, VP8=0x00767038, VP9=0x00767039）
const CODECS = {
  0x68323634: 'h264',
  0x68323635: 'h265',
  0x00617631: 'av1',
  0x00767038: 'vp8',
  0x00767039: 'vp9',
};
const DISABLED_STREAM_CODES = { 0: 'disabled', 1: 'error' };

function codecName(id) {
  if (id === 0) return DISABLED_STREAM_CODES[0];
  if (id === 1) return DISABLED_STREAM_CODES[1];
  return CODECS[id] || ('unknown:' + id.toString(16));
}

// 音频 codec id（AudioCodec.java：OPUS=0x6f707573, AAC=0x00616163, FLAC=0x666c6163, RAW=0x00726177）
//
// 注意音频头只有 4 字节、**没有**会话元（writeAudioHeader 只写 codec id，
// 不像视频那样接着写 writeSessionMeta）—— 采样率/声道数是固定编译期常量
// （AudioConfig：48000Hz 立体声 16bit），客户端自己知道，服务端不发。
const AUDIO_CODECS = {
  0x6f707573: 'opus',
  0x00616163: 'aac',
  0x666c6163: 'flac',
  0x00726177: 'raw',
};

function audioCodecName(id) {
  if (id === 0) return DISABLED_STREAM_CODES[0];
  if (id === 1) return DISABLED_STREAM_CODES[1];
  return AUDIO_CODECS[id] || ('unknown:' + id.toString(16));
}

// 音频头（4 字节 codec id）。禁用/错误用和视频同样的 0/1 约定：
//   0 → 采集不了，只继续投视频（非致命）
//   1 → 配置错误，整条会话得停（致命）
async function readAudioHeader(src) {
  const buf = await src.read(VIDEO_HEADER_SIZE);
  const id = buf.readUInt32BE(0);
  const name = audioCodecName(id);
  if (name === 'disabled' || name === 'error') {
    return { codecId: id, codec: name, disabled: true, fatal: name === 'error' };
  }
  return { codecId: id, codec: name, disabled: false, fatal: false };
}

// OPUS 的 config 包拆包（对照服务端 Streamer.fixOpusConfigPacket）
//
// 服务端发来的 CSD 是 Android MediaCodec 的「多段」格式，每段前面是
// 8 字节段 ID + 8 字节段长度（**native 字节序**，小端）：
//   41 4f 50 55 53 48 44 52  13 00 00 00 00 00 00 00   |AOPUSHDR........|
//   4f 70 75 73 48 65 61 64 ...                        |OpusHead........|  ← 这段才是 description
//   41 4f 50 55 53 44 4c 59 ...                        |AOPUSDLY........|
//   41 4f 50 55 53 50 52 4c ...                        |AOPUSPRL........|
//
// WebCodecs 的 AudioDecoder 要的 description 就是那一段 OpusHead（19 字节左右）。
// 直接把整包当 description 喂进去会 InvalidConfig。
//
// ★★ 实测修正（2026-11-26，模拟器 Android 14 + scrcpy-server 5.0.1）：
//   客户端真正收到的 CONFIG 包里**外层已经被服务端剥掉了** ——
//   Streamer.fixOpusConfigPacket() 在发送前就把 buffer.limit 改到 OpusHead 那一段，
//   所以线上收到的是**裸 OpusHead**：
//     4f70757348656164 0102 3801 80bb 0000000000   （19 字节）
//   上面注释里那种带 AOPUSHDR 的形态是**服务端内部 buffer 的原始样子**，不是线上的样子。
//   第一版只认带包装的，结果 description 永远是 null、浏览器 configure 拿不到
//   OpusHead，声音出不来。所以两种形态都要认。
function parseOpusConfig(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  // 形态一：裸 OpusHead（正常线上形态）
  if (b.length >= 8 && b.toString('latin1', 0, 8) === 'OpusHead') return b;
  // 形态二：带 AOPUSHDR 包装（兜底，防换版本后又变回来）
  if (b.length < 16) throw new Error('OPUS config too short: ' + b.length);
  if (b.toString('latin1', 0, 8) !== 'AOPUSHDR') {
    throw new Error('OPUS header not found');
  }
  // 长度是 native 字节序（Android 上就是小端）
  const size = b.readUInt32LE(8);
  const start = 16;
  if (size <= 0 || start + size > b.length) {
    throw new Error('invalid OPUS block size: ' + size);
  }
  return b.subarray(start, start + size);
}

// FLAC 的 config 包（Streamer.fixFlacConfigPacket）：`fLaC` + 4 字节大端长度 + 数据
// 同样：线上收到的是**已剥过包装**的裸 STREAMINFO 块（服务端改了 limit），
// 所以没有 `fLaC` 头也正常，原样返回。
function parseFlacConfig(buf) {
  const b = Buffer.isBuffer(buf) ? buf : Buffer.from(buf);
  if (!b.length) throw new Error('FLAC config empty');
  if (b.length >= 4 && b.toString('latin1', 0, 4) === 'fLaC') {
    if (b.length < 8) throw new Error('FLAC config too short: ' + b.length);
    const size = b.readUInt32BE(4);
    if (size <= 0 || 8 + size > b.length) throw new Error('invalid FLAC block size: ' + size);
    return b.subarray(8, 8 + size);
  }
  return b;
}

// 把配置包变成 AudioDecoder 需要的 description。
// AAC 不需要（codec 串里已带 profile），raw 也不用解。
function audioDescription(codec, payload) {
  if (codec === 'opus') return parseOpusConfig(payload);
  if (codec === 'flac') return parseFlacConfig(payload);
  return null;
}

// 从它里面按需读字节的源
class ByteSource {
  constructor(stream) {
    this.stream = stream;
    this.chunks = [];
    this.length = 0;
    this.waiter = null;
    this.ended = false;
    stream.on('data', (d) => { this.chunks.push(d); this.length += d.length; this._kick(); });
    stream.on('end', () => { this.ended = true; this._kick(); });
    stream.on('close', () => { this.ended = true; this._kick(); });
    stream.on('error', (e) => { this.error = e; this.ended = true; this._kick(); });
  }
  _kick() {
    const w = this.waiter; this.waiter = null;
    if (w) w();
  }
  _take(n) {
    const out = Buffer.allocUnsafe(n);
    let off = 0;
    while (off < n) {
      const c = this.chunks[0];
      const need = n - off;
      if (c.length <= need) { c.copy(out, off); off += c.length; this.chunks.shift(); }
      else { c.copy(out, off, 0, need); this.chunks[0] = c.subarray(need); off += need; }
    }
    this.length -= n;
    return out;
  }
  async read(n) {
    while (this.length < n) {
      if (this.ended) {
        if (this.error) throw this.error;
        throw new Error('stream ended with ' + this.length + '/' + n + ' bytes buffered');
      }
      await new Promise((r) => { this.waiter = r; });
    }
    return this._take(n);
  }
  // 阻塞式读，供纯解析测试用（喂完整 Buffer）
  static fromBuffer(buf) {
    const s = new (require('stream').PassThrough)();
    const bs = new ByteSource(s);
    process.nextTick(() => { s.end(buf); });
    return bs;
  }
}

// 握手：读设备名（64 字节）
async function readDeviceMeta(src) {
  const buf = await src.read(DEVICE_NAME_FIELD_LENGTH);
  const z = buf.indexOf(0);
  const nameBuf = z >= 0 ? buf.subarray(0, z) : buf;
  return { name: nameBuf.toString('utf8'), raw: buf };
}

// 读 4 字节 codec 头
async function readVideoHeader(src) {
  const buf = await src.read(VIDEO_HEADER_SIZE);
  const id = buf.readUInt32BE(0);
  const name = codecName(id);
  if (name === 'disabled' || name === 'error') {
    return { codecId: id, codec: name, disabled: true, fatal: name === 'error' };
  }
  return { codecId: id, codec: name, disabled: false };
}

// 读会话元：flags + width + height
async function readSessionMeta(src) {
  const buf = await src.read(SESSION_META_SIZE);
  const flagsRaw = buf.readUInt32BE(0);
  const isSession = (flagsRaw & 0x80000000) !== 0;
  if (!isSession) throw new Error('expected session meta, got flags=0x' + flagsRaw.toString(16));
  const clientResize = (flagsRaw & 1) !== 0;
  return { width: buf.readUInt32BE(4), height: buf.readUInt32BE(8), clientResize, flagsRaw };
}

// 读一帧媒体包（12 字节包头 + payload）
//
// 需要特别处理「会话包」（尺寸变化通知）：服务端 Streamer.writeSessionMeta()
// 写的是 12 字节裸数据 flags(4)+width(4)+height(4)，**不走 writeFrameMeta**，
// 所以它没有 size 字段、也没有载荷。按普通包头去读会把 height 当成 size
// 去吞 height 个字节，后面的视频包全部错位 —— 表现为「转屏后画面卡死」。
//
// 判据仍是前 8 字节的 bit63：会话包的 flags 高位置 1，正好等于 PACKET_FLAG_SESSION。
async function readPacket(src) {
  const head = await src.read(PACKET_HEADER_SIZE);
  const ptsAndFlags = head.readBigUInt64BE(0);
  if ((ptsAndFlags & PACKET_FLAG_SESSION) !== 0n) {
    return {
      session: true,
      clientResize: (head.readUInt32BE(0) & 1) !== 0,
      width: head.readUInt32BE(4),
      height: head.readUInt32BE(8),
      config: false,
      keyFrame: false,
      pts: 0,
      ptsRaw: 0n,
      size: 0,
      data: Buffer.alloc(0),
    };
  }
  const size = head.readUInt32BE(8);
  const config = (ptsAndFlags & PACKET_FLAG_CONFIG) === PACKET_FLAG_CONFIG;
  const keyFrame = (ptsAndFlags & PACKET_FLAG_KEY_FRAME) !== 0n;
  // CONFIG 包整值就是 PACKET_FLAG_CONFIG，此时没有意义的时间戳
  const ptsRaw = ptsAndFlags & PTS_MASK;
  // 微秒；2^53 微秒 ≈ 285 年，实际 pts 是开机以来的微秒数，Number 足够
  const pts = config ? 0 : Number(ptsRaw);
  const data = size > 0 ? await src.read(size) : Buffer.alloc(0);
  return { pts, ptsRaw, config, keyFrame, session: false, size, data };
}

// 完整握手：设备名 → codec 头 → 会话元
async function handshake(src) {
  const device = await readDeviceMeta(src);
  const video = await readVideoHeader(src);
  if (video.disabled) throw new Error('video stream ' + video.codec);
  const session = await readSessionMeta(src);
  return { device, video, session };
}

module.exports = {
  PACKET_FLAG_SESSION, PACKET_FLAG_CONFIG, PACKET_FLAG_KEY_FRAME, PTS_MASK,
  DEVICE_NAME_FIELD_LENGTH, VIDEO_HEADER_SIZE, SESSION_META_SIZE, PACKET_HEADER_SIZE,
  CODECS, codecName, ByteSource, readDeviceMeta, readVideoHeader, readSessionMeta, readPacket, handshake,
  AUDIO_CODECS, audioCodecName, readAudioHeader, parseOpusConfig, parseFlacConfig, audioDescription,
};
