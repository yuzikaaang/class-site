#!/usr/bin/env node
/* ============================================================================
 * ClassSite 本地服务端（local-server/server.mjs）
 * ----------------------------------------------------------------------------
 * 用途（站主 2026-12-31）：
 *   在同一台设备（班级电脑 / 测试电脑）上提供一个低延迟的本地 API 端口，
 *   让网页（大屏点名）与 ClassSiteHub 插件之间的朗读 / 推送走本机回环，
 *   不必绕云端；同时可经本机 SSE 把云端远程指令即时推给本机页面。
 *
 * 形态：零依赖 Node.js（>= 18）单文件服务，只绑 127.0.0.1，默认端口 47660。
 *
 * 接口一览：
 *   GET  /health          服务状态 + 插件探测结果（公开只读，不含隐私）
 *   POST /speak           转发朗读给插件本地 /speak（47653 → 47654 → 47655）
 *   GET  /events          SSE 事件流（hello / message / command / command-cancel）
 *   POST /push            本机推送：向所有 SSE 连接广播一条消息
 *   GET  /                本机状态页（查看状态、朗读测试、推送测试）
 *
 * 可选「云端桥接」（默认关闭，需显式给令牌才启用）：
 *   每 2 秒拉一次 GET /api/commands（Bearer 插件令牌 + X-Signature HMAC 校验），
 *   把新指令经 SSE 即时推给本机页面；加 --voice 时对带语音的通知同时转发 /speak。
 *
 * 配置优先级：命令行参数 > 环境变量 > local-server/config.json > 默认值
 *   --port N                本地端口（0 = 随机空闲端口，默认 47660）
 *   --plugin-ports a,b,c    插件本地端口候选（默认 47653,47654,47655）
 *   --origins a,b           额外允许的网页来源（默认含 https://yuzikaaang.github.io）
 *   --cloud URL             启用云端桥接：云端 API 基址
 *   --token TOKEN           云端桥接：插件令牌（COMMANDS_READ_TOKEN）
 *   --hmac KEY              云端桥接：响应验签密钥（COMMANDS_HMAC_KEY）
 *   --interval MS           云端桥接轮询间隔（默认 2000，最小 1000）
 *   --voice                 云端桥接：带语音的通知立即转发插件朗读
 *   --state-file PATH       云端桥接去重状态文件（默认 local-server/.state.json）
 * 环境变量：CLASS_LOCAL_PORT / CLASS_PLUGIN_PORTS / CLASS_ORIGINS /
 *           CLASS_CLOUD_BASE / CLASS_CLOUD_TOKEN / CLASS_CLOUD_HMAC /
 *           CLASS_BRIDGE_MS / CLASS_BRIDGE_VOICE / CLASS_BRIDGE_STATE
 *
 * 安全：只绑 127.0.0.1；拒绝白名单外的 Origin；POST 体积 ≤ 8KB；朗读文本 1–120 字；
 *       不代理任意 URL，不执行命令，不读写业务数据。
 * ========================================================================= */

import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';

const VERSION = '1.0.0';
const SERVICE = 'ClassSiteLocal';
const DIR = path.dirname(fileURLToPath(import.meta.url));
const SITE_ORIGIN_DEFAULT = 'https://yuzikaaang.github.io';
const MAX_BODY = 8 * 1024;          /* 8KB：与插件 /speak 口径一致 */
const MAX_TEXT = 120;               /* 朗读文本 1–120 字 */
const TZ_OFFSET_MS = 8 * 3600 * 1000;

/* ---------------- 参数 ---------------- */
function parseArgs(argv) {
  const out = { _: [] };
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i];
    if (a === '--voice') { out.voice = true; continue; }
    if (a === '--strict-origins') { out.strictOrigins = true; continue; }
    if (a.startsWith('--')) {
      const k = a.slice(2);
      const v = (i + 1 < argv.length && !argv[i + 1].startsWith('--')) ? argv[++i] : '1';
      out[k] = v;
    } else out._.push(a);
  }
  return out;
}
const ARGS = parseArgs(process.argv.slice(2));
const ENV = process.env;

function loadFileConfig() {
  const p = ARGS.config || path.join(DIR, 'config.json');
  try {
    if (!fs.existsSync(p)) return {};
    const j = JSON.parse(fs.readFileSync(p, 'utf8'));
    return (j && typeof j === 'object') ? j : {};
  } catch (e) {
    console.warn('[local-server] 读取配置失败，已忽略 config.json：' + e.message);
    return {};
  }
}
const FILE_CFG = loadFileConfig();

function pick(...vals) {
  for (const v of vals) {
    if (v !== undefined && v !== null && v !== '') return v;
  }
  return '';
}
function intOf(v, def) {
  const n = parseInt(String(v), 10);
  return Number.isFinite(n) ? n : def;
}
function listOf(v, def) {
  if (Array.isArray(v)) return v.map((x) => String(x).trim()).filter(Boolean);
  if (typeof v === 'string' && v.trim()) return v.split(',').map((x) => x.trim()).filter(Boolean);
  return def.slice();
}

const PORT = Math.max(0, Math.min(65535, intOf(pick(ARGS.port, ENV.CLASS_LOCAL_PORT, FILE_CFG.port), 47660)));
const PLUGIN_PORTS = listOf(pick(ARGS['plugin-ports'], ENV.CLASS_PLUGIN_PORTS, FILE_CFG.pluginPorts), [47653, 47654, 47655])
  .map((x) => parseInt(x, 10)).filter((n) => n > 0 && n < 65536);
const EXTRA_ORIGINS = listOf(pick(ARGS.origins, ENV.CLASS_ORIGINS, FILE_CFG.origins), []);
const ORIGINS = Array.from(new Set([SITE_ORIGIN_DEFAULT].concat(EXTRA_ORIGINS)));
const SITE_ORIGIN = ORIGINS[0];
const STRICT_ORIGINS = !!ARGS.strictOrigins;
const CLOUD_CFG = {
  base: String(pick(ARGS.cloud, ENV.CLASS_CLOUD_BASE, (FILE_CFG.cloud && FILE_CFG.cloud.base), '')).replace(/\/+$/, ''),
  token: String(pick(ARGS.token, ENV.CLASS_CLOUD_TOKEN, (FILE_CFG.cloud && FILE_CFG.cloud.token), '')),
  hmac: String(pick(ARGS.hmac, ENV.CLASS_CLOUD_HMAC, (FILE_CFG.cloud && FILE_CFG.cloud.hmac), '')),
  interval: Math.max(1000, intOf(pick(ARGS.interval, ENV.CLASS_BRIDGE_MS, (FILE_CFG.cloud && FILE_CFG.cloud.interval)), 2000)),
  voice: !!(ARGS.voice || /^(1|true|yes)$/i.test(String(ENV.CLASS_BRIDGE_VOICE || (FILE_CFG.cloud && FILE_CFG.cloud.voice) || ''))),
  stateFile: String(pick(ARGS['state-file'], ENV.CLASS_BRIDGE_STATE, (FILE_CFG.cloud && FILE_CFG.cloud.stateFile), path.join(DIR, '.state.json'))),
};

/* ---------------- 小工具 ---------------- */
const pad2 = (n) => String(n).padStart(2, '0');
function iso8(d) {
  const base = (d instanceof Date) ? d : new Date(d);
  const t = new Date(base.getTime() + TZ_OFFSET_MS);
  return t.getUTCFullYear() + '-' + pad2(t.getUTCMonth() + 1) + '-' + pad2(t.getUTCDate())
    + 'T' + pad2(t.getUTCHours()) + ':' + pad2(t.getUTCMinutes()) + ':' + pad2(t.getUTCSeconds()) + '+08:00';
}
function stamp(d) {
  const t = new Date(d.getTime() + TZ_OFFSET_MS);
  return pad2(t.getUTCMonth() + 1) + '-' + pad2(t.getUTCDate()) + ' ' + pad2(t.getUTCHours()) + ':' + pad2(t.getUTCMinutes()) + ':' + pad2(t.getUTCSeconds());
}
function log(tag, msg) {
  console.log('[' + stamp(new Date()) + '] ' + tag + ' ' + msg);
}
function safeEq(a, b) {
  const A = Buffer.from(String(a || ''));
  const B = Buffer.from(String(b || ''));
  if (A.length !== B.length || !A.length) return false;
  try { return crypto.timingSafeEqual(A, B); } catch (e) { return false; }
}
function textLen(s) {
  return Array.from(String(s || '')).length;
}

/* ---------------- 来源白名单 ---------------- */
function originAllowed(origin) {
  if (!origin) return !STRICT_ORIGINS;
  if (ORIGINS.indexOf(origin) >= 0) return true;
  /* 本机页面（开发 / 状态页）默认放行；--strict-origins 时只认显式白名单 */
  if (STRICT_ORIGINS) return false;
  return /^http:\/\/(localhost|127\.0\.0\.1)(:\d+)?$/i.test(origin);
}

/* ---------------- CORS ---------------- */
function applyCors(req, res, alwaysAllow) {
  const origin = req.headers.origin;
  if (alwaysAllow) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    return true;
  }
  if (origin && originAllowed(origin)) {
    res.setHeader('Access-Control-Allow-Origin', origin);
    res.setHeader('Vary', 'Origin');
    res.setHeader('Access-Control-Allow-Methods', 'GET, POST, OPTIONS');
    res.setHeader('Access-Control-Allow-Headers', 'Content-Type, X-ClassSite-Local');
    res.setHeader('Access-Control-Max-Age', '600');
    res.setHeader('Access-Control-Expose-Headers', 'X-Local-Plugin, X-Local-Latency');
    const pna = String(req.headers['access-control-request-private-network'] || '').toLowerCase();
    if (pna === 'true') res.setHeader('Access-Control-Allow-Private-Network', 'true');
    return true;
  }
  if (!origin) {
    res.setHeader('Access-Control-Allow-Origin', '*');
    return true;
  }
  return false;
}

/* ---------------- 响应工具 ---------------- */
function sendJson(req, res, status, obj, extra) {
  const body = Buffer.from(JSON.stringify(obj), 'utf8');
  res.writeHead(status, Object.assign({
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  }, extra || {}));
  res.end(req.method === 'HEAD' ? undefined : body);
}
function sendText(req, res, status, text, type, extra) {
  const body = Buffer.from(String(text), 'utf8');
  res.writeHead(status, Object.assign({
    'Content-Type': type || 'text/plain; charset=utf-8',
    'Content-Length': body.length,
    'Cache-Control': 'no-store',
  }, extra || {}));
  res.end(req.method === 'HEAD' ? undefined : body);
}
function readBody(req, limit) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let size = 0;
    let done = false;
    req.on('data', (c) => {
      if (done) return;
      size += c.length;
      if (size > limit) {
        /* v1.0.0：超限时不再直接 destroy（那样 413 响应来不及发出），
           停止缓存并丢弃后续数据，让响应正常返回 */
        done = true;
        const err = new Error('body_too_large');
        err.code = 'BODY_TOO_LARGE';
        reject(err);
        req.resume();
        return;
      }
      chunks.push(c);
    });
    req.on('end', () => { if (!done) { done = true; resolve(Buffer.concat(chunks)); } });
    req.on('error', (e) => { if (!done) { done = true; reject(e); } });
  });
}

/* ---------------- 插件本地接口探测 ---------------- */
const pluginAgent = new http.Agent({ keepAlive: true, maxSockets: 6 });
const plugin = { ok: false, port: 0, info: null, latency: 0, checkedAt: 0, probing: null };

function pluginRequest(port, method, pathname, bodyBuf, headers, timeoutMs) {
  return new Promise((resolve, reject) => {
    const t0 = Date.now();
    const req = http.request({
      host: '127.0.0.1', port, path: pathname, method,
      agent: pluginAgent,
      headers: Object.assign({}, headers || {}, bodyBuf ? { 'Content-Length': bodyBuf.length } : {}),
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        let json = null;
        try { json = JSON.parse(text); } catch (e) {}
        resolve({ status: res.statusCode || 0, headers: res.headers, text, json, latency: Date.now() - t0, port });
      });
    });
    req.setTimeout(timeoutMs || 800, () => req.destroy(new Error('timeout')));
    req.on('error', reject);
    if (bodyBuf) req.write(bodyBuf);
    req.end();
  });
}

async function probeOnce(port) {
  try {
    const r = await pluginRequest(port, 'GET', '/health', null, { Accept: 'application/json' }, 350);
    if (r.status === 200 && r.json && r.json.ok === true) {
      return { port, latency: r.latency, info: r.json };
    }
  } catch (e) {}
  return null;
}

function probePlugin(force) {
  if (!force && Date.now() - plugin.checkedAt < 2000) return Promise.resolve(plugin);
  if (plugin.probing) return plugin.probing;
  plugin.probing = (async () => {
    const ports = PLUGIN_PORTS.slice();
    if (plugin.port && ports.indexOf(plugin.port) > 0) {
      ports.splice(ports.indexOf(plugin.port), 1);
      ports.unshift(plugin.port);
    }
    const results = await Promise.all(ports.map((p) => probeOnce(p)));
    const hit = results.find((x) => x);
    if (hit) {
      plugin.ok = true; plugin.port = hit.port; plugin.info = hit.info; plugin.latency = hit.latency;
    } else {
      plugin.ok = false; plugin.port = 0; plugin.info = null; plugin.latency = 0;
    }
    plugin.checkedAt = Date.now();
    plugin.probing = null;
    return plugin;
  })();
  return plugin.probing;
}

async function pluginSpeak({ text, replace, source, seq }) {
  await probePlugin(false);
  let p = plugin;
  if (!p.ok) { await probePlugin(true); p = plugin; }
  if (!p.ok) return { reachable: false, error: 'plugin_not_running' };
  const payload = { text: String(text), replace: !!replace };
  if (source) payload.source = String(source).slice(0, 32);
  if (Number.isFinite(Number(seq))) payload.seq = Number(seq);
  const bodyBuf = Buffer.from(JSON.stringify(payload), 'utf8');
  const headers = {
    'Content-Type': 'application/json',
    'Origin': SITE_ORIGIN,
    'X-ClassSite-Local': '1',
    'Accept': 'application/json',
  };
  const tryPort = async (port) => pluginRequest(port, 'POST', '/speak', bodyBuf, headers, 1500);
  let r;
  try {
    r = await tryPort(p.port);
  } catch (e) {
    /* 端口可能已换（插件重启后回退 47654/47655）：重探一次再试 */
    await probePlugin(true);
    if (!plugin.ok) return { reachable: false, error: 'plugin_not_running' };
    try { r = await tryPort(plugin.port); }
    catch (e2) { return { reachable: false, error: 'plugin_unreachable', detail: String(e2.message || e2) }; }
  }
  return { reachable: true, status: r.status, json: r.json, text: r.text, latency: r.latency, port: r.port };
}

/* ---------------- SSE 客户端 ---------------- */
const sseClients = new Set();
function sseSend(res, event, data) {
  try {
    res.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n');
  } catch (e) {}
}
function broadcast(event, data) {
  let n = 0;
  for (const c of sseClients) {
    try { c.write('event: ' + event + '\ndata: ' + JSON.stringify(data) + '\n\n'); n++; } catch (e) {}
  }
  return n;
}

/* ---------------- 云端桥接（可选） ---------------- */
const bridge = {
  enabled: false, seen: new Set(), cancelSeen: new Set(),
  lastPollAt: 0, lastOkAt: 0, lastError: '', polls: 0, delivered: 0, timer: null, busy: false,
  saveTimer: null,
};

function loadBridgeState() {
  try {
    if (!fs.existsSync(CLOUD_CFG.stateFile)) return;
    const j = JSON.parse(fs.readFileSync(CLOUD_CFG.stateFile, 'utf8'));
    (j.seen || []).slice(-500).forEach((x) => bridge.seen.add(String(x)));
    (j.cancelSeen || []).slice(-300).forEach((x) => bridge.cancelSeen.add(String(x)));
  } catch (e) { log('bridge', '状态文件读取失败：' + e.message); }
}
function saveBridgeState() {
  if (bridge.saveTimer) return;
  bridge.saveTimer = setTimeout(() => {
    bridge.saveTimer = null;
    try {
      const j = { seen: Array.from(bridge.seen).slice(-500), cancelSeen: Array.from(bridge.cancelSeen).slice(-300), at: iso8(new Date()) };
      fs.writeFileSync(CLOUD_CFG.stateFile, JSON.stringify(j), 'utf8');
    } catch (e) { log('bridge', '状态文件写入失败：' + e.message); }
  }, 300);
}

function startBridge() {
  if (!CLOUD_CFG.base || !CLOUD_CFG.token) return false;
  bridge.enabled = true;
  loadBridgeState();
  log('bridge', '已启用云端桥接：' + CLOUD_CFG.base + '/api/commands · 每 ' + CLOUD_CFG.interval + 'ms'
    + (CLOUD_CFG.hmac ? ' · HMAC 验签开' : ' · 未配 HMAC（不验签）') + (CLOUD_CFG.voice ? ' · 语音转发开' : ''));
  const tick = async () => {
    await pollCloud();
    bridge.timer = setTimeout(tick, CLOUD_CFG.interval);
    bridge.timer.unref && bridge.timer.unref();
  };
  tick();
  return true;
}

async function pollCloud() {
  if (bridge.busy) return;
  bridge.busy = true;
  bridge.polls++;
  try {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 8000);
    const r = await fetch(CLOUD_CFG.base + '/api/commands', {
      headers: { Authorization: 'Bearer ' + CLOUD_CFG.token, Accept: 'application/json' },
      signal: ctrl.signal,
    });
    const text = await r.text();
    clearTimeout(timer);
    bridge.lastPollAt = Date.now();
    if (!r.ok) {
      const was = bridge.lastError;
      bridge.lastError = 'HTTP ' + r.status;
      if (was !== bridge.lastError) log('bridge', '拉取失败：HTTP ' + r.status);
      return;
    }
    if (CLOUD_CFG.hmac) {
      const sig = String(r.headers.get('x-signature') || '').toLowerCase();
      const want = crypto.createHmac('sha256', CLOUD_CFG.hmac).update(text, 'utf8').digest('hex');
      if (!/^[0-9a-f]{64}$/.test(sig) || !safeEq(sig, want)) {
        bridge.lastError = 'signature_mismatch';
        log('bridge', '响应验签失败，已丢弃本轮数据');
        return;
      }
    }
    let json;
    try { json = JSON.parse(text); } catch (e) { bridge.lastError = 'bad_json'; return; }
    bridge.lastError = '';
    bridge.lastOkAt = Date.now();
    handleCloudPayload(json);
  } catch (e) {
    bridge.lastPollAt = Date.now();
    const msg = String((e && e.message) || e);
    if (bridge.lastError !== msg) { bridge.lastError = msg; log('bridge', '拉取异常：' + msg); }
  } finally {
    bridge.busy = false;
  }
}

function handleCloudPayload(json) {
  const now = iso8(new Date());
  const cancels = Array.isArray(json && json.cancelIds) ? json.cancelIds : [];
  for (const id of cancels) {
    const sid = String(id || '');
    if (!sid || bridge.cancelSeen.has(sid)) continue;
    bridge.cancelSeen.add(sid);
    bridge.delivered++;
    broadcast('command-cancel', { id: sid, at: now });
    saveBridgeState();
  }
  const cmds = Array.isArray(json && json.commands) ? json.commands : [];
  for (const cmd of cmds) {
    if (!cmd || typeof cmd !== 'object') continue;
    const id = String(cmd.id || '');
    if (!id || bridge.seen.has(id)) continue;
    bridge.seen.add(id);
    if (bridge.seen.size > 500) {
      const first = bridge.seen.values().next().value;
      bridge.seen.delete(first);
    }
    bridge.delivered++;
    broadcast('command', { command: cmd, at: now });
    saveBridgeState();
    if (CLOUD_CFG.voice && cmd.type === 'notice' && cmd.payload && typeof cmd.payload === 'object') {
      const v = String(cmd.payload.voice || '');
      if (v === 'speech' || v === 'both') {
        const t = String(cmd.payload.speakText || cmd.payload.content || cmd.payload.title || '').trim().slice(0, MAX_TEXT);
        if (t) {
          pluginSpeak({ text: t, replace: false, source: 'cloud' }).then((x) => {
            log('bridge', '通知语音转发 → ' + (x.reachable ? ('插件 ' + x.status) : x.error));
          });
        }
      }
    }
  }
}

function bridgeState() {
  return {
    enabled: bridge.enabled, base: CLOUD_CFG.base, intervalMs: CLOUD_CFG.interval,
    voice: CLOUD_CFG.voice, verify: !!CLOUD_CFG.hmac,
    polls: bridge.polls, delivered: bridge.delivered,
    lastPollAt: bridge.lastPollAt ? iso8(bridge.lastPollAt) : '', lastOkAt: bridge.lastOkAt ? iso8(bridge.lastOkAt) : '',
    lastError: bridge.lastError,
  };
}

/* ---------------- 业务处理 ---------------- */
async function handleHealth(req, res) {
  const p = await probePlugin(false);
  const ready = !!(p.ok && p.info && p.info.enabled !== false && p.info.tts !== false);
  let reason = '';
  if (!ready) reason = !p.ok ? 'plugin_not_running' : (p.info.tts === false ? 'no_voice' : 'module_off');
  applyCors(req, res, true);
  return sendJson(req, res, 200, {
    ok: true, service: SERVICE, version: VERSION, port: actualPort, time: iso8(new Date()),
    uptimeMs: Date.now() - startedAt, siteOrigin: SITE_ORIGIN,
    plugin: p.ok ? {
      ok: true, port: p.port, service: String(p.info.service || ''), version: String(p.info.version || ''),
      tts: p.info.tts !== false, enabled: p.info.enabled !== false, speaking: !!p.info.speaking, latencyMs: p.latency,
    } : { ok: false, port: 0 },
    speak: { ready, reason },
    events: { clients: sseClients.size },
    bridge: bridgeState(),
    origins: ORIGINS,
  });
}

async function handleSpeak(req, res) {
  const origin = req.headers.origin;
  if (origin && !originAllowed(origin)) {
    log('speak', '403 来源被拒绝：' + origin);
    return sendJson(req, res, 403, { ok: false, error: 'origin_not_allowed' });
  }
  const ctype = String(req.headers['content-type'] || '').toLowerCase();
  if (ctype.indexOf('application/json') < 0) {
    return sendJson(req, res, 415, { ok: false, error: 'content_type_must_be_json' });
  }
  let raw;
  try { raw = await readBody(req, MAX_BODY); }
  catch (e) {
    return sendJson(req, res, 413, { ok: false, error: 'body_too_large', limit: MAX_BODY });
  }
  let body;
  try { body = JSON.parse(raw.toString('utf8') || '{}'); }
  catch (e) { return sendJson(req, res, 400, { ok: false, error: 'invalid_json' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(req, res, 400, { ok: false, error: 'body_must_be_object' });
  }
  const text = String(body.text == null ? '' : body.text).trim();
  if (!text || textLen(text) > MAX_TEXT) {
    return sendJson(req, res, 400, { ok: false, error: 'text_length_must_be_1_120', length: textLen(text) });
  }
  const payload = { text, replace: body.replace === true || body.replace === 'true', source: body.source || 'rollcall', seq: body.seq };
  applyCors(req, res, false);
  const r = await pluginSpeak(payload);
  if (!r.reachable) {
    log('speak', '503 插件不可用（' + r.error + '） "' + text.slice(0, 20) + '"');
    return sendJson(req, res, 503, {
      ok: false, error: r.error,
      hint: '请确认 ClassIsland 与 ClassSiteHub 插件已运行，且已在设置页开启「本地朗读服务」',
    }, { 'X-Local-Plugin': 'none' });
  }
  const headers = { 'X-Local-Plugin': '127.0.0.1:' + r.port, 'X-Local-Latency': String(r.latency) };
  log('speak', '→ 插件' + r.port + ' ' + r.status + ' (' + r.latency + 'ms) "' + text.slice(0, 24) + '" replace=' + (payload.replace ? '1' : '0'));
  if (r.json && typeof r.json === 'object' && !Array.isArray(r.json)) {
    return sendJson(req, res, r.status, Object.assign({}, r.json, {
      via: 'local-server', pluginPort: r.port, latencyMs: r.latency,
    }), headers);
  }
  return sendJson(req, res, r.status, {
    ok: r.status >= 200 && r.status < 300, pluginStatus: r.status,
    pluginBody: String(r.text || '').slice(0, 200), via: 'local-server', pluginPort: r.port, latencyMs: r.latency,
  }, headers);
}

function handleEvents(req, res) {
  const origin = req.headers.origin;
  if (origin && !originAllowed(origin)) return sendJson(req, res, 403, { ok: false, error: 'origin_not_allowed' });
  applyCors(req, res, false);
  res.writeHead(200, {
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-store',
    'Connection': 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.write('retry: 2000\n\n');
  sseSend(res, 'hello', {
    service: SERVICE, version: VERSION, port: actualPort, time: iso8(new Date()),
    sse: true, bridge: bridgeState(),
  });
  sseClients.add(res);
  log('events', 'SSE 连接 +1（当前 ' + sseClients.size + '）');
  const ping = setInterval(() => { try { res.write(': ping\n\n'); } catch (e) {} }, 15000);
  ping.unref && ping.unref();
  const cleanup = () => {
    if (sseClients.delete(res)) log('events', 'SSE 连接 -1（当前 ' + sseClients.size + '）');
    clearInterval(ping);
  };
  req.on('close', cleanup);
  req.on('error', cleanup);
}

async function handlePush(req, res) {
  const origin = req.headers.origin;
  if (origin && !originAllowed(origin)) return sendJson(req, res, 403, { ok: false, error: 'origin_not_allowed' });
  const ctype = String(req.headers['content-type'] || '').toLowerCase();
  if (ctype.indexOf('application/json') < 0) return sendJson(req, res, 415, { ok: false, error: 'content_type_must_be_json' });
  let raw;
  try { raw = await readBody(req, MAX_BODY); }
  catch (e) { return sendJson(req, res, 413, { ok: false, error: 'body_too_large', limit: MAX_BODY }); }
  let body;
  try { body = JSON.parse(raw.toString('utf8') || '{}'); }
  catch (e) { return sendJson(req, res, 400, { ok: false, error: 'invalid_json' }); }
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    return sendJson(req, res, 400, { ok: false, error: 'body_must_be_object' });
  }
  const type = String(body.type || 'message').slice(0, 32);
  const msg = Object.assign({}, body, { type, at: iso8(new Date()) });
  applyCors(req, res, false);
  const delivered = broadcast('message', msg);
  let spoke = false;
  if (body.speak === true) {
    const t = String(body.text || '').trim();
    if (t && textLen(t) <= MAX_TEXT) {
      const r = await pluginSpeak({ text: t, replace: false, source: body.source || 'push' });
      spoke = !!(r.reachable && r.status === 200);
    }
  }
  log('push', 'type=' + type + ' 送达 ' + delivered + (body.speak === true ? ' · 朗读 ' + (spoke ? '已转发' : '未成功') : ''));
  return sendJson(req, res, 200, { ok: true, delivered, spoke });
}

const STATUS_HTML = `<!doctype html>
<html lang="zh-CN"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width,initial-scale=1">
<title>ClassSite 本地服务端</title>
<style>
  :root{color-scheme:light dark}
  body{margin:0;padding:24px;font:15px/1.7 system-ui,-apple-system,"Segoe UI","Microsoft YaHei",sans-serif;background:#0f172a;color:#e2e8f0}
  main{max-width:760px;margin:0 auto}
  h1{font-size:20px;margin:0 0 6px}
  .sub{color:#94a3b8;font-size:13px;margin-bottom:18px}
  section{background:#1e293b;border:1px solid #334155;border-radius:10px;padding:14px 16px;margin-bottom:14px}
  h2{font-size:14px;margin:0 0 10px;color:#cbd5e1;font-weight:600}
  .row{display:flex;justify-content:space-between;gap:12px;padding:5px 0;border-bottom:1px dashed #334155}
  .row:last-child{border-bottom:0}
  .k{color:#94a3b8;white-space:nowrap}
  .row>span:last-child{text-align:right;word-break:break-word}
  .ok{color:#4ade80}.bad{color:#f87171}.warn{color:#fbbf24}
  button{font:inherit;padding:6px 12px;margin:6px 8px 0 0;border-radius:8px;border:1px solid #475569;background:#334155;color:#e2e8f0;cursor:pointer}
  button:hover{background:#3f4d63}
  code{font-family:ui-monospace,Consolas,monospace;font-size:12px;color:#93c5fd;word-break:break-all}
  #log{margin:0;padding:0;list-style:none;font-size:12px;color:#cbd5e1;max-height:220px;overflow:auto}
  #log li{padding:3px 0;border-bottom:1px dashed #334155}
</style></head><body><main>
  <h1>ClassSite 本地服务端</h1>
  <div class="sub">仅监听 127.0.0.1 · 版本 __VER__ · 用于同机低延迟朗读与实时推送</div>
  <section><h2>服务状态</h2><div id="health">读取中…</div>
    <button onclick="probe()">刷新</button></section>
  <section><h2>功能测试</h2>
    <button onclick="testSpeak()">朗读测试</button>
    <button onclick="testPush()">推送测试</button>
    <div id="act" class="sub" style="margin:8px 0 0"></div></section>
  <section><h2>事件流（SSE /events）</h2><ul id="log"></ul></section>
</main><script>
function esc(s){return String(s==null?'':s).replace(/[&<>"']/g,function(c){return {'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c];});}
function row(k,v){return '<div class="row"><span class="k">'+esc(k)+'</span><span>'+v+'</span></div>';}
async function probe(){
  try{
    var j=await (await fetch('/health',{cache:'no-store'})).json();
    var p=j.plugin||{}, b=j.bridge||{};
    document.getElementById('health').innerHTML =
      row('服务','<span class="ok">运行中</span> · 端口 '+esc(j.port)+' · v'+esc(j.version))+
      row('插件', p.ok ? ('<span class="ok">已连接</span> · 127.0.0.1:'+esc(p.port)+' · '+esc(p.service||'')+' '+esc(p.version||'')+' · '+esc(p.latencyMs)+'ms') : '<span class="bad">未运行</span>')+
      row('朗读通道', j.speak&&j.speak.ready ? '<span class="ok">可用</span>' : '<span class="warn">不可用</span>（'+esc((j.speak||{}).reason||'')+'）')+
      row('SSE 连接', esc((j.events||{}).clients||0)+' 个')+
      row('云端桥接', b.enabled ? ((b.lastError?'<span class="warn">':'<span class="ok">')+esc(b.lastError||'正常')+'</span> · 轮询 '+esc(b.polls)+' 次 · 已推 '+esc(b.delivered)+' 条') : '未启用');
  }catch(e){document.getElementById('health').innerHTML='<span class="bad">读取失败：'+esc(e.message)+'</span>';}
}
async function testSpeak(){
  try{
    var r=await fetch('/speak',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({text:'本地服务朗读测试',replace:true,source:'status'})});
    var j=await r.json();
    document.getElementById('act').textContent='朗读测试 → HTTP '+r.status+' '+(j.error||('延迟 '+j.latencyMs+'ms'));
  }catch(e){document.getElementById('act').textContent='朗读测试失败：'+e.message;}
}
async function testPush(){
  try{
    var r=await fetch('/push',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({type:'test',text:'本地推送测试'})});
    var j=await r.json();
    document.getElementById('act').textContent='推送测试 → 送达 '+j.delivered+' 个连接';
  }catch(e){document.getElementById('act').textContent='推送测试失败：'+e.message;}
}
(function(){
  var es=new EventSource('/events');
  var ul=document.getElementById('log');
  function add(ev,d){
    var li=document.createElement('li');
    var t=(d&&d.at)||new Date().toLocaleTimeString();
    li.textContent='['+t+'] '+ev+' '+JSON.stringify(d).slice(0,180);
    ul.insertBefore(li,ul.firstChild);
    while(ul.children.length>40) ul.removeChild(ul.lastChild);
  }
  ['hello','message','command','command-cancel'].forEach(function(ev){
    es.addEventListener(ev,function(e){ try{add(ev,JSON.parse(e.data));}catch(x){} });
  });
})();
probe(); setInterval(probe, 5000);
</script></body></html>`;

/* ---------------- 路由 ---------------- */
let startedAt = Date.now();
let actualPort = PORT;

async function route(req, res) {
  const u = new URL(req.url || '/', 'http://127.0.0.1');
  const p = u.pathname.replace(/\/+$/, '') || '/';
  const method = (req.method || 'GET').toUpperCase();

  if (method === 'OPTIONS') {
    if (req.headers.origin && !originAllowed(req.headers.origin)) {
      return sendJson(req, res, 403, { ok: false, error: 'origin_not_allowed' });
    }
    applyCors(req, res, false);
    res.writeHead(204, { 'Cache-Control': 'no-store' });
    return res.end();
  }
  if (p === '/' && (method === 'GET' || method === 'HEAD')) {
    applyCors(req, res, true);
    return sendText(req, res, 200, STATUS_HTML.replace('__VER__', VERSION), 'text/html; charset=utf-8');
  }
  if (p === '/health') {
    if (method !== 'GET' && method !== 'HEAD') return sendJson(req, res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'GET, OPTIONS' });
    return handleHealth(req, res);
  }
  if (p === '/speak') {
    if (method !== 'POST') return sendJson(req, res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'POST, OPTIONS' });
    return handleSpeak(req, res);
  }
  if (p === '/events') {
    if (method !== 'GET') return sendJson(req, res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'GET, OPTIONS' });
    return handleEvents(req, res);
  }
  if (p === '/push') {
    if (method !== 'POST') return sendJson(req, res, 405, { ok: false, error: 'method_not_allowed' }, { Allow: 'POST, OPTIONS' });
    return handlePush(req, res);
  }
  return sendJson(req, res, 404, { ok: false, error: 'not_found' });
}

/* ---------------- 启动 ---------------- */
const server = http.createServer((req, res) => {
  route(req, res).catch((e) => {
    log('error', (req.method || '') + ' ' + (req.url || '') + ' → ' + (e && e.message));
    try {
      if (!res.headersSent) sendJson(req, res, 500, { ok: false, error: 'internal_error' });
      else res.end();
    } catch (x) {}
  });
});
server.on('error', (e) => {
  if (e && e.code === 'EADDRINUSE') {
    console.error('[local-server] 端口 ' + PORT + ' 已被占用，请用 --port 指定其他端口（如 --port 47661）');
  } else {
    console.error('[local-server] 启动失败：' + (e && e.message));
  }
  process.exit(1);
});
server.listen(PORT, '127.0.0.1', () => {
  actualPort = server.address().port;
  startedAt = Date.now();
  console.log('[local-server] ready http://127.0.0.1:' + actualPort + ' (v' + VERSION + ')');
  log('boot', '服务已启动 · 插件端口候选 ' + PLUGIN_PORTS.join('、') + ' · 来源白名单 ' + ORIGINS.join('、') + (STRICT_ORIGINS ? '（严格）' : ' + 本机'));
  probePlugin(true);
  startBridge();
});
function shutdown() {
  log('boot', '收到退出信号，正在关闭');
  try { if (bridge.timer) clearTimeout(bridge.timer); } catch (e) {}
  for (const c of sseClients) { try { c.end(); } catch (e) {} }
  server.close(() => process.exit(0));
  setTimeout(() => process.exit(0), 500).unref();
}
process.on('SIGINT', shutdown);
process.on('SIGTERM', shutdown);
