'use strict';
// scrcpy 控制通道「手机 → 电脑」方向的消息解包（DeviceMessageWriter.java 对照）
//
// 协议（全部大端）：
//   CLIPBOARD      [1B type=0][4B 长度][UTF-8 文本]
//   ACK_CLIPBOARD  [1B type=1][8B sequence]
//   UHID_OUTPUT    [1B type=2][2B id][2B 长度][数据]

const { DeviceMessageReader, TYPE, CLIPBOARD_TEXT_MAX_LENGTH, MESSAGE_MAX_SIZE }
  = require('../src/main/scrcpy/device-message.js');

let pass = 0;
let fail = 0;
function ok(cond, name) {
  if (cond) { pass++; console.log('ok   ' + name); }
  else { fail++; console.log('FAIL ' + name); }
}

// ---- 剪贴板消息 ----
{
  const text = '你好，世界 🌍';
  const raw = Buffer.from(text, 'utf8');
  const buf = Buffer.alloc(5 + raw.length);
  buf[0] = TYPE.CLIPBOARD;
  buf.writeUInt32BE(raw.length, 1);
  raw.copy(buf, 5);
  const r = new DeviceMessageReader();
  const msgs = r.push(buf);
  ok(msgs.length === 1, '一条完整的剪贴板消息解出一条');
  ok(msgs[0].type === 'clipboard', '类型是 clipboard');
  ok(msgs[0].text === text, '中文与 emoji 都能原样还原');
  ok(r.pending === 0, '解完不剩字节');
}

// ---- 分片到达（TCP 不保证一次一条）----
{
  const text = 'abcdefghij';
  const raw = Buffer.from(text, 'utf8');
  const buf = Buffer.alloc(5 + raw.length);
  buf[0] = TYPE.CLIPBOARD;
  buf.writeUInt32BE(raw.length, 1);
  raw.copy(buf, 5);
  const r = new DeviceMessageReader();
  ok(r.push(buf.subarray(0, 3)).length === 0, '只到 3 字节时解不出消息');
  ok(r.push(buf.subarray(3, 7)).length === 0, '再到 7 字节仍解不出');
  const msgs = r.push(buf.subarray(7));
  ok(msgs.length === 1 && msgs[0].text === text, '剩余字节到齐后解出完整文本');
}

// ---- 一次到达多条 ----
{
  const t1 = 'one';
  const t2 = 'two';
  const mk = (s) => {
    const raw = Buffer.from(s, 'utf8');
    const b = Buffer.alloc(5 + raw.length);
    b[0] = TYPE.CLIPBOARD;
    b.writeUInt32BE(raw.length, 1);
    raw.copy(b, 5);
    return b;
  };
  const r = new DeviceMessageReader();
  const msgs = r.push(Buffer.concat([mk(t1), mk(t2)]));
  ok(msgs.length === 2, '一次到达两条能解出两条');
  ok(msgs[0].text === t1 && msgs[1].text === t2, '顺序正确');
}

// ---- ACK_CLIPBOARD ----
{
  const b = Buffer.alloc(9);
  b[0] = TYPE.ACK_CLIPBOARD;
  b.writeBigUInt64BE(7n, 1);
  const msgs = new DeviceMessageReader().push(b);
  ok(msgs.length === 1 && msgs[0].type === 'ack-clipboard', '解出 ack-clipboard');
  ok(msgs[0].sequence === 7n, 'sequence 是 BigInt 且值正确');
}

// ---- UHID_OUTPUT ----
{
  const data = Buffer.from([1, 2, 3, 4]);
  const b = Buffer.alloc(5 + data.length);
  b[0] = TYPE.UHID_OUTPUT;
  b.writeUInt16BE(3, 1);
  b.writeUInt16BE(data.length, 3);
  data.copy(b, 5);
  const msgs = new DeviceMessageReader().push(b);
  ok(msgs.length === 1 && msgs[0].type === 'uhid-output', '解出 uhid-output');
  ok(msgs[0].id === 3, 'id 正确');
  ok(Buffer.compare(msgs[0].data, data) === 0, '数据原样');
}

// ---- 非法输入 ----
{
  let threw = false;
  try {
    new DeviceMessageReader().push(Buffer.from([9, 0, 0, 0, 0]));
  } catch (_) { threw = true; }
  ok(threw, '未知消息类型直接抛错（流已错位，不能继续解）');

  threw = false;
  try {
    const b = Buffer.alloc(5);
    b[0] = TYPE.CLIPBOARD;
    b.writeUInt32BE(CLIPBOARD_TEXT_MAX_LENGTH + 1, 1);
    new DeviceMessageReader().push(b);
  } catch (_) { threw = true; }
  ok(threw, '剪贴板长度超过上限直接抛错');
}

// ---- 空输入与部分头 ----
{
  const r = new DeviceMessageReader();
  ok(r.push(Buffer.alloc(0)).length === 0, '空 chunk 不产生消息');
  ok(r.push(Buffer.from([TYPE.CLIPBOARD, 0, 0])).length === 0, '长度字段还没到齐时等着');
  ok(r.pending === 3, '未消化的字节留着');
}

ok(MESSAGE_MAX_SIZE === (1 << 18), 'MESSAGE_MAX_SIZE 与协议一致（256k）');
ok(CLIPBOARD_TEXT_MAX_LENGTH === MESSAGE_MAX_SIZE - 5, '文本上限 = 256k - 5');

console.log('----------------------------------------');
console.log('pass=' + pass + ' fail=' + fail);
process.exitCode = fail ? 1 : 0;
