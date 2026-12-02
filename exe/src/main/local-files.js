'use strict';
// 本地工作目录：文件抽屉下半栏那一块。
//
// 用户 m26394：「能不能设置个本地工作目录这样方便文件传输」—— 现在每次下载都弹
// 一次「另存为」，传几个文件就要点几次框。这里记住一个目录，下载直接落进去。
//
// 所有入口都要过 resolveInside()：这个 app 的 IPC 只在本机，但渲染进程一旦被
// XSS 之类的东西碰到，能拿 `../..` 读到整块盘就是真事故。宁可多一层校验。
//
// 单独成模块（不写在 index.js 里）的唯一理由是测试：越界校验必须能被单测钉住。

const fs = require('fs');
const path = require('path');

class LocalFilesError extends Error {
  constructor(message, code) {
    super(message);
    this.name = 'LocalFilesError';
    this.code = code || 'local-error';
  }
}

/**
 * 把子路径拼到根目录下，并确保结果仍在根目录之内。
 *
 * 用 path.resolve 而不是字符串拼接：`a/../..` 会被解成上一级，只有 resolve 之后
 * 再比前缀才能看出来。比较时给 base 补一个分隔符，否则 `/data/bak` 会被判成
 * `/data/bak2` 的前缀（这个坑真实存在）。
 */
function resolveInside(base, sub) {
  const baseRes = path.resolve(base);
  const rel = String(sub == null || sub === '' ? '.' : sub);
  const full = path.resolve(baseRes, rel);
  if (full !== baseRes && !full.startsWith(baseRes + path.sep)) {
    throw new LocalFilesError('路径越界：只允许访问本地工作目录之内', 'outside');
  }
  return full;
}

/** 相对根目录的路径，界面上拿它当面包屑用（统一成正斜杠） */
function relOf(base, full) {
  const rel = path.relative(path.resolve(base), full);
  if (!rel) return '.';
  return rel.split(path.sep).join('/');
}

/**
 * 列目录。目录在前、按名字排序（中文用 localeCompare zh，跟资源管理器观感一致）。
 * statSync 失败的条目直接跳过 —— 断开的符号链接、正在被删除的文件都会抛，
 * 为了一个条目让整栏空掉不值得。
 */
function list(base, sub) {
  const full = resolveInside(base, sub);
  let st;
  try {
    st = fs.statSync(full);
  } catch (_) {
    throw new LocalFilesError('目录不存在：' + relOf(base, full), 'missing');
  }
  if (!st.isDirectory()) throw new LocalFilesError('不是文件夹：' + relOf(base, full), 'not-dir');

  const items = [];
  for (const name of fs.readdirSync(full)) {
    let s;
    try {
      s = fs.statSync(path.join(full, name));
    } catch (_) {
      continue;
    }
    items.push({
      name,
      dir: s.isDirectory(),
      size: s.isDirectory() ? 0 : s.size,
      mtime: s.mtimeMs,
    });
  }
  items.sort((a, b) => {
    if (a.dir !== b.dir) return a.dir ? -1 : 1;
    return a.name.localeCompare(b.name, 'zh');
  });
  return { path: relOf(base, full), items };
}

/**
 * 给想写的文件名找一个不冲突的落点：重名就加 (1)(2)…
 *
 * 不覆盖用户已有文件是这个函数存在的全部理由 —— 下载同名文件时静默覆盖是最
 * 容易让人丢东西的操作。
 */
function freeName(dir, name) {
  const direct = path.join(dir, name);
  if (!fs.existsSync(direct)) return direct;
  const ext = path.extname(name);
  const stem = path.basename(name, ext);
  for (let i = 1; i < 1000; i++) {
    const cand = path.join(dir, stem + '(' + i + ')' + ext);
    if (!fs.existsSync(cand)) return cand;
  }
  // 一千个同名文件还找不到空位：带上时间戳硬塞，总比覆盖强
  return path.join(dir, stem + '-' + Date.now() + ext);
}

/** 写文件（下载用）。目录不存在就先建。 */
function writeDownload(base, sub, name, buf) {
  const destDir = resolveInside(base, sub);
  fs.mkdirSync(destDir, { recursive: true });
  const target = freeName(destDir, name);
  fs.writeFileSync(target, buf);
  return { path: target, name: path.basename(target), size: buf.length };
}

/** 读要上传的本地文件，顺带把「是不是文件夹」「有没有超限」判掉 */
function readForUpload(base, localSub, maxBytes) {
  const src = resolveInside(base, localSub);
  let st;
  try {
    st = fs.statSync(src);
  } catch (_) {
    throw new LocalFilesError('文件不见了：' + relOf(base, src), 'missing');
  }
  if (!st.isFile()) {
    throw new LocalFilesError('只能上传文件，不能上传文件夹：' + path.basename(src), 'not-file');
  }
  if (maxBytes && st.size > maxBytes) {
    throw new LocalFilesError('单个文件超过 ' + Math.round(maxBytes / 1024 / 1024) + 'MB', 'too-big');
  }
  return { path: src, size: st.size, name: path.basename(src) };
}

/** 本地目录当前状况：在不在、有几个条目、还剩多少空间 */
function status(base) {
  if (!base) return { dir: '', exists: false, entries: 0, free: 0, total: 0 };
  let exists = false;
  let entries = 0;
  let free = 0;
  let total = 0;
  try {
    exists = fs.statSync(base).isDirectory();
    if (exists) {
      entries = fs.readdirSync(base).length;
      try {
        const s = fs.statfsSync(base);
        free = s.bavail * s.bsize;
        total = s.blocks * s.bsize;
      } catch (_) {
        // statfs 在网络盘、部分挂载点上不可用。列表能看就够了，不必因此报错
      }
    }
  } catch (_) {
    exists = false;
  }
  return { dir: base, exists, entries, free, total };
}

module.exports = {
  LocalFilesError,
  resolveInside,
  relOf,
  list,
  freeName,
  writeDownload,
  readForUpload,
  status,
};
