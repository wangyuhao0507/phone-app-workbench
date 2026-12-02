'use strict';
// 待办提醒的「该不该响」判断 —— 纯函数，不 require electron，方便单测钉住。
//
// 为什么单独成模块：主进程里 index.js 一 require 就是 electron，跑不了纯 Node 单测；
// 而「一天只响一次」「时间过了不再补响」这类边界最容易写错，必须能测。
//
// 设计取舍（用户 m29713：操作都在电脑端）：
//   · 只在「到了设定时刻之后」的第一次轮询触发，不补发漏掉的提醒
//     —— 中午才开电脑不该突然弹「今天早上九点的待办」。
//   · `lastDay` 记「上次响的是哪一天」，跨天自动重置，不依赖进程重启。

/** 'HH:MM' → { h, m }；格式不对返回 null（宁可不提醒也别乱提醒） */
function parseHM(s) {
  const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim());
  if (!m) return null;
  const h = Number(m[1]);
  const mi = Number(m[2]);
  if (!Number.isFinite(h) || !Number.isFinite(mi)) return null;
  if (h < 0 || h > 23 || mi < 0 || mi > 59) return null;
  return { h, m: mi };
}

/** 本地日期键 YYYY-MM-DD（不能用 toISOString：UTC 晚上会跨天） */
function dayKey(d) {
  const dt = d instanceof Date ? d : new Date(d);
  const y = dt.getFullYear();
  const mo = String(dt.getMonth() + 1).padStart(2, '0');
  const da = String(dt.getDate()).padStart(2, '0');
  return y + '-' + mo + '-' + da;
}

/**
 * 现在该不该弹出今天的待办提醒。
 *
 * @param {object} o
 * @param {Date}   o.now        现在
 * @param {boolean} o.enabled   设置里的开关
 * @param {string} o.time       'HH:MM'
 * @param {string} o.lastDay    上次提醒的日期键（'' 表示从没提醒过）
 * @param {boolean} [o.hasTask] 今天有没有活要干（没有就不打扰）
 * @returns {{fire:boolean, day:string, reason:string}}
 */
function shouldRemind(o) {
  const now = (o && o.now) || new Date();
  const day = dayKey(now);
  if (!o || !o.enabled) return { fire: false, day, reason: 'disabled' };
  const hm = parseHM(o.time);
  if (!hm) return { fire: false, day, reason: 'bad-time' };
  if (o.lastDay === day) return { fire: false, day, reason: 'done-today' };
  // 今天已经开盘了但还没到点 —— 等
  const nowMin = now.getHours() * 60 + now.getMinutes();
  const wantMin = hm.h * 60 + hm.m;
  if (nowMin < wantMin) return { fire: false, day, reason: 'too-early' };
  // 超过设定时刻 12 小时就不再补（晚上十点才开机，不该弹早上的提醒）
  if (nowMin - wantMin > 12 * 60) return { fire: false, day, reason: 'too-late' };
  if (o.hasTask === false) return { fire: false, day, reason: 'no-task' };
  return { fire: true, day, reason: 'ok' };
}

/** 提醒正文：标题 + 逐条（最多 6 条，多的写「另外 N 件」） */
function remindText(summary) {
  const s = summary || {};
  const title = s.title || '今天的待办';
  const lines = Array.isArray(s.lines) ? s.lines : [];
  const show = lines.slice(0, 6);
  let body = show.join('\n');
  if (lines.length > show.length) body += '\n另外 ' + (lines.length - show.length) + ' 件';
  if (!body) body = s.body || '';
  return { title, body };
}

module.exports = { parseHM, dayKey, shouldRemind, remindText };
