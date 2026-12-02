// 来电监听（用户 m34833：电话进来时手机屏是黑的、工作台也没提醒）。
//
// 为什么走 adb 去读、而不是让 APK 发广播：
//   1. 手机端 App 现在只有 4 个类（BridgeService/FileBridge/MainActivity/WsServer），
//      加「电话状态」就得申请 READ_PHONE_STATE 这类敏感权限，还要处理 Android 9+
//      的后台限制，收益小、风险大；
//   2. `dumpsys telephony.registry` 里本来就有 `mCallState`，只要 adb 通道活着就能读，
//      不需要任何新权限、也不改 APK；
//   3. 我们已经有 2 秒的锁屏轮询，多一条 4 秒的轮询成本可忽略。
//
// 判定：mCallState = 0 空闲 / 1 响铃 / 2 通话中（Android 的 TelephonyManager 定义）。
// 响铃瞬间做三件事：①把手机屏点亮（我们之前发的熄屏在通话界面里挡着，用户看不到
// 来电界面）②电脑端弹一条系统通知 ③告诉界面「有来电」。
// 通话结束（回到空闲）再把「来电中」清掉，并恢复用户原来的熄屏状态。

const CALL_STATE_IDLE = 0;
const CALL_STATE_RINGING = 1;
const CALL_STATE_OFFHOOK = 2;

// 只认第一处 `mCallState=`：dumpsys 里同一个字段会出现多次（每个 Phone 一份），
// 后面的往往是第二个 SIM 或历史快照，取第一个就够判断「有没有来电」。
function parseCallState(raw) {
  const text = String(raw == null ? '' : raw);
  const m = text.match(/mCallState\s*=\s*(-?\d+)/);
  const n = text.match(/mCallIncomingNumber\s*=\s*([^\r\n]*)/);
  const number = n ? String(n[1]).trim() : '';
  if (!m) return { state: -1, ringing: false, inCall: false, number };
  const state = Number(m[1]);
  return {
    state,
    ringing: state === CALL_STATE_RINGING,
    inCall: state === CALL_STATE_RINGING || state === CALL_STATE_OFFHOOK,
    number,
  };
}

class CallWatcher {
  constructor(opts = {}) {
    this.adb = opts.adb || null;
    this.log = typeof opts.log === 'function' ? opts.log : () => {};
    this.onRinging = typeof opts.onRinging === 'function' ? opts.onRinging : () => {};
    this.onEnded = typeof opts.onEnded === 'function' ? opts.onEnded : () => {};
    this.last = { state: -1, ringing: false, inCall: false, number: '' };
    this.busy = false;
  }

  // 返回本次读到的状态；读不到（adb 掉线/手机没就绪）返回 null，不改状态。
  async tick() {
    if (this.busy) return null;
    if (!this.adb || !this.adb.exists() || !this.adb.serial) return null;
    this.busy = true;
    try {
      const out = await this.adb.shell(
        'dumpsys telephony.registry | grep -m1 -E "mCallState|mCallIncomingNumber"',
        { timeout: 8000 }
      );
      // Adb.shell 正常返回 stdout 字符串；兼容 {stdout} 这种包装（测试里、
      // 以及以后换成别的 adb 实现时不用改这里）。
      const raw = out && typeof out === 'object' && 'stdout' in out ? out.stdout : out;
      const now = parseCallState(raw);
      const prev = this.last;
      this.last = now;

      if (now.ringing && !prev.ringing) {
        this.log('info', '手机来电话了' + (now.number ? '：' + now.number : '') + '（已点亮手机屏）');
        try { await this.onRinging(now); } catch (e) {
          this.log('warn', '来电处理失败：' + ((e && e.message) || e));
        }
      } else if (prev.inCall && !now.inCall) {
        this.log('info', '通话结束');
        try { await this.onEnded(now); } catch (e) {
          this.log('warn', '通话结束处理失败：' + ((e && e.message) || e));
        }
      }
      return now;
    } catch (_) {
      // dumpsys 偶发 Broken pipe / 掉线，下一轮再试
      return null;
    } finally {
      this.busy = false;
    }
  }

  snapshot() {
    return { ...this.last };
  }

  reset() {
    this.last = { state: -1, ringing: false, inCall: false, number: '' };
  }
}

module.exports = {
  CALL_STATE_IDLE,
  CALL_STATE_RINGING,
  CALL_STATE_OFFHOOK,
  parseCallState,
  CallWatcher,
};