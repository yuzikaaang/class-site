/* v4.21.0 专项：管理员分片上传（upchunk-start / upchunk / upchunk-end）
 * 用 mock KV 直接跑 api/files.js 的 handler，不碰线上数据。
 * 覆盖：普通用户被拦 / 分片落 KPT 键 / 未传完取件被拦 / 传完后能取 /
 *       流式下载把各片拼回原文 / 删批次时片键一起清。 */
import handler from '../api/files.js';

let pass = 0, fail = 0;
const ok = (name, cond, extra) => {
  if (cond) { pass++; console.log('  ✓ ' + name); }
  else { fail++; console.log('  ✗ ' + name + '  ' + JSON.stringify(extra === undefined ? '' : extra)); }
};

class MockKV {
  constructor() { this.m = new Map(); }
  async get(key, type) {
    const v = this.m.get(key);
    if (!v) return null;
    if (v.expAt && v.expAt < Date.now()) return null;
    if (type === 'arrayBuffer') return v.buf ? v.buf.buffer.slice(v.buf.byteOffset, v.buf.byteOffset + v.buf.byteLength) : null;
    return v.val == null ? null : v.val;
  }
  async put(key, value, opts = {}) {
    const rec = { metadata: opts.metadata || null };
    if (value instanceof Uint8Array || value instanceof ArrayBuffer) {
      rec.buf = value instanceof Uint8Array ? value : new Uint8Array(value);
      rec.val = '';
    } else if (value && typeof value.getReader === 'function') {
      /* ReadableStream：这里不会被 put，仅防御 */
      rec.buf = new Uint8Array(); rec.val = '';
    } else {
      rec.val = String(value); rec.buf = null;
    }
    if (opts.expirationTtl) rec.expAt = Date.now() + opts.expirationTtl * 1000;
    this.m.set(key, rec);
  }
  async delete(key) { this.m.delete(key); }
  async list({ prefix = '', limit = 1000 } = {}) {
    const keys = [];
    for (const [k, v] of this.m) {
      if (v.expAt && v.expAt < Date.now()) continue;
      if (k.startsWith(prefix)) keys.push({ name: k, metadata: v.metadata });
      if (keys.length >= limit) break;
    }
    return { keys, list_complete: true };
  }
}
function mkRes() {
  const state = { statusCode: 200, headers: {}, body: null };
  const res = {
    get statusCode() { return state.statusCode; }, set statusCode(v) { state.statusCode = v; },
    setHeader(k, v) { state.headers[String(k).toLowerCase()] = v; },
    getHeader(k) { return state.headers[String(k).toLowerCase()]; },
    end(b) { state.body = b; return res; },
  };
  return { res, state };
}
async function call(kv, { method = 'GET', query = {}, buf = null, jsonBody = null, testAdmin = true } = {}) {
  const req = {
    method, query, headers: {}, body: jsonBody ? JSON.stringify(jsonBody) : '',
    __rawBuf: buf, __env: { SITE_KV: kv, ...(testAdmin ? { TEST_ADMIN: true } : {}) },
  };
  const { res, state } = mkRes();
  await handler(req, res);
  let json = null;
  if (typeof state.body === 'string') { try { json = JSON.parse(state.body); } catch (e) { json = null; } }
  return { status: state.statusCode, headers: state.headers, body: state.body, json };
}
/* 把 mock 里的 ReadableStream 收集成 Buffer */
async function drain(stream) {
  const r = stream.getReader();
  const chunks = [];
  for (;;) { const { done, value } = await r.read(); if (done) break; chunks.push(value); }
  const total = chunks.reduce((s, c) => s + c.length, 0);
  const out = new Uint8Array(total); let at = 0;
  for (const c of chunks) { out.set(c, at); at += c.length; }
  return out;
}
const enc = new TextEncoder();
const dec = new TextDecoder();

console.log('== v4.21.0 管理员分片上传 ==');
const kv = new MockKV();

/* ① 普通用户走分片通道被拒 */
{
  const r = await call(kv, { method: 'POST', query: { action: 'upchunk-start' },
    jsonBody: { name: 'x.bin', size: 100, parts: 1 }, testAdmin: false });
  ok('普通用户不能开分片上传', r.status === 401 || r.status === 403, r.status);
}

/* ② 管理员开一个 3 片的任务 */
let code, delKey, itemId;
{
  const r = await call(kv, { method: 'POST', query: { action: 'upchunk-start' },
    jsonBody: { name: '大文件.bin', type: 'text/plain', size: 30, parts: 3, ttl: 3, maxGet: 0, owner: '管理员' } });
  ok('开任务成功', r.status === 200 && r.json && r.json.ok && /^[2-9A-HJ-NP-Z]{6}$/.test(r.json.code), { s: r.status, j: r.json });
  code = r.json.code; delKey = r.json.delKey; itemId = r.json.itemId;
  const raw = await kv.get('fbs:' + code);
  const b = JSON.parse(raw);
  ok('批次里这个 item 标记为分片且未传完',
    b.items[0].chunked === true && b.items[0].parts === 3 && b.items[0].up === 'open'
    && b.items[0].size === 30, b.items[0]);
}

/* ③ 还没传完，取件被拦 */
{
  const r = await call(kv, { query: { action: 'pick', code } });
  ok('未传完时取件 ready=false', r.status === 200 && r.json.ready === false && r.json.pending === 1, r.json);
}

/* ④ 逐片上传 */
{
  const pieces = ['AAA', 'BBB', 'CCC'];
  for (let p = 0; p < 3; p++) {
    const r = await call(kv, { method: 'POST', query: { action: 'upchunk', code, item: itemId, part: String(p) }, buf: enc.encode(pieces[p]) });
    ok('第 ' + (p + 1) + ' 片上传成功', r.status === 200 && r.json.ok, r.json);
  }
  ok('三片都落在 KPT 键上',
    (await kv.get('kpt:' + code + ':' + itemId + ':0', 'arrayBuffer')) !== null
    && (await kv.get('kpt:' + code + ':' + itemId + ':2', 'arrayBuffer')) !== null);
}

/* ⑤ 收尾标记 done */
{
  const r = await call(kv, { method: 'POST', query: { action: 'upchunk-end' }, jsonBody: { code, item: itemId } });
  ok('收尾成功', r.status === 200 && r.json.ok, r.json);
  const b = JSON.parse(await kv.get('fbs:' + code));
  ok('item 变成 done', b.items[0].up === 'done', b.items[0]);
}

/* ⑥ 取件放行 + 流式下载拼回原文 */
{
  const pick = await call(kv, { query: { action: 'pick', code } });
  ok('传完后取件 ready=true', pick.status === 200 && pick.json.ready === true && pick.json.ticket, pick.json);
  const dl = await call(kv, { query: { action: 'download', code, id: itemId } });
  ok('下载给的是流', dl.status === 200 && dl.body && typeof dl.body.getReader === 'function', { s: dl.status, t: typeof dl.body });
  const bytes = await drain(dl.body);
  ok('下载把三片拼回原文', dec.decode(bytes) === 'AAABBBCCC', dec.decode(bytes));
  ok('Content-Length 等于总大小', dl.headers['content-length'] === '30', dl.headers['content-length']);
}

/* ⑦ 删除批次时片键一起清 */
{
  const r = await call(kv, { method: 'POST', query: { action: 'del' }, jsonBody: { code, delKey } });
  ok('删除成功', r.status === 200 && r.json.ok, r.json);
  ok('片键清空',
    (await kv.get('kpt:' + code + ':' + itemId + ':0', 'arrayBuffer')) === null
    && (await kv.get('kpt:' + code + ':' + itemId + ':2', 'arrayBuffer')) === null);
}

console.log('\n通过 ' + pass + ' / ' + (pass + fail));
process.exit(fail ? 1 : 0);
