'use strict';

/**
 * 任务清单的数据层（纯 Node，不 require electron）。
 *
 * 为什么单独成模块：这里的合并逻辑（按 id 逐条取新、墓碑防复活）必须能被单测
 * 钉住 —— 同步类 bug 光靠手点验不出来，而且坏了是「数据悄悄丢」，比崩溃更难发现。
 *
 * 为什么存 JSON 不存数据库：任务清单是人的手写量级，一辈子几千条顶天，一个文件
 * 全读进内存是毫秒级。上数据库要付打包体积、迁移脚本、崩溃修复三笔账，收益为零。
 *
 * 三个字段看着多余，其实都是同步必需：
 *   updatedAt —— 逐条比新旧，只同步真的变过的那条
 *   deleted   —— 墓碑。A 端删了 B 端不知道，下次 B 推上来又活了，这是同步最常见的 bug
 *   id 不用序号 —— 't_' + Date.now().toString(36) + 随机 4 位，两端同时新增也不撞号
 */

const fs = require('fs');
const path = require('path');

const FILE_VERSION = 1;
const TITLE_MAX = 200;
const NOTE_MAX = 4000;

// ---------- 小工具 ----------

function now() {
  return Date.now();
}

function pad2(n) {
  return n < 10 ? '0' + n : String(n);
}

/** 本地日期 YYYY-MM-DD（不能用 toISOString，那个是 UTC，晚上会跨天） */
function dateKey(d) {
  const t = d instanceof Date ? d : new Date(d == null ? Date.now() : d);
  return t.getFullYear() + '-' + pad2(t.getMonth() + 1) + '-' + pad2(t.getDate());
}

function todayKey() {
  return dateKey(new Date());
}

/** 解析 YYYY-MM-DD；不合法返回 null（脏数据不能让它变成 1970 年） */
function parseDate(s) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(s || ''));
  if (!m) return null;
  const y = Number(m[1]);
  const mo = Number(m[2]);
  const d = Number(m[3]);
  if (mo < 1 || mo > 12 || d < 1 || d > 31) return null;
  const t = new Date(y, mo - 1, d);
  if (t.getFullYear() !== y || t.getMonth() !== mo - 1 || t.getDate() !== d) return null;
  return dateKey(t);
}

/** 两个 YYYY-MM-DD 差几天（b - a），不合法返回 null */
function daysBetween(a, b) {
  const da = parseDate(a);
  const db = parseDate(b);
  if (!da || !db) return null;
  const ta = new Date(da + 'T00:00:00').getTime();
  const tb = new Date(db + 'T00:00:00').getTime();
  return Math.round((tb - ta) / 86400000);
}

function newId() {
  return 't_' + now().toString(36) + Math.random().toString(36).slice(2, 6);
}

function clampStr(s, max) {
  const v = String(s == null ? '' : s);
  return v.length > max ? v.slice(0, max) : v;
}

/**
 * 时间桶。不按「几号到几号」切，按人问问题的方式切：
 * 「今天要干什么」「明天」「这周还有啥」「以后」「做完了哪些」。
 */
const BUCKETS = ['today', 'tomorrow', 'week', 'later', 'overdue', 'done'];

function bucketOf(item, today) {
  if (item.done) return 'done';
  const d = item.date;
  if (!d) return 'later';
  const diff = daysBetween(today, d);
  if (diff == null) return 'later';
  if (diff < 0) return 'overdue';
  if (diff === 0) return 'today';
  if (diff === 1) return 'tomorrow';
  // 「本周」= 未来 7 天内。不用自然周的周一/周日，因为今天是周三时「本周」
  // 会只剩两天，看着像清单变短了，容易让人以为任务丢了。
  if (diff <= 6) return 'week';
  return 'later';
}

// ---------- 记录规整 ----------

/**
 * 把外部来的任意对象规整成一条合法记录。
 * 不信任任何输入：还有可能是手改坏的 json、老版本留下的字段。
 */
function normalize(raw, fallbackNow) {
  const t = fallbackNow || now();
  const src = raw && typeof raw === 'object' ? raw : {};
  const title = clampStr(src.title, TITLE_MAX).trim();
  if (!title) return null;
  let date = parseDate(src.date);
  if (!date) date = null;
  const priority = Number(src.priority);
  return {
    id: typeof src.id === 'string' && src.id ? src.id : newId(),
    title,
    date,
    done: src.done === true,
    doneAt: src.done === true && Number.isFinite(Number(src.doneAt)) ? Number(src.doneAt) : (src.done === true ? t : null),
    priority: priority === 1 || priority === 2 ? priority : 0,
    note: clampStr(src.note, NOTE_MAX),
    createdAt: Number.isFinite(Number(src.createdAt)) ? Number(src.createdAt) : t,
    updatedAt: Number.isFinite(Number(src.updatedAt)) ? Number(src.updatedAt) : t,
    deleted: src.deleted === true,
  };
}

// ---------- 主体 ----------

class Tasks {
  /**
   * @param {object} opts
   * @param {string} opts.file    tasks.json 的绝对路径
   * @param {function} [opts.log] 日志回调 (level, msg) => void
   */
  constructor(opts) {
    const o = opts || {};
    if (!o.file) throw new Error('Tasks: 需要 file');
    this.file = o.file;
    this.log = typeof o.log === 'function' ? o.log : () => {};
    this.items = [];
    this.updatedAt = 0;
    this.loaded = false;
  }

  /** 读盘。坏文件不覆盖，改名成 .bad 留证 —— 用户的数据不能因为一次解析失败就没了 */
  load() {
    this.loaded = true;
    let raw = '';
    try {
      raw = fs.readFileSync(this.file, 'utf8');
    } catch (e) {
      if (e && e.code !== 'ENOENT') this.log('warn', '读任务清单失败：' + ((e && e.message) || e));
      this.items = [];
      this.updatedAt = 0;
      return { ok: true, created: true };
    }
    // PowerShell 的 Set-Content -Encoding UTF8 会写 BOM，踩过一次清空配置
    if (raw.charCodeAt(0) === 0xfeff) raw = raw.slice(1);
    let data = null;
    try {
      data = JSON.parse(raw);
    } catch (e) {
      const bad = this.file + '.bad.' + now();
      try { fs.renameSync(this.file, bad); } catch (_) { /* 留不下就算了，别连累启动 */ }
      this.log('warn', '任务清单解析失败，已另存为 ' + bad + '：' + ((e && e.message) || e));
      this.items = [];
      this.updatedAt = 0;
      return { ok: false, bad };
    }
    const list = data && Array.isArray(data.items) ? data.items : [];
    this.items = list.map((x) => normalize(x)).filter(Boolean);
    this.updatedAt = Number.isFinite(Number(data && data.updatedAt)) ? Number(data.updatedAt) : 0;
    return { ok: true, count: this.items.length };
  }

  ensureLoaded() {
    if (!this.loaded) this.load();
  }

  /** 写盘：先写 .tmp 再 rename，避免写一半断电把库写坏 */
  save() {
    this.ensureLoaded();
    this.updatedAt = now();
    const body = JSON.stringify({ version: FILE_VERSION, updatedAt: this.updatedAt, items: this.items }, null, 2);
    try {
      const dir = path.dirname(this.file);
      fs.mkdirSync(dir, { recursive: true });
      const tmp = this.file + '.tmp';
      fs.writeFileSync(tmp, body, 'utf8');
      fs.renameSync(tmp, this.file);
    } catch (e) {
      this.log('warn', '写任务清单失败：' + ((e && e.message) || e));
      return false;
    }
    return true;
  }

  /** 活着的（没被墓碑掉的）记录 */
  alive() {
    this.ensureLoaded();
    return this.items.filter((x) => !x.deleted);
  }

  get(id) {
    this.ensureLoaded();
    return this.items.find((x) => x.id === id) || null;
  }

  /**
   * 按时间桶分好组。
   * 桶内排序：未完成按日期升序（没日期的垫底）、同日期按优先级降序；
   * 已完成按完成时间倒序（最近做完的在最上）。
   */
  grouped(day) {
    const today = parseDate(day) || todayKey();
    const out = {};
    for (const b of BUCKETS) out[b] = [];
    for (const it of this.alive()) out[bucketOf(it, today)].push(it);
    const byDate = (a, b) => {
      if (a.date === b.date) return (b.priority - a.priority) || (a.createdAt - b.createdAt);
      if (!a.date) return 1;
      if (!b.date) return -1;
      return a.date < b.date ? -1 : 1;
    };
    out.today.sort(byDate);
    out.tomorrow.sort(byDate);
    out.week.sort(byDate);
    out.later.sort(byDate);
    out.overdue.sort(byDate);
    out.done.sort((a, b) => (b.doneAt || 0) - (a.doneAt || 0));
    return out;
  }

  // ---------- 增删改 ----------

  add(input) {
    this.ensureLoaded();
    const t = now();
    const it = normalize(Object.assign({}, input, {
      id: undefined,
      createdAt: t,
      updatedAt: t,
      done: false,
      doneAt: null,
      deleted: false,
    }), t);
    if (!it) throw new Error('任务标题不能为空');
    this.items.push(it);
    this.save();
    return it;
  }

  /**
   * 局部更新。只认这几个字段，别的一律忽略 —— 免得界面不小心传了 id/createdAt
   * 把记录改坏。
   */
  update(id, patch) {
    this.ensureLoaded();
    const it = this.get(id);
    if (!it || it.deleted) throw new Error('这条任务已经不在了');
    const p = patch && typeof patch === 'object' ? patch : {};
    let touched = false;
    if (Object.prototype.hasOwnProperty.call(p, 'title')) {
      const title = clampStr(p.title, TITLE_MAX).trim();
      if (!title) throw new Error('任务标题不能为空');
      it.title = title;
      touched = true;
    }
    if (Object.prototype.hasOwnProperty.call(p, 'date')) {
      const d = p.date == null || p.date === '' ? null : parseDate(p.date);
      if (p.date && !d) throw new Error('日期格式是 2026-12-01 这样');
      it.date = d;
      touched = true;
    }
    if (Object.prototype.hasOwnProperty.call(p, 'note')) {
      it.note = clampStr(p.note, NOTE_MAX);
      touched = true;
    }
    if (Object.prototype.hasOwnProperty.call(p, 'priority')) {
      const n = Number(p.priority);
      it.priority = n === 1 || n === 2 ? n : 0;
      touched = true;
    }
    if (Object.prototype.hasOwnProperty.call(p, 'done')) {
      const done = p.done === true;
      if (done !== it.done) {
        it.done = done;
        it.doneAt = done ? now() : null;
        touched = true;
      }
    }
    if (touched) {
      it.updatedAt = now();
      this.save();
    }
    return it;
  }

  /** 删除 = 立墓碑。真删掉的话，另一端的副本下次合并又把它带回来 */
  remove(id) {
    this.ensureLoaded();
    const it = this.get(id);
    if (!it || it.deleted) return { ok: true, changed: false };
    it.deleted = true;
    it.updatedAt = now();
    this.save();
    return { ok: true, changed: true };
  }

  toggle(id) {
    this.ensureLoaded();
    const it = this.get(id);
    if (!it || it.deleted) throw new Error('这条任务已经不在了');
    return this.update(id, { done: !it.done });
  }

  /** 清掉墓碑：合并完、确认对方也收到删除了，墓碑才没用了 */
  purgeTombstones(olderThanMs) {
    this.ensureLoaded();
    const cut = now() - (Number(olderThanMs) || 30 * 86400000);
    const before = this.items.length;
    this.items = this.items.filter((x) => !(x.deleted && x.updatedAt < cut));
    if (this.items.length !== before) this.save();
    return before - this.items.length;
  }

  // ---------- 合并（同步的核心） ----------

  /**
   * 把外部一份 items 合进来。
   *
   * 规则很简单但必须严格：
   *   - 按 id 配对
   *   - 两边都有 → updatedAt 大的赢（一样大就保留本地，避免来回翻）
   *   - 只有对方有 → 收下（可能是它在别处新建的）
   *   - 只有我有 → 留着，不因为对方没有就删（对方可能是老副本）
   *   - deleted 也是普通字段，照样按 updatedAt 比 —— 所以删除能同步过去
   *
   * @returns {{added:number, updated:number, kept:number, total:number}}
   */
  merge(incoming) {
    this.ensureLoaded();
    const list = Array.isArray(incoming) ? incoming : [];
    const mine = new Map(this.items.map((x) => [x.id, x]));
    let added = 0;
    let updated = 0;
    let kept = 0;
    for (const raw of list) {
      const it = normalize(raw);
      if (!it) continue;
      const cur = mine.get(it.id);
      if (!cur) {
        this.items.push(it);
        mine.set(it.id, it);
        added++;
      } else if (it.updatedAt > cur.updatedAt) {
        const idx = this.items.indexOf(cur);
        if (idx >= 0) this.items[idx] = it;
        mine.set(it.id, it);
        updated++;
      } else {
        kept++;
      }
    }
    if (added || updated) this.save();
    return { added, updated, kept, total: this.items.length };
  }

  /** 把本地整份导出（给手机那份副本用） */
  export() {
    this.ensureLoaded();
    return { version: FILE_VERSION, updatedAt: this.updatedAt, items: this.items.slice() };
  }

  // ---------- 给人看的 Markdown（手机端不做界面，就看这个） ----------

  /**
   * 生成手机上那份 `任务清单.md`。
   * 只读、不可编辑 —— 编辑全在电脑端，手机上是「瞄一眼今天要干什么」。
   */
  toMarkdown(day) {
    const today = parseDate(day) || todayKey();
    const g = this.grouped(today);
    const lines = [];
    lines.push('# 任务清单');
    lines.push('');
    lines.push('> ' + today + '（由电脑端生成，手机上只能看不能改）');
    lines.push('');

    const block = (title, arr, opts) => {
      if (!arr.length) return;
      lines.push('## ' + title + '（' + arr.length + '）');
      lines.push('');
      for (const it of arr) {
        const box = it.done ? '[x]' : '[ ]';
        const bits = [];
        if (it.priority === 2) bits.push('**紧急**');
        else if (it.priority === 1) bits.push('重要');
        if (it.date && !(opts && opts.hideDate)) bits.push(it.date);
        const tail = bits.length ? '  `' + bits.join(' · ') + '`' : '';
        lines.push('- ' + box + ' ' + it.title + tail);
        if (it.note) {
          for (const l of String(it.note).split(/\r?\n/)) {
            if (l.trim()) lines.push('  > ' + l.trim());
          }
        }
      }
      lines.push('');
    };

    block('逾期', g.overdue);
    block('今天', g.today, { hideDate: true });
    block('明天', g.tomorrow, { hideDate: true });
    block('本周', g.week);
    block('以后', g.later);
    block('已完成', g.done);
    if (!g.overdue.length && !g.today.length && !g.tomorrow.length && !g.week.length
      && !g.later.length && !g.done.length) {
      lines.push('_暂时没有任务。_');
      lines.push('');
    }
    return lines.join('\n');
  }

  /** 给通知用的摘要：「今天 3 件：把排期发出去、交电费…」 */
  summary(day) {
    const today = parseDate(day) || todayKey();
    const g = this.grouped(today);
    const due = g.overdue.concat(g.today);
    if (!due.length) return null;
    const titles = due.slice(0, 4).map((x) => x.title);
    const more = due.length > titles.length ? ' 等 ' + due.length + ' 件' : '';
    // lines 是给系统通知用的逐条正文：逾期项前面标一下，一眼能分出急的
    const lines = due.map((x) => {
      const late = x.date && x.date < today;
      return (late ? '（逾期）' : '') + x.title;
    });
    return {
      count: due.length,
      overdue: g.overdue.length,
      title: '今天 ' + due.length + ' 件事',
      body: titles.join('、') + more,
      lines,
    };
  }
}

module.exports = {
  Tasks,
  FILE_VERSION,
  BUCKETS,
  TITLE_MAX,
  NOTE_MAX,
  dateKey,
  todayKey,
  parseDate,
  daysBetween,
  newId,
  normalize,
  bucketOf,
};
