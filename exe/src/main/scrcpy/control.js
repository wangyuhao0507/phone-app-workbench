'use strict';
// scrcpy 5.0.1 控制消息编码（服务端 ControlMessageReader.java 逐字段对照）
// 全部数值为大端（Java DataOutputStream 语义）

const TYPE = {
  INJECT_KEYCODE: 0,
  INJECT_TEXT: 1,
  INJECT_TOUCH_EVENT: 2,
  INJECT_SCROLL_EVENT: 3,
  BACK_OR_SCREEN_ON: 4,
  EXPAND_NOTIFICATION_PANEL: 5,
  EXPAND_SETTINGS_PANEL: 6,
  COLLAPSE_PANELS: 7,
  GET_CLIPBOARD: 8,
  SET_CLIPBOARD: 9,
  SET_DISPLAY_POWER: 10,
  ROTATE_DEVICE: 11,
  UHID_CREATE: 12,
  UHID_INPUT: 13,
  UHID_DESTROY: 14,
  OPEN_HARD_KEYBOARD_SETTINGS: 15,
  START_APP: 16,
  RESET_VIDEO: 17,
  CAMERA_SET_TORCH: 18,
  CAMERA_ZOOM_IN: 19,
  CAMERA_ZOOM_OUT: 20,
  RESIZE_DISPLAY: 21,
  SCAN_FILE: 22,
};

// MotionEvent.ACTION_*
const ACTION = { DOWN: 0, UP: 1, MOVE: 2, CANCEL: 3, OUTSIDE: 4, POINTER_DOWN: 5, POINTER_UP: 6 };
// KeyEvent.ACTION_*
const KEY_ACTION = { DOWN: 0, UP: 1 };
// MotionEvent.BUTTON_*
const BUTTON = { PRIMARY: 1, SECONDARY: 2, TERTIARY: 4, BACK: 8, FORWARD: 16 };
// KeyEvent.META_*
const META = { SHIFT: 1, ALT: 2, CTRL: 4096, META: 65536, CAPS_LOCK: 1 << 19, NUM_LOCK: 1 << 20 };
// ControlMessage.COPY_KEY_*
const COPY_KEY = { NONE: 0, COPY: 1, CUT: 2 };

// Android KeyEvent 键码（只列本项目要用的；app/src/input 里全套见 scrcpy 源码）
const KEYCODE = {
  HOME: 3, BACK: 4, CALL: 5, ENDCALL: 6,
  NUM_0: 7, NUM_1: 8, NUM_2: 9, NUM_3: 10, NUM_4: 11,
  NUM_5: 12, NUM_6: 13, NUM_7: 14, NUM_8: 15, NUM_9: 16,
  STAR: 17, POUND: 18, DPAD_UP: 19, DPAD_DOWN: 20, DPAD_LEFT: 21, DPAD_RIGHT: 22,
  DPAD_CENTER: 23, VOLUME_UP: 24, VOLUME_DOWN: 25, POWER: 26, CAMERA: 27,
  CLEAR: 28, A: 29, B: 30, C: 31, D: 32, E: 33, F: 34, G: 35, H: 36, I: 37, J: 38,
  K: 39, L: 40, M: 41, N: 42, O: 43, P: 44, Q: 45, R: 46, S: 47, T: 48, U: 49,
  V: 50, W: 51, X: 52, Y: 53, Z: 54,
  COMMA: 55, PERIOD: 56, ALT_LEFT: 57, ALT_RIGHT: 58, SHIFT_LEFT: 59, SHIFT_RIGHT: 60,
  TAB: 61, SPACE: 62, SYM: 63, EXPLORER: 64, ENVELOPE: 65, ENTER: 66,
  DEL: 67, GRAVE: 68, MINUS: 69, EQUALS: 70, LEFT_BRACKET: 71, RIGHT_BRACKET: 72,
  BACKSLASH: 73, SEMICOLON: 74, APOSTROPHE: 75, SLASH: 76, AT: 77, NUM: 78,
  HEADSETHOOK: 79, FOCUS: 80, PLUS: 81, MENU: 82, NOTIFICATION: 83, SEARCH: 84,
  MEDIA_PLAY_PAUSE: 85, MEDIA_STOP: 86, MEDIA_NEXT: 87, MEDIA_PREVIOUS: 88,
  MEDIA_REWIND: 89, MEDIA_FAST_FORWARD: 90, MUTE: 91, PAGE_UP: 92, PAGE_DOWN: 93,
  ESCAPE: 111, FORWARD_DEL: 112, CTRL_LEFT: 113, CTRL_RIGHT: 114, CAPS_LOCK: 115,
  SCROLL_LOCK: 116, META_LEFT: 117, META_RIGHT: 118, FUNCTION: 119, SYSRQ: 120,
  BREAK: 121, MOVE_HOME: 122, MOVE_END: 123, INSERT: 124,
  FORWARD: 125, MEDIA_PLAY: 126, MEDIA_PAUSE: 127, MEDIA_CLOSE: 128,
  MEDIA_EJECT: 129, MEDIA_RECORD: 130, F1: 131, F2: 132, F3: 133, F4: 134,
  F5: 135, F6: 136, F7: 137, F8: 138, F9: 139, F10: 140, F11: 141, F12: 142,
  NUM_LOCK: 143, NUMPAD_0: 144, NUMPAD_1: 145, NUMPAD_2: 146, NUMPAD_3: 147,
  NUMPAD_4: 148, NUMPAD_5: 149, NUMPAD_6: 150, NUMPAD_7: 151, NUMPAD_8: 152,
  NUMPAD_9: 153, NUMPAD_DIVIDE: 154, NUMPAD_MULTIPLY: 155, NUMPAD_SUBTRACT: 156,
  NUMPAD_ADD: 157, NUMPAD_DOT: 158, NUMPAD_COMMA: 159, NUMPAD_ENTER: 160,
  NUMPAD_EQUALS: 161, NUMPAD_LEFT_PAREN: 162, NUMPAD_RIGHT_PAREN: 163,
  VOLUME_MUTE: 164, INFO: 165, CHANNEL_UP: 166, CHANNEL_DOWN: 167,
  APP_SWITCH: 187,
  PASTE: 279,
};

const MAX_MSG = 1 << 18;

function alloc(n) { return Buffer.allocUnsafe(n); }

function strWithLen(text, lenBytes) {
  const raw = Buffer.from(text, 'utf8');
  const head = Buffer.allocUnsafe(lenBytes);
  // Java parseBufferLength: value = (value << 8) | byte  → 大端
  for (let i = lenBytes - 1, v = raw.length; i >= 0; i--, v >>>= 8) head[i] = v & 0xff;
  return Buffer.concat([head, raw]);
}

// Position: int x, int y, unsigned short screenWidth, unsigned short screenHeight
function position(x, y, w, h) {
  const b = Buffer.allocUnsafe(12);
  b.writeInt32BE(Math.round(x), 0);
  b.writeInt32BE(Math.round(y), 4);
  b.writeUInt16BE(w & 0xffff, 8);
  b.writeUInt16BE(h & 0xffff, 10);
  return b;
}

// u16 fixed-point：0..1 → 0..0xffff
function u16Fixed(v) {
  const c = Math.max(0, Math.min(1, v));
  return c >= 1 ? 0xffff : Math.round(c * 65536);
}

function injectKeycode(action, keycode, repeat, metaState) {
  // type(1) + action(1) + keycode(4) + repeat(4) + metaState(4) = 14
  const b = alloc(14);
  b[0] = TYPE.INJECT_KEYCODE;
  b[1] = action & 0xff;
  b.writeInt32BE(keycode, 2);
  b.writeInt32BE(repeat, 6);
  b.writeInt32BE(metaState, 10);
  return b;
}

function injectText(text) {
  const s = strWithLen(text, 4);
  return Buffer.concat([Buffer.from([TYPE.INJECT_TEXT]), s]);
}

function injectTouch(action, pointerId, x, y, sw, sh, pressure, actionButton, buttons) {
  const b = alloc(1 + 1 + 8 + 12 + 2 + 4 + 4);
  let p = 0;
  b[p++] = TYPE.INJECT_TOUCH_EVENT;
  b[p++] = action & 0xff;
  // Java long pointerId
  b.writeBigUInt64BE(BigInt.asUintN(64, BigInt(pointerId)), p); p += 8;
  position(x, y, sw, sh).copy(b, p); p += 12;
  b.writeUInt16BE(u16Fixed(pressure), p); p += 2;
  b.writeInt32BE(actionButton, p); p += 4;
  b.writeInt32BE(buttons, p);
  return b;
}

// Java: i16FixedPointToFloat(readShort()) * 16  → 反推 short = v * 32768 / 16 = v * 2048
function injectScroll(x, y, sw, sh, hScroll, vScroll, buttons) {
  const b = alloc(1 + 12 + 2 + 2 + 4);
  let p = 0;
  b[p++] = TYPE.INJECT_SCROLL_EVENT;
  position(x, y, sw, sh).copy(b, p); p += 12;
  const enc = (v) => Math.max(-32768, Math.min(32767, Math.round(v * 2048)));
  b.writeInt16BE(enc(hScroll), p); p += 2;
  b.writeInt16BE(enc(vScroll), p); p += 2;
  b.writeInt32BE(buttons, p);
  return b;
}

function backOrScreenOn(action) {
  return Buffer.from([TYPE.BACK_OR_SCREEN_ON, action & 0xff]);
}

function getClipboard(copyKey = COPY_KEY.NONE) {
  return Buffer.from([TYPE.GET_CLIPBOARD, copyKey & 0xff]);
}

function setClipboard(sequence, text, paste) {
  const raw = Buffer.from(text, 'utf8');
  const cut = utf8Truncate(raw, MAX_MSG - 14);
  const b = alloc(1 + 8 + 1 + 4);
  b[0] = TYPE.SET_CLIPBOARD;
  b.writeBigUInt64BE(BigInt(sequence), 1);
  b[9] = paste ? 1 : 0;
  b.writeInt32BE(cut.length, 10);
  return Buffer.concat([b, cut]);
}

function setDisplayPower(on) {
  return Buffer.from([TYPE.SET_DISPLAY_POWER, on ? 1 : 0]);
}

// parseStartApp 用 parseString(1) → 1 字节长度
function startApp(name) {
  return Buffer.concat([Buffer.from([TYPE.START_APP]), strWithLen(name, 1)]);
}

function resizeDisplay(width, height) {
  const b = alloc(5);
  b[0] = TYPE.RESIZE_DISPLAY;
  b.writeUInt16BE(width & 0xffff, 1);
  b.writeUInt16BE(height & 0xffff, 3);
  return b;
}

function scanFile(path) {
  return Buffer.concat([Buffer.from([TYPE.SCAN_FILE]), strWithLen(path, 4)]);
}

function empty(type) { return Buffer.from([type & 0xff]); }

function utf8Truncate(buf, max) {
  if (buf.length <= max) return buf;
  let end = max;
  // 退回到不切断多字节序列的位置
  while (end > 0 && (buf[end] & 0xc0) === 0x80) end--;
  return buf.subarray(0, end);
}

module.exports = {
  TYPE, ACTION, KEY_ACTION, BUTTON, META, COPY_KEY, KEYCODE, MAX_MSG,
  injectKeycode, injectText, injectTouch, injectScroll, backOrScreenOn,
  getClipboard, setClipboard, setDisplayPower, startApp, resizeDisplay, scanFile, empty,
  utf8Truncate,
  _internal: { position, u16Fixed, strWithLen },
};
