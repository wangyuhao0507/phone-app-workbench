'use strict';
// apps 模块离线单测：不碰手机，用一个假的 adb 模拟「推 dex → 跑 → 拉回 PNG」的整条链路
//
// 覆盖：
//   - parseIndex 的 TSV 解析（名称里带空格、字节数在最后一列、缺列时丢弃）
//   - dumpIcons 的调用顺序（push dex → push 清单 → 跑 app_process → pull）
//   - ingestIcons 把 PNG 搬到 icons 目录、挡路径穿越
//   - 扫描进度回调、缓存落盘、force=false 走缓存、扫描中报 busy
//   - ICON_VERSION 变了要清旧图标（即使走 force 分支）
//   - 缺 dex 时给出人话错误、空包表时不推空清单

const assert = require('assert');
const fs = require('fs');
const path = require('path');

const { Apps, AppsError, ICON_VERSION } = require('../src/main/apps.js');

const RESULT_DIR = path.join(__dirname, '..', '.test-out', 'apps');
const FAKE_DEX = path.join(RESULT_DIR, 'wbicons.dex');

const cases = [];
function test(name, fn) {
  cases.push({ name, fn });
}

// 一个最小的 PNG 头（真实解码不需要，我们只搬字节）
const PNG = Buffer.concat([
  Buffer.from('89504e470d0a1a0a', 'hex'),
  Buffer.alloc(120, 7),
]);

function cleanDir() {
  fs.rmSync(RESULT_DIR, { recursive: true, force: true });
  fs.mkdirSync(RESULT_DIR, { recursive: true });
  fs.writeFileSync(FAKE_DEX, Buffer.from('dex\n035\0fake-dex', 'ascii'));
}

/**
 * 假 adb：记录调用；pull 时按给定 index + 图标集合伪造出一个本地目录。
 * @param {object} o
 * @param {string[]} [o.pkgs]        pm list packages 返回的包
 * @param {Array} [o.index]          index.txt 的行
 * @param {string[]} [o.pngFor]      真正写 PNG 的包名
 */
function fakeAdb(o = {}) {
  const pkgs = o.pkgs || [];
  const index = o.index || [];
  const pngFor = o.pngFor || pkgs;
  const calls = [];
  return {
    calls,
    shell: async (cmd) => {
      calls.push(['shell', cmd]);
      if (/^pm list packages/.test(cmd)) {
        return pkgs.map((p) => 'package:' + p).join('\n') + (pkgs.length ? '\n' : '');
      }
      if (/app_process/.test(cmd)) return 'LOOPER ready\nDONE ok=' + index.length;
      return '';
    },
    push: async (local, remote) => { calls.push(['push', local, remote]); return ''; },
    exec: async (args) => {
      calls.push(['exec', args.join(' ')]);
      if (args[0] === 'pull') {
        // adb pull <remoteDir> <localDir> 会把 <localDir>/<remoteBasename>/ 建出来
        const local = args[2];
        const root = path.join(local, path.basename(args[1]));
        fs.mkdirSync(root, { recursive: true });
        fs.writeFileSync(path.join(root, 'index.txt'),
          index.map((i) => [i.pkg, i.label, i.version, i.bytes].join('\t')).join('\n') + '\n');
        for (const p of pngFor) fs.writeFileSync(path.join(root, p + '.png'), PNG);
      }
      return '';
    },
  };
}

function newApps(adb, opts = {}) {
  return new Apps({
    adb: adb || fakeAdb(),
    dexPath: FAKE_DEX,
    stateDir: RESULT_DIR,
    tmpDir: path.join(RESULT_DIR, 'tmp'),
    ...opts,
  });
}

// ---------------- parseIndex ----------------

test('parseIndex: 四列 TSV 正常解析（老格式，没有兼容性列）', () => {
  const r = Apps.parseIndex('com.a\t微信\t8.0.50\t4096\ncom.b\t知乎\t10.1\t2048\n');
  assert.strictEqual(r.length, 2);
  assert.strictEqual(r[0].pkg, 'com.a');
  assert.strictEqual(r[0].label, '微信');
  assert.strictEqual(r[0].version, '8.0.50');
  assert.strictEqual(r[0].bytes, 4096);
  // 老格式没有第五列 → 一律 "-"、四个布尔量全 false（绝不误报）
  assert.strictEqual(r[0].compat, '-');
  assert.strictEqual(r[0].noLauncher, false);
  assert.strictEqual(r[1].bytes, 2048);
});

test('parseIndex: 五列 TSV 带兼容性标记，字节数取倒数第二列', () => {
  const txt = 'com.a\t微信\t8.0.50\t4096\t-\n'
    + 'com.b\t车机版\t3.7.3\t6965\tX\n'
    + 'com.c\t锁竖屏\t1.0\t100\tS\n'
    + 'com.d\t三样都有\t2.0\t200\tXSN\n';
  const r = Apps.parseIndex(txt);
  assert.strictEqual(r.length, 4);
  // 五列时最后一列是标记，字节数在它前面 —— 老代码会把 "X" 当字节数
  assert.strictEqual(r[0].bytes, 4096);
  assert.strictEqual(r[0].compat, '-');
  assert.strictEqual(r[1].bytes, 6965);
  assert.strictEqual(r[1].compat, 'X');
  assert.strictEqual(r[1].noLauncher, true);
  assert.strictEqual(r[1].fixedOrientation, false);
  assert.strictEqual(r[2].fixedOrientation, true);
  assert.strictEqual(r[2].noLauncher, false);
  // 多个标记叠加
  assert.strictEqual(r[3].noLauncher, true);
  assert.strictEqual(r[3].fixedOrientation, true);
});

test('parseIndex: 五列但标记为空串时归成 "-"', () => {
  const r = Apps.parseIndex('com.a\t甲\t1.0\t10\t\n');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].compat, '-');
  assert.strictEqual(r[0].bytes, 10);
  assert.strictEqual(r[0].noLauncher, false);
});

test('parseIndex: 名称里的制表符已被 dex 压成空格，字段数仍是 4', () => {
  const r = Apps.parseIndex('com.a\t微信 双开\t1.0\t100\n');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].label, '微信 双开');
  assert.strictEqual(r[0].bytes, 100);
});

test('parseIndex: 缺列的行丢掉，空行跳过', () => {
  const r = Apps.parseIndex('com.a\t甲\t1.0\t10\n\ncom.bad\tonly-two\n');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].pkg, 'com.a');
});

test('parseIndex: 空输入返回空数组', () => {
  assert.deepStrictEqual(Apps.parseIndex(''), []);
  assert.deepStrictEqual(Apps.parseIndex(null), []);
});

test('parseIndex: 字节数非数字时记 0 但仍保留该行', () => {
  const r = Apps.parseIndex('com.a\t甲\t1.0\tabc\n');
  assert.strictEqual(r.length, 1);
  assert.strictEqual(r[0].bytes, 0);
});

// ---------------- dumpIcons 调用顺序 ----------------

test('dumpIcons: 先 push dex，再 push 清单，再跑 app_process，最后 pull', async () => {
  const adb = fakeAdb({ pkgs: ['com.a'], index: [{ pkg: 'com.a', label: '甲', version: '1', bytes: 128 }] });
  const a = newApps(adb);
  const r = await a.dumpIcons(['com.a']);
  assert.strictEqual(r.index.length, 1);

  const seq = adb.calls.map((c) => c[0] + ':' + (c[1] || '').split(' ').slice(0, 1).join(''));
  const pushDex = seq.findIndex((s) => s.startsWith('push:') && s.includes('wbicons.dex'));
  const pushList = seq.findIndex((s) => s.startsWith('push:') && s.includes('wbicons.pkgs'));
  const run = seq.findIndex((s) => s.startsWith('shell:CLASSPATH'));
  const pull = seq.findIndex((s) => s.startsWith('exec:pull'));
  assert.ok(pushDex >= 0, '要 push dex');
  assert.ok(pushList > pushDex, '清单要在 dex 之后');
  assert.ok(run > pushList, 'app_process 要在清单之后');
  assert.ok(pull > run, 'pull 要在跑完之后');
});

test('dumpIcons: 包名清单按一行一个写进临时文件', async () => {
  const adb = fakeAdb({ pkgs: ['com.a', 'com.b'], index: [] });
  const a = newApps(adb);
  await a.dumpIcons(['com.a', 'com.b']);
  const listFile = path.join(a.tmpDir, 'wbicons.pkgs');
  assert.strictEqual(fs.readFileSync(listFile, 'utf8'), 'com.a\ncom.b\n');
});

test('dumpIcons: 空包表直接返回，不推空清单也不跑 dex', async () => {
  const adb = fakeAdb();
  const a = newApps(adb);
  const r = await a.dumpIcons([]);
  assert.deepStrictEqual(r.index, []);
  assert.strictEqual(adb.calls.filter((c) => c[0] === 'exec').length, 0);
});

test('dumpIcons: 缺 wbicons.dex 时抛出可读错误', async () => {
  const missing = path.join(RESULT_DIR, 'nope.dex');
  const a = newApps(fakeAdb(), { dexPath: missing });
  let err = null;
  try { await a.dumpIcons(['com.a']); } catch (e) { err = e; }
  assert.ok(err instanceof AppsError);
  assert.strictEqual(err.code, 'no-dex');
  assert.match(err.message, /wbicons\.dex/);
});

// ---------------- ingestIcons ----------------

test('ingestIcons: 把 PNG 搬到 icons 目录并返回文件名表', () => {
  const a = newApps();
  const dir = path.join(RESULT_DIR, 'pull-root');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, 'com.a.png'), PNG);
  const map = a.ingestIcons(dir, [{ pkg: 'com.a', bytes: PNG.length }]);
  assert.deepStrictEqual(map, { 'com.a': 'com.a.png' });
  assert.strictEqual(fs.readFileSync(path.join(a.iconsDir, 'com.a.png')).length, PNG.length);
});

test('ingestIcons: 包名带路径穿越的条目被丢掉', () => {
  const a = newApps();
  const dir = path.join(RESULT_DIR, 'pull-root2');
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(path.join(dir, '..evil.png'), PNG);
  const map = a.ingestIcons(dir, [{ pkg: '../evil', bytes: PNG.length }]);
  assert.deepStrictEqual(map, {});
});

test('ingestIcons: 目录里缺这张 PNG 就跳过，不抛', () => {
  const a = newApps();
  const dir = path.join(RESULT_DIR, 'pull-root3');
  fs.mkdirSync(dir, { recursive: true });
  const map = a.ingestIcons(dir, [{ pkg: 'com.a', bytes: 10 }]);
  assert.deepStrictEqual(map, {});
});

// ---------------- 全量扫描 ----------------

test('scan: 无设备时返回空列表并落盘', async () => {
  const a = newApps(fakeAdb());
  const r = await a.scan(null, { force: true });
  assert.strictEqual(r.total, 0);
  assert.deepStrictEqual(r.apps, []);
  assert.ok(fs.existsSync(a.cachePath));
});

test('scan: 名称与图标都来自 dex，进度回调按包递增', async () => {
  const index = [
    { pkg: 'com.a', label: '微信', version: '8.0.50', bytes: PNG.length },
    { pkg: 'com.b', label: '知乎', version: '10.1', bytes: PNG.length },
  ];
  const a = newApps(fakeAdb({ pkgs: ['com.a', 'com.b'], index }));
  const seen = [];
  const r = await a.scan((p) => seen.push(p.done), { force: true });
  assert.strictEqual(r.total, 2);
  assert.deepStrictEqual(seen, [1, 2]);
  assert.strictEqual(r.apps[0].label, '微信');
  assert.strictEqual(r.apps[0].version, '8.0.50');
  assert.strictEqual(r.apps[0].icon, 'com.a.png');
  assert.strictEqual(r.apps[0].ok, true);
  assert.ok(fs.existsSync(path.join(a.iconsDir, 'com.a.png')));
});

test('scan: dex 没给出的包用包名兜底，标 no-icon', async () => {
  const index = [{ pkg: 'com.a', label: '微信', version: '1', bytes: PNG.length }];
  const a = newApps(fakeAdb({ pkgs: ['com.a', 'com.missing'], index, pngFor: ['com.a'] }));
  const r = await a.scan(null, { force: true });
  const miss = r.apps.find((x) => x.pkg === 'com.missing');
  assert.strictEqual(miss.label, 'com.missing');
  assert.strictEqual(miss.icon, null);
  assert.strictEqual(miss.ok, false);
  assert.strictEqual(miss.reason, 'no-icon');
});

test('scan: 换实例（模拟重启）且 force=false 时走缓存', async () => {
  const seed = newApps();
  fs.writeFileSync(seed.cachePath, JSON.stringify({
    at: Date.now(),
    baseVersion: ICON_VERSION,
    apps: [{ pkg: 'com.a', label: '甲', icon: 'com.a.png', ok: true }],
  }));
  let shellCalls = 0;
  const adb = fakeAdb({ pkgs: ['com.a'] });
  const origShell = adb.shell;
  adb.shell = async (c) => { shellCalls++; return origShell(c); };
  const b = newApps(adb);
  const r = await b.scan();
  assert.strictEqual(r.cached, true);
  assert.strictEqual(r.total, 1);
  assert.strictEqual(shellCalls, 0);
});

test('scan: 缓存是旧图标版本的，force=false 也要重扫（并清掉旧图标）', async () => {
  // 图标提取逻辑升级过之后，老缓存里的 icon 字段指向的是旧图，
  // 直接命中就等于「升级了但看到的还是旧图标」——必须让版本号把它顶掉。
  const seed = newApps();
  fs.mkdirSync(seed.iconsDir, { recursive: true });
  fs.writeFileSync(path.join(seed.iconsDir, 'com.a.png'), Buffer.alloc(8, 1));
  fs.writeFileSync(seed.cachePath, JSON.stringify({
    at: Date.now(),
    baseVersion: ICON_VERSION - 1,
    apps: [{ pkg: 'com.a', label: '甲', icon: 'com.a.png', ok: true }],
  }));
  const old = Buffer.alloc(8, 1);
  const a = newApps(fakeAdb({
    pkgs: ['com.a'],
    index: [{ pkg: 'com.a', label: '甲', version: '1', bytes: PNG.length }],
  }));
  const r = await a.scan();
  assert.strictEqual(r.cached, false, '版本对不上时必须真的去手机重扫');
  const after = fs.readFileSync(path.join(a.iconsDir, 'com.a.png'));
  assert.ok(!after.equals(old), '旧图标要被新图换掉');
});

test('scan: force=true 且磁盘版本是旧的，也要清旧图标（force 不读缓存）', async () => {
  // 这是 v1~v5 时代真踩过的坑：手动「重新扫描」走 force 分支，
  // 根本不会读缓存，只靠 loadCache() 设的 _staleIcons 就永远不会 purge。
  const seed = newApps();
  fs.writeFileSync(seed.cachePath, JSON.stringify({
    at: Date.now(), baseVersion: ICON_VERSION - 1, apps: [],
  }));
  fs.mkdirSync(seed.iconsDir, { recursive: true });
  fs.writeFileSync(path.join(seed.iconsDir, 'com.stale.png'), Buffer.alloc(8, 2));

  const a = newApps(fakeAdb({
    pkgs: ['com.a'],
    index: [{ pkg: 'com.a', label: '甲', version: '1', bytes: PNG.length }],
  }));
  await a.scan(null, { force: true });
  assert.strictEqual(fs.existsSync(path.join(a.iconsDir, 'com.stale.png')), false, '旧图标要清掉');
});

test('scan: 扫描期间再次调用报 busy', async () => {
  const a = newApps(fakeAdb({
    pkgs: ['com.a'],
    index: [{ pkg: 'com.a', label: '甲', version: '1', bytes: PNG.length }],
  }));
  const p = a.scan(null, { force: true });
  let busy = false;
  try {
    await a.scan(null, { force: true });
  } catch (e) {
    busy = e.code === 'busy';
  }
  await p;
  assert.strictEqual(busy, true);
});

test('scan: 扫完把手机侧的导出目录删掉', async () => {
  const adb = fakeAdb({
    pkgs: ['com.a'],
    index: [{ pkg: 'com.a', label: '甲', version: '1', bytes: PNG.length }],
  });
  const a = newApps(adb);
  await a.scan(null, { force: true });
  const rm = adb.calls.filter((c) => c[0] === 'shell' && /rm -rf \/data\/local\/tmp\/wbicons$/.test(c[1]));
  assert.ok(rm.length >= 1, '要清掉 /data/local/tmp/wbicons');
});

async function main() {
  cleanDir();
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
