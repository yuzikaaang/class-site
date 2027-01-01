/* ============================================================================
 * /api/control —— 插件控制页（独立页面）的服务端接口（v4.25.0 / v4.25.1）
 * ----------------------------------------------------------------------------
 * 站主 2027-01-01 要求（v4.25.0）：
 *   · 插件控制页做成独立页面（control.html），不并入后台；
 *   · 进入前须选择身份：管理员 / 班主任 / 科任老师；
 *   · 网站后台可设置「跳转页面」（控制页入口），只对管理员显示、放在班级事务栏；
 *   · 控制页不设返回网站入口。
 *
 * 站主 2027-01-01 午后修正（v4.25.1）：
 *   · 班主任与科任老师不做身份校验（站主只把二维码发给信任的老师），去掉老师凭证；
 *   · 科任老师学科为语文、数学、英语、化学、生物（物理老师即班主任，不再单列）；
 *   · 新增「自动化动作清单」（site_control.data.actions），控制页可直接点选动作；
 *   · 操作者身份由控制页选择的身份决定，写入指令 created_by / 通知标题。
 *
 * 接口一览（路径 /api/control）：
 *   GET  ?action=public            公开    控制页入口设置与动作清单 { entry, actions }
 *   GET  ?action=config            管理员  入口设置 + 动作清单 + 学科名单
 *   POST ?action=config            管理员  保存入口设置 { enabled?, url? }
 *   POST ?action=actions-save      管理员  保存动作清单 { actions:[{suffix,label,desc}] }
 *   GET  ?action=templates         管理员/老师  通知模板列表
 *   POST ?action=template-save     管理员/老师  保存通知模板 { id?, name, payload }
 *   POST ?action=template-delete   管理员/老师  删除通知模板 { id }
 *
 * 存储：Neon 两张小表（见 schema.sql 与 ensureSchema 两路径；SCHEMA_VER 4.25.0）
 *   site_control            单行（id = 1）{ entry:{ enabled, url }, actions:[…] }
 *   site_notice_templates   通知模板（name / payload / created_by / 时间）
 *
 * 鉴权：管理员沿用站点会话（Bearer）；老师身份由控制页在请求头带
 *   X-Control-Role（headteacher / subject）、X-Control-Subject、X-Control-Name
 *   （中文用 encodeURIComponent，服务端解码还原）。按站主要求不做凭证校验，
 *   只用于记录操作者；服务端只校验字段格式与长度。
 * ========================================================================= */

import { getSql, jsonCol } from './_lib/db.js';
import { getEnv } from './_lib/env.js';
import { listSecrets } from './_lib/secrets-store.js';
import {
  cors, handlePreflight, ok, fail, body, currentUser, requireAdmin, audit, ensureSchema,
} from './_lib/http.js';
import { normNotice, clen } from './_lib/notice.js';

/* 科任老师科目（v4.25.1：去掉物理——物理老师即班主任） */
export const SUBJECTS = ['语文', '数学', '英语', '化学', '生物'];
const DEFAULT_ENTRY = { enabled: true, url: './control.html' };
const ACTION_MAX = 300;
const ACTION_SUFFIX_RE = /^[A-Za-z0-9_-]{1,64}$/;
/* 内置动作：ClassIsland 插件直接处理的两个保留后缀（无需在自动化里绑定） */
export const DEFAULT_ACTIONS = [
  { suffix: 'open_class_site', label: '打开班级网站', desc: '最大化打开已安装的班级站应用' },
  { suffix: 'open_class_site_big', label: '打开大屏模式', desc: '最大化打开班级站大屏模式' },
];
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

/* v4.25.8：动作参数定义（线上动作清单可选字段 params）
   插件口径（2027-01-02 资料库《动作清单上报》）：{ key, label, type:'integer'|'number'|'boolean'|'select'|'string',
     default, min, max, step, required, help, options?[] }；也兼容我们简写的 int/bool/text/unit/placeholder
   最多 40 个；只保留渲染与校验需要的字段，整体体积受控 */
function normParamSchema(raw) {
  if (raw === undefined || raw === null) return null;
  if (!Array.isArray(raw)) return { error: '动作参数定义格式不正确（需为数组）' };
  if (raw.length > 40) return { error: '单个动作的参数最多 40 个' };
  const out = [];
  const seen = {};
  const scalar = (v) => (typeof v === 'string' || typeof v === 'number' || typeof v === 'boolean');
  for (let i = 0; i < raw.length; i++) {
    const p = raw[i];
    if (!p || typeof p !== 'object' || Array.isArray(p)) return { error: '第 ' + (i + 1) + ' 个参数定义格式不正确' };
    const key = String(p.key == null ? '' : p.key).trim();
    if (!/^[A-Za-z0-9_.-]{1,64}$/.test(key)) return { error: '第 ' + (i + 1) + ' 个参数名不合法（字母、数字、下划线、点、连字符，1–64）' };
    if (seen[key]) return { error: '参数名重复：' + key };
    seen[key] = 1;
    const tRaw = String(p.type == null ? '' : p.type).toLowerCase();
    let type = 'text';
    let integer = false;
    if (tRaw === 'number' || tRaw === 'float' || tRaw === 'volume' || tRaw === 'range') type = 'number';
    else if (tRaw === 'int' || tRaw === 'integer') { type = 'number'; integer = true; }
    else if (tRaw === 'select' || tRaw === 'enum' || tRaw === 'option' || tRaw === 'options' || Array.isArray(p.options)) type = 'select';
    else if (tRaw === 'bool' || tRaw === 'boolean' || tRaw === 'switch' || tRaw === 'checkbox') type = 'bool';
    const one = { key, label: String(p.label == null ? '' : p.label).trim().slice(0, 40) || key, type };
    if (integer) one.integer = true;
    if (p['default'] !== undefined && p['default'] !== null) {
      if (!scalar(p['default'])) return { error: '参数 ' + key + ' 的默认值只能是文字、数字或真假' };
      one['default'] = typeof p['default'] === 'string' ? p['default'].slice(0, 120) : p['default'];
    }
    for (const k of ['min', 'max', 'step']) {
      if (p[k] !== undefined && p[k] !== null && p[k] !== '') {
        const n = Number(p[k]);
        if (!Number.isFinite(n)) return { error: '参数 ' + key + ' 的 ' + k + ' 必须是数字' };
        one[k] = n;
      }
    }
    if (one.min !== undefined && one.max !== undefined && one.min > one.max) return { error: '参数 ' + key + ' 的 min 不能大于 max' };
    if (p.unit !== undefined && p.unit !== null) one.unit = String(p.unit).slice(0, 10);
    if (p.placeholder !== undefined && p.placeholder !== null) one.placeholder = String(p.placeholder).slice(0, 40);
    /* 插件用 help 写提示（如「0–100；100 为系统音量最大」），前端显示在输入框下方 */
    if (p.help !== undefined && p.help !== null) {
      const help = String(p.help).trim().slice(0, 120);
      if (help) one.help = help;
    }
    if (p.required === true) one.required = true;
    if (type === 'select') {
      const opts = Array.isArray(p.options) ? p.options : [];
      if (!opts.length) return { error: '参数 ' + key + ' 缺少可选项 options' };
      if (opts.length > 40) return { error: '参数 ' + key + ' 的可选项最多 40 个' };
      const list = [];
      for (let oi = 0; oi < opts.length; oi++) {
        const o = opts[oi];
        if (o && typeof o === 'object' && !Array.isArray(o)) {
          if (!scalar(o.value)) return { error: '参数 ' + key + ' 的选项值只能是文字、数字或真假' };
          const v = String(o.value);
          if (clen(v) > 60) return { error: '参数 ' + key + ' 的选项值最多 60 个字' };
          list.push({ value: v, label: String(o.label == null ? '' : o.label).trim().slice(0, 30) || v });
        } else if (scalar(o)) {
          const v = String(o);
          if (clen(v) > 60) return { error: '参数 ' + key + ' 的选项值最多 60 个字' };
          list.push({ value: v, label: v });
        } else {
          return { error: '参数 ' + key + ' 的选项格式不正确' };
        }
      }
      one.options = list;
    }
    out.push(one);
  }
  return out.length ? { params: out } : null;
}

/**
 * 动作清单归一化：1–300 项，每项 { suffix, label, desc, params? }。
 * suffix 必须满足 [A-Za-z0-9_-]{1,64}；label ≤ 30 字；desc ≤ 60 字；后缀去重。
 */
export function normActions(raw) {
  if (!Array.isArray(raw)) return { error: '动作清单格式不正确' };
  if (raw.length > ACTION_MAX) return { error: '动作清单最多 ' + ACTION_MAX + ' 项' };
  const out = [];
  const seen = {};
  for (let i = 0; i < raw.length; i++) {
    const it = raw[i] || {};
    const suffix = String(it.suffix == null ? '' : it.suffix).trim();
    if (!ACTION_SUFFIX_RE.test(suffix)) {
      return { error: '第 ' + (i + 1) + ' 项自动化后缀只允许字母、数字、下划线与连字符，长度 1–64' };
    }
    const key = suffix.toLowerCase();
    if (seen[key]) continue;
    seen[key] = 1;
    const label = String(it.label == null ? '' : it.label).trim() || suffix;
    if (clen(label) > 60) return { error: '第 ' + (i + 1) + ' 项动作名称最多 60 个字' };
    const desc = String(it.desc == null ? '' : it.desc).trim();
    if (clen(desc) > 200) return { error: '第 ' + (i + 1) + ' 项动作说明最多 200 个字' };
    const one = { suffix, label };
    if (desc) one.desc = desc;
    if (it.params !== undefined) {
      const np = normParamSchema(it.params);
      if (np && np.error) return { error: '第 ' + (i + 1) + ' 项' + np.error };
      if (np && np.params) one.params = np.params;
    }
    out.push(one);
  }
  return { actions: out };
}

/* v4.25.8（插件口径 2027-01-02 资料库《动作清单上报》）：
   插件整包上报的动作清单
   { schemaVersion, pluginVersion, device, generatedAt, hash,
     actions:[{ suffix, name, desc, kind:'builtin'|'automation'|'action', actionId, source, sourceName, params }] }
   入库统一成前端用的 { suffix, label, desc, kind, params? }；按设备整包替换。
   单项不合法的 suffix 跳过（不整包拒收，避免一台设备的脏数据把整份清单卡死）。 */
const CATALOG_KINDS = ['builtin', 'automation', 'action'];
const CATALOG_DEVICE_RE = /^[A-Za-z0-9_.\-]{1,64}$/;
export function normCatalog(raw) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { error: '动作清单格式不正确' };
  const arr = Array.isArray(raw.actions) ? raw.actions : null;
  if (!arr) return { error: '缺少 actions 动作列表' };
  if (arr.length > ACTION_MAX) return { error: '动作清单最多 ' + ACTION_MAX + ' 项' };
  const devRaw = String(raw.device == null ? '' : raw.device).trim();
  const device = CATALOG_DEVICE_RE.test(devRaw) ? devRaw : 'default';
  const pluginVersion = String(raw.pluginVersion == null ? '' : raw.pluginVersion).trim().slice(0, 40);
  const hash = String(raw.hash == null ? '' : raw.hash).trim().slice(0, 64);
  const generatedAt = toDate(raw.generatedAt);
  const out = [];
  const seen = {};
  for (let i = 0; i < arr.length; i++) {
    const it = arr[i] || {};
    const suffix = String(it.suffix == null ? '' : it.suffix).trim();
    if (!ACTION_SUFFIX_RE.test(suffix)) continue;
    const sk = suffix.toLowerCase();
    if (seen[sk]) continue;
    seen[sk] = 1;
    const nameRaw = it.name != null ? it.name : it.label;
    const label = String(nameRaw == null ? '' : nameRaw).trim().slice(0, 60) || suffix;
    const desc = String(it.desc == null ? '' : it.desc).trim().slice(0, 200);
    const kRaw = String(it.kind == null ? '' : it.kind).toLowerCase();
    const kind = CATALOG_KINDS.includes(kRaw) ? kRaw : 'action';
    const one = { suffix, label, kind };
    if (desc) one.desc = desc;
    if (it.params !== undefined) {
      const np = normParamSchema(it.params);
      if (np && np.params && np.params.length) one.params = np.params;
    }
    out.push(one);
  }
  if (!out.length) return { error: '动作清单里没有合法的动作（suffix 只允许字母、数字、下划线与连字符，长度 1–64）' };
  return {
    catalog: {
      device,
      pluginVersion,
      hash,
      generatedAtIso: generatedAt ? generatedAt.toISOString() : null,
      actions: out,
    },
  };
}

/** 读取控制页配置；createIfMissing=true 时缺行会补写默认值（仅管理端动作调用） */
export async function getControlConfig(createIfMissing) {
  await ensureSchema();
  const sql = getSql();
  let rows = [];
  try {
    rows = await sql`select data from site_control where id = 1 limit 1`;
  } catch (e) { rows = []; }
  const data = rows.length ? (jsonCol(rows[0].data) || {}) : {};
  const rawEntry = (data.entry && typeof data.entry === 'object' && !Array.isArray(data.entry)) ? data.entry : null;
  const entry = {
    enabled: rawEntry ? rawEntry.enabled !== false : true,
    url: rawEntry ? (safeEntryUrl(rawEntry.url) || DEFAULT_ENTRY.url) : DEFAULT_ENTRY.url,
  };
  let actions = DEFAULT_ACTIONS;
  let dirty = !rawEntry;
  if (Array.isArray(data.actions)) {
    const na = normActions(data.actions);
    if (!na.error) actions = na.actions;
  } else {
    dirty = true;
  }
  if (createIfMissing && dirty) {
    await sql`
      insert into site_control (id, data, updated_at)
      values (1, ${JSON.stringify({ entry, actions })}::jsonb, now())
      on conflict (id) do update set data = excluded.data, updated_at = now()
    `;
  }
  return { entry, actions };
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

/** 公开动作清单（控制页老师身份需要读取，用于下拉选择） */
export async function getControlActions() {
  try {
    const c = await getControlConfig(false);
    return c.actions;
  } catch (e) {
    return DEFAULT_ACTIONS;
  }
}

/* v4.25.8：插件上报的动作清单（island_action_catalogs）——按设备一行，整包存储 */
export async function getReportedCatalog() {
  try {
    await ensureSchema();
    const sql = getSql();
    const rows = await sql`
      select device, hash, plugin_version, generated_at, received_at, count, actions
        from island_action_catalogs
       order by received_at desc
       limit 1
    `;
    if (!rows || !rows.length) return null;
    const r = rows[0];
    const actions = jsonCol(r.actions);
    if (!Array.isArray(actions) || !actions.length) return null;
    return {
      device: String(r.device || ''),
      hash: String(r.hash || ''),
      pluginVersion: String(r.plugin_version || ''),
      generatedAt: iso8(r.generated_at),
      receivedAt: iso8(r.received_at),
      count: actions.length,
      actions,
    };
  } catch (e) {
    return null;
  }
}

async function saveReportedCatalog(sql, cat) {
  const json = JSON.stringify(cat.actions);
  await sql`
    insert into island_action_catalogs (device, hash, plugin_version, generated_at, received_at, count, actions)
    values (${cat.device}, ${cat.hash}, ${cat.pluginVersion}, ${cat.generatedAtIso}, now(), ${cat.actions.length}, ${json}::jsonb)
    on conflict (device) do update set
      hash           = excluded.hash,
      plugin_version = excluded.plugin_version,
      generated_at   = excluded.generated_at,
      received_at    = now(),
      count          = excluded.count,
      actions        = excluded.actions
  `;
}

/** 对外（控制页 / 后台）的动作清单：插件上报优先，没上报过回退旧的站内清单 */
export async function getPublicActions() {
  const rep = await getReportedCatalog();
  if (rep) {
    return {
      actions: rep.actions,
      catalog: {
        source: 'plugin',
        device: rep.device,
        hash: rep.hash,
        pluginVersion: rep.pluginVersion,
        generatedAt: rep.generatedAt,
        receivedAt: rep.receivedAt,
        count: rep.count,
      },
    };
  }
  const acts = await getControlActions();
  return { actions: acts, catalog: { source: 'settings', count: acts.length } };
}

/* ============================================================================
 * 操作者鉴权（/api/commands 新建 / 列表 / 撤销与模板共用）
 *   · 管理员：Authorization: Bearer <会话>，服务端校验管理员身份；
 *   · 老师：请求头 X-Control-Role + X-Control-Name（+ X-Control-Subject），
 *     v4.25.1 起不再校验凭证（站主只把二维码发给信任的老师）。
 * ========================================================================= */
export async function requireControlActor(req, res) {
  const hdrs = (req && req.headers) || {};
  const authz = String(hdrs.authorization || '').trim();
  if (authz) {
    let authUser = null;
    try { authUser = await currentUser(req); } catch (e) { authUser = null; }
    if (!authUser) { fail(res, 401, '未登录或登录已过期，请重新登录'); return null; }
    if (authUser.role !== 'admin') { fail(res, 403, '需要管理员权限'); return null; }
    return {
      id: authUser.id,
      username: String(authUser.displayName || authUser.username || '管理员'),
      /* v4.25.4：通知/文件标题只带职务，不带姓名 */
      roleLabel: '管理员',
      actor: 'admin',
    };
  }
  /* 请求头只允许 ISO-8859-1 字符，中文身份与姓名由前端 encodeURIComponent 编码 */
  const dec = (v) => {
    const t = String(v == null ? '' : v).trim();
    try { return decodeURIComponent(t); } catch (e) { return t; }
  };
  const role = dec(hdrs['x-control-role']).toLowerCase();
  const subject = dec(hdrs['x-control-subject']);
  const name = Array.from(dec(hdrs['x-control-name'])).slice(0, 20).join('').replace(/[·【】\r\n\t]/g, '').trim();
  if (role === 'headteacher' || role === 'subject') {
    let label = '科任老师';
    if (role === 'headteacher') label = '班主任';
    else if (SUBJECTS.includes(subject)) label = subject + '老师';
    /* v4.25.4：username 仍带姓名用于操作者记录，roleLabel 只含职务用于标题 */
    return { id: null, username: label + (name ? '·' + name : ''), roleLabel: label, actor: 'teacher' };
  }
  fail(res, 401, '请先选择身份');
  return null;
}

/* ---------------- 各动作 ---------------- */
async function getPublic(req, res) {
  const entry = await getControlEntry();
  const pub = await getPublicActions();
  return ok(res, { entry, actions: pub.actions, catalog: pub.catalog });
}

async function getConfig(req, res) {
  const me = await requireAdmin(req, res);
  if (!me) return;
  const cfg = await getControlConfig(true);
  _entryCache = cfg.entry;
  _entryCacheAt = Date.now();
  const pub = await getPublicActions();
  return ok(res, { entry: cfg.entry, actions: pub.actions, subjects: SUBJECTS, catalog: pub.catalog });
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
  await writeControlRow(sql, { entry, actions: cfg.actions });
  await audit(me.id, 'control.set_entry', 'site_control', '1', JSON.stringify(entry));
  return ok(res, { entry });
}

/* v4.25.8：动作清单改为线上获取 —— 管理员会话或插件令牌（COMMANDS_READ_TOKEN / X-Plugin-Token）可写入；
   控制页不再提供本地填写界面，仅展示线上清单 */
function safeEq(a, b) {
  if (typeof a !== 'string' || typeof b !== 'string' || a.length !== b.length) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}
async function pluginTokenOk(req) {
  const h = (req && req.headers) || {};
  const m = /^Bearer\s+(.+)$/i.exec(String(h.authorization || '').trim());
  const tok = (m ? m[1].trim() : '') || String(h['x-plugin-token'] || '').trim();
  if (!tok) return false;
  const list = [];
  const push = (v) => { const t = String(v || '').trim(); if (t && !list.includes(t)) list.push(t); };
  push(getEnv('COMMANDS_READ_TOKEN'));
  try {
    const data = await listSecrets(req);
    const map = {};
    for (const item of (data.secrets || [])) {
      if (item && item.name && typeof item.value === 'string' && !/^【/.test(item.value)) map[item.name] = item.value;
    }
    push(map.COMMANDS_READ_TOKEN);
  } catch (e) { /* 令牌库读不到按未配置处理 */ }
  for (const cand of list) { if (safeEq(tok, cand)) return true; }
  return false;
}
async function saveActions(req, res) {
  let me = null;
  try { me = await currentUser(req); } catch (e) { me = null; }
  let actorId = null;
  let via = 'admin';
  if (me) {
    if (me.role !== 'admin') return fail(res, 403, '需要管理员权限');
    actorId = me.id;
  } else if (await pluginTokenOk(req)) {
    via = 'plugin';
  } else {
    return fail(res, 401, '未登录或登录已过期，请重新登录');
  }
  const b = (await body(req)) || {};
  const norm = normActions(b.actions);
  if (norm.error) return fail(res, 400, norm.error);
  const cfg = await getControlConfig(true);
  const sql = getSql();
  await writeControlRow(sql, { entry: cfg.entry, actions: norm.actions });
  await audit(actorId, 'control.set_actions', 'site_control', '1', (via === 'plugin' ? '[插件令牌] ' : '') + '动作清单 ' + norm.actions.length + ' 项');
  return ok(res, { actions: norm.actions, count: norm.actions.length });
}

/* ============================================================================
 * v4.25.8：插件上报动作清单
 *   PUT|POST /api/island/actions   Bearer 插件令牌（COMMANDS_READ_TOKEN / X-Plugin-Token）
 *                                  按 device 整包替换；hash 与上次相同直接回 ok
 *   GET      /api/island/actions   管理员：查看最近一次上报（含 hash / receivedAt）
 * ========================================================================= */
async function islandActions(req, res, method) {
  if (method === 'GET') {
    const me = await requireAdmin(req, res);
    if (!me) return;
    const rep = await getReportedCatalog();
    if (!rep) return ok(res, { exists: false, actions: [], catalog: null });
    return ok(res, {
      exists: true,
      actions: rep.actions,
      catalog: {
        device: rep.device, hash: rep.hash, pluginVersion: rep.pluginVersion,
        generatedAt: rep.generatedAt, receivedAt: rep.receivedAt, count: rep.count,
      },
    });
  }
  if (method !== 'PUT' && method !== 'POST') return fail(res, 405, '只支持 PUT / POST / GET');
  if (!(await pluginTokenOk(req))) return fail(res, 401, '插件令牌无效');
  const b = (await body(req)) || {};
  const nc = normCatalog(b);
  if (nc.error) return fail(res, 400, nc.error);
  const cat = nc.catalog;
  await ensureSchema();
  const sql = getSql();
  try {
    const rows = await sql`select hash, count from island_action_catalogs where device = ${cat.device} limit 1`;
    if (rows.length && cat.hash && String(rows[0].hash || '') === cat.hash && Number(rows[0].count || 0) === cat.actions.length) {
      return ok(res, { count: cat.actions.length, device: cat.device, hash: cat.hash, skipped: true });
    }
  } catch (e) { /* 查不到就按新上报处理 */ }
  await saveReportedCatalog(sql, cat);
  await audit(null, 'island.actions_report', 'island_action_catalogs', cat.device, '[插件令牌] 动作清单 ' + cat.actions.length + ' 项 ' + (cat.hash || ''));
  return ok(res, { count: cat.actions.length, device: cat.device, hash: cat.hash });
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
  /* 标题由发送时按操作者身份生成，模板里不保存标题、发送者与朗读文字 */
  const tplPayload = { ...norm.payload };
  delete tplPayload.title;
  delete tplPayload.speakText;
  await ensureSchema();
  const sql = getSql();
  const payloadJson = JSON.stringify(tplPayload);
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
    if (/^\/api\/island\/actions\/?$/.test(String(req.path || ''))) return await islandActions(req, res, method);
    if (method === 'GET' && action === 'public') return await getPublic(req, res);
    if (method === 'GET' && action === 'config') return await getConfig(req, res);
    if (method === 'POST' && action === 'config') return await setConfig(req, res);
    if (method === 'POST' && action === 'actions-save') return await saveActions(req, res);
    if (method === 'GET' && action === 'templates') return await listTemplates(req, res);
    if (method === 'POST' && action === 'template-save') return await saveTemplate(req, res);
    if (method === 'POST' && action === 'template-delete') return await deleteTemplate(req, res);
    return fail(res, 404, '未知的 action：' + (action || '(空)'));
  } catch (e) {
    console.error('[control]', method, action, e && e.stack ? e.stack : e);
    return fail(res, 500, '服务异常');
  }
}
