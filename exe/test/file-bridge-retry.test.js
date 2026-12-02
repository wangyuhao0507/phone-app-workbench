'use strict';
// 文件桥重试闸的单测。纯 Node，不碰 electron。
//
// 这里钉住的是 2026-11-30 那次真事故：端口号非 0 不等于转发还活着。

const assert = require('assert');
const { withFileBridge, bridgeReasonText, isTransportError } = require('../src/main/file-bridge-retry.js');

const cases = [];
function t(name, fn) { cases.push({ name, fn }); }

/** 造一个 Files 风格的错误：status 0 = 传输层失败。 */
function transportErr(msg) {
  const e = new Error(msg || '请求超时：/api/files');
  e.status = 0;
  return e;
}
function httpErr(msg, status) {
  const e = new Error(msg || 'HTTP 403');
  e.status = status || 403;
  return e;
}

t('第一次就成功：不会重建转发', async () => {
  let refreshed = 0;
  const r = await withFileBridge(
    { refreshForward: async () => { refreshed++; return { ok: true }; }, currentPort: () => 50001 },
    async (attempt) => ({ attempt, items: [1, 2, 3] }),
  );
  assert.deepStrictEqual(r, { attempt: 0, items: [1, 2, 3] });
  assert.strictEqual(refreshed, 0);
});

t('还没建过转发（端口 0）：先建，再调', async () => {
  const order = [];
  let port = 0;
  const r = await withFileBridge(
    {
      refreshForward: async () => { order.push('refresh'); port = 50002; return { ok: true, port }; },
      currentPort: () => port,
    },
    async (attempt) => { order.push('call' + attempt); return { attempt }; },
  );
  assert.deepStrictEqual(order, ['refresh', 'call0']);
  assert.deepStrictEqual(r, { attempt: 0 });
});

t('端口非 0 但传输层失败：重建转发后重试一次，第二次成功', async () => {
  let refreshed = 0;
  const attempts = [];
  const r = await withFileBridge(
    {
      refreshForward: async () => { refreshed++; return { ok: true, port: 50003 }; },
      currentPort: () => 50001,
      log: () => {},
    },
    async (attempt) => {
      attempts.push(attempt);
      if (attempt === 0) throw transportErr();
      return { attempt, ok: true };
    },
  );
  assert.deepStrictEqual(attempts, [0, 1]);
  assert.strictEqual(refreshed, 1);
  assert.deepStrictEqual(r, { attempt: 1, ok: true });
});

t('重建转发也失败：报「连不上手机文件桥」并带上人话原因', async () => {
  let refreshed = 0;
  await assert.rejects(
    () => withFileBridge(
      {
        refreshForward: async () => { refreshed++; return { ok: false, reason: 'no-device' }; },
        currentPort: () => 50001,
        log: () => {},
      },
      async () => { throw transportErr(); },
    ),
    (e) => {
      assert.match(e.message, /连不上手机文件桥：还没连上手机/);
      assert.match(e.message, /手机上打开「手机工作台」App/);
      return true;
    },
  );
  assert.strictEqual(refreshed, 1);
});

t('重试仍失败：把第二次的原因带上，不吞成一句「打不开」', async () => {
  await assert.rejects(
    () => withFileBridge(
      {
        refreshForward: async () => ({ ok: true, port: 50004 }),
        currentPort: () => 50001,
        log: () => {},
      },
      async (attempt) => {
        if (attempt === 0) throw transportErr();
        throw transportErr('请求超时：/api/files');
      },
    ),
    (e) => {
      assert.match(e.message, /请求超时：\/api\/files/);
      assert.match(e.message, /如果一直这样/);
      return true;
    },
  );
});

t('HTTP 层错误（403/400）不重建转发，原样抛出', async () => {
  let refreshed = 0;
  await assert.rejects(
    () => withFileBridge(
      { refreshForward: async () => { refreshed++; return { ok: true }; }, currentPort: () => 50001 },
      async () => { throw httpErr('不能删除工作目录本身', 403); },
    ),
    (e) => {
      assert.strictEqual(e.status, 403);
      assert.match(e.message, /不能删除工作目录本身/);
      return true;
    },
  );
  assert.strictEqual(refreshed, 0);
});

t('还没连手机时先建转发失败：不调用业务函数', async () => {
  let called = 0;
  await assert.rejects(
    () => withFileBridge(
      { refreshForward: async () => ({ ok: false, reason: 'no-adb' }), currentPort: () => 0 },
      async () => { called++; return 1; },
    ),
    (e) => {
      assert.match(e.message, /文件桥未就绪：手机连接工具还没准备好/);
      return true;
    },
  );
  assert.strictEqual(called, 0);
});

t('bridgeReasonText：内部代号翻成人话，未知的照原样给', () => {
  assert.strictEqual(bridgeReasonText('no-device'), '还没连上手机');
  assert.strictEqual(bridgeReasonText('no-adb'), '手机连接工具还没准备好');
  assert.strictEqual(bridgeReasonText('cannot bind tcp:0'), 'cannot bind tcp:0');
  assert.strictEqual(bridgeReasonText(''), '未知原因');
  assert.strictEqual(bridgeReasonText(null), '未知原因');
});

t('isTransportError：只认 status===0', () => {
  assert.strictEqual(isTransportError(transportErr()), true);
  assert.strictEqual(isTransportError(httpErr('x', 403)), false);
  assert.strictEqual(isTransportError(new Error('裸错误')), false);
  assert.strictEqual(isTransportError(null), false);
});

(async () => {
  console.log('--- file-bridge-retry ---');
  let pass = 0;
  let fail = 0;
  for (const c of cases) {
    try {
      await c.fn();
      pass++;
      console.log('  ok   ' + c.name);
    } catch (e) {
      fail++;
      console.log('  FAIL ' + c.name + ' → ' + (e && e.message));
    }
  }
  console.log('----------------------------------------');
  console.log('pass=' + pass + ' fail=' + fail);
  if (fail) process.exitCode = 1;
})();
