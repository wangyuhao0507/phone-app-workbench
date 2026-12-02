'use strict';
// 本地工作目录的越界校验与下载落盘。
//
// 这一组测试存在的理由：resolveInside 是安全边界。它挡的是渲染进程传 `../..`
// 读到整块盘 —— 这种 bug 不会在正常点击里暴露，只会被人利用，所以必须被钉住。

const assert = require('assert');
const fs = require('fs');
const os = require('os');
const path = require('path');

const LF = require('../src/main/local-files.js');

let pass = 0;
let fail = 0;
function t(name, fn) {
  try {
    fn();
    pass++;
    console.log('  ok   ' + name);
  } catch (e) {
    fail++;
    console.log('  FAIL ' + name + ' :: ' + (e && e.message));
  }
}

function tmpDir() {
  const d = fs.mkdtempSync(path.join(os.tmpdir(), 'wb-local-'));
  return d;
}

console.log('--- local-files ---');

t('resolveInside：根目录下的普通子路径', () => {
  const base = tmpDir();
  const full = LF.resolveInside(base, 'a/b.txt');
  assert.strictEqual(full, path.join(base, 'a', 'b.txt'));
  fs.rmSync(base, { recursive: true, force: true });
});

t('resolveInside：. 与空串都指向根目录本身', () => {
  const base = tmpDir();
  assert.strictEqual(LF.resolveInside(base, '.'), path.resolve(base));
  assert.strictEqual(LF.resolveInside(base, ''), path.resolve(base));
  assert.strictEqual(LF.resolveInside(base, null), path.resolve(base));
  fs.rmSync(base, { recursive: true, force: true });
});

t('resolveInside：../ 一律拒绝（这是它存在的理由）', () => {
  const base = tmpDir();
  assert.throws(() => LF.resolveInside(base, '..'), /越界/);
  assert.throws(() => LF.resolveInside(base, '../secret.txt'), /越界/);
  assert.throws(() => LF.resolveInside(base, 'a/../../outside'), /越界/);
  fs.rmSync(base, { recursive: true, force: true });
});

t('resolveInside：绝对路径绕不过去', () => {
  const base = tmpDir();
  assert.throws(() => LF.resolveInside(base, 'C:\\Windows\\win.ini'), /越界/);
  assert.throws(() => LF.resolveInside(base, '/etc/passwd'), /越界/);
  fs.rmSync(base, { recursive: true, force: true });
});

t('resolveInside：前缀相同的兄弟目录不能混过去（/data/bak vs /data/bak2）', () => {
  const root = tmpDir();
  const base = path.join(root, 'bak');
  fs.mkdirSync(base, { recursive: true });
  fs.mkdirSync(path.join(root, 'bak2'), { recursive: true });
  // bak 之内的正常路径要通过
  assert.strictEqual(LF.resolveInside(base, 'x.txt'), path.join(base, 'x.txt'));
  // 兄弟目录必须拒 —— 只比较字符串前缀的写法会在这里放行
  assert.throws(() => LF.resolveInside(base, '../bak2/x.txt'), /越界/);
  fs.rmSync(root, { recursive: true, force: true });
});

t('list：目录在前、文件名排序，且给的是相对路径', () => {
  const base = tmpDir();
  fs.mkdirSync(path.join(base, 'zdir'));
  fs.writeFileSync(path.join(base, 'a.txt'), 'a');
  fs.writeFileSync(path.join(base, 'b.txt'), 'bb');
  const r = LF.list(base, '.');
  assert.strictEqual(r.path, '.');
  assert.deepStrictEqual(r.items.map((i) => i.name), ['zdir', 'a.txt', 'b.txt']);
  assert.strictEqual(r.items[0].dir, true);
  assert.strictEqual(r.items[1].size, 1);
  assert.strictEqual(r.items[2].size, 2);
  fs.rmSync(base, { recursive: true, force: true });
});

t('list：子目录的面包屑是正斜杠相对路径', () => {
  const base = tmpDir();
  fs.mkdirSync(path.join(base, 'a', 'b'), { recursive: true });
  const r = LF.list(base, path.join('a', 'b'));
  assert.strictEqual(r.path, 'a/b');
  assert.deepStrictEqual(r.items, []);
  fs.rmSync(base, { recursive: true, force: true });
});

t('list：路径不存在 / 不是目录都给明确错误', () => {
  const base = tmpDir();
  fs.writeFileSync(path.join(base, 'f.txt'), 'x');
  assert.throws(() => LF.list(base, 'nope'), /目录不存在/);
  assert.throws(() => LF.list(base, 'f.txt'), /不是文件夹/);
  fs.rmSync(base, { recursive: true, force: true });
});

t('freeName：不重名就原样，重名依次加 (1)(2)', () => {
  const base = tmpDir();
  const a = LF.freeName(base, 'x.txt');
  assert.strictEqual(a, path.join(base, 'x.txt'));
  fs.writeFileSync(a, '1');
  const b = LF.freeName(base, 'x.txt');
  assert.strictEqual(b, path.join(base, 'x(1).txt'));
  fs.writeFileSync(b, '2');
  const c = LF.freeName(base, 'x.txt');
  assert.strictEqual(c, path.join(base, 'x(2).txt'));
  fs.rmSync(base, { recursive: true, force: true });
});

t('freeName：没有扩展名也能正确加序号', () => {
  const base = tmpDir();
  fs.writeFileSync(path.join(base, 'README'), 'x');
  assert.strictEqual(LF.freeName(base, 'README'), path.join(base, 'README(1)'));
  fs.rmSync(base, { recursive: true, force: true });
});

t('writeDownload：写进子目录、自动建目录、重名不覆盖', () => {
  const base = tmpDir();
  const one = LF.writeDownload(base, 'inbox', 'note.txt', Buffer.from('hello'));
  assert.strictEqual(one.name, 'note.txt');
  assert.strictEqual(one.size, 5);
  assert.strictEqual(fs.readFileSync(one.path, 'utf8'), 'hello');
  // 同名再来一次：必须变成 note(1).txt，原来那份一个字不动
  const two = LF.writeDownload(base, 'inbox', 'note.txt', Buffer.from('world'));
  assert.strictEqual(two.name, 'note(1).txt');
  assert.strictEqual(fs.readFileSync(one.path, 'utf8'), 'hello', '原文件不能被覆盖');
  assert.strictEqual(fs.readFileSync(two.path, 'utf8'), 'world');
  fs.rmSync(base, { recursive: true, force: true });
});

t('writeDownload：目标目录越界要拒绝', () => {
  const base = tmpDir();
  assert.throws(() => LF.writeDownload(base, '../escape', 'x.txt', Buffer.from('x')), /越界/);
  fs.rmSync(base, { recursive: true, force: true });
});

t('readForUpload：正常文件、文件夹、不存在、超限四种情况', () => {
  const base = tmpDir();
  fs.writeFileSync(path.join(base, 'ok.txt'), 'abcd');
  fs.mkdirSync(path.join(base, 'dir'));

  const r = LF.readForUpload(base, 'ok.txt', 1024);
  assert.strictEqual(r.name, 'ok.txt');
  assert.strictEqual(r.size, 4);

  assert.throws(() => LF.readForUpload(base, 'dir', 1024), /不能上传文件夹/);
  assert.throws(() => LF.readForUpload(base, 'gone.txt', 1024), /文件不见了/);
  assert.throws(() => LF.readForUpload(base, 'ok.txt', 2), /超过/);
  assert.throws(() => LF.readForUpload(base, '../outside.txt', 1024), /越界/);
  fs.rmSync(base, { recursive: true, force: true });
});

t('status：没选目录时是空态，选了之后能报条目数与空间', () => {
  const empty = LF.status('');
  assert.strictEqual(empty.dir, '');
  assert.strictEqual(empty.exists, false);

  const base = tmpDir();
  fs.writeFileSync(path.join(base, 'a.txt'), 'x');
  const st = LF.status(base);
  assert.strictEqual(st.exists, true);
  assert.strictEqual(st.entries, 1);
  // 空间读不到时也要是数字（0），界面上不用再判 undefined
  assert.strictEqual(typeof st.free, 'number');
  assert.strictEqual(typeof st.total, 'number');
  fs.rmSync(base, { recursive: true, force: true });
});

t('status：目录被删掉之后报 exists=false，不抛', () => {
  const base = tmpDir();
  fs.rmSync(base, { recursive: true, force: true });
  const st = LF.status(base);
  assert.strictEqual(st.exists, false);
});

console.log('----------------------------------------');
console.log('pass=' + pass + ' fail=' + fail);
if (fail) process.exitCode = 1;
