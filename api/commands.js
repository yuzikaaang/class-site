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
  cors, handlePreflight, ok, fail, body, audit, ensureSchema,
} from './_lib/http.js';
import {
  normNotice, cleanFileName, fileHosts, audioToFileItem, clen, pad2,
  composeNoticeTitle, composeFileTitle, composeSpeakText,
  FILE_MAX_ITEM, FILE_MAX_TOTAL, FILE_MAX_COUNT,
} from './_lib/notice.js';
import { requireControlActor } from './control.js';
import { touchPlugin, getPluginStatus } from './_lib/plugin-status.js';

/* v4.25.5（对接插件《网站对接清单》§2 / §3 / §4）：
   远程电源与单次抓拍属于高风险动作，只有管理员身份可以下发（老师身份 403）。
   后缀名与插件侧约定一致，具体执行由 ClassIsland 自动化 / 插件内置处理。 */
export const POWER_SUFFIXES = ['sys_shutdown', 'sys_reboot', 'sys_sleep', 'sys_force_shutdown'];
export const CAPTURE_SUFFIXES = ['sys_screenshot', 'sys_camera_snapshot'];

/* ---------------- 常量 ---------------- */
const KINDS = ['notice', 'action', 'file'];
const RECEIPT_STATUS = ['succeeded', 'failed', 'skipped'];
const MAX_WINDOW_MS = 7 * 86400000;        /* 可指定执行时间的最大提前量 */
const PULL_WINDOW_MS = 24 * 3600000;       /* 「最近 24 小时创建」窗口 */
const PULL_LIMIT = 50;                     /* 单次最多 50 条 */
const CANCEL_WINDOW_MS = 7 * 86400000;     /* cancelIds 取近 7 天撤销 */
const CANCEL_LIMIT = 200;
const LIST_LIMIT = 120;
const ISO_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}(?::\d{2}(?:\.\d{1,3})?)?(?:Z|[+-]\d{2}:\d{2})$/;
const URI_RE = /^[A-Za-z0-9_-]{1,64}$/;

/* ---------------- 小工具 ---------------- */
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
  /* v4.25.3：同一个 OPTIONS 既服务插件拉取，也服务控制页老师身份新建指令
     （POST /api/commands 带 X-Control-* 头），预检必须放行控制页身份头。 */
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, X-Control-Role, X-Control-Subject, X-Control-Name');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.statusCode = 204;
  res.setHeader('Content-Length', '0');
  res.end();
}

/* ---------------- payload 校验（服务端唯一裁判） ---------------- */
function bad(msg) { return { error: msg }; }

/* v4.25.8：动作参数（如设置系统音量需要音量数值）—— payload.params 透传给插件，
   键名 [A-Za-z0-9_.-] 1–32，最多 12 个；值只能是文字（≤200 字）、有限数字或真假 */
function normActionParams(raw) {
  if (raw === undefined) return null;
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return bad('动作参数 params 格式不正确');
  const keys = Object.keys(raw);
  if (keys.length > 40) return bad('动作参数最多 40 个');
  const out = {};
  for (let i = 0; i < keys.length; i++) {
    const k = keys[i];
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(k)) return bad('动作参数名不合法：' + k);
    const v = raw[k];
    if (typeof v === 'string') {
      if (clen(v) > 2000) return bad('动作参数 ' + k + ' 最多 2000 个字');
      out[k] = v;
    } else if (typeof v === 'number' && Number.isFinite(v)) {
      out[k] = v;
    } else if (typeof v === 'boolean') {
      out[k] = v;
    } else if (v === null) {
      out[k] = '';
    } else {
      return bad('动作参数 ' + k + ' 的值只能是文字、数字或真假');
    }
  }
  /* 与插件端 MaxActionParamsChars 对齐：params 序列化后 ≤ 8192 字符 */
  let total = 0;
  try { total = JSON.stringify(out).length; } catch (e) { total = 0; }
  if (total > 8192) return bad('动作参数合计最多 8192 个字符');
  return { params: out };
}

function normAction(p) {
  if (!p || typeof p !== 'object') return bad('action.payload 格式不正确');
  const uriSuffix = String(p.uriSuffix == null ? '' : p.uriSuffix).trim();
  if (!URI_RE.test(uriSuffix)) return bad('自动化后缀只能包含字母、数字、下划线与连字符，长度 1–64');
  const label = String(p.label == null ? '' : p.label).trim();
  if (clen(label) > 60) return bad('动作名称最多 60 个字');
  const out = { uriSuffix, label };
  if (p.params !== undefined) {
    const np = normActionParams(p.params);
    if (np && np.error) return np;
    if (np && Object.keys(np.params).length) out.params = np.params;
  }
  return { payload: out };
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
  /* v4.25.2：文件下发与通知同一套文本口径 —— 正文必填、类型、语音与朗读
     （标题由 createCommand 按操作者身份统一生成，不再接受手填 noticeTitle） */
  const content = String(p.content == null ? '' : p.content);
  if (clen(content.trim()) < 1) return bad('文件下发正文不能为空');
  if (clen(content) > 500) return bad('文件下发正文最多 500 个字');
  const type = String(p.type == null || p.type === '' ? 'notice' : p.type).toLowerCase();
  if (type !== 'notice' && type !== 'urgent') return bad('通知类型只能是 notice 或 urgent');
  const voice = String(p.voice == null || p.voice === '' ? 'both' : p.voice).toLowerCase();
  if (voice !== 'none' && voice !== 'speech' && voice !== 'both') {
    return bad('语音方式只能是 none、speech 或 both');
  }
  return { payload: { files: outFiles, content, type, voice } };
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
  await touchPlugin(req, 'pull');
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

  await touchPlugin(req, 'receipt');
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
 * ----------------------------------------------------------------------------
 * v4.25.0 通知拓展（V5 块 2）：
 *   · repeat  —— 重复次数 > 1 时按次展开成多条 notice 指令（各自独立 id 与
 *                executeAt，插件按既有逻辑依次执行，无需插件改动）；
 *                每条 payload.repeat 带 index（第几次）便于页面展示。
 *   · audio   —— 通知带音频附件时，除 notice 外另建一条 file 指令把音频下发到
 *                插件 Downloads（复用 file 指令与域名白名单）。
 * v4.25.1：
 *   · 通知标题由服务端统一生成「【身份】发来一条【定时/即时】消息」，
 *     身份取操作者（控制页选择的身份），不再接受手填发送者；
 *   · 朗读文字默认「标题，正文」，插件端标题与正文都会读出；
 *   · 老师身份不再校验凭证，按请求头的身份与姓名记录 created_by。
 * 鉴权：管理员会话或控制页身份头（X-Control-Role 等），操作者写入 created_by。
 * ========================================================================= */
async function createCommand(req, res) {
  const me = await requireControlActor(req, res);
  if (!me) return;
  const b = await body(req);
  const kind = String((b && b.kind) || '').trim().toLowerCase();
  if (!KINDS.includes(kind)) return fail(res, 400, '指令类型只能是 notice、action 或 file');

  const norm = normPayload(kind, b && b.payload);
  if (norm.error) return fail(res, 400, norm.error);

  /* v4.25.5：远程电源 / 单次抓拍只有管理员可以下发；
     v4.25.6（站主 2027-01-01 深夜）：放宽为「管理员 + 班主任」，科任老师仍不可 */
  if (kind === 'action') {
    const sfx = String((norm.payload && norm.payload.uriSuffix) || '');
    const canPower = me.actor === 'admin' || me.roleLabel === '班主任';
    if ((POWER_SUFFIXES.includes(sfx) || CAPTURE_SUFFIXES.includes(sfx)) && !canPower) {
      return fail(res, 403, '远程电源与抓拍动作只有管理员和班主任可以下发');
    }
  }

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

  /* 通知 / 文件下发：标题与朗读文字统一由服务端生成，忽略客户端传来的标题与发送者。
     · v4.25.4：标题只取职务（管理员 / 班主任 / 语文老师…），不带操作者姓名；
     · v4.25.5：通知标题仍为「【职务】发来一条【即时/定时】消息」；
       文件下发标题改为「【职务】发来N个文件」，正文为用户输入的 content；
       朗读文字只包含正文（所有通知 / 文件都不再朗读标题）；
       文件 payload 同时补 sender / remark（对接插件《网站对接清单》§8）：
       sender 为带方括号的职务（插件弹提醒「{sender}发来 n 个文件」），
       remark 为来源备注（插件下载文件夹名「【remark】+sender」）。 */
  if (kind === 'notice' || kind === 'file') {
    const roleLabel = me.roleLabel || me.username;
    const np = { ...norm.payload };
    delete np.sender;
    if (kind === 'file') {
      const n = (np.files && np.files.length) || 0;
      const title = composeFileTitle(roleLabel, n);
      np.title = title;
      np.noticeTitle = title;
      np.sender = '【' + String(roleLabel || '').replace(/[【】\r\n\t]/g, '') + '】';
      np.remark = '班级站';
    } else {
      np.title = composeNoticeTitle(roleLabel, !!executeAt);
    }
    if (np.voice === 'none') delete np.speakText;
    else np.speakText = composeSpeakText(np.title, np.content);
    norm.payload = np;
  }

  /* 重复提醒：规划各次执行时间；最后一次必须在未来 7 天窗口内 */
  const rep = (kind === 'notice' && norm.payload.repeat) ? norm.payload.repeat : null;
  const count = rep ? rep.count : 1;
  const stepMs = rep ? rep.intervalMin * 60000 : 0;
  const baseMs = executeAt ? executeAt.getTime() : now;
  if (rep && baseMs + stepMs * (count - 1) > now + MAX_WINDOW_MS) {
    return fail(res, 400, '重复通知的最后一次执行时间不能超过未来 7 天，请减少次数或缩短间隔');
  }

  await ensureSchema();
  const sql = getSql();
  const actor = String(me.username || '');
  const createdIso = new Date(now).toISOString();

  /* 逐条插入的通用写法：id 极小概率撞车时换一个重试 */
  async function insertOne(cmdKind, payloadObj, execDate) {
    const payloadJson = JSON.stringify(payloadObj);
    for (let tryN = 0; tryN < 4; tryN++) {
      const id = newCommandId(now);
      try {
        await sql`
          insert into site_commands (id, kind, payload, created_at, execute_at, expires_at, created_by)
          values (${id}, ${cmdKind}, ${payloadJson}::jsonb, ${createdIso},
                  ${execDate ? execDate.toISOString() : null},
                  ${expiresAt ? expiresAt.toISOString() : null}, ${actor})
        `;
        return {
          id, kind: cmdKind,
          createdAt: iso8(new Date(now)),
          executeAt: execDate ? iso8(execDate) : null,
          expiresAt: expiresAt ? iso8(expiresAt) : null,
          canceledAt: null, createdBy: actor,
          payload: payloadObj, receipt: null,
          summary: summaryOf(cmdKind, payloadObj),
        };
      } catch (e) {
        if (!/duplicate|unique/i.test(String(e && e.message))) throw e;
      }
    }
    return null;
  }

  function summaryOf(k, p) {
    if (k === 'notice') return String(p.title || '');
    if (k === 'action') return String(p.uriSuffix || '');
    if (k === 'file') {
      return ((p.files || []).length) + ' 个文件'
        + (p.title ? ' · ' + p.title : (p.noticeTitle ? ' · ' + p.noticeTitle : ''));
    }
    return '';
  }

  const created = [];
  if (kind === 'notice' && rep) {
    for (let i = 0; i < count; i++) {
      const p = { ...norm.payload, repeat: { count, intervalMin: rep.intervalMin, index: i + 1 } };
      const execDate = i === 0 ? executeAt : new Date(baseMs + i * stepMs);
      const row = await insertOne('notice', p, execDate);
      if (!row) return fail(res, 500, '生成指令编号失败，请重试');
      created.push(row);
    }
  } else {
    const row = await insertOne(kind, norm.payload, executeAt);
    if (!row) return fail(res, 500, '生成指令编号失败，请重试');
    created.push(row);
  }

  /* 音频附件：另建一条 file 指令，把音频下发到插件 Downloads（复用 file 通道） */
  if (kind === 'notice' && norm.payload.audio) {
    const filePayload = {
      files: [audioToFileItem(norm.payload.audio)],
      title: norm.payload.title,
      noticeTitle: norm.payload.title,
    };
    const row = await insertOne('file', filePayload, executeAt);
    if (row) created.push(row);
  }

  await audit(me.id, 'command.create', 'site_command', created[0].id,
    kind + (rep ? (' ×' + count) : '') + (norm.payload.audio ? ' +音频' : '') + ' / ' + actor);

  const first = created[0];
  const summary = summaryOf(first.kind, first.payload);
  return ok(res, {
    command: { ...first, summary },
    commands: created.map((c) => ({ ...c, summary: summaryOf(c.kind, c.payload) })),
    count: created.length,
  });
}

/* ============================================================================
 * 管理端：POST /api/commands?action=cancel（撤销）
 * ========================================================================= */
async function cancelCommands(req, res) {
  const me = await requireControlActor(req, res);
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
  const me = await requireControlActor(req, res);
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
  const plugin = await getPluginStatus();
  return ok(res, {
    serverTime: iso8(new Date()),
    commands: rows.map(mapAdminCommand),
    plugin,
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
