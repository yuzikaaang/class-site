/* ============================================================================
 * voice.js —— 大屏点名本地朗读适配层（v4.24.0）
 * ----------------------------------------------------------------------------
 * 站主 2026-12-31：在同机建一个本地实时 API 端口（local-server），让大屏随机
 * 点名朗读走本机回环，而不是经云端轮询；同时接收本地服务端的实时推送。
 *
 * 探测顺序（默认关闭，开启后才会发起请求）：
 *   ① 本地服务端  http://127.0.0.1:47660/health   （local-server/server.mjs）
 *   ② 插件本地接口 http://127.0.0.1:47653/health  → 47654 → 47655
 *      命中后直接 POST /speak（带 X-ClassSite-Local: 1）
 * 关闭、探测失败、应答失败一律静默处理，不报错、不影响点名动画。
 *
 * 对外入口（window.SiteVoice）：
 *   enabled() / setEnabled(bool)      点名朗读开关（本机 localStorage）
 *   probe(force)                      → Promise<snapshot>
 *   speak(text, {replace, source})    → Promise<bool> 是否已送达
 *   rangeText('31–40')                → '三十一到四十段'
 *   statusText()                      → 状态文案（面板显示用）
 *   status()                          → snapshot
 *   onChange(fn)                      状态变化通知
 *   connectEvents(fn)                 订阅本地服务端 SSE（fn(eventName, data)）
 * ========================================================================= */
(function (global) {
  'use strict';

  var ON_KEY = 'cls_big_voice';
  var LOCAL_PORTS = [47660];
  var PLUGIN_PORTS = [47653, 47654, 47655];
  var PROBE_TTL = 12000;
  var TIMEOUT = 550;
  var SEND_TIMEOUT = 900;
  var DEDUPE_MS = 1500;
  var MAX_LEN = 120;

  var state = { target: null, plugin: { ok: false, port: 0 }, checkedAt: 0, probing: null };
  var lna = '';      /* 浏览器「本地网络访问」权限状态：granted / prompt / denied（不支持时为空） */
  var lastSay = { text: '', at: 0 };
  var seq = 0;
  var listeners = [];
  var sse = null;
  var sseBase = '';
  var sseRetry = null;
  var sseCbs = [];

  function enabled() {
    try { return global.localStorage.getItem(ON_KEY) === '1'; } catch (e) { return false; }
  }
  function setEnabled(v) {
    try { global.localStorage.setItem(ON_KEY, v ? '1' : '0'); } catch (e) {}
    if (v) { probe(true).then(function () { connectEvents(); }); }
    else { notify(); }
  }

  function snapshot() {
    var t = state.target;
    return {
      enabled: enabled(),
      probing: !!state.probing,
      ready: !!(t && t.speakReady),
      kind: t ? t.kind : '',
      base: t ? t.base : '',
      port: t ? t.port : 0,
      local: (t && t.kind === 'local') ? { base: t.base, port: t.port, ready: t.speakReady, reason: t.reason || '' } : null,
      plugin: state.plugin || { ok: false, port: 0 },
      text: statusText(),
    };
  }

  /* 新版 Chromium（145+）从 HTTPS 页面访问 127.0.0.1 需要「本地网络访问」权限；
     查询可用状态，便于把「本地服务未运行」与「被浏览器阻止」区分开。 */
  function queryLna() {
    try {
      if (!global.navigator || !global.navigator.permissions || !global.navigator.permissions.query) return Promise.resolve('');
      return global.navigator.permissions.query({ name: 'local-network-access' }).then(function (s) {
        lna = s.state || '';
        try { s.onchange = function () { lna = s.state || ''; notify(); }; } catch (e) {}
        return lna;
      }).catch(function () { return ''; });
    } catch (e) { return Promise.resolve(lna); }
  }

  function statusText() {
    if (!enabled()) return '未开启';
    if (!state.checkedAt && state.probing) return '检测中';
    var t = state.target;
    if (!t) {
      if (lna === 'denied') return '本地网络访问已被阻止';
      if (lna === 'prompt') return '需允许浏览器访问本地网络';
      return '本地服务未运行';
    }
    if (t.speakReady) return t.kind === 'local' ? '已连接本地服务' : '已连接插件';
    if (t.reason === 'no_voice') return '插件无中文语音';
    if (t.reason === 'module_off') return '插件朗读未开启';
    return '插件未运行';
  }

  function notify() {
    var s = snapshot();
    listeners.forEach(function (fn) { try { fn(s); } catch (e) {} });
  }

  function fetchJson(url, opts, ms) {
    return new Promise(function (resolve) {
      var ctrl = null;
      try { if (typeof global.AbortController !== 'undefined') ctrl = new global.AbortController(); } catch (e) {}
      var done = false;
      var timer = setTimeout(function () {
        if (done) return;
        done = true;
        try { if (ctrl) ctrl.abort(); } catch (e) {}
        resolve(null);
      }, ms || TIMEOUT);
      var o = { method: 'GET', cache: 'no-store' };
      if (opts) { for (var k in opts) o[k] = opts[k]; }
      if (ctrl) o.signal = ctrl.signal;
      try {
        global.fetch(url, o).then(function (r) {
          return r.text().then(function (t) {
            var j = null;
            try { j = JSON.parse(t); } catch (e) {}
            return { status: r.status, json: j };
          });
        }).then(function (x) {
          if (done) return; done = true; clearTimeout(timer); resolve(x);
        }).catch(function () {
          if (done) return; done = true; clearTimeout(timer); resolve(null);
        });
      } catch (e) {
        if (!done) { done = true; clearTimeout(timer); resolve(null); }
      }
    });
  }

  function probe(force) {
    if (state.probing) return state.probing;
    if (!force && state.checkedAt && Date.now() - state.checkedAt < PROBE_TTL) {
      return Promise.resolve(snapshot());
    }
    state.probing = (function () {
      var p = Promise.resolve();
      LOCAL_PORTS.forEach(function (port) {
        p = p.then(function (hit) {
          if (hit) return hit;
          return fetchJson('http://127.0.0.1:' + port + '/health', null, TIMEOUT).then(function (r) {
            if (r && r.status === 200 && r.json && r.json.ok === true && r.json.service === 'ClassSiteLocal') {
              var pl = r.json.plugin || {};
              var sp = r.json.speak || {};
              state.target = {
                kind: 'local', base: 'http://127.0.0.1:' + port, port: port,
                speakReady: !!sp.ready, reason: sp.reason || ''
              };
              state.plugin = pl.ok ? { ok: true, port: pl.port, version: pl.version || '', tts: pl.tts !== false, enabled: pl.enabled !== false } : { ok: false, port: 0 };
              return true;
            }
            return false;
          });
        });
      });
      return p.then(function (hit) {
        if (hit) return true;
        return Promise.all(PLUGIN_PORTS.map(function (port) {
          return fetchJson('http://127.0.0.1:' + port + '/health', null, TIMEOUT).then(function (r) {
            return (r && r.status === 200 && r.json && r.json.ok === true) ? { port: port, j: r.json } : null;
          });
        })).then(function (list) {
          for (var i = 0; i < list.length; i++) {
            if (!list[i]) continue;
            var j = list[i].j;
            state.plugin = { ok: true, port: list[i].port, version: j.version || '', tts: j.tts !== false, enabled: j.enabled !== false };
            state.target = {
              kind: 'plugin', base: 'http://127.0.0.1:' + list[i].port, port: list[i].port,
              speakReady: j.enabled !== false && j.tts !== false,
              reason: j.tts === false ? 'no_voice' : (j.enabled === false ? 'module_off' : '')
            };
            return true;
          }
          state.plugin = { ok: false, port: 0 };
          state.target = null;
          return false;
        });
      }).then(function (ok) {
        state.checkedAt = Date.now();
        state.probing = null;
        if (ok) { notify(); return true; }
        return queryLna().then(function () { notify(); return false; });
      }, function () {
        state.checkedAt = Date.now();
        state.probing = null;
        return queryLna().then(function () { notify(); return false; });
      });
    })();
    return state.probing;
  }

  function cleanText(text) {
    var t = String(text == null ? '' : text).replace(/\s+/g, ' ').trim();
    if (!t) return '';
    var arr = Array.from(t);
    if (arr.length > MAX_LEN) t = arr.slice(0, MAX_LEN).join('');
    return t;
  }

  function speak(text, opts) {
    opts = opts || {};
    if (!enabled()) return Promise.resolve(false);
    var t = cleanText(text);
    if (!t) return Promise.resolve(false);
    var now = Date.now();
    if (lastSay.text === t && now - lastSay.at < DEDUPE_MS) return Promise.resolve(false);
    lastSay = { text: t, at: now };
    var go = (state.target && Date.now() - state.checkedAt < PROBE_TTL) ? Promise.resolve(true) : probe(true);
    return go.then(function () {
      if (!state.target) return false;
      var body = JSON.stringify({ text: t, replace: !!opts.replace, source: opts.source || 'rollcall', seq: ++seq });
      var ctrl = null;
      try { if (typeof global.AbortController !== 'undefined') ctrl = new global.AbortController(); } catch (e) {}
      var timer = setTimeout(function () { try { if (ctrl) ctrl.abort(); } catch (e) {} }, SEND_TIMEOUT);
      var o = {
        method: 'POST', cache: 'no-store',
        headers: { 'Content-Type': 'application/json', 'X-ClassSite-Local': '1' },
        body: body
      };
      if (ctrl) o.signal = ctrl.signal;
      return global.fetch(state.target.base + '/speak', o).then(function (r) {
        clearTimeout(timer);
        return r.status === 200 || r.status === 429;
      }).catch(function () {
        clearTimeout(timer);
        state.checkedAt = 0;      /* 目标可能已换端口或退出，下次重新探测 */
        return false;
      });
    }).catch(function () { return false; });
  }

  function cnNum(n) {
    n = parseInt(n, 10);
    if (!n || n < 1 || n > 99) return '';
    var d = ['零', '一', '二', '三', '四', '五', '六', '七', '八', '九'];
    if (n < 10) return d[n];
    if (n === 10) return '十';
    var t = Math.floor(n / 10);
    var head = (t === 1) ? '十' : (d[t] + '十');
    return head + (n % 10 ? d[n % 10] : '');
  }

  function rangeText(seg) {
    var m = /^(\d{1,2})\s*[–\-—~至]\s*(\d{1,2})$/.exec(String(seg || '').trim());
    if (!m) return '';
    var a = cnNum(m[1]), b = cnNum(m[2]);
    if (!a || !b) return '';
    return a + '到' + b + '段';
  }

  /* ---------------- 本地服务端 SSE 推送 ---------------- */
  function openSSE(base) {
    if (!global.EventSource || !base) return;
    if (sse && sseBase === base) return;
    closeSSE();
    try {
      sseBase = base;
      sse = new global.EventSource(base + '/events');
      ['message', 'command', 'command-cancel'].forEach(function (ev) {
        sse.addEventListener(ev, function (e) {
          var d = null;
          try { d = JSON.parse(e.data); } catch (x) { return; }
          sseCbs.forEach(function (fn) { try { fn(ev, d); } catch (x) {} });
        });
      });
      sse.onerror = function () {
        closeSSE();
        clearTimeout(sseRetry);
        sseRetry = setTimeout(function () {
          probe(true).then(function () {
            if (state.target && state.target.kind === 'local') openSSE(state.target.base);
          });
        }, 8000);
      };
    } catch (e) { closeSSE(); }
  }
  function closeSSE() {
    if (sse) { try { sse.close(); } catch (e) {} }
    sse = null; sseBase = '';
  }
  function connectEvents(cb) {
    if (typeof cb === 'function') sseCbs.push(cb);
    if (!enabled()) return;
    probe(false).then(function () {
      if (state.target && state.target.kind === 'local' && !sse) openSSE(state.target.base);
    });
  }

  function onReady() {
    /* 页面加载完成时若已开启朗读，后台预热一次探测，让面板状态尽快显示 */
    if (enabled()) { probe(false).then(function () { connectEvents(); }); }
  }
  if (global.document && global.document.readyState === 'loading') {
    global.document.addEventListener('DOMContentLoaded', function () { setTimeout(onReady, 400); });
  } else {
    setTimeout(onReady, 0);
  }

  global.SiteVoice = {
    version: '1.0.0',
    enabled: enabled,
    setEnabled: setEnabled,
    probe: probe,
    speak: speak,
    rangeText: rangeText,
    statusText: statusText,
    status: snapshot,
    onChange: function (fn) { if (typeof fn === 'function') listeners.push(fn); },
    connectEvents: connectEvents
  };
})(window);
