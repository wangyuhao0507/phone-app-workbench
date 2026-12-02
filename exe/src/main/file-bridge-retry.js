'use strict';
// 文件桥调用的重试闸：失败一次就重建 adb 转发、再试一次。
//
// 为什么单独做成模块（而不是留在 index.js 里）：这段逻辑出过一次真事故，
// 必须能被单测钉住；index.js 里有 electron，跑不了纯 Node 测试。
//
// 事故经过（2026-11-30 真机实测）：`files:list` 以前只判 `if (!fileForwardPort)`，
// 端口号非 0 就直接发请求。可是「端口号非 0」只说明我们曾经建过转发，
// 不代表它现在还活着 —— 手机侧 adbd 重连、App 被 MagicOS 冻死、手机换 IP，
// 都会让旧端口变成黑洞（TCP 能连上、包没人回）。于是请求一路挂到 30 秒超时，
// 这期间文件抽屉一直停在「读取中…」，用户看到的是「文件抽屉永远是空的」。
// 实测那条「文件桥没响应」的日志刷了二十多分钟。

/**
 * 理由代号 → 人话。
 * `refreshFileForward` 失败时给的是 no-device / no-adb / adb 原文，
 * 直接抛给用户就是一串英文代号。
 */
function bridgeReasonText(reason) {
  const r = String(reason || '');
  if (r === 'no-device') return '还没连上手机';
  if (r === 'no-adb') return '手机连接工具还没准备好';
  return r || '未知原因';
}

/**
 * 只有 `status === 0`（Files 里约定的「连不上 / 超时」）才值得重建转发。
 * 手机侧真返回 403/400 时，转发是好的，重建没意义。
 */
function isTransportError(e) {
  return !!(e && e.status === 0);
}

/**
 * 包一层「先试 → 传输层失败就重建转发再试一次」。
 *
 * @param {object} deps
 * @param {() => Promise<{ok:boolean, port?:number, reason?:string}>} deps.refreshForward
 * @param {(level:string, msg:string) => void} [deps.log]
 * @param {() => number} deps.currentPort 当前记录的转发端口（0 表示还没建过）
 * @param {(attempt:number) => Promise<any>} fn 真正的调用，收 0/1 表示第几次
 */
async function withFileBridge(deps, fn) {
  const log = deps.log || (() => {});
  if (!deps.currentPort()) {
    const f = await deps.refreshForward();
    if (!f || !f.ok) throw new Error('文件桥未就绪：' + bridgeReasonText(f && f.reason));
  }
  try {
    return await fn(0);
  } catch (e) {
    if (!isTransportError(e)) throw e;
    log('info', '文件桥没响应（' + ((e && e.message) || e) + '），重建转发后重试');
    const f = await deps.refreshForward();
    if (!f || !f.ok) {
      throw new Error('连不上手机文件桥：' + bridgeReasonText(f && f.reason)
        + '。手机上打开「手机工作台」App 再重试。');
    }
    try {
      return await fn(1);
    } catch (e2) {
      const why = (e2 && e2.message) || String(e2);
      // 第二次还失败就把原始原因带上，别让用户只看到一句「打不开」。
      throw new Error(why + '。如果一直这样，手机上打开「手机工作台」App 再重试。');
    }
  }
}

module.exports = { withFileBridge, bridgeReasonText, isTransportError };
