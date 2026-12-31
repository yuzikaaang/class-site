/* ============================================================================
 * /api/commands —— ClassIsland 插件远程指令（v4.23.0 提前落地 V5 模块 D）
 * ----------------------------------------------------------------------------
 * 背景：站主 2026-12-31 定：「先根据 V5 规划把 API 那些与插件联动的功能先加入
 *   网站，插件那边正在测试，暂时先更新在 v4 版本，升中版本」。
 *   因此本文件按《远程指令-后台实现方案》《ClassIsland远程指令-后台对齐答复》
 *   （含第 10 节 R1–R6 / Q1–Q9 与 Q13 语音字段）原样实现，作为 v4.23.0 的
 *   接口层；双向同步 / 集控页等其余 V5 模块仍留在 V5.0.0。
 *
 * 接口一览：
 *   GET  /api/commands                 插件令牌 拉取指令（HMAC 签名，CORS *）
 *   POST /api/commands/{id}/receipt    插件令牌 回写执行回执
 *   POST /api/commands                 管理员   新建指令
 *   POST /api/commands?action=cancel   管理员   撤销指令
 *   GET  /api/commands?action=list     管理员   后台列表（带最新回执）
 *
 * 存储：Neon 两张小表 site_commands / site_command_receipts（见 schema.sql，
 *   ensureSchema 两路径与 SCHEMA_VER 已同步）。选 Neon 不选 KV：指令要求管理员
 *   提交后下一次 30 秒轮询即可见，KV 最终一致可能延迟约 60 秒。
 *
 * 鉴权：插件令牌 COMMANDS_READ_TOKEN + 签名密钥 COMMANDS_HMAC_KEY，
 *   优先读 Worker 环境变量，未配置时回退到后台「令牌管理」（加密存储）。
 *   两者缺任一 → 插件接口 503 拒绝（fail closed）；令牌错误 → 401。
 *   令牌与密钥只在服务端使用，不返回给前端、不写进仓库与资料库。
 * ========================================================================= */

import { getSql, jsonCol } from './_lib/db.js';
import { getEnv } from './_lib/env.js';
import { listSecrets } from './_lib/secrets-store.js';
import {
  cors, handlePreflight, ok, fail, body, requireAdmin, audit, ensureSchema,
} from './_lib/http.js';

/* ---------------- 常量 ---------------- */
const KINDS = ['notice', 'action', 'file'];
const RECEIPT_STATUS = ['succeeded', 'failed', 'skipped'];
const MAX_WINDOW_MS = 7 * 86400000;        /* 可指定执行时间的最大提前量 */
const PULL_WINDOW_MS = 24 * 3600000;       /* 「最近 24 小时创建」窗口 */
const PULL_LIMIT = 50;                     /* 单次最多 50 条 */
const CANCEL_WINDOW_MS = 7 * 86400000;     /* cancelIds 取近 7 天撤销 */
const CANCEL_LIMIT = 200;
const LIST_LIMIT = 120;
const FILE_MAX_ITEM = 50 * 1024 * 1024;    /* 单文件 50MB */
const FILE_MAX_TOTAL = 200 * 1024 * 1024;  /* 合计 200MB */
const FILE_MAX_COUNT = 10;
const DEFAULT_FILE_HOSTS = ['api.classsite.dpdns.org'];
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const URI_RE = /^[A-Za-z0-9_-]{1,64}$/;

/* ---------------- 小工具 ---------------- */
function clen(s) {
  return Array.from(String(s == null ? '' : s)).length;
}
function nowIso() {
  return new Date().toISOString();
}
/** 数据库时间列 → Date（Neon 返回 Date；SQLite 测试桩返回 'YYYY-MM-DD HH:MM:SS' 文本） */
function toDate(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  const s = String(v).trim();
  if (!s) return null;
  let iso = s;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) {
    iso = s.replace(' ', 'T') + 'Z';
  }
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}
/** 统一输出东八区 ISO 8601（Q1：不出现 Z 或无偏移） */
function iso8(v) {
  const d = v === null || v === undefined ? new Date() : (v instanceof Date ? v : toDate(v));
  if (!d) return null;
  const t = new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 19);
  return t + '+08:00';
}
/** 解析 ISO 8601 入参（必须带时区偏移或 Z） */
function parseIso(v) {
  if (typeof v !== 'string') return null;
  const s = v.trim();
  if (!ISO_RE.test(s)) return null;
  const d = new Date(s);
  return isNaN(d.getTime()) ? null : d;
}
function pad2(n) { return String(n).padStart(2, '0'); }
/** 指令 id：cmd_YYYYMMDD_xxxxxx（日期按东八区，后缀 6 位小写 hex） */
function newCommandId(now) {
  const d = new Date(now + 8 * 3600000);
  const ymd = d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate());
  const buf = new Uint8Array(3);
  crypto.getRandomValues(buf);
  let hex = '';
  for (let i = 0; i < buf.length; i++) hex += pad2(buf[i].toString(16));
  return 'cmd_' + ymd + '_' + hex;
}
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function bearer(req) {
  const h = String((req.headers && req.headers.authorization) || '');
  const m = /^Bearer\s+(.+)$/i.exec(h.trim());
  return m ? m[1].trim() : '';
}
async function hmacHex(key, text) {
  const enc = new TextEncoder();
  const k = await crypto.subtle.importKey(
    'raw', enc.encode(String(key)), { name: 'HMAC', hash: 'SHA-256' }, false, ['sign']
  );
  const sig = await crypto.subtle.sign('HMAC', k, enc.encode(text));
  const bytes = new Uint8Array(sig);
  let out = '';
  for (let i = 0; i < bytes.length; i++) out += pad2(bytes[i].toString(16));
  return out;
}
/** 文件名净化：去路径、去控制字符、限长（R4：插件按净化后的 fileName 落盘） */
function cleanFileName(raw) {
  let s = String(raw == null ? '' : raw).replace(/\\/g, '/');
  s = s.split('/').pop() || '';
  s = s.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!s || s === '.' || s === '..') s = 'file';
  if (clen(s) > 120) {
    const arr = Array.from(s);
    /* 尽量保留扩展名 */
    const dot = arr.lastIndexOf('.');
    if (dot > 0 && arr.length - dot <= 12) {
      s = arr.slice(0, 100).join('') + arr.slice(dot).join('');
    } else {
      s = arr.slice(0, 120).join('');
    }
  }
  return s;
}
function fileHosts() {
  const raw = getEnv('COMMANDS_FILE_HOSTS');
  const list = raw ? raw.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean) : [];
  return list.length ? list : DEFAULT_FILE_HOSTS;
}

/* ---------------- 令牌与密钥配置 ---------------- */
/** 环境变量优先，其次后台「令牌管理」；只返回值，不对外输出 */
async function loadAuthCfg(req) {
  const envTok = getEnv('COMMANDS_READ_TOKEN').trim();
  const envKey = getEnv('COMMANDS_HMAC_KEY').trim();
  let token = envTok;
  let key = envKey;
  let tokenSrc = envTok ? 'env' : '';
  let keySrc = envKey ? 'env' : '';
  if (!token || !key) {
    try {
      const data = await listSecrets(req);
      const map = {};
      for (const s of (data.secrets || [])) {
        if (s && s.name && typeof s.value === 'string' && !/^【/.test(s.value)) map[s.name] = s.value;
      }
      if (!token && map.COMMANDS_READ_TOKEN) { token = map.COMMANDS_READ_TOKEN.trim(); tokenSrc = 'store'; }
      if (!key && map.COMMANDS_HMAC_KEY) { key = map.COMMANDS_HMAC_KEY.trim(); keySrc = 'store'; }
    } catch (e) { /* 令牌库读不到时按未配置处理 */ }
  }
  return { token, key, tokenSrc: tokenSrc || 'missing', keySrc: keySrc || 'missing' };
}

/* ---------------- 响应工具 ---------------- */
/** 插件接口统一 JSON（错误体按规格为 { error }，不带签名） */
function pluginJson(res, status, obj) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.end(JSON.stringify(obj));
}
function pluginPreflight(req, res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.statusCode = 204;
  res.setHeader('Content-Length', '0');
  res.end();
}

/* ---------------- payload 校验（服务端唯一裁判） ---------------- */
function bad(msg) { return { error: msg }; }

function normNotice(p) {
  if (!p || typeof p !== 'object') return bad('notice.payload 格式不正确');
  const title = String(p.title == null ? '' : p.title).trim();
  if (clen(title) < 1) return bad('通知标题不能为空');
  if (clen(title) > 20) return bad('通知标题最多 20 个字');
  const content = String(p.content == null ? '' : p.content);
  if (clen(content) > 500) return bad('通知正文最多 500 个字');
  const type = String(p.type == null || p.type === '' ? 'notice' : p.type).toLowerCase();
  if (type !== 'notice' && type !== 'urgent') return bad('通知类型只能是 notice 或 urgent');
  const sender = String(p.sender == null ? '' : p.sender).trim() || '班级站';
  if (clen(sender) > 20) return bad('发送者最多 20 个字');
  const voice = String(p.voice == null || p.voice === '' ? 'none' : p.voice).toLowerCase();
  if (voice !== 'none' && voice !== 'speech' && voice !== 'both') {
    return bad('语音方式只能是 none、speech 或 both');
  }
  const out = { title, content, type, sender, voice };
  if (p.speakText !== undefined && p.speakText !== null && String(p.speakText) !== '') {
    const st = String(p.speakText);
    if (clen(st) > 500) return bad('播报文字最多 500 个字');
    out.speakText = st;
  }
  return { payload: out };
}

function normAction(p) {
  if (!p || typeof p !== 'object') return bad('action.payload 格式不正确');
  const uriSuffix = String(p.uriSuffix == null ? '' : p.uriSuffix).trim();
  if (!URI_RE.test(uriSuffix)) return bad('自动化后缀只能包含字母、数字、下划线与连字符，长度 1–64');
  const label = String(p.label == null ? '' : p.label).trim();
  if (clen(label) > 40) return bad('动作名称最多 40 个字');
  return { payload: { uriSuffix, label } };
}

function normFile(p) {
  if (!p || typeof p !== 'object') return bad('file.payload 格式不正确');
  const files = Array.isArray(p.files) ? p.files : [];
  if (!files.length || files.length > FILE_MAX_COUNT) return bad('文件列表需为 1–10 项');
  if (files.length > FILE_MAX_COUNT) return bad('文件列表最多 10 项');
  const hosts = fileHosts();
  let total = 0;
  const outFiles = [];
  for (let i = 0; i < files.length; i++) {
    const f = files[i] || {};
    let u;
    try { u = new URL(String(f.url || '')); } catch (e) { return bad('第 ' + (i + 1) + ' 个文件的直链格式不正确'); }
    if (u.protocol !== 'https:') return bad('第 ' + (i + 1) + ' 个文件的直链必须为 https');
    if (!hosts.includes(u.hostname.toLowerCase())) {
      return bad('第 ' + (i + 1) + ' 个文件的域名不在允许列表内（仅支持 ' + hosts.join('、') + '）');
    }
    const fileName = cleanFileName(f.fileName);
    const size = Number(f.size);
    if (!Number.isFinite(size) || size < 0 || size > FILE_MAX_ITEM) {
      return bad('第 ' + (i + 1) + ' 个文件的大小需为 0–50MB');
    }
    total += size;
    if (total > FILE_MAX_TOTAL) return bad('文件合计大小不能超过 200MB');
    const item = { url: u.toString(), fileName, size: Math.round(size) };
    if (f.sha256 !== undefined && f.sha256 !== null && String(f.sha256) !== '') {
      const sha = String(f.sha256).trim().toLowerCase();
      if (!/^[0-9a-f]{64}$/.test(sha)) return bad('第 ' + (i + 1) + ' 个文件的 sha256 需为 64 位十六进制');
      item.sha256 = sha;
    }
    outFiles.push(item);
  }
  const noticeTitle = String(p.noticeTitle == null ? '' : p.noticeTitle).trim();
  if (clen(noticeTitle) > 20) return bad('文件通知标题最多 20 个字');
  return { payload: { files: outFiles, noticeTitle } };
}

function normPayload(kind, p) {
  if (kind === 'notice') return normNotice(p);
  if (kind === 'action') return normAction(p);
  if (kind === 'file') return normFile(p);
  return bad('指令类型只能是 notice、action 或 file');
}

/* ---------------- 数据映射 ---------------- */
function mapCommand(r) {
  return {
    id: String(r.id),
    kind: String(r.kind),
    createdAt: iso8(toDate(r.created_at)),
    executeAt: r.execute_at ? iso8(toDate(r.execute_at)) : null,
    expiresAt: r.expires_at ? iso8(toDate(r.expires_at)) : null,
    payload: jsonCol(r.payload) || {},
  };
}
function mapAdminCommand(r) {
  const c = mapCommand(r);
  c.canceledAt = r.canceled_at ? iso8(toDate(r.canceled_at)) : null;
  c.createdBy = r.created_by || '';
  c.receipt = r.rc_status ? {
    status: String(r.rc_status),
    executedAt: iso8(toDate(r.rc_executed_at)),
    message: String(r.rc_message || ''),
  } : null;
  return c;
}

/* ============================================================================
 * 插件侧：GET /api/commands
 * ========================================================================= */
async function pullCommands(req, res) {
  const cfg = await loadAuthCfg(req);
  if (!cfg.token || !cfg.key) {
    return pluginJson(res, 503, { error: '远程指令接口尚未配置：缺少插件令牌或签名密钥' });
  }
  if (!safeEq(bearer(req), cfg.token)) {
    return pluginJson(res, 401, { error: '插件令牌无效' });
  }
  await ensureSchema();
  const sql = getSql();
  const now = Date.now();

  /* 取未撤销的指令，时间窗口在 JS 里判定：
     Neon 返回 Date、测试桩返回文本，两边语义一致，不依赖 SQL 时区函数。 */
  const rows = await sql`
    select id, kind, payload, created_at, execute_at, expires_at
      from site_commands
     where canceled_at is null
     order by created_at desc
     limit 500
  `;
  const list = [];
  for (const r of rows) {
    const c = mapCommand(r);
    if (!c.createdAt) continue;
    const created = new Date(c.createdAt).getTime();
    const exec = c.executeAt ? new Date(c.executeAt).getTime() : null;
    const exp = c.expiresAt ? new Date(c.expiresAt).getTime() : null;
    if (exp !== null && exp <= now) continue;                 /* 已过期 */
    const recent = created > now - PULL_WINDOW_MS;            /* 最近 24 小时创建 */
    const scheduled = exec !== null && exec > now && exec <= now + MAX_WINDOW_MS; /* 未来 7 天内执行 */
    if (!recent && !scheduled) continue;
    list.push({ c, sortKey: exec !== null ? exec : created });
  }
  list.sort((a, b) => a.sortKey - b.sortKey);
  const commands = list.slice(0, PULL_LIMIT).map((x) => x.c);

  const cancelRows = await sql`
    select id, canceled_at from site_commands
     where canceled_at is not null
     order by canceled_at desc
     limit 200
  `;
  const cancelIds = [];
  for (const r of cancelRows) {
    const d = toDate(r.canceled_at);
    if (d && d.getTime() >= now - CANCEL_WINDOW_MS) cancelIds.push(String(r.id));
    if (cancelIds.length >= CANCEL_LIMIT) break;
  }

  const bodyStr = JSON.stringify({ serverTime: iso8(new Date(now)), cancelIds, commands });
  let sig = '';
  try {
    sig = await hmacHex(cfg.key, bodyStr);
  } catch (e) {
    return pluginJson(res, 503, { error: '签名计算失败' });
  }
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('X-Signature', sig);
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.statusCode = 200;
  res.end(bodyStr);
}

/* ============================================================================
 * 插件侧：POST /api/commands/{id}/receipt
 * ========================================================================= */
async function postReceipt(req, res, pathId) {
  const cfg = await loadAuthCfg(req);
  if (!cfg.token) return pluginJson(res, 503, { error: '远程指令接口尚未配置：缺少插件令牌' });
  if (!safeEq(bearer(req), cfg.token)) return pluginJson(res, 401, { error: '插件令牌无效' });

  const b = await body(req);
  const id = String((b && b.id) || '').trim();
  if (!id) return pluginJson(res, 400, { error: '缺少指令 id' });
  if (id !== pathId) return pluginJson(res, 400, { error: '回执中的 id 与请求路径不一致' });
  const status = String((b && b.status) || '').trim().toLowerCase();
  if (!RECEIPT_STATUS.includes(status)) {
    return pluginJson(res, 400, { error: 'status 只能是 succeeded、failed 或 skipped' });
  }
  let executedAt = new Date();
  if (b && b.executedAt !== undefined && b.executedAt !== null && b.executedAt !== '') {
    const d = parseIso(b.executedAt);
    if (!d) return pluginJson(res, 400, { error: 'executedAt 需为带时区偏移的 ISO 8601 时间' });
    executedAt = d;
  }
  const message = String((b && b.message) == null ? '' : b.message).slice(0, 500);

  await ensureSchema();
  const sql = getSql();
  const hit = await sql`select id from site_commands where id = ${id} limit 1`;
  if (!hit.length) return pluginJson(res, 404, { error: '指令不存在' });

  await sql`
    insert into site_command_receipts (command_id, status, executed_at, message)
    values (${id}, ${status}, ${executedAt.toISOString()}, ${message})
    on conflict (command_id) do update
      set status = excluded.status, executed_at = excluded.executed_at, message = excluded.message
  `;
  return pluginJson(res, 200, { ok: true });
}

/* ============================================================================
 * 管理端：POST /api/commands（新建）
 * ========================================================================= */
async function createCommand(req, res) {
  const me = await requireAdmin(req, res);
  if (!me) return;
  const b = await body(req);
  const kind = String((b && b.kind) || '').trim().toLowerCase();
  if (!KINDS.includes(kind)) return fail(res, 400, '指令类型只能是 notice、action 或 file');

  const norm = normPayload(kind, b && b.payload);
  if (norm.error) return fail(res, 400, norm.error);

  const now = Date.now();
  let executeAt = null;
  let expiresAt = null;
  if (b && b.executeAt !== undefined && b.executeAt !== null && b.executeAt !== '') {
    const d = parseIso(b.executeAt);
    if (!d) return fail(res, 400, '执行时间需为带时区偏移的 ISO 8601 时间');
    if (d.getTime() < now) return fail(res, 400, '执行时间不能早于当前时间');
    if (d.getTime() > now + MAX_WINDOW_MS) return fail(res, 400, '执行时间不能超过未来 7 天');
    executeAt = d;
  }
  if (b && b.expiresAt !== undefined && b.expiresAt !== null && b.expiresAt !== '') {
    const d = parseIso(b.expiresAt);
    if (!d) return fail(res, 400, '过期时间需为带时区偏移的 ISO 8601 时间');
    if (d.getTime() <= now) return fail(res, 400, '过期时间需晚于当前时间');
    if (executeAt && d.getTime() <= executeAt.getTime()) return fail(res, 400, '过期时间需晚于执行时间');
    expiresAt = d;
  }

  await ensureSchema();
  const sql = getSql();
  const payloadJson = JSON.stringify(norm.payload);
  const createdIso = new Date(now).toISOString();
  let id = '';
  let row = null;
  for (let tryN = 0; tryN < 4; tryN++) {
    id = newCommandId(now);
    try {
      const ins = await sql`
        insert into site_commands (id, kind, payload, created_at, execute_at, expires_at, created_by)
        values (${id}, ${kind}, ${payloadJson}::jsonb, ${createdIso}, ${executeAt ? executeAt.toISOString() : null},
                ${expiresAt ? expiresAt.toISOString() : null}, ${String(me.username || '')})
        returning id
      `;
      row = ins && ins[0];
      break;
    } catch (e) {
      /* 极小概率 id 撞车：换一个重试；其它错误照常抛 */
      if (!/duplicate|unique/i.test(String(e && e.message))) throw e;
    }
  }
  if (!row) return fail(res, 500, '生成指令编号失败，请重试');

  await audit(me.id, 'command.create', 'site_command', id, kind + ' / ' + String(me.username || ''));
  let summary = '';
  if (kind === 'notice') summary = norm.payload.title;
  else if (kind === 'action') summary = norm.payload.uriSuffix;
  else summary = (norm.payload.files || []).length + ' 个文件';
  return ok(res, { command: {
    id,
    kind,
    createdAt: iso8(new Date(now)),
    executeAt: executeAt ? iso8(executeAt) : null,
    expiresAt: expiresAt ? iso8(expiresAt) : null,
    canceledAt: null,
    createdBy: String(me.username || ''),
    payload: norm.payload,
    receipt: null,
    summary,
  } });
}

/* ============================================================================
 * 管理端：POST /api/commands?action=cancel（撤销）
 * ========================================================================= */
async function cancelCommands(req, res) {
  const me = await requireAdmin(req, res);
  if (!me) return;
  const b = await body(req);
  let ids = [];
  if (b && Array.isArray(b.ids)) ids = b.ids;
  else if (b && b.id) ids = [b.id];
  ids = ids.map((x) => String(x || '').trim()).filter(Boolean);
  if (!ids.length) return fail(res, 400, '缺少要撤销的指令 id');
  if (ids.length > 50) return fail(res, 400, '单次最多撤销 50 条');

  await ensureSchema();
  const sql = getSql();
  const done = [];
  for (const id of ids) {
    const r = await sql`
      update site_commands set canceled_at = now()
       where id = ${id} and canceled_at is null
      returning id
    `;
    if (r && r.length) done.push(id);
  }
  if (!done.length) return fail(res, 404, '指令不存在或已撤销');
  await audit(me.id, 'command.cancel', 'site_command', done.join(','), '撤销 ' + done.length + ' 条');
  return ok(res, { canceled: done });
}

/* ============================================================================
 * 管理端：GET /api/commands?action=list（后台列表，带最新回执）
 * ========================================================================= */
async function listCommands(req, res) {
  const me = await requireAdmin(req, res);
  if (!me) return;
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    select c.id, c.kind, c.payload, c.created_at, c.execute_at, c.expires_at,
           c.canceled_at, c.created_by,
           r.status as rc_status, r.executed_at as rc_executed_at, r.message as rc_message
      from site_commands c
      left join site_command_receipts r on r.command_id = c.id
     order by c.created_at desc
     limit 120
  `;
  const cfg = await loadAuthCfg(req);
  return ok(res, {
    serverTime: iso8(new Date()),
    commands: rows.map(mapAdminCommand),
    configured: {
      token: !!cfg.token,
      hmac: !!cfg.key,
      tokenSrc: cfg.tokenSrc,
      keySrc: cfg.keySrc,
      fileHosts: fileHosts(),
    },
    apiBase: 'https://api.classsite.dpdns.org',
  });
}

/* ============================================================================
 * 入口
 * ========================================================================= */
export default async function handler(req, res) {
  const method = String(req.method || 'GET').toUpperCase();
  const q = req.query || {};
  const action = String(q.action || '').toLowerCase().trim();
  const full = String(req.path || '');

  const m = /^\/api\/commands(?:\/([^/]+)\/receipt)?\/?$/.exec(full);
  if (!m) return pluginJson(res, 404, { error: '接口不存在' });
  const pathId = m[1] ? decodeURIComponent(m[1]) : '';

  /* CORS：仅插件拉取（GET /api/commands，无 action）放行任意来源（方便网页调试）；
     其余接口（含后台列表、新建、撤销）走站点既有白名单。 */
  const isPull = method === 'GET' && !action && !pathId;
  if (!pathId && !action && (method === 'GET' || method === 'OPTIONS')) {
    if (method === 'OPTIONS') return pluginPreflight(req, res);
    res.setHeader('Access-Control-Allow-Origin', '*');
    res.setHeader('Vary', 'Origin');
  } else {
    if (handlePreflight(req, res)) return;
    cors(req, res);
  }

  try {
    if (pathId) {
      if (method === 'POST' && /\/receipt\/?$/.test(full)) return await postReceipt(req, res, pathId);
      return fail(res, 405, '不支持的请求方法');
    }
    if (method === 'GET' && !action) return await pullCommands(req, res);
    if (method === 'GET' && action === 'list') return await listCommands(req, res);
    if (method === 'POST' && action === 'cancel') return await cancelCommands(req, res);
    if (method === 'POST' && !action) return await createCommand(req, res);
    return fail(res, 404, '未知的 action：' + (action || '(空)'));
  } catch (e) {
    console.error('[commands]', method, action, e && e.stack ? e.stack : e);
    if (pathId || isPull) return pluginJson(res, 500, { error: '服务异常' });
    return fail(res, 500, '服务异常');
  }
}
