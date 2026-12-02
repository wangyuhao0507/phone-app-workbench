'use strict';
// 服务端 → 客户端的控制通道消息（scrcpy 5.0.1 DeviceMessageWriter.java 逐字段对照）
//
// 为什么需要它：控制 socket 是**双向**的 —— 视频和音频是单向流，但手机也会沿着
// 控制通道往回写消息。不读它，剪贴板同步与 UHID 回执就永远收不到；更要紧的是
// 不读会让内核接收缓冲区堆满，最终反压到服务端的 controller 线程。
//
// 三种消息，全是 Java DataOutputStream 语义（大端）：
//   CLIPBOARD      [1B type=0][4B 长度][UTF-8 文本]
//   ACK_CLIPBOARD  [1B type=1][8B sequence]
//   UHID_OUTPUT    [1B type=2][2B id][2B 长度][数据]

const TYPE = {
  CLIPBOARD: 0,
  ACK_CLIPBOARD: 1,
  UHID_OUTPUT: 2,
};

// MESSAGE_MAX_SIZE = 1 << 18（256k）；CLIPBOARD_TEXT_MAX_LENGTH = MESSAGE_MAX_SIZE - 5
// （扣掉 1 字节类型 + 4 字节长度）。超过这个长度在协议里就是非法，必须当流坏了。
const MESSAGE_MAX_SIZE = 1 << 18;
const CLIPBOARD_TEXT_MAX_LENGTH = MESSAGE_MAX_SIZE - 5;

/**
 * 分片累积 + 逐条解析。TCP 不保证一次 data 就是一条完整消息，所以必须自己攒。
 *
 * push() 返回本轮解析出的完整消息数组；遇到无法识别的类型直接抛错 ——
 * 这种时候流已经错位，继续解析只会产出一串垃圾（剪贴板里出现乱码）。
 */
class DeviceMessageReader {
  constructor(opts = {}) {
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.buf = Buffer.alloc(0);
  }

  push(chunk) {
    if (chunk && chunk.length) {
      this.buf = this.buf.length ? Buffer.concat([this.buf, chunk]) : Buffer.from(chunk);
    }
    const out = [];
    for (;;) {
      const msg = this._shift();
      if (!msg) break;
      out.push(msg);
    }
    return out;
  }

  _shift() {
    const b = this.buf;
    if (!b.length) return null;
    const type = b[0];
    if (type === TYPE.CLIPBOARD) {
      if (b.length < 5) return null;
      const len = b.readUInt32BE(1);
      if (len > CLIPBOARD_TEXT_MAX_LENGTH) {
        throw new Error('剪贴板消息长度非法：' + len + '（上限 ' + CLIPBOARD_TEXT_MAX_LENGTH + '）');
      }
      if (b.length < 5 + len) return null;
      const raw = b.subarray(5, 5 + len);
      this.buf = b.subarray(5 + len);
      // 服务端已经按 UTF-8 字符边界截断过（StringUtils.getUtf8TruncationIndex），
      // 但为了不因为一个坏字节丢掉整条消息，这里仍然替换而不是抛错。
      return { type: 'clipboard', text: raw.toString('utf8') };
    }
    if (type === TYPE.ACK_CLIPBOARD) {
      if (b.length < 9) return null;
      const seq = b.readBigUInt64BE(1);
      this.buf = b.subarray(9);
      return { type: 'ack-clipboard', sequence: seq };
    }
    if (type === TYPE.UHID_OUTPUT) {
      if (b.length < 5) return null;
      const id = b.readUInt16BE(1);
      const len = b.readUInt16BE(3);
      if (b.length < 5 + len) return null;
      const data = Buffer.from(b.subarray(5, 5 + len));
      this.buf = b.subarray(5 + len);
      return { type: 'uhid-output', id, data };
    }
    throw new Error('控制通道收到未知消息类型：' + type);
  }

  get pending() {
    return this.buf.length;
  }
}

module.exports = {
  TYPE,
  MESSAGE_MAX_SIZE,
  CLIPBOARD_TEXT_MAX_LENGTH,
  DeviceMessageReader,
};
