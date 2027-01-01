/* ============================================================================
 * /api/island/snapshot —— ClassIsland 插件「整包快照」双向同步（v4.23.1）
 * ----------------------------------------------------------------------------
 * 背景：插件侧 ClassSiteHub 2.1.0.1 已交付整包快照同步（M7），站主 2026-12-31
 *   要求本轮把网站端接口补上，让插件「同步」设置页不再报错。
 *   设计口径沿用《功能候选池-站方筛选与答复（征集期）》第 3 节与插件 v4 规划
 *   2.2 节：整包快照 + 内容哈希判重 + baseRev 乐观锁（409 带云端快照）+
 *   requestId 幂等；只存最新快照，不逐条 diff；网站不解析快照内部字段。
 *
 * 接口一览（路径 /api/island/snapshot）：
 *   GET  插件令牌 读云端最新快照（?sinceRev=N 命中时只回元数据，不带 content）
 *   PUT  插件令牌 上传整包快照（baseRev 乐观锁；hash 相同返回 unchanged）
 *   GET  ?action=status  管理员 后台面板用：状态 + 令牌配置
 *   POST ?action=clear   管理员 清空云端快照（供站主重置后让插件重新上传）
 *
 * 鉴权：插件令牌复用后台「令牌管理」里的 COMMANDS_READ_TOKEN（与 /api/commands
 *   同一个插件令牌；如另配 SNAPSHOT_TOKEN / SYNC_TOKEN 也接受）；也接受管理员
 *   会话（后台面板）。令牌未配置 → 503（fail closed）；令牌错误 → 401。
 *
 * 存储：Neon 单行表 island_snapshot（id = 1，见 schema.sql 与 ensureSchema
 *   两路径；SCHEMA_VER 已同步到 4.23.1）。
 * ========================================================================= */

import { getSql, jsonCol } from './_lib/db.js';
import { getEnv } from './_lib/env.js';
import { listSecrets } from './_lib/secrets-store.js';
import {
  cors, ok, fail, body, currentUser, audit, ensureSchema,
} from './_lib/http.js';
import { touchPlugin, getPluginStatus } from './_lib/plugin-status.js';

/* ---------------- 常量 ---------------- */
const MAX_BYTES = 256 * 1024;   /* 整包快照上限 256KB（规划整包 <20KB，留足余量） */
const MAX_DEVICE = 64;
const MAX_REQUEST_ID = 80;
const HEX64 = /^[0-9a-f]{64}$/;
/* v4.25.5：单次抓拍（对接插件《网站对接清单》§3 / §4）——只保留最新一张，不存历史 */
const CAP_KINDS = ['screen', 'camera'];
const CAP_MAX_BYTES = 2 * 1024 * 1024;
const CAP_TTL_SEC = 7 * 86400;
const CAP_KEY = (k) => 'capture:' + k;

/* ---------------- 小工具 ---------------- */
function pad2(n) { return String(n).padStart(2, '0'); }
function clen(s) { return Array.from(String(s == null ? '' : s)).length; }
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
/** 统一输出东八区 ISO 8601（与 /api/commands 口径一致） */
function iso8(v) {
  const d = v === null || v === undefined ? new Date() : (v instanceof Date ? v : toDate(v));
  if (!d) return null;
  return new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 19) + '+08:00';
}
/** 键按字典序递归排序的规范化 JSON（服务端算 contentHash 用） */
function canonical(v) {
  if (v === null || typeof v !== 'object') return JSON.stringify(v);
  if (Array.isArray(v)) return '[' + v.map(canonical).join(',') + ']';
  const keys = Object.keys(v).sort();
  return '{' + keys.map((k) => JSON.stringify(k) + ':' + canonical(v[k])).join(',') + '}';
}
async function sha256HexBytes(bytes) {
  const dig = await crypto.subtle.digest('SHA-256', bytes);
  const arr = new Uint8Array(dig);
  let out = '';
  for (let i = 0; i < arr.length; i++) out += pad2(arr[i].toString(16));
  return out;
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
/** 插件令牌也可以放在 X-Plugin-Token / X-Sync-Token 头里（方便桌面端自带 HTTP 库） */
function reqToken(req) {
  const h = (req.headers && req.headers) || {};
  return bearer(req) || String(h['x-plugin-token'] || '').trim() || String(h['x-sync-token'] || '').trim();
}

/* ---------------- 令牌配置 ---------------- */
/** 返回可能被用作「插件令牌」的候选值（非空）。环境变量优先，其次后台令牌管理 */
async function loadTokens(req) {
  const out = [];
  const push = (v) => { const s = String(v || '').trim(); if (s && !out.includes(s)) out.push(s); };
  push(getEnv('COMMANDS_READ_TOKEN'));
  push(getEnv('SNAPSHOT_TOKEN'));
  push(getEnv('SYNC_TOKEN'));
  try {
    const data = await listSecrets(req);
    const map = {};
    for (const s of (data.secrets || [])) {
      if (s && s.name && typeof s.value === 'string' && !/^【/.test(s.value)) map[s.name] = s.value;
    }
    push(map.COMMANDS_READ_TOKEN);
    push(map.SNAPSHOT_TOKEN);
    push(map.SYNC_TOKEN);
  } catch (e) { /* 令牌库读不到按未配置处理 */ }
  return out;
}

/* ---------------- 响应工具 ---------------- */
function pluginJson(res, status, obj, extraHeaders) {
  res.statusCode = status;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Cache-Control', 'no-store');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Vary', 'Origin');
  if (extraHeaders) Object.keys(extraHeaders).forEach((k) => res.setHeader(k, extraHeaders[k]));
  res.end(JSON.stringify(obj));
}
function pluginPreflight(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Vary', 'Origin');
  res.setHeader('Access-Control-Allow-Methods', 'GET, PUT, POST, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Authorization, Content-Type, Accept, X-Plugin-Token, X-Sync-Token');
  res.setHeader('Access-Control-Max-Age', '86400');
  res.statusCode = 204;
  res.setHeader('Content-Length', '0');
  res.end();
}
function bad(res, msg, extra) {
  return pluginJson(res, 400, Object.assign({ ok: false, error: msg }, extra || {}));
}

/* ---------------- 数据读写 ---------------- */
async function readRow() {
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    select id, rev, sha256, content, size, device, updated_by, request_id, last_result, updated_at
      from island_snapshot
     where id = 1
     limit 1
  `;
  if (!rows || !rows.length) return null;
  return rows[0];
}
function mapState(r) {
  if (!r) {
    return {
      exists: false, rev: 0, contentHash: '', sha256: '', size: 0,
      updatedAt: null, device: '', updatedBy: '', content: null,
    };
  }
  const hash = String(r.sha256 || '');
  return {
    exists: true,
    rev: Number(r.rev) || 0,
    contentHash: hash,
    sha256: hash,
    size: Number(r.size) || 0,
    updatedAt: iso8(toDate(r.updated_at)),
    device: String(r.device || ''),
    updatedBy: String(r.updated_by || ''),
    content: jsonCol(r.content),
  };
}
function metaOf(state) {
  return {
    exists: state.exists,
    rev: state.rev,
    contentHash: state.contentHash,
    sha256: state.sha256,
    size: state.size,
    updatedAt: state.updatedAt,
    device: state.device,
    updatedBy: state.updatedBy,
  };
}
/** 写一行（单行 upsert），返回写入后的状态 */
async function writeRow(nextRev, hash, contentJson, size, device, by, requestId, lastResult, whenIso) {
  const sql = getSql();
  await sql`
    insert into island_snapshot (id, rev, sha256, content, size, device, updated_by, request_id, last_result, updated_at)
    values (1, ${nextRev}, ${hash}, ${contentJson}::jsonb, ${size}, ${device}, ${by}, ${requestId}, ${JSON.stringify(lastResult)}::jsonb, ${whenIso})
    on conflict (id) do update
      set rev = excluded.rev,
          sha256 = excluded.sha256,
          content = excluded.content,
          size = excluded.size,
          device = excluded.device,
          updated_by = excluded.updated_by,
          request_id = excluded.request_id,
          last_result = excluded.last_result,
          updated_at = excluded.updated_at
  `;
}

/* ============================================================================
 * 鉴权：先比对插件令牌（不查库），不匹配再看管理员会话
 * 返回 { role: 'plugin' | 'admin', user? } 或写出错误响应后返回 null
 * ========================================================================= */
async function auth(req, res, needAdmin) {
  const tokens = await loadTokens(req);
  const given = reqToken(req);
  if (given && tokens.some((t) => safeEq(given, t))) {
    if (needAdmin) {
      fail(res, 401, '未登录或登录已过期，请重新登录');
      return null;
    }
    return { role: 'plugin' };
  }
  /* 管理员会话（后台页面） */
  let u = null;
  try { u = await currentUser(req); } catch (e) { u = null; }
  if (u && u.role === 'admin') return { role: 'admin', user: u };
  if (u && needAdmin) {
    fail(res, 403, '需要管理员权限');
    return null;
  }
  if (!tokens.length) {
    pluginJson(res, 503, { ok: false, error: '同步接口尚未配置：缺少插件令牌（COMMANDS_READ_TOKEN）' });
    return null;
  }
  if (given) {
    pluginJson(res, 401, { ok: false, error: '插件令牌无效' });
    return null;
  }
  /* 没带令牌也没登录：要求管理员会话的接口按未登录处理，否则按插件令牌缺失 */
  if (needAdmin) {
    fail(res, 401, '未登录或登录已过期，请重新登录');
    return null;
  }
  pluginJson(res, 401, { ok: false, error: '缺少插件令牌' });
  return null;
}

/* ============================================================================
 * GET /api/island/snapshot —— 读云端最新快照
 * ========================================================================= */
async function getSnapshot(req, res, q, who) {
  if (who.role === 'plugin') await touchPlugin(req, 'snapshot');
  const row = await readRow();
  const state = mapState(row);
  const out = {
    ok: true,
    serverTime: iso8(new Date()),
    ...metaOf(state),
    content: state.exists ? state.content : null,
  };
  /* ?sinceRev=N：请求方已有 N 版，云端没变就不重复传 content */
  const sinceRaw = q && q.sinceRev !== undefined && q.sinceRev !== '' ? String(q.sinceRev).trim() : '';
  if (sinceRaw !== '' && /^\d+$/.test(sinceRaw) && state.exists && Number(sinceRaw) === state.rev) {
    out.unchanged = true;
    out.content = null;
    delete out.content;
  } else {
    out.unchanged = false;
  }
  if (who.role === 'admin') {
    const tokens = await loadTokens(req);
    let tokenSrc = 'missing';
    if (getEnv('COMMANDS_READ_TOKEN').trim() || getEnv('SNAPSHOT_TOKEN').trim() || getEnv('SYNC_TOKEN').trim()) tokenSrc = 'env';
    else if (tokens.length) tokenSrc = 'store';
    out.configured = { token: tokens.length > 0, tokenSrc };
    out.apiBase = 'https://api.classsite.dpdns.org';
    out.endpoint = '/api/island/snapshot';
  }
  return pluginJson(res, 200, out, { ETag: '"snap-' + state.rev + '"' });
}

/* ============================================================================
 * PUT /api/island/snapshot —— 上传整包快照
 * ========================================================================= */
async function putSnapshot(req, res, who) {
  const b = await body(req);
  if (!b || typeof b !== 'object' || Array.isArray(b)) return bad(res, '请求体需为 JSON 对象');

  /* 内容字段：content 为主，兼容 snapshot / data */
  let content = b.content !== undefined ? b.content : (b.snapshot !== undefined ? b.snapshot : b.data);
  if (content === undefined && (b.profile !== undefined || b.classPlan !== undefined || b.timeLayout !== undefined)) {
    /* 兜底：插件若直接把整包（含 Profile 等）放在顶层，也收下 */
    content = {};
    Object.keys(b).forEach((k) => {
      if (!['baseRev', 'rev', 'contentHash', 'sha256', 'hash', 'requestId', 'device', 'force', 'content', 'snapshot', 'data'].includes(k)) {
        content[k] = b[k];
      }
    });
  }
  if (content === null || typeof content !== 'object' || Array.isArray(content)) {
    return bad(res, 'content 需为 JSON 对象（整包快照）');
  }
  const contentJson = JSON.stringify(content);
  const bytes = new TextEncoder().encode(contentJson);
  if (!bytes.length) return bad(res, 'content 不能为空');
  if (bytes.length > MAX_BYTES) return bad(res, '快照超过大小上限（256KB）', { size: bytes.length, max: MAX_BYTES });

  /* 哈希：客户端给了就采用（须为 64 位 hex），否则按规范化 JSON 由服务端算 */
  let hash = '';
  const givenHash = b.contentHash !== undefined ? b.contentHash : (b.sha256 !== undefined ? b.sha256 : b.hash);
  if (givenHash !== undefined && givenHash !== null && String(givenHash).trim() !== '') {
    const h = String(givenHash).trim().toLowerCase();
    if (!HEX64.test(h)) return bad(res, 'contentHash 需为 64 位十六进制（SHA-256）');
    hash = h;
  } else {
    hash = await sha256HexBytes(new TextEncoder().encode(canonical(content)));
  }

  const requestId = String(b.requestId == null ? '' : b.requestId).trim();
  if (clen(requestId) > MAX_REQUEST_ID) return bad(res, 'requestId 最多 ' + MAX_REQUEST_ID + ' 个字符');
  const device = String(b.device == null ? '' : b.device).trim().slice(0, MAX_DEVICE);
  if (who.role === 'plugin') await touchPlugin(req, 'snapshot', { device });

  /* baseRev：整数，缺省按 0；非法直接 400 */
  let baseRev = 0;
  const brRaw = b.baseRev !== undefined ? b.baseRev : b.rev;
  if (brRaw !== undefined && brRaw !== null && brRaw !== '') {
    const n = Number(brRaw);
    if (!Number.isInteger(n) || n < 0) return bad(res, 'baseRev 需为非负整数');
    baseRev = n;
  }

  const row = await readRow();
  const state = mapState(row);
  const curRev = state.exists ? state.rev : 0;

  /* requestId 幂等：同一 requestId 重复提交，直接回上次结果，不写库 */
  if (requestId && row && String(row.request_id || '') === requestId) {
    const last = jsonCol(row.last_result);
    if (last && typeof last === 'object') {
      return pluginJson(res, 200, Object.assign({ ok: true, replayed: true }, last),
        { ETag: '"snap-' + curRev + '"' });
    }
  }

  /* 乐观锁：baseRev 与云端 rev 不一致 → 409，并带上云端快照供插件合并/提示 */
  if (baseRev !== curRev && !(b.force === true)) {
    return pluginJson(res, 409, {
      ok: false,
      code: 'conflict',
      error: '版本冲突：云端快照已是 rev ' + curRev + '，请先拉取合并后再上传（站主选择「以本机为准」时可带 force:true）',
      serverTime: iso8(new Date()),
      ...metaOf(state),
      content: state.exists ? state.content : null,
    }, { ETag: '"snap-' + curRev + '"' });
  }

  /* 哈希判重：内容没变 → unchanged，不写库、不增 rev */
  if (state.exists && state.contentHash === hash) {
    const out = {
      ok: true, changed: false, unchanged: true, replayed: false,
      serverTime: iso8(new Date()),
      ...metaOf(state),
    };
    return pluginJson(res, 200, out, { ETag: '"snap-' + curRev + '"' });
  }

  const nextRev = curRev + 1;
  const nowIso = new Date().toISOString();
  const lastResult = {
    changed: true, unchanged: false,
    rev: nextRev, contentHash: hash, sha256: hash,
    size: bytes.length, updatedAt: iso8(nowIso),
  };
  try {
    await writeRow(nextRev, hash, contentJson, bytes.length, device, who.role === 'admin' ? 'admin' : 'plugin',
      requestId, lastResult, nowIso);
  } catch (e) {
    console.error('[snapshot] write', e && e.stack ? e.stack : e);
    return pluginJson(res, 500, { ok: false, error: '快照写入失败，请稍后重试' });
  }

  /* 审计：插件写入 actor 记 0（系统），管理员记本人 id */
  await audit(who.role === 'admin' ? who.user.id : null, 'island_snapshot.put', 'island_snapshot', nextRev,
    'rev ' + curRev + '→' + nextRev + ' · ' + bytes.length + 'B'
    + (b.force === true && baseRev !== curRev ? ' · force 覆盖' : '')
    + (device ? ' · ' + device : '')
    + (who.role === 'admin' ? ' · admin' : ' · plugin'));

  return pluginJson(res, 200, Object.assign({ ok: true, replayed: false, serverTime: iso8(nowIso) }, lastResult),
    { ETag: '"snap-' + nextRev + '"' });
}

/* ============================================================================
 * 管理端：GET ?action=status / POST ?action=clear
 * ========================================================================= */
async function adminStatus(req, res, who, q) {
  const row = await readRow();
  const state = mapState(row);
  const tokens = await loadTokens(req);
  let tokenSrc = 'missing';
  if (getEnv('COMMANDS_READ_TOKEN').trim() || getEnv('SNAPSHOT_TOKEN').trim() || getEnv('SYNC_TOKEN').trim()) tokenSrc = 'env';
  else if (tokens.length) tokenSrc = 'store';
  const plugin = await getPluginStatus();
  const out = {
    ok: true,
    serverTime: iso8(new Date()),
    plugin,
    state: {
      exists: state.exists,
      rev: state.rev,
      contentHash: state.contentHash,
      sha256: state.sha256,
      size: state.size,
      updatedAt: state.updatedAt,
      device: state.device,
      updatedBy: state.updatedBy,
      keys: state.exists && state.content && typeof state.content === 'object' && !Array.isArray(state.content)
        ? Object.keys(state.content).slice(0, 20) : [],
    },
    configured: { token: tokens.length > 0, tokenSrc },
    apiBase: 'https://api.classsite.dpdns.org',
    endpoint: '/api/island/snapshot',
  };
  return ok(res, out);
}

async function adminClear(req, res, who) {
  await ensureSchema();
  const sql = getSql();
  const before = await readRow();
  const prevRev = before ? Number(before.rev) || 0 : 0;
  await sql`delete from island_snapshot where id = 1`;
  await audit(who.user.id, 'island_snapshot.clear', 'island_snapshot', prevRev, '清空云端快照（原 rev ' + prevRev + '）');
  return ok(res, { cleared: true, prevRev });
}

/* ============================================================================
 * 单次抓拍：POST /api/island/capture（插件令牌上传一张 jpeg，只留最新）
 *           GET  /api/island/capture?action=latest&kind=screen|camera（管理员查看）
 * ----------------------------------------------------------------------------
 * 上传支持两种体：
 *   ① 二进制直传：Content-Type: application/octet-stream 或 image/jpeg，
 *      查询参数 ?kind=screen|camera，请求体为 JPEG 字节（≤2MB）；
 *   ② JSON：{ kind, image: 'data:image/jpeg;base64,...' 或纯 base64, device? }。
 * 存储：KV（SITE_KV）键 capture:screen / capture:camera，只存最新一张，7 天过期。
 * ========================================================================= */
function captureKV(req) {
  const env = req && req.__env;
  const kv = env && env.SITE_KV;
  if (!kv || typeof kv.get !== 'function' || typeof kv.put !== 'function') return null;
  return kv;
}
function bytesToBase64(bytes) {
  let out = '';
  const CH = 0x8000;
  for (let i = 0; i < bytes.length; i += CH) {
    out += String.fromCharCode.apply(null, bytes.subarray(i, Math.min(i + CH, bytes.length)));
  }
  return btoa(out);
}
function b64ToBytes(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
  return out;
}
function isJpeg(bytes) {
  return bytes && bytes.length > 3 && bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;
}
async function captureUpload(req, res, who) {
  const q = req.query || {};
  const ct = String((req.headers && req.headers['content-type']) || '').toLowerCase();
  let kind = String(q.kind || '').trim().toLowerCase();
  let device = String(q.device || '').trim();
  let bytes = null;

  if (/application\/json/.test(ct)) {
    const b = await body(req);
    if (!b || typeof b !== 'object' || Array.isArray(b)) return pluginJson(res, 400, { ok: false, error: '请求体需为 JSON 对象' });
    if (!kind) kind = String(b.kind || '').trim().toLowerCase();
    if (!device) device = String(b.device || '').trim();
    let img = String(b.image || b.data || '').trim();
    const m = /^data:image\/jpe?g;base64,(.+)$/i.exec(img);
    if (m) img = m[1];
    if (!img) return pluginJson(res, 400, { ok: false, error: '缺少 image（base64）' });
    try { bytes = b64ToBytes(img); } catch (e) { return pluginJson(res, 400, { ok: false, error: 'image 不是合法 base64' }); }
  } else {
    const raw = req.__rawBuf;
    if (raw) bytes = raw instanceof Uint8Array ? raw : new Uint8Array(raw);
    else if (typeof req.body === 'string' && req.body) bytes = new TextEncoder().encode(req.body);
  }

  if (!CAP_KINDS.includes(kind)) return pluginJson(res, 400, { ok: false, error: 'kind 只能是 screen 或 camera' });
  if (!bytes || !bytes.length) return pluginJson(res, 400, { ok: false, error: '缺少图片数据' });
  if (bytes.length > CAP_MAX_BYTES) {
    return pluginJson(res, 413, { ok: false, error: '图片超过 2MB 上限', size: bytes.length, max: CAP_MAX_BYTES });
  }
  if (!isJpeg(bytes)) return pluginJson(res, 400, { ok: false, error: '只接受 JPEG 图片' });

  const kv = captureKV(req);
  if (!kv) return pluginJson(res, 503, { ok: false, error: '抓拍存储未配置（缺少 KV 绑定）' });

  const now = new Date();
  const rec = {
    kind,
    at: iso8(now),
    atMs: now.getTime(),
    size: bytes.length,
    device: device.slice(0, MAX_DEVICE),
    mime: 'image/jpeg',
    data: bytesToBase64(bytes),
  };
  await kv.put(CAP_KEY(kind), JSON.stringify(rec), { expirationTtl: CAP_TTL_SEC });
  await touchPlugin(req, 'capture', { device: rec.device });
  return pluginJson(res, 200, {
    ok: true, kind, size: rec.size, at: rec.at,
    url: '/api/island/capture?action=latest&kind=' + kind,
  });
}
async function captureLatest(req, res, who, q) {
  const kind = String((q && q.kind) || 'screen').trim().toLowerCase();
  if (!CAP_KINDS.includes(kind)) return fail(res, 400, 'kind 只能是 screen 或 camera');
  const kv = captureKV(req);
  if (!kv) return fail(res, 503, '抓拍存储未配置（缺少 KV 绑定）');
  let rec = null;
  try {
    const raw = await kv.get(CAP_KEY(kind));
    if (raw) rec = JSON.parse(raw);
  } catch (e) { rec = null; }
  if (!rec || !rec.data) {
    return ok(res, { exists: false, kind, has: false });
  }
  return ok(res, {
    exists: true,
    kind,
    at: rec.at || '', atMs: rec.atMs || 0, size: rec.size || 0,
    device: rec.device || '', mime: rec.mime || 'image/jpeg',
    dataUrl: 'data:' + (rec.mime || 'image/jpeg') + ';base64,' + rec.data,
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

  const isCapture = /^\/api\/island\/capture\/?$/.test(full);
  if (!/^\/api\/island\/(snapshot|capture)\/?$/.test(full)) {
    return pluginJson(res, 404, { ok: false, error: '接口不存在' });
  }
  if (method === 'OPTIONS') return pluginPreflight(res);
  /* 先按站点白名单回显 CORS（管理员会话请求用）；插件令牌响应会在 pluginJson 里改为 * */
  cors(req, res);

  try {
    if (isCapture) {
      if (method === 'GET' && action === 'latest') {
        /* v4.25.6：班主任（X-Control-Role: headteacher）也可查看最新抓拍；其余仍按管理员会话校验 */
        const hdrs = (req && req.headers) || {};
        const roleHdr = String(hdrs['x-control-role'] || '').trim().toLowerCase();
        if (!hdrs.authorization && roleHdr === 'headteacher') {
          return await captureLatest(req, res, { role: 'headteacher' }, q);
        }
        const who = await auth(req, res, true);
        if (!who) return;
        return await captureLatest(req, res, who, q);
      }
      if (method === 'POST' && !action) {
        const who = await auth(req, res, false);
        if (!who) return;
        return await captureUpload(req, res, who);
      }
      return pluginJson(res, 404, { ok: false, error: '未知的 action：' + (action || '(空)') });
    }
    if (action === 'status') {
      const who = await auth(req, res, true);
      if (!who) return;
      return await adminStatus(req, res, who, q);
    }
    if (action === 'clear') {
      const who = await auth(req, res, true);
      if (!who) return;
      if (method !== 'POST') return fail(res, 405, '不支持的请求方法');
      return await adminClear(req, res, who);
    }
    if (method === 'GET') {
      const who = await auth(req, res, false);
      if (!who) return;
      return await getSnapshot(req, res, q, who);
    }
    if (method === 'PUT' || method === 'POST') {
      const who = await auth(req, res, false);
      if (!who) return;
      return await putSnapshot(req, res, who);
    }
    return pluginJson(res, 405, { ok: false, error: '不支持的请求方法' });
  } catch (e) {
    console.error('[snapshot]', method, action, e && e.stack ? e.stack : e);
    return pluginJson(res, 500, { ok: false, error: '服务异常' });
  }
}
