/* ============================================================================
 * /api/control —— 插件控制页（独立页面）的服务端接口（v4.25.0）
 * ----------------------------------------------------------------------------
 * 站主 2027-01-01 要求：
 *   · 插件控制页做成独立页面（control.html），不并入后台；
 *   · 进入前须选择身份：管理员 / 班主任 / 语数英物化生科任老师；
 *   · 班主任与科任老师只能通过站主分享的二维码扫码进入（二维码含老师凭证）；
 *   · 网站后台可设置「跳转页面」（控制页入口），只对管理员显示、放在班级事务栏；
 *   · 控制页不设返回网站入口。
 *
 * 接口一览（路径 /api/control）：
 *   GET  ?action=public            公开    控制页入口设置 { enabled, url }（不含老师凭证）
 *   POST ?action=gate              公开    校验老师二维码凭证 { key }
 *   GET  ?action=config            管理员  入口设置 + 老师凭证（用于生成二维码）
 *   POST ?action=config            管理员  保存入口设置 { enabled?, url? }
 *   POST ?action=rotate-key        管理员  重置老师凭证（旧二维码失效）
 *   GET  ?action=templates         管理员/老师凭证  通知模板列表
 *   POST ?action=template-save     管理员/老师凭证  保存通知模板 { id?, name, payload }
 *   POST ?action=template-delete   管理员/老师凭证  删除通知模板 { id }
 *
 * 存储：Neon 两张小表（见 schema.sql 与 ensureSchema 两路径；SCHEMA_VER 4.25.0）
 *   site_control            单行（id = 1）{ teacherKey, entry:{ enabled, url } }
 *   site_notice_templates   通知模板（name / payload / created_by / 时间）
 *
 * 鉴权：管理员沿用站点会话（requireAdmin）；老师凭证放在请求头 X-Control-Key
 *   （不是账号密码，也不复用插件令牌）；老师身份随请求头 X-Control-Role /
 *   X-Control-Subject / X-Control-Name 上报，仅用于记录操作者，服务端校验凭证本身。
 * ========================================================================= */

import { getSql, jsonCol } from './_lib/db.js';
import {
  cors, handlePreflight, ok, fail, body, currentUser, requireAdmin, audit, ensureSchema,
} from './_lib/http.js';
import { normNotice, clen } from './_lib/notice.js';

/* 科任老师科目：语、数、英、物、化、生（按物化生选科补齐物理） */
export const SUBJECTS = ['语文', '数学', '英语', '物理', '化学', '生物'];
const DEFAULT_ENTRY = { enabled: true, url: './control.html' };
const ENTRY_TTL = 30000;
let _entryCache = null;
let _entryCacheAt = 0;

function pad2(n) { return String(n).padStart(2, '0'); }
function toDate(v) {
  if (v === null || v === undefined || v === '') return null;
  if (v instanceof Date) return isNaN(v.getTime()) ? null : v;
  const s = String(v).trim();
  if (!s) return null;
  let iso = s;
  if (/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}/.test(s) && !/[zZ]|[+-]\d{2}:?\d{2}$/.test(s)) iso = s.replace(' ', 'T') + 'Z';
  const d = new Date(iso);
  return isNaN(d.getTime()) ? null : d;
}
function iso8(v) {
  const d = v === null || v === undefined ? new Date() : (v instanceof Date ? v : toDate(v));
  if (!d) return null;
  return new Date(d.getTime() + 8 * 3600000).toISOString().slice(0, 19) + '+08:00';
}
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r ^= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
function newTeacherKey() {
  const buf = new Uint8Array(16);
  crypto.getRandomValues(buf);
  let hex = '';
  for (let i = 0; i < buf.length; i++) hex += pad2(buf[i].toString(16));
  return 'ctrl_' + hex;
}
function newTemplateId(now) {
  const d = new Date((now || Date.now()) + 8 * 3600000);
  const ymd = d.getUTCFullYear() + pad2(d.getUTCMonth() + 1) + pad2(d.getUTCDate());
  const buf = new Uint8Array(3);
  crypto.getRandomValues(buf);
  let hex = '';
  for (let i = 0; i < buf.length; i++) hex += pad2(buf[i].toString(16));
  return 'tpl_' + ymd + '_' + hex;
}

/** 入口跳转地址校验：站内相对路径（./ 或 / 开头）或 https 链接；拒绝脚本协议与空白控制字符 */
export function safeEntryUrl(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s || s.length > 300) return '';
  if (/[\s<>"'\u0000-\u001f]/.test(s)) return '';
  if (/^\.\/[A-Za-z0-9_\-./?=&%#]*$/.test(s)) return s;
  if (/^\/[A-Za-z0-9_\-./?=&%#]*$/.test(s)) return s;
  if (/^https:\/\/[A-Za-z0-9\-._~:/?#\[\]@!$&'()*+,;=%]+$/i.test(s)) return s;
  return '';
}

/** 读取控制页配置；createIfMissing=true 时缺行或缺老师凭证会补写（仅管理端动作调用） */
export async function getControlConfig(createIfMissing) {
  await ensureSchema();
  const sql = getSql();
  let rows = [];
  try {
    rows = await sql`select data from site_control where id = 1 limit 1`;
  } catch (e) { rows = []; }
  const data = rows.length ? (jsonCol(rows[0].data) || {}) : {};
  const rawEntry = (data.entry && typeof data.entry === 'object' && !Array.isArray(data.entry)) ? data.entry : null;
  let teacherKey = typeof data.teacherKey === 'string' ? data.teacherKey : '';
  let entry = {
    enabled: rawEntry ? rawEntry.enabled !== false : true,
    url: rawEntry ? (safeEntryUrl(rawEntry.url) || DEFAULT_ENTRY.url) : DEFAULT_ENTRY.url,
  };
  let dirty = !rawEntry;
  if (!teacherKey && createIfMissing) { teacherKey = newTeacherKey(); dirty = true; }
  if (createIfMissing && dirty) {
    await sql`
      insert into site_control (id, data, updated_at)
      values (1, ${JSON.stringify({ teacherKey, entry })}::jsonb, now())
      on conflict (id) do update set data = excluded.data, updated_at = now()
    `;
  }
  return { entry, teacherKey };
}

async function writeControlRow(sql, obj) {
  await sql`
    insert into site_control (id, data, updated_at)
    values (1, ${JSON.stringify(obj)}::jsonb, now())
    on conflict (id) do update set data = excluded.data, updated_at = now()
  `;
  _entryCache = null;
  _entryCacheAt = 0;
}

/** 公开入口（供 /api/content 附带给前台）：带 30 秒进程内缓存，避免高频接口多打库 */
export async function getControlEntry() {
  if (_entryCache && Date.now() - _entryCacheAt < ENTRY_TTL) return _entryCache;
  try {
    const c = await getControlConfig(false);
    _entryCache = c.entry;
    _entryCacheAt = Date.now();
    return c.entry;
  } catch (e) {
    return { enabled: true, url: DEFAULT_ENTRY.url };
  }
}

/* ============================================================================
 * 操作者鉴权：管理员会话 或 老师凭证（供 /api/commands 的新建 / 列表 / 撤销共用）
 * ========================================================================= */
export async function requireControlActor(req, res) {
  const hdrs = (req && req.headers) || {};
  const authz = String(hdrs.authorization || '').trim();
  let authUser = null;
  if (authz) {
    try { authUser = await currentUser(req); } catch (e) { authUser = null; }
    if (authUser && authUser.role === 'admin') {
      return { id: authUser.id, username: String(authUser.username || '管理员'), actor: 'admin' };
    }
  }
  const key = String(hdrs['x-control-key'] || '').trim();
  if (!key && authz) {
    /* 带了登录头但会话无效 → 401；会话有效但不是管理员 → 403 */
    if (!authUser) { fail(res, 401, '未登录或登录已过期，请重新登录'); return null; }
    fail(res, 403, '需要管理员权限');
    return null;
  }
  if (key) {
    let cfg = null;
    try { cfg = await getControlConfig(false); } catch (e) { cfg = null; }
    if (cfg && cfg.teacherKey && safeEq(key, cfg.teacherKey)) {
      /* 请求头只允许 ISO-8859-1 字符，中文身份与姓名在前端用 encodeURIComponent 编码 */
      const dec = (v) => { const t = String(v == null ? '' : v).trim(); try { return decodeURIComponent(t); } catch (e) { return t; } };
      const role = dec(hdrs['x-control-role']);
      const subject = dec(hdrs['x-control-subject']);
      const name = Array.from(dec(hdrs['x-control-name'])).slice(0, 20).join('');
      let label = '科任老师';
      if (role === 'headteacher') label = '班主任';
      else if (role === 'subject' && SUBJECTS.includes(subject)) label = subject + '老师';
      const who = label + (name ? '·' + name : '');
      return { id: null, username: who, actor: 'teacher' };
    }
    fail(res, 403, '控制页凭证无效，请重新扫码进入');
    return null;
  }
  fail(res, 401, '未登录或登录已过期，请重新登录');
  return null;
}

/* ---------------- 各动作 ---------------- */
async function getPublicEntry(req, res) {
  const entry = await getControlEntry();
  return ok(res, { entry });
}

async function getConfig(req, res) {
  const me = await requireAdmin(req, res);
  if (!me) return;
  const cfg = await getControlConfig(true);
  _entryCache = cfg.entry;
  _entryCacheAt = Date.now();
  return ok(res, { entry: cfg.entry, teacherKey: cfg.teacherKey, subjects: SUBJECTS });
}

async function setConfig(req, res) {
  const me = await requireAdmin(req, res);
  if (!me) return;
  const b = (await body(req)) || {};
  if (!('enabled' in b) && !('url' in b)) return fail(res, 400, '没有要保存的设置');
  const cfg = await getControlConfig(true);
  const entry = { ...cfg.entry };
  if ('enabled' in b) entry.enabled = !!b.enabled;
  if ('url' in b) {
    const u = safeEntryUrl(b.url);
    if (!u) return fail(res, 400, '跳转地址须为站内相对路径（./ 或 / 开头）或 https 链接，长度不超过 300');
    entry.url = u;
  }
  const sql = getSql();
  await writeControlRow(sql, { teacherKey: cfg.teacherKey, entry });
  await audit(me.id, 'control.set_entry', 'site_control', '1', JSON.stringify(entry));
  return ok(res, { entry });
}

async function rotateKey(req, res) {
  const me = await requireAdmin(req, res);
  if (!me) return;
  const cfg = await getControlConfig(true);
  const teacherKey = newTeacherKey();
  const sql = getSql();
  await writeControlRow(sql, { teacherKey, entry: cfg.entry });
  await audit(me.id, 'control.rotate_key', 'site_control', '1', '重置老师二维码凭证');
  return ok(res, { teacherKey });
}

async function gate(req, res) {
  const b = (await body(req)) || {};
  const key = String(b.key || '').trim();
  let cfg = null;
  try { cfg = await getControlConfig(false); } catch (e) { cfg = null; }
  if (!cfg || !cfg.teacherKey || !key || !safeEq(key, cfg.teacherKey)) {
    return fail(res, 403, '二维码无效或已失效');
  }
  return ok(res, { gate: true });
}

/* ---------------- 通知模板（B9 模板入库） ---------------- */
function mapTemplate(r) {
  return {
    id: String(r.id),
    name: String(r.name || ''),
    payload: jsonCol(r.payload) || {},
    createdBy: String(r.created_by || ''),
    createdAt: iso8(r.created_at),
    updatedAt: iso8(r.updated_at),
  };
}

async function listTemplates(req, res) {
  const me = await requireControlActor(req, res);
  if (!me) return;
  await ensureSchema();
  const sql = getSql();
  const rows = await sql`
    select id, name, payload, created_by, created_at, updated_at
      from site_notice_templates
     order by updated_at desc
     limit 100
  `;
  return ok(res, { templates: rows.map(mapTemplate) });
}

async function saveTemplate(req, res) {
  const me = await requireControlActor(req, res);
  if (!me) return;
  const b = (await body(req)) || {};
  const name = String(b.name == null ? '' : b.name).trim();
  if (clen(name) < 1) return fail(res, 400, '模板名称不能为空');
  if (clen(name) > 30) return fail(res, 400, '模板名称最多 30 个字');
  const norm = normNotice(b.payload);
  if (norm.error) return fail(res, 400, norm.error);
  await ensureSchema();
  const sql = getSql();
  const payloadJson = JSON.stringify(norm.payload);
  const idRaw = String(b.id || '').trim();
  if (idRaw) {
    const hit = await sql`select id from site_notice_templates where id = ${idRaw} limit 1`;
    if (!hit.length) return fail(res, 404, '模板不存在');
    await sql`update site_notice_templates set name = ${name}, payload = ${payloadJson}::jsonb, updated_at = now() where id = ${idRaw}`;
    await audit(me.id, 'control.template_save', 'notice_template', idRaw, me.username + ' / ' + name);
    const rows = await sql`select id, name, payload, created_by, created_at, updated_at from site_notice_templates where id = ${idRaw} limit 1`;
    return ok(res, { template: mapTemplate(rows[0]) });
  }
  let id = '';
  const createdIso = new Date().toISOString();
  for (let i = 0; i < 4; i++) {
    id = newTemplateId();
    try {
      await sql`
        insert into site_notice_templates (id, name, payload, created_by, created_at, updated_at)
        values (${id}, ${name}, ${payloadJson}::jsonb, ${String(me.username || '')}, ${createdIso}, ${createdIso})
      `;
      break;
    } catch (e) {
      if (!/duplicate|unique/i.test(String(e && e.message))) throw e;
      id = '';
    }
  }
  if (!id) return fail(res, 500, '生成模板编号失败，请重试');
  await audit(me.id, 'control.template_save', 'notice_template', id, me.username + ' / ' + name);
  const rows = await sql`select id, name, payload, created_by, created_at, updated_at from site_notice_templates where id = ${id} limit 1`;
  return ok(res, { template: mapTemplate(rows[0]) });
}

async function deleteTemplate(req, res) {
  const me = await requireControlActor(req, res);
  if (!me) return;
  const b = (await body(req)) || {};
  const id = String(b.id || '').trim();
  if (!id) return fail(res, 400, '缺少模板编号');
  await ensureSchema();
  const sql = getSql();
  const r = await sql`delete from site_notice_templates where id = ${id} returning id`;
  if (!r || !r.length) return fail(res, 404, '模板不存在');
  await audit(me.id, 'control.template_delete', 'notice_template', id, me.username);
  return ok(res, { deleted: id });
}

/* ============================================================================
 * 入口
 * ========================================================================= */
export default async function handler(req, res) {
  const method = String(req.method || 'GET').toUpperCase();
  const q = req.query || {};
  const action = String(q.action || '').toLowerCase().trim();

  if (handlePreflight(req, res)) return;
  cors(req, res);

  try {
    if (method === 'GET' && action === 'public') return await getPublicEntry(req, res);
    if (method === 'GET' && action === 'config') return await getConfig(req, res);
    if (method === 'POST' && action === 'config') return await setConfig(req, res);
    if (method === 'POST' && action === 'rotate-key') return await rotateKey(req, res);
    if (method === 'POST' && action === 'gate') return await gate(req, res);
    if (method === 'GET' && action === 'templates') return await listTemplates(req, res);
    if (method === 'POST' && action === 'template-save') return await saveTemplate(req, res);
    if (method === 'POST' && action === 'template-delete') return await deleteTemplate(req, res);
    return fail(res, 404, '未知的 action：' + (action || '(空)'));
  } catch (e) {
    console.error('[control]', method, action, e && e.stack ? e.stack : e);
    return fail(res, 500, '服务异常');
  }
}
