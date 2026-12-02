'use strict';
// 协议层单测：不依赖手机，用自造字节流验证 control.js / stream.js 与 Java 服务端逐字节对齐

const assert = require('assert');
const C = require('../src/main/scrcpy/control');
const S = require('../src/main/scrcpy/stream');

let pass = 0, fail = 0;
function t(name, fn) {
  try { fn(); console.log('  ok   ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' :: ' + (e && e.message)); fail++; }
}
async function ta(name, fn) {
  try { await fn(); console.log('  ok   ' + name); pass++; }
  catch (e) { console.log('  FAIL ' + name + ' :: ' + (e && e.message)); fail++; }
}

console.log('== control.js ==');
t('type 常量与 Java 一致', () => {
  assert.strictEqual(C.TYPE.INJECT_KEYCODE, 0);
  assert.strictEqual(C.TYPE.START_APP, 16);
  assert.strictEqual(C.TYPE.RESET_VIDEO, 17);
  assert.strictEqual(C.TYPE.RESIZE_DISPLAY, 21);
  assert.strictEqual(C.TYPE.SCAN_FILE, 22);
});

t('injectKeycode 14 字节，字段大端', () => {
  const b = C.injectKeycode(C.KEY_ACTION.DOWN, 66, 0, 0);
  assert.strictEqual(b.length, 14);
  assert.strictEqual(b[0], 0);
  assert.strictEqual(b[1], 0);
  assert.strictEqual(b.readInt32BE(2), 66);
  assert.strictEqual(b.readInt32BE(6), 0);
  assert.strictEqual(b.readInt32BE(10), 0);
});

t('injectText 4 字节长度前缀 + UTF-8', () => {
  const b = C.injectText('你好abc');
  assert.strictEqual(b[0], 1);
  assert.strictEqual(b.readInt32BE(1), Buffer.byteLength('你好abc', 'utf8')); // 9
  assert.strictEqual(b.subarray(5).toString('utf8'), '你好abc');
});

t('injectTouch 字段顺序与长度', () => {
  const b = C.injectTouch(C.ACTION.DOWN, 0, 100, 200, 720, 1560, 1.0, 0, 1);
  assert.strictEqual(b.length, 32);
  let p = 0;
  assert.strictEqual(b[p++], 2);
  assert.strictEqual(b[p++], 0);
  assert.strictEqual(b.readBigUInt64BE(p), 0n); p += 8;
  assert.strictEqual(b.readInt32BE(p), 100); p += 4;
  assert.strictEqual(b.readInt32BE(p), 200); p += 4;
  assert.strictEqual(b.readUInt16BE(p), 720); p += 2;
  assert.strictEqual(b.readUInt16BE(p), 1560); p += 2;
  assert.strictEqual(b.readUInt16BE(p), 0xffff); p += 2; // pressure 1.0
  assert.strictEqual(b.readInt32BE(p), 0); p += 4;
  assert.strictEqual(b.readInt32BE(p), 1);
});

t('injectScroll 字段（scroll 用 *2048 编码）', () => {
  const b = C.injectScroll(10, 20, 720, 1560, 0, 1, 0);
  assert.strictEqual(b.length, 21);
  let p = 1;
  assert.strictEqual(b.readInt32BE(p), 10); p += 4;
  assert.strictEqual(b.readInt32BE(p), 20); p += 4;
  assert.strictEqual(b.readUInt16BE(p), 720); p += 2;
  assert.strictEqual(b.readUInt16BE(p), 1560); p += 2;
  assert.strictEqual(b.readInt16BE(p), 0); p += 2;
  assert.strictEqual(b.readInt16BE(p), 2048); p += 2;
  assert.strictEqual(b.readInt32BE(p), 0);
});

t('setClipboard 长度前缀为截断后字节数', () => {
  const b = C.setClipboard(7, 'abc中文', false);
  assert.strictEqual(b[0], 9);
  assert.strictEqual(b.readBigUInt64BE(1), 7n);
  assert.strictEqual(b[9], 0);
  assert.strictEqual(b.readInt32BE(10), Buffer.byteLength('abc中文', 'utf8'));
  assert.strictEqual(b.subarray(14).toString('utf8'), 'abc中文');
});

t('startApp 用 1 字节长度', () => {
  const b = C.startApp('com.zhihu.android');
  assert.strictEqual(b[0], 16);
  assert.strictEqual(b[1], 'com.zhihu.android'.length);
  assert.strictEqual(b.subarray(2).toString('utf8'), 'com.zhihu.android');
});

t('resizeDisplay 5 字节 unsigned short', () => {
  const b = C.resizeDisplay(720, 1560);
  assert.strictEqual(b.length, 5);
  assert.strictEqual(b[0], 21);
  assert.strictEqual(b.readUInt16BE(1), 720);
  assert.strictEqual(b.readUInt16BE(3), 1560);
});

t('setDisplayPower', () => {
  assert.deepStrictEqual([...C.setDisplayPower(true)], [10, 1]);
  assert.deepStrictEqual([...C.setDisplayPower(false)], [10, 0]);
});

t('backOrScreenOn / getClipboard / empty', () => {
  assert.deepStrictEqual([...C.backOrScreenOn(C.ACTION.UP)], [4, 1]);
  assert.deepStrictEqual([...C.getClipboard()], [8, 0]);
  assert.deepStrictEqual([...C.empty(C.TYPE.RESET_VIDEO)], [17]);
});

t('utf8Truncate 不切断多字节', () => {
  const raw = Buffer.from('中文中文', 'utf8'); // 12 字节
  const cut = C.utf8Truncate(raw, 7); // 第 7 字节落在第 3 个字的中间 → 退到 6
  assert.ok(cut.length === 6, 'expect 6 bytes, got ' + cut.length);
  assert.strictEqual(cut.toString('utf8'), '中文');
  assert.strictEqual(C.utf8Truncate(raw, 100).length, 12);
});

// 手工构造一段服务端字节流
function buildStream({ deviceName = 'PPG-AN00', codecId = 0x68323634, width = 720, height = 1560, clientResize = false, packets = [] }) {
  const parts = [];
  const nameBuf = Buffer.alloc(64);
  Buffer.from(deviceName, 'utf8').copy(nameBuf, 0, 0, 63);
  parts.push(nameBuf);

  const hdr = Buffer.alloc(4); hdr.writeUInt32BE(codecId, 0); parts.push(hdr);

  const sess = Buffer.alloc(12);
  sess.writeUInt32BE((0x80000000 | (clientResize ? 1 : 0)) >>> 0, 0);
  sess.writeUInt32BE(width, 4);
  sess.writeUInt32BE(height, 8);
  parts.push(sess);

  for (const p of packets) {
    if (p.session) {
      // 会话包：Streamer.writeSessionMeta() 写的是 12 字节裸数据
      // flags(4) + width(4) + height(4)，没有 size、没有载荷。
      const sess = Buffer.alloc(12);
      sess.writeUInt32BE((0x80000000 | (p.clientResize ? 1 : 0)) >>> 0, 0);
      sess.writeUInt32BE(p.width, 4);
      sess.writeUInt32BE(p.height, 8);
      parts.push(sess);
      continue;
    }
    const head = Buffer.alloc(12);
    let flags = p.config ? S.PACKET_FLAG_CONFIG : BigInt(p.pts || 0);
    if (p.keyFrame && !p.config) flags |= S.PACKET_FLAG_KEY_FRAME;
    head.writeBigUInt64BE(flags, 0);
    head.writeUInt32BE(p.data.length, 8);
    parts.push(head, p.data);
  }
  return Buffer.concat(parts);
}

async function main() {
  console.log('\n== stream.js ==');

  await ta('握手：设备名 64 字节 + codec 头 + 会话元', async () => {
    const src = S.ByteSource.fromBuffer(buildStream({}));
    const h = await S.handshake(src);
    assert.strictEqual(h.device.name, 'PPG-AN00');
    assert.strictEqual(h.video.codec, 'h264');
    assert.strictEqual(h.session.width, 720);
    assert.strictEqual(h.session.height, 1560);
    assert.strictEqual(h.session.clientResize, false);
  });

  await ta('codec 头：h265 / vp8 / vp9 / av1 / 禁用', async () => {
    for (const [id, name] of [[0x68323635, 'h265'], [0x00767038, 'vp8'], [0x00767039, 'vp9'], [0x00617631, 'av1']]) {
      const src = S.ByteSource.fromBuffer(buildStream({ codecId: id }));
      const h = await S.handshake(src);
      assert.strictEqual(h.video.codec, name);
    }
    const src = S.ByteSource.fromBuffer(buildStream({ codecId: 1 }));
    await S.readDeviceMeta(src); // 解码器头前必须先吃掉 64 字节设备名
    const d = await S.readVideoHeader(src);
    assert.strictEqual(d.disabled, true);
    assert.strictEqual(d.fatal, true);
  });

  await ta('clientResize 位', async () => {
    const src = S.ByteSource.fromBuffer(buildStream({ clientResize: true }));
    const h = await S.handshake(src);
    assert.strictEqual(h.session.clientResize, true);
  });

  await ta('媒体包：pts/keyFrame/config 解析', async () => {
    const packets = [
      { config: true, data: Buffer.from([0, 0, 0, 1, 0x67]) },
      { pts: 1000000, keyFrame: true, data: Buffer.from([0, 0, 0, 1, 0x65, 1, 2, 3]) },
      { pts: 1033333, keyFrame: false, data: Buffer.from([0, 0, 0, 1, 0x41, 9]) },
    ];
    const src = S.ByteSource.fromBuffer(buildStream({ packets }));
    await S.handshake(src);

    const p0 = await S.readPacket(src);
    assert.strictEqual(p0.config, true);
    assert.strictEqual(p0.keyFrame, false);
    assert.strictEqual(p0.pts, 0);
    assert.strictEqual(p0.size, 5);
    assert.deepStrictEqual([...p0.data], [0, 0, 0, 1, 0x67]);

    const p1 = await S.readPacket(src);
    assert.strictEqual(p1.config, false);
    assert.strictEqual(p1.keyFrame, true);
    assert.strictEqual(p1.pts, 1000000);
    assert.strictEqual(p1.size, 8);

    const p2 = await S.readPacket(src);
    assert.strictEqual(p2.keyFrame, false);
    assert.strictEqual(p2.pts, 1033333);
    assert.strictEqual(p2.size, 6);
  });

  await ta('pts 最大值不与标志位串味', async () => {
    const maxPts = (1n << 61n) - 1n;
    const src = S.ByteSource.fromBuffer(buildStream({
      packets: [{ pts: maxPts, keyFrame: false, data: Buffer.from([1]) }],
    }));
    await S.handshake(src);
    const p = await S.readPacket(src);
    assert.strictEqual(p.size, 1);
    assert.strictEqual(p.ptsRaw, maxPts);         // BigInt 精确
    // Number 在 2^53 以上会丢精度，故 pts 只用于展示/排序；需要精确值用 ptsRaw
    assert.ok(Math.abs(p.pts - Number(maxPts)) < 1024, 'float pts 只近似');
  });

  await ta('流提前结束时报错而不是挂死', async () => {
    const src = S.ByteSource.fromBuffer(buildStream({}).subarray(0, 40));
    let threw = null;
    try { await S.handshake(src); } catch (e) { threw = e; }
    assert.ok(threw, 'should have thrown');
    assert.ok(/stream ended/.test(threw.message), threw.message);
  });

  await ta('分块到达（模拟 TCP 拆包）也能正确解析', async () => {
    const raw = buildStream({
      packets: [{ config: true, data: Buffer.from([0, 0, 0, 1, 0x67, 0x42]) }, { pts: 5, keyFrame: true, data: Buffer.alloc(300, 7) }],
    });
    const { PassThrough } = require('stream');
    const s = new PassThrough();
    const src = new S.ByteSource(s);
    // 每 7 字节吐一次
    (async () => {
      for (let i = 0; i < raw.length; i += 7) {
        s.write(raw.subarray(i, Math.min(i + 7, raw.length)));
        await new Promise((r) => setTimeout(r, 1));
      }
      s.end();
    })();
    const h = await S.handshake(src);
    assert.strictEqual(h.session.width, 720);
    const p0 = await S.readPacket(src);
    assert.strictEqual(p0.config, true);
    const p1 = await S.readPacket(src);
    assert.strictEqual(p1.size, 300);
    assert.strictEqual(p1.data[299], 7);
  });

  await ta('流中会话包（转屏通知）：12 字节无载荷，不吞后续视频包', async () => {
    // 复现 A4：服务端 Streamer.writeSessionMeta() 只写 flags+width+height
    // 共 12 字节，没有 size 字段。旧实现把 height 当 size 去读 height 个
    // 字节，把后面所有视频包都吞掉 → 转屏后画面卡死。
    const packets = [
      { pts: 100, keyFrame: true, data: Buffer.from([0, 0, 0, 1, 0x65, 1]) },
      { session: true, width: 800, height: 600, clientResize: true },
      { pts: 200, keyFrame: true, data: Buffer.from([0, 0, 0, 1, 0x65, 2, 3, 4]) },
    ];
    const src = S.ByteSource.fromBuffer(buildStream({ packets }));
    await S.handshake(src);

    const p0 = await S.readPacket(src);
    assert.strictEqual(p0.session, false);
    assert.strictEqual(p0.size, 6);

    const s1 = await S.readPacket(src);
    assert.strictEqual(s1.session, true);
    assert.strictEqual(s1.width, 800);
    assert.strictEqual(s1.height, 600);
    assert.strictEqual(s1.clientResize, true);
    assert.strictEqual(s1.size, 0);
    assert.strictEqual(s1.data.length, 0);

    // 关键断言：会话包之后的视频包必须完整读到（旧实现这里会挂住/错位）
    const p2 = await S.readPacket(src);
    assert.strictEqual(p2.session, false);
    assert.strictEqual(p2.size, 8);
    assert.deepStrictEqual([...p2.data], [0, 0, 0, 1, 0x65, 2, 3, 4]);
    assert.strictEqual(p2.pts, 200);
  });

  await ta('会话包 clientResize 位为 0 时也正确判定', async () => {
    const src = S.ByteSource.fromBuffer(buildStream({
      packets: [{ session: true, width: 720, height: 1560, clientResize: false }],
    }));
    await S.handshake(src);
    const s = await S.readPacket(src);
    assert.strictEqual(s.session, true);
    assert.strictEqual(s.clientResize, false);
    assert.strictEqual(s.width, 720);
  });

  console.log('\n== stream.js 音频 ==');

  // 音频和视频共用 ByteSource，但要单独验证两件事：
  //  ① 音频头只有 4 字节 codec id（不像视频后面还跟 12 字节会话元）；
  //  ② OPUS/FLAC 的 config 包是 Android MediaCodec 的「多段 CSD」，
  //     必须拆出中间那段才是 WebCodecs 的 description。
  function audioHeader(id) {
    const b = Buffer.alloc(4);
    b.writeUInt32BE(id >>> 0, 0);
    return b;
  }

  await ta('readAudioHeader 认出 opus / aac / flac / raw', async () => {
    const cases = [[0x6f707573, 'opus'], [0x00616163, 'aac'], [0x666c6163, 'flac'], [0x00726177, 'raw']];
    for (const [id, name] of cases) {
      const h = await S.readAudioHeader(S.ByteSource.fromBuffer(audioHeader(id)));
      assert.strictEqual(h.codec, name);
      assert.strictEqual(h.codecId, id);
      assert.strictEqual(h.disabled, false);
      assert.strictEqual(h.fatal, false);
    }
  });

  await ta('readAudioHeader：0 = 采集不了只投视频（非致命）', async () => {
    const h = await S.readAudioHeader(S.ByteSource.fromBuffer(audioHeader(0)));
    assert.strictEqual(h.codec, 'disabled');
    assert.strictEqual(h.disabled, true);
    assert.strictEqual(h.fatal, false);
  });

  await ta('readAudioHeader：1 = 配置错误（致命，会话要停）', async () => {
    const h = await S.readAudioHeader(S.ByteSource.fromBuffer(audioHeader(1)));
    assert.strictEqual(h.codec, 'error');
    assert.strictEqual(h.disabled, true);
    assert.strictEqual(h.fatal, true);
  });

  await ta('音频头之后紧跟的包能正常读（头不吞字节）', async () => {
    const stream = Buffer.concat([
      audioHeader(0x6f707573),
      buildStream({ packets: [{ pts: 500, data: Buffer.from([1, 2, 3]) }] }),
    ]);
    const src = S.ByteSource.fromBuffer(stream);
    const h = await S.readAudioHeader(src);
    assert.strictEqual(h.codec, 'opus');
    await S.handshake(src);
    const p = await S.readPacket(src);
    assert.strictEqual(p.pts, 500);
    assert.deepStrictEqual([...p.data], [1, 2, 3]);
  });

  await ta('parseOpusConfig 认裸 OpusHead（服务端 fixOpusConfigPacket 已剥掉外层，这是线上真实形态）', () => {
    // 2026-11-26 实测模拟器抓到的原始字节：19 字节裸 OpusHead
    const raw = Buffer.from('4f707573486561640102380180bb0000000000', 'hex');
    const got = S.parseOpusConfig(raw);
    assert.strictEqual(got.toString('latin1', 0, 8), 'OpusHead');
    assert.strictEqual(got.length, 19);
    assert.deepStrictEqual([...got], [...raw]);
  });

  await ta('parseOpusConfig 也认带 AOPUSHDR 的旧形态（兜底，防换版本）', () => {
    const head = Buffer.from('OpusHead\x01\x02\x38\x01\x80\xbb\x00\x00\x00\x00\x00', 'latin1');
    const mk = (tag, body) => {
      const h = Buffer.alloc(16);
      h.write(tag, 0, 'latin1');
      h.writeUInt32LE(body.length, 8); // 服务端用 native 字节序，Android 是小端
      return Buffer.concat([h, body]);
    };
    const full = Buffer.concat([
      mk('AOPUSHDR', head),
      mk('AOPUSDLY', Buffer.alloc(8)),
      mk('AOPUSPRL', Buffer.alloc(4)),
    ]);
    const got = S.parseOpusConfig(full);
    assert.strictEqual(got.toString('latin1', 0, 8), 'OpusHead');
    assert.strictEqual(got.length, head.length);
    assert.deepStrictEqual([...got], [...head]);
  });

  await ta('parseOpusConfig 拒绝既不是 OpusHead 也不是 AOPUSHDR 的垃圾', () => {
    assert.throws(() => S.parseOpusConfig(Buffer.from('garbage-padding-here')), /OPUS header not found/);
    assert.throws(() => S.parseOpusConfig(Buffer.alloc(4)), /too short/);
  });

  await ta('parseOpusConfig 拒绝长度越界', () => {
    const h = Buffer.alloc(16);
    h.write('AOPUSHDR', 0, 'latin1');
    h.writeUInt32LE(9999, 8);
    assert.throws(() => S.parseOpusConfig(Buffer.concat([h, Buffer.alloc(4)])), /invalid OPUS block size/);
  });

  await ta('parseFlacConfig：带 fLaC 头时剥掉头，裸 STREAMINFO 原样返回', () => {
    const body = Buffer.from([0x66, 0x4c, 0x61, 0x43, 0x00, 0x00, 0x00, 0x22]);
    const h = Buffer.alloc(8);
    h.write('fLaC', 0, 'latin1');
    h.writeUInt32BE(body.length, 4);
    const got = S.parseFlacConfig(Buffer.concat([h, body]));
    assert.deepStrictEqual([...got], [...body]);
    // 线上真实形态：服务端已剥过包装，裸 STREAMINFO 原样返回
    const streaminfo = Buffer.from('100010000000000000000bb802f0', 'hex');
    assert.deepStrictEqual([...S.parseFlacConfig(streaminfo)], [...streaminfo]);
    assert.throws(() => S.parseFlacConfig(Buffer.alloc(0)), /FLAC config empty/);
  });

  await ta('audioDescription 按 codec 分派，AAC/raw 不需要 description', () => {
    assert.strictEqual(S.audioDescription('aac', Buffer.alloc(0)), null);
    assert.strictEqual(S.audioDescription('raw', Buffer.alloc(0)), null);
  });

  console.log('\n----------------------------------------');
  console.log('pass=' + pass + ' fail=' + fail);
  // 不要用 process.exit()：Windows 上还有正在关闭的 libuv 句柄时强退会撞
  // Assertion failed: !(handle->flags & UV_HANDLE_CLOSING) 变成 exit 1，把全绿报成失败。
  process.exitCode = fail ? 1 : 0;
}

main();
