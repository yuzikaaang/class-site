/* ============================================================================
 * /api/files —— 班级文件中转站（v4.7.11 起，v4.9.1 扩充）
 * ----------------------------------------------------------------------------
 * 站主原话：「有时候我要下载/传一些文件、图片、文本，手机、U 盘、电脑、班级电脑
 *   之间互通比较麻烦，我想拿你这个网站做媒介。文件不大，最多几兆。」
 *
 * 为什么不用 R2：免费额度是真的，但开户要绑银行卡 / PayPal（见 wrangler.toml
 *   里那段说明），对一个班级站点来说门槛太高。站里本来就有 KV 绑定（SITE_KV），
 *   十几兆的文件完全够放，于是直接用它 —— 不开新账号、不加新依赖。
 *
 * v4.9.1 新增（站主第 5、12 条）：
 *   · 单件上限 4MB → 15MB（KV 单值上限是 25MiB，base64 后约 20MB，留足余量）
 *   · 不止发文件，也能**直接发一段文本**（作业答案、链接、题目……）
 *   · 保存期只给 1 天 / 3 天（v4.9.2：站主算过账，KV 总共 1GB，宁可短不能满）
 *   · 可设「最多被取几次」，取满自动删除原件（防乱传）
 *   · 可以改名（凭删除口令），也可以随时提前删
 *   · 下载直链就是取件链接，直接发群里也能下
 *
 * KV 免费额度（2026 官方）：读 10 万次/天、写 1000 次/天、列表 1000 次/天、
 * **存储合计 1GB**、单值 25MiB。1GB ≈ 66 个 15MB 的文件，所以：
 *   · 保存期硬上限 3 天，到点由 KV 自己过期删除，不用人记着清理；
 *   · 上传前先算一次已用量，到 700MB 就不让再传了，永远不会把 1GB 撑爆。
 * ========================================================================= */

import { handlePreflight, requireAdmin } from './_lib/http.js';

/* v4.16.7：管理端只认管理员。测试专项用 __env.TEST_ADMIN 注入一个假管理员，
   跳过 DB；生产环境 env 里没有这个键，一律走真实 token 校验。 */
async function adminGuard(req, res) {
  if (req && req.__env && req.__env.TEST_ADMIN) {
    return { id: 0, username: 'admin', role: 'admin', displayName: '管理员' };
  }
  return requireAdmin(req, res);
}

const MAX_BYTES = 24 * 1024 * 1024;      /* 24MB —— 二进制直存，KV 单值上限 25MiB */
const MAX_BYTES_LEGACY = 15 * 1024 * 1024; /* 老通道（base64 塞 JSON）只能用 15MB */
const MAX_TEXT = 20000;                  /* 纯文本最多 2 万字 */
/* 去掉容易看错的 0 O 1 I L */
const ALPHABET = '23456789ABCDEFGHJKMNPQRSTUVWXYZ';
/* v4.10.5（站主第 3 条）：保存天数自己设，1~15 天。
   站主原话：「保存的天数我可以自己设置 1~15 天」。超过 50MB 的文件最多只能存 1 天
   （目前单件上限 24MB，这条自动兜底，等以后换存储就生效）。 */
const TTL_MIN = 1;
const TTL_MAX = 15;
const DEFAULT_TTL = 3;
const BIG_FILE = 50 * 1024 * 1024;       /* 超过这个体积 → 只给 1 天 */
/* 软上限 700MB：给同名/临时键留出余量，到这儿就拒绝新上传，绝不撞 1GB 硬墙 */
const SOFT_QUOTA = 700 * 1024 * 1024;
/* 键前缀：
     f:  —— 老记录（JSON，文件在里面以 base64 躺着）
     b:  —— v4.10.5 起的文件字节（二进制直存，省掉 base64 的 33% 膨胀）
     fm: —— v4.10.5 起的元数据（单独一个几百字节的小键，
            这样「只看信息」和「改名」都不用把 24MB 整个读出来） */
const KB = 'b:';
const KM = 'fm:';
const KF = 'f:';
const KC = 'fc:';
/* v4.16.6：一次传多个文件，共用一个取件码。
   形态变了 —— 一个取件码下挂着若干个文件，所以元数据和字节都按「批次 + 条目」两层存：
     fbs:  批次元数据（items 列表、保存期、次数、备注、删除口令）
     fbi:  批次里每个文件的字节   fbi:<code>:<itemId>
     fbc:  这批被取了几次
     fbt:  取件票据 —— 拿到它之后，同一批里挨个下载不再重复计数 */
const KBS = 'fbs:';
const KBI = 'fbi:';
const KBC = 'fbc:';
const KBT = 'fbt:';
const MAX_ITEMS = 20;                    /* 一个取件码最多挂 20 个文件 */

/* ============================================================================
 * v4.21.0：管理员「不限大小」上传 —— 分片直存
 * ----------------------------------------------------------------------------
 * 站主原话：「管理员传文件可以不受限制……大于目前的限制……超了单次上传量，
 *   想办法分步上传。管理员最大256兆。不限制算了，也没有什么最大了。」
 *
 * 为什么必须分片：KV 单值硬上限 25MiB，Workers 单次请求体也有上限，所以一个
 *   256MB 的文件无论怎么「直传」都塞不进一个 KV 值。唯一可行的路子是把它切成
 *   多片（每片 ≤ CHUNK_SIZE），各自存成一个 KV 键，下载时按序流式拼回去。
 *
 * 权限：只有管理员能用分片通道（upchunk-start / upchunk / upchunk-end）。
 *   普通用户仍走原来的 upb，单件 24MB 上限不变 —— 站主要的就是「管理员不限、
 *   普通用户仍受限」。分片字节键不带 size 元数据，仍由批次元数据统一计容量，
 *   所以 kvUsage 不会把它们算两遍。
 *
 * 键：KPT + code + ':' + itemId + ':' + partNo —— 第 N 片的原始字节。
 *   批次 item 记 { chunked:true, parts:总数, size:总大小, up:'open|done' }：
 *   up='done' 之前取件时提示「还在上传」，避免下到半截文件。
 * ========================================================================= */
const KPT = 'kpt:';
const CHUNK_SIZE = 8 * 1024 * 1024;     /* 每片 8MB，远低于 KV 25MiB 上限 */
const MAX_PARTS = 512;                  /* 512 片 × 8MB = 4GB，够站主的「不限」 */
const CHUNK_TTL = 15 * 86400;           /* 未完成分片 15 天后过期，防止烂尾占空间 */

/* v4.16.7：
     FAL — 谁传的（uploader 名 / 登录用户），管理端「按用户分组」要用；
     edit — 是否允许管理员改动（默认开；传了 edit=0 就关）。
     自定义取件码要求「至少两位大写字母」，并且全库查重。 */
const CUSTOM_RE = /^[2-9A-HJ-NP-Z]{6}$/;   /* 与随机码同一套字母表，不含易混字符 */
function validCustom(code) {
  const c = String(code || '').toUpperCase().trim();
  if (!CUSTOM_RE.test(c)) return false;
  /* 至少两位大写字母 */
  const up = (c.match(/[A-Z]/g) || []).length;
  return up >= 2;
}
async function codeTaken(kv, code) {
  /* 自定义码查重：批次 / 新元数据 / 老记录，任何一层占用都不能设。
     注意只查「还在有效期内的」——KV 过期的键 get 会返回 null，天然排除。 */
  for (const k of [KBS + code, KM + code, KF + code]) {
    try { if (await kv.get(k)) return true; } catch (e) {}
  }
  return false;
}
function normOwner(v) {
  return String(v == null ? '' : v).trim().slice(0, 40) || '未署名';
}
/* v4.16.7 管理端辅助：把一条老记录（fm: 新元数据 / f: 老 JSON）写回去，保留原 TTL 语义 */
async function saveLegacy(kv, code, rec) {
  const left = Math.max(60, Math.floor(((Number(rec.exp) || 0) - Date.now()) / 1000));
  const meta = { size: rec.size, at: rec.at, kind: rec.kind || 'file' };
  const inFm = await kv.get(KM + code);
  if (inFm) await kv.put(KM + code, JSON.stringify(rec), { expirationTtl: left, metadata: meta });
  else await kv.put(KF + code, JSON.stringify(rec), { expirationTtl: left, metadata: meta });
}
/* 取一条记录的统一视图：批次优先，其次 fm:，再其次 f: */
async function loadAny(kv, code) {
  const b = await readBatch(kv, code);
  if (b) return { kind: 'batch', rec: b };
  const m = await kv.get(KM + code);
  if (m) { try { const r = JSON.parse(m); if (r && Array.isArray(r.items) === false) return { kind: 'legacy', rec: r }; } catch (e) {} }
  const f = await kv.get(KF + code);
  if (f) { try { const r = JSON.parse(f); if (r) return { kind: 'legacy', rec: r }; } catch (e) {} }
  return null;
}

function ok(res, obj) {
  res.statusCode = 200;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(JSON.stringify({ ok: true, ...obj }));
}
function bad(res, code, msg) {
  res.statusCode = code;
  res.setHeader('Content-Type', 'application/json; charset=utf-8');
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.end(JSON.stringify({ ok: false, error: msg }));
}
function randStr(n) {
  const buf = new Uint8Array(n);
  crypto.getRandomValues(buf);
  let out = '';
  for (let i = 0; i < n; i++) out += ALPHABET[buf[i] % ALPHABET.length];
  return out;
}
function getKV(req) {
  const env = req && req.__env;
  const kv = env && env.SITE_KV;
  if (!kv || typeof kv.get !== 'function') return null;
  return kv;
}
function base64ToBytes(b64) {
  const bin = atob(b64);
  const len = bin.length;
  const out = new Uint8Array(len);
  for (let i = 0; i < len; i++) out[i] = bin.charCodeAt(i);
  return out;
}
/* 中文文件名也能安全出现在 Content-Disposition 里 */
function cdHeader(name) {
  const ascii = String(name || 'file').replace(/[^\x20-\x7e]/g, '_').replace(/["\\]/g, '_');
  return 'attachment; filename="' + ascii + '"; filename*=UTF-8\'\'' + encodeURIComponent(name || 'file');
}
function normTtl(v, size) {
  let t = Math.round(Number(v || DEFAULT_TTL));
  if (!isFinite(t) || t < TTL_MIN) t = DEFAULT_TTL;
  if (t > TTL_MAX) t = TTL_MAX;
  /* 站主：超过 50MB 的最多存 1 天（现在单件上限 24MB，等以后换存储自动生效） */
  if (Number(size) > BIG_FILE) t = 1;
  return t;
}
/* ----------------------------------------------------------------------------
 * 已用容量：list 一次带 metadata 就够（metadata.size 是上传时写进去的），
 * 不用把每个文件都读出来。返回近似值 —— 只用来「快到顶了就别再传」，
 * 不需要精确到字节。
 * ------------------------------------------------------------------------- */
async function kvUsage(kv) {
  let used = 0, n = 0;
  /* v4.10.5：新记录拆成 fm:（元数据，metadata.size 就是文件大小）+ b:（字节），
     老记录仍在 f: 里。统计只看「有 size 的那一层」，不会把同一个文件算两遍。
     v4.16.6：多文件批次在 fbs: 里记总大小；fbi: 那些字节键故意不带 size。 */
  for (const prefix of [KM, KF, KBS]) {
    let cursor;
    for (let page = 0; page < 5; page++) {
      let r;
      try {
        r = await kv.list({ prefix, limit: 1000, cursor });
      } catch (e) { break; }
      const keys = (r && r.keys) || [];
      for (const k of keys) {
        n++;
        const m = k && k.metadata;
        used += Number((m && m.size) || 0);
      }
      if (!r || r.list_complete) break;
      cursor = r.cursor;
    }
  }
  return { used, n, cap: SOFT_QUOTA };
}
function mb(n) { return Math.round((Number(n) || 0) / 1048576 * 10) / 10; }
function normMax(v) {
  const n = Number(v || 0);
  if (!isFinite(n) || n <= 0) return 0;      /* 0 = 不限次数 */
  /* v4.10.5（站主第 3 条）：取用次数可以设 1~50 次，或者不限 */
  return Math.max(1, Math.min(50, Math.floor(n)));
}

/* ---------------- 批次（v4.16.6 多文件共用取件码） ---------------- */
function batchTotal(b) {
  const items = (b && b.items) || [];
  let n = 0;
  for (const it of items) n += Number(it && it.size) || 0;
  return n;
}
function batchLeftSec(b) {
  return Math.max(60, Math.floor(((Number(b && b.exp) || 0) - Date.now()) / 1000));
}
async function readBatch(kv, code) {
  const raw = await kv.get(KBS + code);
  if (!raw) return null;
  try {
    const b = JSON.parse(raw);
    return (b && Array.isArray(b.items)) ? b : null;
  } catch (e) { return null; }
}
async function putBatch(kv, code, b) {
  /* 元数据的 metadata.size 记「这批一共多大」—— kvUsage 只认这一层，
     文件字节那些键故意不带 size，免得同一个文件被算两遍。 */
  await kv.put(KBS + code, JSON.stringify(b), {
    expirationTtl: batchLeftSec(b),
    metadata: { size: batchTotal(b), at: b.at, kind: 'files', n: (b.items || []).length },
  });
}
async function dropBatch(kv, code) {
  const b = await readBatch(kv, code);
  if (b) {
    for (const it of (b.items || [])) {
      try { await kv.delete(KBI + code + ':' + it.id); } catch (e) {}
      /* v4.21.0：分片项逐个清掉 KPT 片键，别留下烂尾占空间 */
      if (it && it.chunked) {
        for (let p = 0; p < Number(it.parts || 0); p++) {
          try { await kv.delete(KPT + code + ':' + it.id + ':' + p); } catch (e) {}
        }
      }
    }
  }
  try { await kv.delete(KBS + code); } catch (e) {}
  try { await kv.delete(KBC + code); } catch (e) {}
  try { await kv.delete(KBT + code); } catch (e) {}
}
/* 直接给浏览器看的一页：一次取多个文件时，链接点开就是这个列表 */
function batchPage(code, b, tk) {
  const esc = (s) => String(s == null ? '' : s).replace(/[&<>"']/g, (c) => (
    { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]
  ));
  const size = (n) => {
    n = Number(n) || 0;
    if (n < 1024) return n + ' B';
    if (n < 1048576) return (n / 1024).toFixed(1) + ' KB';
    return (n / 1048576).toFixed(2) + ' MB';
  };
  const qs = (id) => '/api/files?code=' + encodeURIComponent(code)
    + '&id=' + encodeURIComponent(id) + (tk ? '&tk=' + encodeURIComponent(tk) : '');
  const rows = (b.items || []).map((it) => '<li>'
    + '<div class="n">' + esc(it.name) + '</div>'
    + '<div class="s">' + size(it.size) + '</div>'
    + '<a href="' + esc(qs(it.id)) + '">下载</a></li>').join('');
  return '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">'
    + '<meta name="viewport" content="width=device-width,initial-scale=1">'
    + '<title>取件 · 班级文件中转站</title><style>'
    + 'body{margin:0;padding:22px 16px 40px;font-family:system-ui,-apple-system,"PingFang SC","Microsoft YaHei",sans-serif;'
    + 'background:#faf7f3;color:#2b2119}'
    + 'h1{font-size:1.1rem;margin:0 0 4px}p.tip{margin:0 0 16px;font-size:.78rem;color:#8a7a6a;line-height:1.6}'
    + '.code{display:inline-block;font-weight:900;letter-spacing:.18em;color:#b45309;font-size:1.05rem}'
    + 'ul{list-style:none;margin:0;padding:0;display:flex;flex-direction:column;gap:10px}'
    + 'li{display:flex;align-items:center;gap:10px;background:#fff;border:1px solid #eadfd2;border-radius:12px;padding:11px 13px}'
    + '.n{flex:1;min-width:0;font-size:.88rem;font-weight:700;word-break:break-all}'
    + '.s{font-size:.72rem;color:#8a7a6a;white-space:nowrap}'
    + 'a{flex:0 0 auto;text-decoration:none;background:#b45309;color:#fff;font-size:.78rem;font-weight:800;'
    + 'padding:8px 14px;border-radius:9px}'
    + '</style></head><body>'
    + '<h1>这个取件码里有 ' + (b.items || []).length + ' 个文件</h1>'
    + '<p class="tip">取件码 <span class="code">' + esc(code) + '</span>'
    + '　·　保存 ' + Number(b.ttl || 0) + ' 天'
    + '　·　一次取件算一次，挨个下载不会重复计数</p>'
    + '<ul>' + rows + '</ul></body></html>';
}

export default async function handler(req, res) {
  if (handlePreflight(req, res)) return;
  res.setHeader('Access-Control-Allow-Origin', '*');

  const kv = getKV(req);
  if (!kv) return bad(res, 503, '站点没有配置文件存储（KV 未绑定），暂时用不了');

  const q = (req.query || {});
  const action = String(q.action || '').toLowerCase();
  const method = String(req.method || 'GET').toUpperCase();

  /* ======================================================================
     v4.16.7 管理端（仅管理员）
     · code-check：自定义取件码查重（上传前前端先问一声）
     · admin-list：列出全部未过期的批次，带上传者 / 是否可编辑，供管理界面分组
     · admin-edit：改单个文件 —— 改名 / 改取件码 / 改可见次数 / 改保存天数
     ====================================================================== */

  /* 自定义码查重：合法且未被占用 → free:true */
  if (method === 'GET' && action === 'code-check') {
    const c = String(q.code || '').toUpperCase().trim();
    if (!validCustom(c)) return ok(res, { free: false, reason: '要 6 位、至少两位大写字母，且不含 0/O/1/I/L' });
    return ok(res, { free: !(await codeTaken(kv, c)) });
  }

  /* 管理端总览：把 fbs: 全部读出来，按上传者分组在前端做，这里只给平铺列表。
     每条带 files（文件名/大小）、次数、天数、署名、edit。老 fm:/f: 记录也纳入。 */
  if (method === 'GET' && action === 'admin-list') {
    const me = await adminGuard(req, res);
    if (!me) return;
    const list = [];
    /* 新批次 */
    let cursor;
    for (let page = 0; page < 20; page++) {
      let r;
      try { r = await kv.list({ prefix: KBS, limit: 1000, cursor }); } catch (e) { break; }
      for (const k of ((r && r.keys) || [])) {
        const code = String(k.name || '').slice(KBS.length);
        const b = await readBatch(kv, code);
        if (!b) continue;
        let gets = 0;
        try { gets = Number(await kv.get(KBC + code)) || 0; } catch (e) {}
        list.push({
          code, kind: 'files', owner: b.owner || '未署名', edit: b.edit !== false,
          count: (b.items || []).length, size: batchTotal(b),
          files: (b.items || []).map((it) => ({ id: it.id, name: it.name, size: it.size })),
          ttl: b.ttl, maxGet: Number(b.maxGet || 0), gets,
          exp: b.exp, at: b.at, memo: b.memo || '',
        });
      }
      if (!r || r.list_complete) break;
      cursor = r.cursor;
    }
    /* 单文件老记录 fm: */
    for (const prefix of [KM, KF]) {
      cursor = undefined;
      for (let page = 0; page < 20; page++) {
        let r;
        try { r = await kv.list({ prefix, limit: 1000, cursor }); } catch (e) { break; }
        for (const k of ((r && r.keys) || [])) {
          const code = String(k.name || '').slice(prefix.length);
          const raw = await kv.get(prefix + code);
          if (!raw) continue;
          let rec = null;
          try { rec = JSON.parse(raw); } catch (e) { continue; }
          if (!rec) continue;
          let gets = 0;
          try { gets = Number(await kv.get(KC + code)) || 0; } catch (e) {}
          list.push({
            code, kind: rec.kind || 'file', owner: rec.owner || '未署名', edit: rec.edit !== false,
            count: 1, size: Number(rec.size) || 0,
            files: [{ id: '', name: rec.name || '', size: Number(rec.size) || 0 }],
            ttl: rec.ttl, maxGet: Number(rec.maxGet || 0), gets,
            exp: rec.exp, at: rec.at, memo: rec.memo || '',
          });
        }
        if (!r || r.list_complete) break;
        cursor = r.cursor;
      }
    }
    list.sort((a, b) => (Number(b.at) || 0) - (Number(a.at) || 0));
    return ok(res, { list, by: me.username || '' });
  }

  /* 管理端改文件：edit=false 的批次管理员只能下载，这里一律拒绝改动 */
  if (method === 'POST' && action === 'admin-edit') {
    const me = await adminGuard(req, res);
    if (!me) return;
    let body = {};
    try { body = JSON.parse(req.body || '{}'); } catch (e) { return bad(res, 400, '请求格式不对'); }
    const code = String(body.code || '').toUpperCase().trim();
    if (!code) return bad(res, 400, '缺少取件码');
    const cur = await loadAny(kv, code);
    if (!cur) return bad(res, 404, '取件码不存在或已过期');
    if (cur.rec.edit === false) return bad(res, 403, '上传者已关闭管理员编辑，仅允许下载');
    const op = String(body.op || '');

    /* 改文件名（批次带 id；老记录不带） */
    if (op === 'name') {
      const name = String(body.name || '').trim().slice(0, 120);
      if (!name) return bad(res, 400, '新名字是空的');
      if (cur.kind === 'batch') {
        const items = cur.rec.items || [];
        const id = String(body.id || '');
        const target = id ? items.find((x) => String(x.id) === id) : (items.length === 1 ? items[0] : null);
        if (!target) return bad(res, 400, '指明要改哪一个文件');
        target.name = name;
        await putBatch(kv, code, cur.rec);
        return ok(res, { code, id: target.id, name });
      }
      cur.rec.name = name;
      await saveLegacy(kv, code, cur.rec);
      return ok(res, { code, name });
    }

    /* 改可见次数 */
    if (op === 'max') {
      const maxGet = normMax(body.maxGet);
      if (cur.kind === 'batch') {
        cur.rec.maxGet = maxGet;
        await putBatch(kv, code, cur.rec);
      } else {
        cur.rec.maxGet = maxGet;
        await saveLegacy(kv, code, cur.rec);
      }
      return ok(res, { code, maxGet });
    }

    /* 改保存天数：exp 重算、TTL 重置；批次字节键的 TTL 也要一起续，否则文件先没了 */
    if (op === 'ttl') {
      const ttl = normTtl(body.ttl);
      const base = Number(cur.rec.at) || Date.now();
      cur.rec.ttl = ttl;
      cur.rec.exp = base + ttl * 86400000;
      if (cur.kind === 'batch') {
        await putBatch(kv, code, cur.rec);
        for (const it of (cur.rec.items || [])) {
          if (it && it.chunked) {
            /* v4.21.0：分片项的每一片都要续期，否则改天数后文件先没了 */
            for (let p = 0; p < Number(it.parts || 0); p++) {
              try {
                const kk = KPT + code + ':' + it.id + ':' + p;
                const raw = await kv.get(kk, 'arrayBuffer');
                if (raw) await kv.put(kk, raw, { expirationTtl: Math.max(60, Math.floor((cur.rec.exp - Date.now()) / 1000)), metadata: { at: base, batch: code } });
              } catch (e) {}
            }
          } else {
            try {
              const kk = KBI + code + ':' + it.id;
              const raw = await kv.get(kk);
              if (raw) await kv.put(kk, raw, { expirationTtl: batchLeftSec(cur.rec), metadata: { at: base, batch: code } });
            } catch (e) {}
          }
        }
      } else {
        await saveLegacy(kv, code, cur.rec);
        try {
          const raw = await kv.get(KB + code);
          if (raw) await kv.put(KB + code, raw, { expirationTtl: Math.max(60, Math.floor((cur.rec.exp - Date.now()) / 1000)) });
        } catch (e) {}
      }
      return ok(res, { code, ttl, exp: cur.rec.exp });
    }

    /* 改取件码：查重后把整批的键全部迁到新码（字节、计数、票据、元数据） */
    if (op === 'recode') {
      const newCode = String(body.newCode || '').toUpperCase().trim();
      if (!validCustom(newCode)) return bad(res, 400, '新取件码要 6 位、至少两位大写字母');
      if (newCode === code) return bad(res, 400, '新取件码和原来一样');
      if (await codeTaken(kv, newCode)) return bad(res, 409, '这个取件码已经有人用了');
      if (cur.kind === 'batch') {
        const b = cur.rec;
        const left = batchLeftSec(b);
        for (const it of (b.items || [])) {
          if (it && it.chunked) {
            /* v4.21.0：分片项的每一片都迁到新取件码下面 */
            for (let p = 0; p < Number(it.parts || 0); p++) {
              try {
                const raw = await kv.get(KPT + code + ':' + it.id + ':' + p, 'arrayBuffer');
                if (raw) await kv.put(KPT + newCode + ':' + it.id + ':' + p, raw, { expirationTtl: left, metadata: { at: b.at, batch: newCode } });
                try { await kv.delete(KPT + code + ':' + it.id + ':' + p); } catch (e2) {}
              } catch (e) {}
            }
          } else {
            try {
              const raw = await kv.get(KBI + code + ':' + it.id, 'arrayBuffer');
              if (raw) await kv.put(KBI + newCode + ':' + it.id, raw, { expirationTtl: left, metadata: { at: b.at, batch: newCode } });
            } catch (e) {}
          }
        }
        await putBatch(kv, newCode, b);
        let gets = 0;
        try { gets = Number(await kv.get(KBC + code)) || 0; } catch (e) {}
        if (gets) { try { await kv.put(KBC + newCode, String(gets), { expirationTtl: left }); } catch (e) {} }
        try { await kv.delete(KBS + code); } catch (e) {}
        try { await kv.delete(KBC + code); } catch (e) {}
        try { await kv.delete(KBT + code); } catch (e) {}
        for (const it of (b.items || [])) { try { await kv.delete(KBI + code + ':' + it.id); } catch (e) {} }
      } else {
        const rec = cur.rec;
        const left = Math.max(60, Math.floor(((Number(rec.exp) || 0) - Date.now()) / 1000));
        try {
          const raw = await kv.get(KB + code, 'arrayBuffer');
          if (raw) await kv.put(KB + newCode, raw, { expirationTtl: left });
        } catch (e) {}
        const meta = { size: rec.size, at: rec.at, kind: rec.kind || 'file' };
        await kv.put(KF + newCode, JSON.stringify(rec), { expirationTtl: left, metadata: meta });
        let gets = 0;
        try { gets = Number(await kv.get(KC + code)) || 0; } catch (e) {}
        if (gets) { try { await kv.put(KC + newCode, String(gets), { expirationTtl: left }); } catch (e) {} }
        try { await kv.delete(KM + code); } catch (e) {}
        try { await kv.delete(KF + code); } catch (e) {}
        try { await kv.delete(KB + code); } catch (e) {}
        try { await kv.delete(KC + code); } catch (e) {}
      }
      return ok(res, { code: newCode, oldCode: code });
    }
    return bad(res, 400, '不认识的修改操作');
  }

  /* ---------------- 上传文件（二进制直传，v4.10.5） ----------------
     为什么加这一条：老通道是「FileReader 读成 base64 → 塞进 JSON POST」，
     base64 会让体积 ×4/3，15MB 的文件在 KV 里要占 20MB，离 25MiB 单值上限很近，
     所以老通道只能到 15MB。现在直接把 File 当请求体发过来（Content-Type:
     application/octet-stream），worker 用 arrayBuffer() 接住，KV 里存原始字节 ——
     24MB 的文件就占 24MB，不膨胀。
     元数据单独放一个几百字节的 fm: 小键：
       · 查信息（?meta=1）不用把 24MB 整个读出来；
       · 改名只重写小键，不用重写 24MB 的字节（KV 写次数省着用）。 */
  if (method === 'POST' && action === 'upb') {
    const buf = req.__rawBuf;
    if (!buf || !buf.byteLength) return bad(res, 400, '没有收到文件内容');
    const size = buf.byteLength;
    if (size > MAX_BYTES) {
      return bad(res, 413, '文件太大了（上限 ' + mb(MAX_BYTES) + 'MB）。更大的课件建议放网盘，这里只挂个链接。');
    }
    const name = String(q.name || '未命名文件').slice(0, 120);
    const type = String(q.type || 'application/octet-stream').slice(0, 120);
    const memo = String(q.memo || '').slice(0, 60);
    const at = Date.now();
    /* v4.16.6：带 code 就是「往这个取件码里再加一个文件」，不带就新开一批。
       新开的那一批即使只有一个文件，也走批次结构 —— 单文件多文件同一套，
       以后想再加一个文件不会卡在「这条是老记录」上。 */
    const addCode = String(q.code || '').toUpperCase().trim();
    const addDel = String(q.delKey || '');

    if (addCode) {
      if (!/^[2-9A-HJ-NP-Z]{6}$/.test(addCode)) return bad(res, 400, '取件码格式不对');
      const b = await readBatch(kv, addCode);
      if (!b) return bad(res, 404, '这个取件码不存在或已经过期，重新开始传一次');
      if (b.del && b.del !== addDel) return bad(res, 403, '删除口令不对，不能往这个取件码里加文件');
      if ((b.items || []).length >= MAX_ITEMS) {
        return bad(res, 400, '一个取件码最多放 ' + MAX_ITEMS + ' 个文件，分两次传吧');
      }
      const usage = await kvUsage(kv);
      if (usage.used + size > SOFT_QUOTA) {
        return bad(res, 507,
          '存储快满了（已用 ' + mb(usage.used) + 'MB / ' + mb(SOFT_QUOTA) + 'MB），'
          + '先到「历史」里删掉一些不用的，或者等它们到期自动清掉再传。');
      }
      const item = { id: randStr(4), name, type, size, at };
      try {
        await kv.put(KBI + addCode + ':' + item.id, buf, {
          expirationTtl: batchLeftSec(b),
          metadata: { at, batch: addCode },
        });
        b.items.push(item);
        await putBatch(kv, addCode, b);
      } catch (e) {
        try { await kv.delete(KBI + addCode + ':' + item.id); } catch (e2) {}
        return bad(res, 500, '存不进去：' + (e && e.message ? e.message : '未知错误'));
      }
      return ok(res, {
        code: addCode, delKey: b.del, itemId: item.id, name, size,
        index: b.items.length - 1, count: b.items.length,
        ttl: b.ttl, maxGet: Number(b.maxGet || 0), exp: b.exp,
        owner: b.owner || '未署名', edit: b.edit !== false,
        quota: { used: usage.used + size, cap: SOFT_QUOTA },
      });
    }

    const ttl = normTtl(q.ttl, size);
    const maxGet = normMax(q.maxGet);
    const usage = await kvUsage(kv);
    if (usage.used + size > SOFT_QUOTA) {
      return bad(res, 507,
        '存储快满了（已用 ' + mb(usage.used) + 'MB / ' + mb(SOFT_QUOTA) + 'MB），'
        + '先到「历史」里删掉一些不用的，或者等它们到期自动清掉再传。');
    }

    /* v4.16.7：自定义取件码（至少两位大写字母 + 全库查重）；不填就随机 */
    const custom = String(q.custom || '').toUpperCase().trim();
    let code;
    if (custom) {
      if (!validCustom(custom)) return bad(res, 400, '自定义取件码要 6 位、至少含两位大写字母，且不能是 0 / O / 1 / I / L');
      if (await codeTaken(kv, custom)) return bad(res, 409, '这个取件码已经有人用了，换一个吧');
      code = custom;
    } else {
      code = randStr(6);
    }
    const delKey = randStr(20);
    /* v4.16.7：上传者署名 + 是否允许管理员编辑（edit=0 关闭，默认开） */
    const owner = normOwner(q.owner);
    const edit = String(q.edit || '1') !== '0';
    const item = { id: randStr(4), name, type, size, at };
    const batch = {
      v: 3, kind: 'files', at, exp: at + ttl * 86400000, ttl, maxGet, memo, del: delKey,
      owner, edit, items: [item],
    };
    try {
      await kv.put(KBI + code + ':' + item.id, buf, { expirationTtl: ttl * 86400, metadata: { at, batch: code } });
      await putBatch(kv, code, batch);
    } catch (e) {
      try { await kv.delete(KBI + code + ':' + item.id); } catch (e2) {}
      try { await kv.delete(KBS + code); } catch (e2) {}
      return bad(res, 500, '存不进去：' + (e && e.message ? e.message : '未知错误'));
    }
    return ok(res, {
      code, delKey, itemId: item.id, name, size, index: 0, count: 1,
      ttl, maxGet, exp: batch.exp, owner, edit,
      quota: { used: usage.used + size, cap: SOFT_QUOTA },
    });
  }

  /* ---------------- v4.21.0 管理员分片上传 ----------------
     三步：start（建批次 / 追加项，拿到 code + itemId）→ put（逐片传字节）
           → end（标记这项传完，之后才允许取件）。
     每一步都要管理员令牌；普通用户即使拿到接口也过不了 adminGuard。 */

  /* ① 开一个分片项：新批次（不带 code）或往已有批次追加（带 code+delKey） */
  if (method === 'POST' && action === 'upchunk-start') {
    const me = await adminGuard(req, res);
    if (!me) return;
    let body = {};
    try { body = JSON.parse(req.body || '{}'); } catch (e) { return bad(res, 400, '请求格式不对'); }
    const name = String(body.name || '未命名文件').slice(0, 120);
    const type = String(body.type || 'application/octet-stream').slice(0, 120);
    const total = Math.floor(Number(body.size) || 0);
    const parts = Math.floor(Number(body.parts) || 0);
    if (total <= 0 || parts <= 0 || parts > MAX_PARTS) {
      return bad(res, 400, '分片数量不合法（1~' + MAX_PARTS + ' 片）');
    }
    if (total > CHUNK_SIZE * MAX_PARTS) return bad(res, 413, '文件超过分片通道上限');
    const ttl = normTtl(body.ttl, total);
    const maxGet = normMax(body.maxGet);
    const memo = String(body.memo || '').slice(0, 60);
    const at = Date.now();
    const owner = normOwner(body.owner || (me.displayName || me.username));
    const edit = String(body.edit || '1') !== '0';
    const usage = await kvUsage(kv);
    if (usage.used + total > SOFT_QUOTA) {
      return bad(res, 507,
        '存储快满了（已用 ' + mb(usage.used) + 'MB / ' + mb(SOFT_QUOTA) + 'MB），'
        + '先到「历史」里删掉一些再传。');
    }

    /* 追加到已有批次：只登记一个「还在传」的分片项，字节随后到 */
    const addCode = String(body.code || '').toUpperCase().trim();
    if (addCode) {
      if (!/^[2-9A-HJ-NP-Z]{6}$/.test(addCode)) return bad(res, 400, '取件码格式不对');
      const b = await readBatch(kv, addCode);
      if (!b) return bad(res, 404, '这个取件码不存在或已经过期');
      if (b.del && b.del !== String(body.delKey || '')) return bad(res, 403, '删除口令不对，不能往这个取件码里加文件');
      if ((b.items || []).length >= MAX_ITEMS) {
        return bad(res, 400, '一个取件码最多放 ' + MAX_ITEMS + ' 个文件，分两次传吧');
      }
      const item = {
        id: randStr(4), name, type, size: total, at,
        chunked: true, parts, up: 'open',
      };
      b.items.push(item);
      await putBatch(kv, addCode, b);
      return ok(res, {
        code: addCode, delKey: b.del, itemId: item.id, name, size: total,
        index: b.items.length - 1, count: b.items.length,
        ttl: b.ttl, maxGet: Number(b.maxGet || 0), exp: b.exp,
        owner: b.owner || '未署名', edit: b.edit !== false,
      });
    }

    /* 新批次：自定义码（至少两位大写 + 全库查重）或随机码 */
    const custom = String(body.custom || '').toUpperCase().trim();
    let code;
    if (custom) {
      if (!validCustom(custom)) return bad(res, 400, '自定义取件码要 6 位、至少含两位大写字母');
      if (await codeTaken(kv, custom)) return bad(res, 409, '这个取件码已经有人用了，换一个吧');
      code = custom;
    } else {
      code = randStr(6);
    }
    const delKey = randStr(20);
    const item = {
      id: randStr(4), name, type, size: total, at,
      chunked: true, parts, up: 'open',
    };
    const batch = {
      v: 4, kind: 'files', at, exp: at + ttl * 86400000, ttl, maxGet, memo, del: delKey,
      owner, edit, items: [item],
    };
    await putBatch(kv, code, batch);
    return ok(res, {
      code, delKey, itemId: item.id, name, size: total, index: 0, count: 1,
      ttl, maxGet, exp: batch.exp, owner, edit,
    });
  }

  /* ② 传一片：body 是这一片的原始字节（application/octet-stream） */
  if (method === 'POST' && action === 'upchunk') {
    const me = await adminGuard(req, res);
    if (!me) return;
    const buf = req.__rawBuf;
    if (!buf || !buf.byteLength) return bad(res, 400, '没有收到分片内容');
    if (buf.byteLength > CHUNK_SIZE + 1024) return bad(res, 413, '单片超过 8MB');
    const code = String(q.code || '').toUpperCase().trim();
    const itemId = String(q.item || '');
    const part = Math.floor(Number(q.part));
    if (!/^[2-9A-HJ-NP-Z]{6}$/.test(code) || !itemId || !isFinite(part) || part < 0) {
      return bad(res, 400, '分片参数不对');
    }
    const b = await readBatch(kv, code);
    if (!b) return bad(res, 404, '取件码不存在或已过期');
    const it = (b.items || []).find((x) => String(x.id) === itemId);
    if (!it || !it.chunked) return bad(res, 404, '没有这个分片任务');
    if (part >= Number(it.parts || 0)) return bad(res, 400, '分片序号越界');
    try {
      await kv.put(KPT + code + ':' + itemId + ':' + part, buf, {
        expirationTtl: CHUNK_TTL,
        metadata: { at: it.at || b.at, batch: code },
      });
    } catch (e) {
      return bad(res, 500, '分片没存上：' + (e && e.message ? e.message : '未知错误'));
    }
    return ok(res, { code, itemId, part, size: buf.byteLength });
  }

  /* ③ 收尾：全部片都在了才把 item 标成 done，取件时据此放行 */
  if (method === 'POST' && action === 'upchunk-end') {
    const me = await adminGuard(req, res);
    if (!me) return;
    let body = {};
    try { body = JSON.parse(req.body || '{}'); } catch (e) { return bad(res, 400, '请求格式不对'); }
    const code = String(body.code || '').toUpperCase().trim();
    const itemId = String(body.item || '');
    if (!/^[2-9A-HJ-NP-Z]{6}$/.test(code) || !itemId) return bad(res, 400, '分片参数不对');
    const b = await readBatch(kv, code);
    if (!b) return bad(res, 404, '取件码不存在或已过期');
    const it = (b.items || []).find((x) => String(x.id) === itemId);
    if (!it || !it.chunked) return bad(res, 404, '没有这个分片任务');
    const parts = Number(it.parts || 0);
    /* 逐片确认已在 KV 里（get 带 arrayBuffer，只探存在，不落盘） */
    for (let p = 0; p < parts; p++) {
      let piece = null;
      try { piece = await kv.get(KPT + code + ':' + itemId + ':' + p, 'arrayBuffer'); } catch (e) { piece = null; }
      if (!piece) return bad(res, 409, '第 ' + (p + 1) + ' 片还没到，先把它传完');
    }
    it.up = 'done';
    it.at = it.at || Date.now();
    await putBatch(kv, code, b);
    return ok(res, {
      code, delKey: b.del, itemId, name: it.name, size: it.size, parts,
      count: (b.items || []).length,
    });
  }

  /* ④ 取件前检查某一批里有没有还没传完的分片项：
     有一项 open 就整体拦下，避免对方下到半截文件。 */
  if (method === 'GET' && action === 'chunk-status') {
    const code = String(q.code || '').toUpperCase().trim();
    if (!/^[2-9A-HJ-NP-Z]{6}$/.test(code)) return bad(res, 400, '取件码格式不对');
    const b = await readBatch(kv, code);
    if (!b) return bad(res, 404, '取件码不存在或已过期');
    const pending = (b.items || []).filter((x) => x && x.chunked && x.up !== 'done');
    return ok(res, { code, ready: pending.length === 0, pending: pending.length });
  }

  /* ---------------- 上传（文本 / 老 base64 通道） ---------------- */
  if (method === 'POST' && (action === 'up' || action === 'text')) {
    let body = {};
    try { body = JSON.parse(req.body || '{}'); } catch (e) { return bad(res, 400, '请求格式不对'); }

    const isText = action === 'text' || String(body.kind || '') === 'text';
    const maxGet = normMax(body.maxGet);
    const memo = String(body.memo || '').slice(0, 60);
    const delKey = randStr(20);
    const at = Date.now();
    const owner = normOwner(body.owner);
    const edit = String(body.edit || '1') !== '0';
    let ttl = normTtl(body.ttl);
    let rec = null;

    if (isText) {
      const text = String(body.text || '');
      if (!text.trim()) return bad(res, 400, '文本是空的');
      if (text.length > MAX_TEXT) return bad(res, 413, '文本太长了（上限 2 万字）');
      ttl = normTtl(body.ttl, new TextEncoder().encode(text).length);
      rec = {
        kind: 'text',
        name: String(body.name || ('文本 ' + new Date(at).toLocaleString('zh-CN', { hour12: false }))).slice(0, 120),
        type: 'text/plain; charset=utf-8',
        size: new TextEncoder().encode(text).length,
        text, at, exp: at + ttl * 86400000, del: delKey, ttl, maxGet, memo, owner, edit,
      };
    } else {
      const name = String(body.name || '未命名文件').slice(0, 120);
      const type = String(body.type || 'application/octet-stream').slice(0, 120);
      const b64 = String(body.data || '');
      if (!b64) return bad(res, 400, '没有收到文件内容');

      /* base64 长度 → 原始字节数（粗略，够用来卡上限） */
      const approx = Math.floor(b64.length * 3 / 4);
      if (approx > MAX_BYTES_LEGACY) {
        return bad(res, 413, '文件太大了（老通道上限 15MB）。请刷新页面重试，新通道可以到 24MB。');
      }
      ttl = normTtl(body.ttl, approx);
      rec = {
        kind: 'file',
        name, type, size: approx, at, exp: at + ttl * 86400000,
        del: delKey, ttl, maxGet, memo, b64, owner, edit,
      };
    }

    /* v4.9.2：传之前先看一眼还剩多少地方 —— 满了就明说，别等 KV 写失败 */
    const usage = await kvUsage(kv);
    if (usage.used + rec.size > SOFT_QUOTA) {
      return bad(res, 507,
        '存储快满了（已用 ' + mb(usage.used) + 'MB / ' + mb(SOFT_QUOTA) + 'MB），'
        + '先到「历史」里删掉一些不用的，或者等它们 3 天到期自动清掉再传。');
    }

    /* v4.16.7：文本 / 老通道也支持自定义码 */
    const custom = String(body.custom || '').toUpperCase().trim();
    let code;
    if (custom) {
      if (!validCustom(custom)) return bad(res, 400, '自定义取件码要 6 位、至少含两位大写字母');
      if (await codeTaken(kv, custom)) return bad(res, 409, '这个取件码已经有人用了，换一个吧');
      code = custom;
    } else {
      code = randStr(6);
    }
    try {
      await kv.put('f:' + code, JSON.stringify(rec), {
        expirationTtl: ttl * 86400,
        /* size/at/kind 放进 metadata：list 时不用读值就知道占了多少 */
        metadata: { size: rec.size, at: rec.at, kind: rec.kind },
      });
    } catch (e) {
      return bad(res, 500, '存不进去：' + (e && e.message ? e.message : '未知错误'));
    }
    return ok(res, {
      code, delKey, kind: rec.kind, name: rec.name,
      size: rec.size, ttl, maxGet, exp: rec.exp, owner, edit,
      quota: { used: usage.used + rec.size, cap: SOFT_QUOTA },
    });
  }

  /* ---------------- 删除 ---------------- */
  if (method === 'POST' && action === 'del') {
    let body = {};
    try { body = JSON.parse(req.body || '{}'); } catch (e) { return bad(res, 400, '请求格式不对'); }
    const code = String(body.code || '').toUpperCase().trim();
    const delKey = String(body.delKey || '');
    if (!code || !delKey) return bad(res, 400, '缺少取件码或删除口令');
    /* v4.16.6：批次（一个码挂多个文件）—— 删一次连里面的文件字节一起清 */
    const delBatch = await readBatch(kv, code);
    if (delBatch) {
      if (delBatch.del && delBatch.del !== delKey) return bad(res, 403, '删除口令不对');
      await dropBatch(kv, code);
      return ok(res, { deleted: true, count: (delBatch.items || []).length });
    }
    /* v4.10.5：新记录（fm: + b:） */
    const metaRaw = await kv.get(KM + code);
    if (metaRaw) {
      let m = null;
      try { m = JSON.parse(metaRaw); } catch (e) { m = null; }
      if (m && m.del && m.del !== delKey) return bad(res, 403, '删除口令不对');
      await kv.delete(KM + code);
      try { await kv.delete(KB + code); } catch (e) {}
      try { await kv.delete(KC + code); } catch (e) {}
      return ok(res, { deleted: true });
    }
    const raw = await kv.get(KF + code);
    if (!raw) return ok(res, { deleted: true, already: true });
    let rec = null;
    try { rec = JSON.parse(raw); } catch (e) { rec = null; }
    if (rec && rec.del && rec.del !== delKey) return bad(res, 403, '删除口令不对');
    await kv.delete(KF + code);
    try { await kv.delete(KC + code); } catch (e) {}
    return ok(res, { deleted: true });
  }

  /* ---------------- 改名 ---------------- */
  if (method === 'POST' && action === 'ren') {
    let body = {};
    try { body = JSON.parse(req.body || '{}'); } catch (e) { return bad(res, 400, '请求格式不对'); }
    const code = String(body.code || '').toUpperCase().trim();
    const delKey = String(body.delKey || '');
    const name = String(body.name || '').trim().slice(0, 120);
    if (!code || !delKey) return bad(res, 400, '缺少取件码或删除口令');
    if (!name) return bad(res, 400, '新名字是空的');
    /* v4.16.6：批次里逐个文件改名（带 id）；只挂一个文件时可以不带 */
    const renBatch = await readBatch(kv, code);
    if (renBatch) {
      if (renBatch.del && renBatch.del !== delKey) return bad(res, 403, '删除口令不对');
      const items = renBatch.items || [];
      const wantId = String(body.id || '');
      let target = null;
      if (wantId) target = items.find((x) => String(x.id) === wantId) || null;
      else if (items.length === 1) target = items[0];
      if (!target) return bad(res, 400, '这个取件码里有多个文件，要指明改哪一个');
      target.name = name;
      try { await putBatch(kv, code, renBatch); }
      catch (e) { return bad(res, 500, '改名没存上：' + (e && e.message ? e.message : '')); }
      return ok(res, { code, id: target.id, name });
    }
    /* v4.10.5：新记录的元数据在 fm: 小键里 —— 改名只用重写几百字节，
       不用把 24MB 的文件字节再读一遍再写一遍（KV 写次数省着用）。 */
    const metaRaw = await kv.get(KM + code);
    if (metaRaw) {
      let m = null;
      try { m = JSON.parse(metaRaw); } catch (e) { return bad(res, 500, '记录损坏'); }
      if (m.del && m.del !== delKey) return bad(res, 403, '删除口令不对');
      m.name = name;
      const left = Math.max(60, Math.floor((m.exp - Date.now()) / 1000));
      try {
        await kv.put(KM + code, JSON.stringify(m), {
          expirationTtl: left,
          metadata: { size: m.size, at: m.at, kind: m.kind },
        });
      } catch (e) { return bad(res, 500, '改名没存上：' + (e && e.message ? e.message : '')); }
      return ok(res, { code, name });
    }
    const raw = await kv.get(KF + code);
    if (!raw) return bad(res, 404, '取件码不存在或已过期');
    let rec = null;
    try { rec = JSON.parse(raw); } catch (e) { return bad(res, 500, '记录损坏'); }
    if (rec.del && rec.del !== delKey) return bad(res, 403, '删除口令不对');
    rec.name = name;
    const left = Math.max(60, Math.floor((rec.exp - Date.now()) / 1000));
    try {
      await kv.put(KF + code, JSON.stringify(rec), {
        expirationTtl: left,
        metadata: { size: rec.size, at: rec.at, kind: rec.kind },
      });
    }
    catch (e) { return bad(res, 500, '改名没存上：' + (e && e.message ? e.message : '')); }
    return ok(res, { code, name });
  }

  /* ---------------- 剩余容量（面板上那行小字用） ---------------- */
  if (method === 'GET' && action === 'quota') {
    const u = await kvUsage(kv);
    return ok(res, { used: u.used, cap: u.cap, count: u.n, maxTtl: DEFAULT_TTL });
  }

  /* ---------------- 取件（v4.16.6 新增） ----------------
     以前「查一下」走的是 ?meta=1（不计数），真正的计数发生在下载那一刻。
     一次要取好几个文件时，那样会变成「每下一个扣一次」，设了 2 次就只能下两个文件。
     现在取件这一步就把这一批算一次，并给一张票据：拿着票据在同一批里挨个下载，
     不再重复扣次数。老的单文件记录仍按原来的口径（下载时计数）。 */
  if (method === 'GET' && action === 'pick') {
    const pc = String(q.code || '').toUpperCase().trim();
    if (!pc) return bad(res, 400, '缺少取件码');
    if (!/^[2-9A-HJ-NP-Z]{6}$/.test(pc)) return bad(res, 400, '取件码格式不对（6 位，不含 0 O 1 I L）');

    const pb = await readBatch(kv, pc);
    if (pb) {
      const items = pb.items || [];
      const maxGet = Number(pb.maxGet || 0);
      let gets = 0;
      try { gets = Number(await kv.get(KBC + pc)) || 0; } catch (e) { gets = 0; }
      if (maxGet && gets >= maxGet) {
        await dropBatch(kv, pc);
        return bad(res, 410, '这个取件码的取用次数已经用完了');
      }
      /* 不限次数时不落计数键：每次点「查一下」都写一次，KV 写额度很快就见底了 */
      if (maxGet) {
        try { await kv.put(KBC + pc, String(gets + 1), { expirationTtl: batchLeftSec(pb) }); } catch (e) {}
        gets += 1;
      }
      /* v4.21.0：有分片项还没传完 → 告诉前端「稍等」，这一批先不放行下载，
         免得对方拿到半截文件。计数/票据也不发，等传完再说。 */
      const pending = items.filter((x) => x && x.chunked && x.up !== 'done');
      if (pending.length) {
        return ok(res, {
          code: pc, kind: 'files', count: items.length, items,
          ttl: pb.ttl, exp: pb.exp, at: pb.at, memo: pb.memo || '',
          maxGet, gets, left: maxGet ? Math.max(0, maxGet - gets) : null,
          ticket: '', ready: false, pending: pending.length,
        });
      }
      let tk = '';
      try { tk = String(await kv.get(KBT + pc) || ''); } catch (e) { tk = ''; }
      if (!tk) {
        tk = randStr(16);
        try {
          await kv.put(KBT + pc, tk, { expirationTtl: Math.min(7200, batchLeftSec(pb)) });
        } catch (e) { tk = ''; }
      }
      return ok(res, {
        code: pc, kind: 'files', count: items.length, items,
        ttl: pb.ttl, exp: pb.exp, at: pb.at, memo: pb.memo || '',
        maxGet, gets, left: maxGet ? Math.max(0, maxGet - gets) : null,
        ticket: tk, ready: true,
      });
    }

    /* 老记录（单件 / 文本）：不在这里计数，交给下载那一刻，口径保持不变 */
    let old = null;
    const om = await kv.get(KM + pc);
    if (om) { try { old = JSON.parse(om); } catch (e) { old = null; } }
    if (!old) {
      const or = await kv.get(KF + pc);
      if (!or) return bad(res, 404, '取件码不存在或已过期');
      try { old = JSON.parse(or); } catch (e) { return bad(res, 500, '记录损坏'); }
    }
    if (!old) return bad(res, 404, '取件码不存在或已过期');
    let gets = 0;
    try { gets = Number(await kv.get(KC + pc)) || 0; } catch (e) { gets = 0; }
    const maxGet = Number(old.maxGet || 0);
    if (maxGet && gets >= maxGet) {
      try { await kv.delete(KC + pc); } catch (e) {}
      return bad(res, 410, '这个取件码的取用次数已经用完了');
    }
    return ok(res, {
      code: pc, kind: old.kind || 'file',
      items: [{ id: '', name: old.name, type: old.type, size: old.size, at: old.at }],
      count: 1, ttl: old.ttl, exp: old.exp, at: old.at, memo: old.memo || '',
      maxGet, gets, left: maxGet ? Math.max(0, maxGet - gets) : null,
      ticket: '',
      text: (old.kind === 'text') ? String(old.text || '') : '',
    });
  }

  /* ---------------- 查询 / 下载 ---------------- */
  const code = String(q.code || '').toUpperCase().trim();
  if (!code) return bad(res, 400, '缺少取件码');
  if (!/^[2-9A-HJ-NP-Z]{6}$/.test(code)) return bad(res, 400, '取件码格式不对（6 位，不含 0 O 1 I L）');

  /* v4.16.6：批次优先 —— 一个码下面可能挂着好几个文件 */
  const dlb = await readBatch(kv, code);
  if (dlb) {
    const items = dlb.items || [];
    const maxGet = Number(dlb.maxGet || 0);
    let gets = 0;
    try { gets = Number(await kv.get(KBC + code)) || 0; } catch (e) { gets = 0; }

    if (q.meta === '1' || q.meta === 'true') {
      /* 顺带给一份 name / size（第一个文件的名字与整批总大小）：
         浏览器里还留着旧版页面时，它只看这两个字段，至少不会显示空白 */
      const first = items[0] || {};
      return ok(res, {
        code, kind: 'files', count: items.length, items,
        name: first.name || '', size: batchTotal(dlb),
        ttl: dlb.ttl, exp: dlb.exp, memo: dlb.memo || '',
        maxGet, gets, left: maxGet ? Math.max(0, maxGet - gets) : null,
      });
    }

    const tk = String(q.tk || '');
    let cur = '';
    try { cur = String(await kv.get(KBT + code) || ''); } catch (e) { cur = ''; }
    const withTicket = !!(tk && cur && tk === cur);
    if (!withTicket) {
      if (maxGet && gets >= maxGet) {
        await dropBatch(kv, code);
        return bad(res, 410, '这个取件码的取用次数已经用完了');
      }
      if (maxGet) {
        try { await kv.put(KBC + code, String(gets + 1), { expirationTtl: batchLeftSec(dlb) }); } catch (e) {}
        gets += 1;
      }
    }
    /* 没有票据就现发一张，塞进列表页的每个下载链接里 */
    let myTk = cur;
    if (!myTk) {
      myTk = randStr(16);
      try {
        await kv.put(KBT + code, myTk, { expirationTtl: Math.min(7200, batchLeftSec(dlb)) });
      } catch (e) { myTk = ''; }
    }

    const wantId = String(q.id || '');
    let target = null;
    if (wantId) target = items.find((x) => String(x.id) === wantId) || null;
    else if (items.length === 1) target = items[0];
    if (wantId && !target) return bad(res, 404, '这个文件不在这一批里');

    /* 一批多个文件、又没指明哪一个 → 给一页列表，挨个点 */
    if (!target) {
      res.statusCode = 200;
      res.setHeader('Content-Type', 'text/html; charset=utf-8');
      res.setHeader('Cache-Control', 'private, max-age=0, no-store');
      res.end(batchPage(code, dlb, myTk));
      return;
    }

    /* v4.21.0：分片项 —— 按序号把 8 MB 一片拼成流式响应。
       用 ReadableStream 逐片吐，Worker 内存只占一片，256MB 文件也不会爆。
       直接下载链接绕过 pick，所以这里再挡一次「还没传完」。 */
    if (target.chunked) {
      if (target.up !== 'done') {
        return bad(res, 409, '这个文件还在上传中，等对方传完再取');
      }
      const parts = Number(target.parts || 0);
      let pieceAt = 0;
      const pieceStream = new ReadableStream({
        async pull(ctrl) {
          /* 一次性把余下片都读进来也行，但一片一片 pull 最省内存 */
          try {
            const buf = await kv.get(KPT + code + ':' + target.id + ':' + pieceAt, 'arrayBuffer');
            if (!buf) { ctrl.error(new Error('分片丢失')); return; }
            ctrl.enqueue(buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf);
            pieceAt++;
            if (pieceAt >= parts) ctrl.close();
          } catch (e) {
            ctrl.error(e);
          }
        },
      });
      res.statusCode = 200;
      res.setHeader('Content-Type', /^(image|application\/pdf|audio\/|video\/)/i.test(String(target.type || ''))
        ? String(target.type) : 'application/octet-stream');
      res.setHeader('Content-Disposition', cdHeader(target.name || '文件'));
      /* 分片项 size 记的是总大小，直接拿来当 Content-Length，浏览器进度条才准 */
      res.setHeader('Content-Length', String(Number(target.size) || 0));
      res.setHeader('Cache-Control', 'private, max-age=0, no-store');
      res.setHeader('X-Content-Type-Options', 'nosniff');
      res.end(pieceStream);
      return;
    }

    let bytes = null;
    try {
      const buf = await kv.get(KBI + code + ':' + target.id, 'arrayBuffer');
      if (buf) bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf;
    } catch (e) { bytes = null; }
    if (!bytes) return bad(res, 404, '文件内容已经过期了，让对方重新发一次');
    res.statusCode = 200;
    res.setHeader('Content-Type', /^(image|application\/pdf|audio|video)\//i.test(String(target.type || ''))
      ? String(target.type) : 'application/octet-stream');
    /* 文件名用改过之后的那个 */
    res.setHeader('Content-Disposition', cdHeader(target.name || '文件'));
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Cache-Control', 'private, max-age=0, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(bytes);
    return;
  }

  /* v4.10.5：新记录先看 fm:（元数据小键），没有再回落到老的 f: */
  let rec = null;
  const metaRaw = await kv.get(KM + code);
  if (metaRaw) {
    try { rec = JSON.parse(metaRaw); } catch (e) { rec = null; }
  }
  if (!rec) {
    const raw = await kv.get(KF + code);
    if (!raw) return bad(res, 404, '取件码不存在或已过期');
    try { rec = JSON.parse(raw); } catch (e) { rec = null; }
  }
  if (!rec) return bad(res, 404, '取件码不存在或已过期');
  if (rec.kind !== 'text' && !rec.b64 && !metaRaw) return bad(res, 404, '这个取件码的内容已经失效');

  const maxGet = Number(rec.maxGet || 0);
  let gets = 0;
  try { gets = Number(await kv.get(KC + code)) || 0; } catch (e) { gets = 0; }

  /* 只查信息，不下载也不计数 */
  if (q.meta === '1' || q.meta === 'true') {
    return ok(res, {
      code,
      kind: rec.kind || 'file',
      name: rec.name,
      type: rec.type,
      size: rec.size,
      at: rec.at,
      exp: rec.exp,
      memo: rec.memo || '',
      maxGet, gets,
      left: maxGet ? Math.max(0, maxGet - gets) : null,
      /* 纯文本直接回内容，取件页里能看能复制（2 万字以内，够用） */
      text: (rec.kind === 'text') ? String(rec.text || '') : '',
    });
  }

  /* 「取满次数就作废」要同时清掉新旧两套键 */
  async function dropAll() {
    try { await kv.delete(KM + code); } catch (e) {}
    try { await kv.delete(KB + code); } catch (e) {}
    try { await kv.delete(KF + code); } catch (e) {}
    try { await kv.delete(KC + code); } catch (e) {}
  }

  if (maxGet && gets >= maxGet) {
    await dropAll();
    return bad(res, 410, '这个取件码的取用次数已经用完了');
  }

  /* 计数 +1（单独一个短键，避免每次下载都重写整份文件） */
  try {
    const n = gets + 1;
    const leftTtl = Math.max(60, Math.floor((rec.exp - Date.now()) / 1000));
    await kv.put(KC + code, String(n), { expirationTtl: leftTtl });
    if (maxGet && n >= maxGet) {
      /* 取满了：把原件删掉，取件码立即作废（这次下载照常给） */
      await dropAll();
    }
  } catch (e) { /* 计数失败不影响这次下载 */ }

  /* 纯文本：直接按 txt 下载；?inline=1 时当纯文本显示（手机上方便看） */
  if (rec.kind === 'text') {
    const text = String(rec.text || '');
    const bytes = new TextEncoder().encode(text);
    res.statusCode = 200;
    res.setHeader('Content-Type', q.inline === '1' ? 'text/plain; charset=utf-8' : 'application/octet-stream');
    if (q.inline !== '1') res.setHeader('Content-Disposition', cdHeader((rec.name || '文本') + '.txt'));
    res.setHeader('Content-Length', String(bytes.length));
    res.setHeader('Cache-Control', 'private, max-age=0, no-store');
    res.setHeader('X-Content-Type-Options', 'nosniff');
    res.end(bytes);
    return;
  }

  /* 真下载：二进制直出，绝不按网页渲染 */
  let bytes = null;
  if (!rec.b64) {
    try {
      const buf = await kv.get(KB + code, 'arrayBuffer');
      if (buf) bytes = buf instanceof ArrayBuffer ? new Uint8Array(buf) : buf;
    } catch (e) { bytes = null; }
    if (!bytes) return bad(res, 404, '文件内容已经过期了，让对方重新发一次');
  } else {
    try { bytes = base64ToBytes(rec.b64); } catch (e) { return bad(res, 500, '文件解码失败'); }
  }
  res.statusCode = 200;
  /* 类型按上传时记的走：图片在浏览器里能直接预览，其他一律按下载处理 */
  res.setHeader('Content-Type', /^(image|application\/pdf|audio|video)\//i.test(String(rec.type || ''))
    ? String(rec.type) : 'application/octet-stream');
  res.setHeader('Content-Disposition', cdHeader(rec.name));
  res.setHeader('Content-Length', String(bytes.length));
  res.setHeader('Cache-Control', 'private, max-age=0, no-store');
  res.setHeader('X-Content-Type-Options', 'nosniff');
  res.end(bytes);
}
