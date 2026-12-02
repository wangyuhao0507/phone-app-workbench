'use strict';
// 文件桥客户端离线单测：起一个假的手机文件桥（纯 Node http 服务），验证请求形状与响应解析。
// 不碰手机、不碰 adb，只验协议层。

const assert = require('assert');
const http = require('http');
const zlib = require('zlib');

const { Files, FilesError, filenameOf, DEFAULT_PORT } = require('../src/main/files.js');

const cases = [];
function test(name, fn) {
  cases.push({ name, fn });
}

// 假桥：把收到的请求记进 seen，按路径返回固定响应
function startFakeBridge(handler) {
  const seen = [];
  const srv = http.createServer((req, res) => {
    const chunks = [];
    req.on('data', (c) => chunks.push(c));
    req.on('end', () => {
      const body = Buffer.concat(chunks);
      const url = new URL(req.url, 'http://x');
      seen.push({ method: req.method, path: url.pathname, query: Object.fromEntries(url.searchParams), headers: req.headers, body });
      handler(req, res, url, body);
    });
  });
  // 每个用例结束只调 srv.close() 时，keep-alive 的空闲连接还挂在 libuv 上，
  // 紧接着 process.exit() 会撞上 Node 的 `Assertion failed: !(handle->flags &
  // UV_HANDLE_CLOSING), file src\win\async.c, line 76` 直接 abort（约 2/3 概率，
  // 表现为「单测全绿但退出码 0xC0000409」）。把 close 包一层先掐断所有连接。
  const origClose = srv.close.bind(srv);
  srv.close = (cb) => {
    try { srv.closeAllConnections(); } catch (_) { /* 老版本 Node 没有此方法 */ }
    return origClose(cb);
  };
  return new Promise((resolve) => {
    srv.listen(0, '127.0.0.1', () => resolve({ srv, seen, port: srv.address().port }));
  });
}

function json(res, code, obj) {
  const body = JSON.stringify(obj);
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'content-length': Buffer.byteLength(body) });
  res.end(body);
}

test('filenameOf: RFC5987 的 filename* 优先', () => {
  assert.strictEqual(
    filenameOf("attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87.zip"),
    '中文.zip',
  );
});

test('filenameOf: 普通 filename 兜底', () => {
  assert.strictEqual(filenameOf('attachment; filename="a.txt"'), 'a.txt');
});

test('filenameOf: 空头返回空串', () => {
  assert.strictEqual(filenameOf(''), '');
  assert.strictEqual(filenameOf(null), '');
});

test('joinRel / parentOf', () => {
  assert.strictEqual(Files.joinRel('.', 'a.txt'), 'a.txt');
  assert.strictEqual(Files.joinRel('归档', 'a.txt'), '归档/a.txt');
  assert.strictEqual(Files.joinRel('归档/', 'a.txt'), '归档/a.txt');
  assert.strictEqual(Files.parentOf('归档/a.txt'), '归档');
  assert.strictEqual(Files.parentOf('a.txt'), '.');
  assert.strictEqual(Files.parentOf('.'), '.');
});

test('list: 请求带 path 查询参数并解析 items', async () => {
  const { srv, seen, port } = await startFakeBridge((req, res) => {
    json(res, 200, { path: '.', items: [{ name: 'README.txt', dir: false, size: 19, mtime: 1, path: 'README.txt' }] });
  });
  try {
    const f = new Files({ port });
    const r = await f.list('.');
    assert.strictEqual(r.items.length, 1);
    assert.strictEqual(r.items[0].name, 'README.txt');
    assert.strictEqual(seen[0].method, 'GET');
    assert.strictEqual(seen[0].path, '/api/files');
    assert.strictEqual(seen[0].query.path, '.');
  } finally {
    srv.close();
  }
});

test('list: 子目录路径被 URL 编码', async () => {
  const { srv, seen, port } = await startFakeBridge((req, res) => json(res, 200, { path: '归档', items: [] }));
  try {
    const f = new Files({ port });
    await f.list('归档');
    assert.strictEqual(seen[0].query.path, '归档');
  } finally {
    srv.close();
  }
});

test('list: 手机侧 403 抛 FilesError 且带 status', async () => {
  const { srv, port } = await startFakeBridge((req, res) => json(res, 403, { error: '路径越界：只允许访问 /storage/emulated/0/Workbench' }));
  try {
    const f = new Files({ port });
    let err;
    try { await f.list('../..'); } catch (e) { err = e; }
    assert.ok(err instanceof FilesError, '应当是 FilesError');
    assert.strictEqual(err.status, 403);
    assert.ok(err.message.includes('路径越界'));
  } finally {
    srv.close();
  }
});

test('download: 拿 Buffer 与中文文件名', async () => {
  const payload = Buffer.from('中文内容\n第二行', 'utf8');
  const { srv, port } = await startFakeBridge((req, res) => {
    res.writeHead(200, {
      'content-type': 'application/octet-stream',
      'content-disposition': "attachment; filename*=UTF-8''%E4%B8%AD%E6%96%87.txt",
      'content-length': payload.length,
    });
    res.end(payload);
  });
  try {
    const f = new Files({ port });
    const r = await f.download('中文.txt');
    assert.strictEqual(r.name, '中文.txt');
    assert.strictEqual(r.size, payload.length);
    assert.strictEqual(r.buf.toString('utf8'), '中文内容\n第二行');
  } finally {
    srv.close();
  }
});

test('download: 404 抛错不返回半个文件', async () => {
  const { srv, port } = await startFakeBridge((req, res) => json(res, 400, { error: '不是文件' }));
  try {
    const f = new Files({ port });
    let err;
    try { await f.download('dir'); } catch (e) { err = e; }
    assert.ok(err instanceof FilesError);
    assert.strictEqual(err.status, 400);
  } finally {
    srv.close();
  }
});

test('upload: 原始 body + path/name 查询参数，中文名原样传递', async () => {
  const data = Buffer.from('由电脑上传的中文内容', 'utf8');
  const { srv, seen, port } = await startFakeBridge((req, res) => json(res, 200, { saved: '归档/中文.txt', size: data.length }));
  try {
    const f = new Files({ port });
    const r = await f.upload('归档', '中文.txt', data);
    assert.strictEqual(r.saved, '归档/中文.txt');
    assert.strictEqual(seen[0].method, 'POST');
    assert.strictEqual(seen[0].path, '/api/file/upload');
    assert.strictEqual(seen[0].query.path, '归档');
    assert.strictEqual(seen[0].query.name, '中文.txt');
    assert.strictEqual(seen[0].headers['content-type'], 'application/octet-stream');
    assert.deepStrictEqual(seen[0].body, data);
  } finally {
    srv.close();
  }
});

test('upload: 同名覆盖时手机侧回 backup 字段', async () => {
  const { srv, port } = await startFakeBridge((req, res) =>
    json(res, 200, { saved: 'a.txt', size: 3, backup: 'a.txt.20261124-200000' }));
  try {
    const f = new Files({ port });
    const r = await f.upload('.', 'a.txt', 'abc');
    assert.strictEqual(r.backup, 'a.txt.20261124-200000');
  } finally {
    srv.close();
  }
});

test('uploadMultipart: 拼出合法 multipart 且字段可被手机侧解出', async () => {
  const data = Buffer.from('多部分内容', 'utf8');
  const { srv, seen, port } = await startFakeBridge((req, res) => json(res, 200, { saved: 'mp.txt', size: data.length }));
  try {
    const f = new Files({ port });
    await f.uploadMultipart('归档', 'mp.txt', data, 'text/plain');
    const ct = seen[0].headers['content-type'];
    assert.ok(/^multipart\/form-data; boundary=/.test(ct), ct);
    const boundary = ct.split('boundary=')[1];
    const text = seen[0].body.toString('utf8');
    assert.ok(text.includes(`--${boundary}\r\n`), '缺少首边界');
    assert.ok(text.includes('name="path"'), '缺少 path 字段');
    assert.ok(text.includes('name="file"; filename="mp.txt"'), '缺少 file 字段');
    assert.ok(text.trimEnd().endsWith(`--${boundary}--`), '缺少尾边界');
  } finally {
    srv.close();
  }
});

test('mkdir / remove: JSON body 透传', async () => {
  const { srv, seen, port } = await startFakeBridge((req, res) => {
    if (req.url.startsWith('/api/file/delete')) json(res, 403, { error: '不允许删除工作目录根目录' });
    else json(res, 200, { ok: true });
  });
  try {
    const f = new Files({ port });
    assert.deepStrictEqual(await f.mkdir('归档'), { ok: true });
    assert.strictEqual(seen[0].path, '/api/file/mkdir');
    assert.deepStrictEqual(JSON.parse(seen[0].body.toString('utf8')), { path: '归档' });

    let err;
    try { await f.remove('.'); } catch (e) { err = e; }
    assert.strictEqual(err.status, 403);
  } finally {
    srv.close();
  }
});

test('zip: POST paths 数组，解出中文 zip 名', async () => {
  const payload = Buffer.concat([Buffer.from('PK\x03\x04', 'binary'), Buffer.from('fake zip')]);
  const { srv, seen, port } = await startFakeBridge((req, res) => {
    res.writeHead(200, {
      'content-type': 'application/zip',
      'content-disposition': "attachment; filename*=UTF-8''%E9%80%89%E4%B8%AD2%E9%A1%B9.zip",
      'content-length': payload.length,
    });
    res.end(payload);
  });
  try {
    const f = new Files({ port });
    const r = await f.zip(['a.txt', '归档']);
    assert.strictEqual(r.name, '选中2项.zip');
    assert.deepStrictEqual(seen[0].query, {});
    assert.deepStrictEqual(JSON.parse(seen[0].body.toString('utf8')), { paths: ['a.txt', '归档'] });
  } finally {
    srv.close();
  }
});

test('zip: 空选择本地就拦下，不发请求', async () => {
  const { srv, seen, port } = await startFakeBridge((req, res) => json(res, 400, {}));
  try {
    const f = new Files({ port });
    let err;
    try { await f.zip([]); } catch (e) { err = e; }
    assert.ok(err instanceof FilesError);
    assert.strictEqual(err.status, 400);
    assert.strictEqual(seen.length, 0);
  } finally {
    srv.close();
  }
});

test('health: 解析手机状态', async () => {
  const { srv, port } = await startFakeBridge((req, res) =>
    json(res, 200, { app: '手机工作台', version: '1.0', pcOnline: true, workdir: '/storage/emulated/0/Workbench', battery: { level: 80, charging: true }, usage: { used: 1, total: 2 } }));
  try {
    const f = new Files({ port });
    const h = await f.health();
    assert.strictEqual(h.pcOnline, true);
    assert.strictEqual(h.battery.level, 80);
  } finally {
    srv.close();
  }
});

test('连不上时抛「连不上手机文件桥」而不是 ECONNREFUSED 原文', async () => {
  const f = new Files({ port: 1 }); // 1 端口必然拒绝
  let err;
  try { await f.list('.'); } catch (e) { err = e; }
  assert.ok(err instanceof FilesError);
  assert.ok(err.message.includes('连不上手机文件桥'), err.message);
});

test('portProvider: 换 forward 后端口现取', async () => {
  const { srv, port } = await startFakeBridge((req, res) => json(res, 200, { path: '.', items: [] }));
  try {
    let p = port;
    const f = new Files({ portProvider: () => p });
    await f.list('.');
    f.setPort(1);
    p = 1;
    let err;
    try { await f.list('.'); } catch (e) { err = e; }
    assert.ok(err instanceof FilesError);
  } finally {
    srv.close();
  }
});

test('返回非 JSON 时给出可诊断的错误（含 HTTP 状态与片段）', async () => {
  const { srv, port } = await startFakeBridge((req, res) => {
    res.writeHead(500, { 'content-type': 'text/html' });
    res.end('<!DOCTYPE html><html>oops</html>');
  });
  try {
    const f = new Files({ port });
    let err;
    try { await f.list('.'); } catch (e) { err = e; }
    assert.ok(err instanceof FilesError);
    assert.strictEqual(err.status, 500);
    assert.ok(err.message.includes('非 JSON'), err.message);
  } finally {
    srv.close();
  }
});

test('DEFAULT_PORT 与手机侧 BridgeService 一致（7788）', () => {
  assert.strictEqual(DEFAULT_PORT, 7788);
});

// gzip 只用于保证 zlib 可用（zip 是手机侧打的，客户端不解）
test('zlib 可用（客户端不解 zip，仅占位）', () => {
  assert.ok(zlib.gzipSync(Buffer.from('x')).length > 0);
});

async function main() {
  let pass = 0;
  let fail = 0;
  for (const c of cases) {
    try {
      await c.fn();
      pass++;
      console.log('ok   ' + c.name);
    } catch (e) {
      fail++;
      console.log('FAIL ' + c.name + '\n     ' + (e && e.message));
    }
  }
  console.log('----------------------------------------');
  console.log('pass=' + pass + ' fail=' + fail);
  // 不要用 process.exit()：Windows 上还有正在关闭的 libuv 句柄时强退会撞
  // Assertion failed: !(handle->flags & UV_HANDLE_CLOSING) 变成 exit 1，把全绿报成失败。
  process.exitCode = fail ? 1 : 0;
}

main();
