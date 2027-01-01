/* ============================================================================
 * /api/timetable —— 课表与时间表（作息）结构化数据（v4.25.2）
 * ----------------------------------------------------------------------------
 * 站主 2027-01-01：「还有要把课表信息和时间表那些做了」。
 * 放在 site_settings 单行 jsonb（key = 'timetable'），不新建表、不动 schema。
 *
 * 数据结构：
 *   periods[]  作息时间表（1–20 节）：{ name, start:'HH:mm', end:'HH:mm' }
 *   subjects[] 科目（1–30 个）：{ name, short, color:'#rrggbb' }
 *   days{}     周课表：mon..sun 各一个数组，长度 = periods.length，
 *              每格是 subjects 的下标或 null（空堂）
 *   overrides[] 临时调整（≤200 条）：{ date:'YYYY-MM-DD', period:1-based, subject:下标|null }
 *              （某天某一节改上别的科目，或改成空堂；同一天同一节后者覆盖前者）
 *   rev        递增版本号（乐观锁：保存时带上读到的 rev，不一致返回 409）
 *
 * 接口：
 *   GET  /api/timetable                公开：整份课表 + 服务端按东八区算好的 today
 *   POST /api/timetable?action=save    管理员会话或插件令牌：保存整份课表（rev 冲突 409）
 *
 * 读接口同时给首页班级岛弹窗与插件 / 大屏使用：
 *   today = { date, dow, cells:[{ period, name, start, end, subject|null, overridden }] }
 * ========================================================================= */

import { getSql, getSiteSetting, setSiteSetting } from './_lib/db.js';
import { getEnv } from './_lib/env.js';
import { listSecrets } from './_lib/secrets-store.js';
import {
  cors, handlePreflight, ok, fail, body, currentUser, audit,
} from './_lib/http.js';

const DAY_KEYS = ['mon', 'tue', 'wed', 'thu', 'fri', 'sat', 'sun'];
const JS_DOW = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
const MAX_PERIODS = 20;
const MAX_SUBJECTS = 30;
const MAX_OVERRIDES = 200;
const TIME_RE = /^([01]\d|2[0-3]):[0-5]\d$/;
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const COLOR_RE = /^#[0-9a-fA-F]{6}$/;
const DEFAULT_COLOR = '#b45309';

function p2(n) { return String(n).padStart(2, '0'); }

/* v4.25.4：课表属于类集控数据，本地插件（插件令牌）与线上管理员都可修改 */
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function pluginTokenCandidates(req) {
  const out = [];
  const push = (v) => { const s = String(v || '').trim(); if (s && !out.includes(s)) out.push(s); };
  push(getEnv('COMMANDS_READ_TOKEN'));
  push(getEnv('TIMETABLE_TOKEN'));
  push(getEnv('SNAPSHOT_TOKEN'));
  try {
    const data = await listSecrets(req);
    const map = {};
    for (const s of (data.secrets || [])) {
      if (s && s.name && typeof s.value === 'string' && !/^【/.test(s.value)) map[s.name] = s.value;
    }
    push(map.COMMANDS_READ_TOKEN);
    push(map.TIMETABLE_TOKEN);
    push(map.SNAPSHOT_TOKEN);
  } catch (e) { /* 令牌库读不到按未配置处理 */ }
  return out;
}
function presentedToken(req) {
  const h = (req && req.headers) || {};
  const authz = String(h.authorization || '').trim();
  const m = /^Bearer\s+(.+)$/i.exec(authz);
  return (m ? m[1].trim() : '') || String(h['x-plugin-token'] || '').trim() || String(h['x-timetable-token'] || '').trim();
}
/** 返回 { ok, actorId, via }；管理员会话或插件令牌均可 */
async function resolveWriter(req) {
  let u = null;
  try { u = await currentUser(req); } catch (e) { u = null; }
  if (u) {
    if (u.role !== 'admin') return { error: '只有管理员能改课表', status: 403 };
    return { ok: true, actorId: u.id, via: 'admin' };
  }
  const tok = presentedToken(req);
  if (tok) {
    const list = await pluginTokenCandidates(req);
    for (const cand of list) {
      if (safeEq(tok, cand)) return { ok: true, actorId: null, via: 'plugin' };
    }
    return { error: '插件令牌无效', status: 401 };
  }
  return { error: '请先登录管理员账号，或提供插件令牌', status: 401 };
}

/** 截断到 n 个字（按码点）并去首尾空白；不是字符串时按空串 */
function txt(v, n) {
  return Array.from(String(v == null ? '' : v).trim()).slice(0, n).join('');
}

/** 读到的原始数据 → 规范结构（容错老数据 / 脏数据） */
function normalize(raw) {
  const o = (raw && typeof raw === 'object') ? raw : {};
  const out = {
    periods: [],
    subjects: [],
    days: {},
    overrides: [],
    rev: Number.isFinite(Number(o.rev)) ? Math.max(0, Math.floor(Number(o.rev))) : 0,
    updatedAt: txt(o.updatedAt, 40),
  };

  if (Array.isArray(o.periods)) {
    for (const p of o.periods) {
      if (!p || typeof p !== 'object') continue;
      const name = txt(p.name, 12);
      const start = String(p.start == null ? '' : p.start).trim();
      const end = String(p.end == null ? '' : p.end).trim();
      if (!name && !start && !end) continue;
      if (!name) return { error: '第 ' + (out.periods.length + 1) + ' 个节次缺少名称' };
      if (!TIME_RE.test(start) || !TIME_RE.test(end)) {
        return { error: '第 ' + (out.periods.length + 1) + ' 个节次的开始 / 结束时间需为 HH:MM' };
      }
      if (end <= start) return { error: '第 ' + (out.periods.length + 1) + ' 个节次的结束时间需晚于开始时间' };
      out.periods.push({ name, start, end });
      if (out.periods.length > MAX_PERIODS) return { error: '节次最多 ' + MAX_PERIODS + ' 个' };
    }
  }

  if (Array.isArray(o.subjects)) {
    for (const s of o.subjects) {
      if (!s || typeof s !== 'object') continue;
      const name = txt(s.name, 12);
      if (!name) continue;
      const short = txt(s.short, 4) || Array.from(name)[0];
      const color = COLOR_RE.test(String(s.color || '')) ? String(s.color) : DEFAULT_COLOR;
      out.subjects.push({ name, short, color });
      if (out.subjects.length > MAX_SUBJECTS) return { error: '科目最多 ' + MAX_SUBJECTS + ' 个' };
    }
  }

  const rawDays = (o.days && typeof o.days === 'object') ? o.days : {};
  for (const k of DAY_KEYS) {
    const arr = Array.isArray(rawDays[k]) ? rawDays[k] : [];
    const row = [];
    for (let i = 0; i < out.periods.length; i++) {
      const n = Number(arr[i]);
      row.push(Number.isInteger(n) && n >= 0 && n < out.subjects.length ? n : null);
    }
    out.days[k] = row;
  }

  const seen = new Map();
  if (Array.isArray(o.overrides)) {
    for (const ov of o.overrides) {
      if (!ov || typeof ov !== 'object') continue;
      const date = String(ov.date == null ? '' : ov.date).trim();
      const period = Number(ov.period);
      if (!DATE_RE.test(date)) continue;
      if (!Number.isInteger(period) || period < 1 || period > out.periods.length) continue;
      const n = Number(ov.subject);
      const subject = (ov.subject !== null && ov.subject !== '' && Number.isInteger(n)
        && n >= 0 && n < out.subjects.length) ? n : null;
      const key = date + '#' + period;
      const item = { date, period, subject };
      if (seen.has(key)) { out.overrides[seen.get(key)] = item; continue; }
      if (out.overrides.length >= MAX_OVERRIDES) return { error: '临时调整最多 ' + MAX_OVERRIDES + ' 条' };
      seen.set(key, out.overrides.length);
      out.overrides.push(item);
    }
  }
  out.overrides.sort((a, b) => (a.date === b.date ? a.period - b.period : (a.date < b.date ? -1 : 1)));
  return { tt: out };
}

/* ---------- v4.25.6：放假 / 不上课（网站内部数据，优先级 放假 > 课表） ----------
 * 数据源：site_settings 的 island 键（班级岛设置）
 *   holidays[]  假期区间 { from:'YYYY-MM-DD', to:'YYYY-MM-DD', label } → 整段放假
 *   days[date]  按日期特殊事项 { off:true, label } → 单日不上课（临时放假）
 * 放假只影响网站（含本接口的 today / tomorrow 与首页课表弹层），
 * 不修改周课表、不要求插件同步 —— 站主 2027-01-01 深夜口径。
 * ------------------------------------------------------------------------- */
function dateAdd(date, n) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) return date;
  const t = Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])) + n * 86400000;
  const d = new Date(t);
  return d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate());
}
function daysBetween(a, b) {
  const ma = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(a || ''));
  const mb = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(b || ''));
  if (!ma || !mb) return 0;
  return Math.round((Date.UTC(Number(mb[1]), Number(mb[2]) - 1, Number(mb[3]))
    - Date.UTC(Number(ma[1]), Number(ma[2]) - 1, Number(ma[3]))) / 86400000);
}
function dowOf(date) {
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(String(date || ''));
  if (!m) return 'mon';
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3])));
  return JS_DOW[d.getUTCDay()];
}
async function readIslandLite(sql) {
  let raw = null;
  try {
    raw = await getSiteSetting(sql, 'island', null);
    if (typeof raw === 'string') raw = JSON.parse(raw);
  } catch (e) { raw = null; }
  const o = (raw && typeof raw === 'object') ? raw : {};
  const holidays = [];
  for (const h of (Array.isArray(o.holidays) ? o.holidays : [])) {
    if (!h || !DATE_RE.test(String(h.from || ''))) continue;
    const from = String(h.from);
    const to = (DATE_RE.test(String(h.to || '')) && String(h.to) >= from) ? String(h.to) : from;
    holidays.push({ from, to, label: txt(h.label, 20) || '假期' });
  }
  const days = {};
  if (o.days && typeof o.days === 'object') {
    for (const k of Object.keys(o.days)) {
      if (!DATE_RE.test(k)) continue;
      const v = o.days[k] || {};
      if (v.off) days[k] = { off: true, label: txt(v.label, 16) || '不上课' };
    }
  }
  return { holidays, days };
}
function holidayOf(isl, date) {
  for (const h of isl.holidays) {
    if (h.from <= date && date <= h.to) {
      const dayNo = daysBetween(h.from, date) + 1;
      const totalDays = daysBetween(h.from, h.to) + 1;
      return { kind: 'holiday', label: h.label, dayNo, totalDays, from: h.from, to: h.to };
    }
  }
  const d = isl.days[date];
  if (d && d.off) return { kind: 'off', label: d.label || '不上课', dayNo: 1, totalDays: 1, from: date, to: date };
  return null;
}

/** 课表某一天（叠加临时调整）；holl 非空时（放假 / 不上课）cells 置空 —— 放假优先于课表 */
function dayOf(tt, isl, date) {
  const dow = dowOf(date);
  const holiday = holidayOf(isl, date);
  if (holiday) return { date, dow, cells: [], off: true, holiday };
  const ovMap = new Map();
  for (const ov of tt.overrides) {
    if (ov.date === date) ovMap.set(ov.period, ov);
  }
  const cells = [];
  for (let i = 0; i < tt.periods.length; i++) {
    const p = tt.periods[i];
    let si = (tt.days[dow] && Number.isInteger(tt.days[dow][i])) ? tt.days[dow][i] : null;
    let overridden = false;
    const ov = ovMap.get(i + 1);
    if (ov) { si = ov.subject; overridden = true; }
    const sub = (si !== null && si >= 0 && tt.subjects[si]) ? tt.subjects[si] : null;
    cells.push({
      period: i + 1,
      name: p.name,
      start: p.start,
      end: p.end,
      subject: sub ? { name: sub.name, short: sub.short, color: sub.color } : null,
      overridden,
    });
  }
  return { date, dow, cells, off: false, holiday: null };
}

/** 按东八区「今天」算今日课表（叠加临时调整与放假覆盖） */
function todayOf(tt, isl) {
  const d = new Date(Date.now() + 8 * 3600000);
  const date = d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate());
  return dayOf(tt, isl || { holidays: [], days: {} }, date);
}
function tomorrowOf(tt, isl) {
  const d = new Date(Date.now() + 8 * 3600000);
  const today = d.getUTCFullYear() + '-' + p2(d.getUTCMonth() + 1) + '-' + p2(d.getUTCDate());
  return dayOf(tt, isl || { holidays: [], days: {} }, dateAdd(today, 1));
}

async function readTimetable(sql) {
  let saved = await getSiteSetting(sql, 'timetable', null);
  if (typeof saved === 'string') { try { saved = JSON.parse(saved); } catch (e) { saved = null; } }
  const n = normalize(saved);
  return n.tt || { periods: [], subjects: [], days: {}, overrides: [], rev: 0, updatedAt: '' };
}

function jsonRes(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}

export default async function handler(req, res) {
  if (handlePreflight(req, res)) return;
  cors(req, res);

  const method = String(req.method || 'GET').toUpperCase();
  const action = String((req.query && req.query.action) || '').toLowerCase().trim();
  const sql = getSql();

  try {
    if (method === 'GET' && !action) {
      const tt = await readTimetable(sql);
      const isl = await readIslandLite(sql);
      return ok(res, { timetable: tt, today: todayOf(tt, isl), tomorrow: tomorrowOf(tt, isl) });
    }

    if (method === 'POST' && action === 'save') {
      const who = await resolveWriter(req);
      if (!who.ok) return fail(res, who.status, who.error);
      const b = await body(req);
      const n = normalize(b && b.timetable ? b.timetable : (b || {}));
      if (n.error) return fail(res, 400, n.error);

      const cur = await readTimetable(sql);
      const want = (b && b.rev !== undefined && b.rev !== null && b.rev !== '') ? Number(b.rev) : null;
      if (want !== null && Number.isFinite(want) && want !== cur.rev) {
        const curIsl = await readIslandLite(sql);
        return jsonRes(res, 409, {
          ok: false,
          error: '课表已被其他人更新，请刷新后再保存',
          timetable: cur,
          today: todayOf(cur, curIsl),
          tomorrow: tomorrowOf(cur, curIsl),
        });
      }

      const next = n.tt;
      next.rev = cur.rev + 1;
      next.updatedAt = new Date().toISOString();
      await setSiteSetting(sql, 'timetable', next);
      await audit(who.actorId, 'timetable.save', 'site_setting', 0,
        (who.via === 'plugin' ? '[插件令牌] ' : '') + '节次 ' + next.periods.length
        + ' / 科目 ' + next.subjects.length + ' / 临时调整 ' + next.overrides.length
        + ' / rev ' + next.rev);
      const isl = await readIslandLite(sql);
      return ok(res, { timetable: next, today: todayOf(next, isl), tomorrow: tomorrowOf(next, isl), savedBy: who.via });
    }

    return fail(res, 404, '未知的 action：' + (action || '(空)'));
  } catch (e) {
    console.error('[timetable]', method, action, e && e.stack ? e.stack : e);
    return fail(res, 500, '服务器内部错误');
  }
}
