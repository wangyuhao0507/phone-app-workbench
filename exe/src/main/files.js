'use strict';
// 文件桥（电脑侧客户端）：走 adb forward 出的本机端口，直连手机 APK 里的 BridgeService。
//
// 规格 §6.6 / D5：手机侧只监听回环，电脑侧用 `adb forward tcp:0 tcp:<port>` 映射到本机随机端口，
// 因此这里**不需要口令**、也不跨网段。API 语义与 apk 里的 FileBridge 一致：
//   GET  /api/files?path=.                 → { path, items:[{name,dir,size,mtime,path}] }
//   GET  /api/file/download?path=a/b.txt   → 二进制 + Content-Disposition
//   POST /api/file/upload?path=.&name=x    → 原始 body 直传（任意字节，含中文名）
//   POST /api/file/upload  (multipart)     → 字段 path + file
//   POST /api/file/mkdir   {path}          → { ok:true }
//   POST /api/file/delete  {path}          → { ok:true }（根目录会被手机侧 403 拦下）
//   POST /api/file/zip     {paths:[...]}   → application/zip
//   GET  /api/health                       → { app, version, pcOnline, battery, workdir, usage }

const DEFAULT_PORT = 7788;
const REQUEST_TIMEOUT_MS = 30000;
const UPLOAD_TIMEOUT_MS = 10 * 60 * 1000;

class FilesError extends Error {
  constructor(message, status, body) {
    super(message);
    this.name = 'FilesError';
    this.status = status || 0;
    this.body = body;
  }
}

function encodeQuery(query) {
  const parts = [];
  for (const [k, v] of Object.entries(query || {})) {
    if (v == null) continue;
    parts.push(encodeURIComponent(k) + '=' + encodeURIComponent(String(v)));
  }
  return parts.length ? '?' + parts.join('&') : '';
}

// 从 Content-Disposition 里解出文件名（手机侧写的是 RFC 5987 的 filename*=UTF-8''...）
function filenameOf(disposition) {
  if (!disposition) return '';
  const star = /filename\*=UTF-8''([^;]+)/i.exec(disposition);
  if (star) {
    try {
      return decodeURIComponent(star[1].trim());
    } catch (_) {
      return star[1].trim();
    }
  }
  const plain = /filename="?([^";]+)"?/i.exec(disposition);
  return plain ? plain[1].trim() : '';
}

class Files {
  /**
   * @param {object} opts
   * @param {number} [opts.port]        adb forward 出来的本机端口
   * @param {string} [opts.host]        默认 127.0.0.1（手机侧只监听回环）
   * @param {() => string} [opts.portProvider] 每次请求现取端口（换 forward 后不用重建实例）
   */
  constructor(opts = {}) {
    this.host = opts.host || '127.0.0.1';
    this._port = opts.port || DEFAULT_PORT;
    this._portProvider = opts.portProvider || null;
  }

  get port() {
    return this._portProvider ? this._portProvider() : this._port;
  }

  setPort(p) {
    this._port = p;
  }

  get base() {
    return `http://${this.host}:${this.port}`;
  }

  async _fetch(pathname, query, init, timeoutMs) {
    const url = this.base + pathname + encodeQuery(query);
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), timeoutMs || REQUEST_TIMEOUT_MS);
    try {
      return await fetch(url, { ...init, signal: ctrl.signal });
    } catch (e) {
      if (e.name === 'AbortError') throw new FilesError(`请求超时：${pathname}`, 0);
      throw new FilesError(`连不上手机文件桥（${this.base}）：${e.message}`, 0);
    } finally {
      clearTimeout(timer);
    }
  }

  async _json(pathname, query, init, timeoutMs) {
    const r = await this._fetch(pathname, query, init, timeoutMs);
    const text = await r.text();
    let json;
    try {
      json = JSON.parse(text);
    } catch (_) {
      throw new FilesError(`返回非 JSON（HTTP ${r.status}）：${text.slice(0, 200)}`, r.status, text);
    }
    if (!r.ok) throw new FilesError(json.error || `HTTP ${r.status}`, r.status, json);
    return json;
  }

  // ---------------- 只读 ----------------

  /**
   * 探活。
   * @param {number} [timeoutMs] 超时。默认 8 秒（给人手动点的操作用），
   *   保活轮询那边会传更短的值 —— 这台 Honor 的冻住经常只有两三秒，
   *   8 秒超时会让一次小卡顿被当成「桥没了」，接着重建转发、发服务命令，
   *   一轮折腾 25 秒还刷三条日志。
   */
  async health(timeoutMs) {
    return this._json('/api/health', null, { method: 'GET' }, timeoutMs || 8000);
  }

  /**
   * 报一次心跳。手机侧用它在 App 界面上显示「电脑已连上」，
   * `pcOnline` 的判据是「最近 10 秒内收到过心跳」，所以 exe 必须每 5 秒发一次。
   * @param {string} [name] 电脑名，手机设置向导里会显示
   */
  async heartbeat(name) {
    const body = JSON.stringify({ name: name || '' });
    const json = await this._json('/api/heartbeat', null, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body,
    }, 6000);
    return json;
  }

  /**
   * 读手机侧当前工作目录。
   *
   * 手机端 `FileBridge.root()` 是可改的（默认 /sdcard/Download），值存在
   * SharedPreferences 里，进程重启也还在；所以界面显示的目录必须以这个为准，
   * 不能拿 PC 侧记的 phoneDir 当真（用户可能直接在手机上改过）。
   * @returns {Promise<{root:string, legacy:string}>}
   */
  async getRoot() {
    const json = await this._json('/api/file/root', null, { method: 'GET' }, 8000);
    return { root: json.root || '', legacy: json.legacy || '' };
  }

  /**
   * 改手机侧工作目录。
   *
   * 校验全在手机端做（必须在 /storage/emulated/0 之下、不能是存储根本身、
   * 必须可写），这里只把它的报错原样往上抛 —— 那些文案是给人看的，
   * 在前面再加一层 PC 侧的措辞只会让用户看到两套说法。
   * @param {string} absPath 手机上的绝对路径
   */
  async setRoot(absPath) {
    const json = await this._json('/api/file/root', null, {
      method: 'POST',
      headers: { 'content-type': 'application/json; charset=utf-8' },
      body: JSON.stringify({ root: absPath }),
    }, 10000);
    return { root: json.root || '' };
  }

  /**
   * 列目录。手机侧已做越界校验，这里只透传。
   * @param {string} [sub] 相对工作目录的路径，默认根
   * @param {number} [timeoutMs] 单独指定超时（第一次试探用短的，别让界面干等）
   */
  async list(sub, timeoutMs) {
    const json = await this._json('/api/files', { path: sub || '.' }, { method: 'GET' }, timeoutMs);
    return { path: json.path || '.', items: json.items || [] };
  }

  /**
   * 取文件内容（拿 Buffer，不看 Content-Disposition）。
   * @returns {Promise<{buf:Buffer, name:string, contentType:string, size:number}>}
   */
  async download(sub) {
    const r = await this._fetch('/api/file/download', { path: sub }, { method: 'GET' }, UPLOAD_TIMEOUT_MS);
    if (!r.ok) {
      const t = await r.text();
      let msg = `HTTP ${r.status}`;
      try { msg = JSON.parse(t).error || msg; } catch (_) { /* 非 JSON 就报状态码 */ }
      throw new FilesError(msg, r.status, t);
    }
    const buf = Buffer.from(await r.arrayBuffer());
    const name = filenameOf(r.headers.get('content-disposition')) || String(sub).split('/').pop();
    return {
      buf,
      name,
      contentType: r.headers.get('content-type') || 'application/octet-stream',
      size: buf.length,
    };
  }

  /**
   * 打包下载多个项（文件或目录），返回 zip 字节与建议文件名。
   * @param {string[]} paths 相对工作目录的路径数组
   */
  async zip(paths) {
    const list = (paths || []).filter(Boolean);
    if (!list.length) throw new FilesError('没有选中任何文件', 400);
    const r = await this._fetch(
      '/api/file/zip',
      null,
      {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ paths: list }),
      },
      UPLOAD_TIMEOUT_MS,
    );
    if (!r.ok) {
      const t = await r.text();
      let msg = `HTTP ${r.status}`;
      try { msg = JSON.parse(t).error || msg; } catch (_) { /* 同上 */ }
      throw new FilesError(msg, r.status, t);
    }
    const buf = Buffer.from(await r.arrayBuffer());
    return { buf, name: filenameOf(r.headers.get('content-disposition')) || '选中.zip', size: buf.length };
  }

  // ---------------- 写 ----------------

  /**
   * 上传一个文件。走 ?path=&name= 原始 body 直传，字节不经 base64，中文名由手机侧还原。
   * @param {string} dirRel 目标目录（相对工作目录）
   * @param {string} name   文件名（可含中文）
   * @param {Buffer|Uint8Array|string} data
   * @returns {Promise<{saved:string, size:number, backup?:string}>}
   */
  async upload(dirRel, name, data) {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    return this._json(
      '/api/file/upload',
      { path: dirRel || '.', name },
      {
        method: 'POST',
        headers: { 'content-type': 'application/octet-stream', 'content-length': String(body.length) },
        body,
      },
      UPLOAD_TIMEOUT_MS,
    );
  }

  /**
   * 上传一个本地文件（读盘再直传）。
   */
  async uploadFile(dirRel, localPath) {
    const fs = require('fs');
    const path = require('path');
    const buf = fs.readFileSync(localPath);
    return this.upload(dirRel, path.basename(localPath), buf);
  }

  /**
   * multipart 上传（当手机侧只接受表单时用；主路径用 upload）。
   */
  async uploadMultipart(dirRel, name, data, mime) {
    const body = Buffer.isBuffer(data) ? data : Buffer.from(data);
    const boundary = '----wbboundary' + Date.now().toString(16);
    const head = Buffer.from(
      `--${boundary}\r\nContent-Disposition: form-data; name="path"\r\n\r\n${dirRel || '.'}\r\n` +
      `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\n` +
      `Content-Type: ${mime || 'application/octet-stream'}\r\n\r\n`,
      'utf8',
    );
    const tail = Buffer.from(`\r\n--${boundary}--\r\n`, 'utf8');
    const payload = Buffer.concat([head, body, tail]);
    return this._json(
      '/api/file/upload',
      null,
      {
        method: 'POST',
        headers: { 'content-type': `multipart/form-data; boundary=${boundary}`, 'content-length': String(payload.length) },
        body: payload,
      },
      UPLOAD_TIMEOUT_MS,
    );
  }

  async mkdir(sub) {
    return this._json('/api/file/mkdir', null, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: sub }),
    });
  }

  async remove(sub) {
    return this._json('/api/file/delete', null, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ path: sub }),
    });
  }

  // ---------------- 便捷判断 ----------------

  static joinRel(dir, name) {
    if (!dir || dir === '.') return name;
    return dir.replace(/\/+$/, '') + '/' + name;
  }

  static parentOf(sub) {
    if (!sub || sub === '.') return '.';
    const trimmed = String(sub).replace(/\/+$/, '');
    const i = trimmed.lastIndexOf('/');
    return i <= 0 ? '.' : trimmed.slice(0, i);
  }
}

module.exports = { Files, FilesError, filenameOf, DEFAULT_PORT };
