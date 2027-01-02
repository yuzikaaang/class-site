/* ============================================================
   Cloudflare Workers 统一入口
   ------------------------------------------------------------
   一个 Worker 接管多个接口：/api/auth、/api/data、/api/admin、
   /api/profile、/api/content、/api/games、/api/study、/api/scores、/api/votes。
   与 Vercel / 阿里云 FC 版本的 auth.js / data.js / admin.js
   共用同一套业务代码，互不干扰（那些文件保持原样即可）。

   为什么需要这一层：
     Workers 的运行时是 Web 标准（Request / Response / fetch），
     没有 Node 的 req.on / res.end。这里把 Request 转换成
     业务代码认识的 { method, headers, query, body }，
     再把业务代码写出的 { statusCode, headers, body } 转回 Response。

   关键点：请求体是一次性流
     Workers 里 Request.body 只能读一次，而我们的 body() 工具
     可能在多处被调用。所以这里**先读成字符串**再挂到 req.__rawBody，
     彻底避开「Body has already been used」这个经典错误。
   ============================================================ */

import authHandler from './auth.js';
import dataHandler from './data.js';
import adminHandler, { runAutoBackup } from './admin.js';
import profileHandler from './profile.js';
import contentHandler from './content.js';
import badgeHandler from './badge.js';
import imgHandler from './img.js';
import geoHandler from './geo.js';
import filesHandler from './files.js';
import gamesHandler from './games.js';
import studyHandler from './study.js';
import scoresHandler from './scores.js';
import votesHandler from './votes.js';
import boardsHandler from './boards.js';
import examsHandler from './exams.js';
import islandHandler from './island.js';
import voicehubHandler from './voicehub.js';
import musicHandler from './music.js';
import commandsHandler from './commands.js';
import snapshotHandler from './snapshot.js';
import controlHandler from './control.js';
import timetableHandler from './timetable.js';
import { cors } from './_lib/http.js';

/* 后端代码版本号（v3.2.1 新增）。
   ------------------------------------------------------------
   为什么需要它：部署回查原来只看 X-Build-Sha（CI 用 sed 写进 wrangler.toml
   的 commit 号）。但实测线上这个头一直是 "local" —— 说明实际生效的那次部署
   是 Cloudflare 自己的 Git 集成跑的（它不会注入我们的变量），
   于是回查永远对不上提交号、每次都红了 120 秒后判失败：job 红，线上其实是新的。
   所以加一个**由代码本身带出去**的版本号：只要线上换了代码，它就会变。
   纪律：每轮发布与前台 SITE_VERSION 同步（测试里有断言锁死两者相等）。 */
const API_VER = '4.25.9';

/** 把 Workers 的 Request 适配成业务代码熟悉的形状 */
async function adaptRequest(request, env) {
  const url = new URL(request.url);

  /* 预读请求体（Get / Head 没有 body，跳过）
     ⚠️ 默认用 text() 而不是 arrayBuffer()：业务代码绝大多数是 JSON，纯文本链路最稳。
        代价是**不能用 multipart/form-data** —— 二进制段经这一趟会坏。
        （曾经有个作业附件上传接口也走这条路，2026-10-07 第二十六轮已移除，
          附件改回「站主手动放文件 + 填直链」。）
     v4.10.5：文件中转站改成二进制直传，Content-Type 是 application/octet-stream 时
       必须走 arrayBuffer() —— 走 text() 会把 >127 的字节按 UTF-8 解码坏掉
       （跟 /api/badge 那次是同一个坑）。此时文本 body 留空。 */
  let rawBody = '';
  let rawBuf = null;
  const contentType = String(request.headers.get('content-type') || '');
  if (request.method !== 'GET' && request.method !== 'HEAD') {
    if (/^application\/octet-stream/i.test(contentType) || /^image\//i.test(contentType)) {
      try {
        rawBuf = await request.arrayBuffer();
      } catch {
        rawBuf = null;
      }
    } else {
      try {
        rawBody = await request.text();
      } catch {
        rawBody = '';
      }
    }
  }

  /* headers 转成普通对象（业务代码用 req.headers.origin / authorization） */
  const headers = {};
  for (const [k, v] of request.headers) headers[k.toLowerCase()] = v;

  /* query 转成普通对象；同名参数取第一个（业务代码只用单值） */
  const query = {};
  for (const [k, v] of url.searchParams) query[k] = v;

  return {
    method: request.method,
    url: request.url,
    path: url.pathname,
    headers,
    query,
    body: rawBody,
    __rawBody: rawBody,
    __rawBuf: rawBuf,
    __env: env,
    __isWorkers: true,
  };
}

/** 采集业务代码写出的响应，最后一次性转成 Workers 的 Response */
function makeResCollector() {
  const state = { statusCode: 200, headers: {}, body: '' };
  const res = {
    get statusCode() {
      return state.statusCode;
    },
    set statusCode(v) {
      state.statusCode = v;
    },
    setHeader(k, v) {
      state.headers[k] = v;
    },
    getHeader(k) {
      /* 大小写不敏感查找 */
      const key = Object.keys(state.headers).find((x) => x.toLowerCase() === String(k).toLowerCase());
      return key ? state.headers[key] : undefined;
    },
    end(body) {
      if (body !== undefined && body !== null) {
        /* v3.7.3：二进制直接透传。
           ⚠️ 以前一律 String(body) —— /api/badge 返回的 PNG 被当成 UTF-8 文本后，
              每个 >127 的字节都变成替换字符（89 50 4E 47 → EF BF BD …），
              文件「看着有 200KB」却根本不是图片，浏览器解码失败、canvas 也画不上。
              Response 构造器原生支持 ArrayBuffer / Uint8Array（Buffer 属于后者）。 */
        /* v4.21.0：分片文件下载走 ReadableStream 逐片吐，别把流 String 化 ——
           否则 256MB 文件会被拼成一个巨型字符串，直接把 Worker 内存撑爆。 */
        if (body instanceof ArrayBuffer || body instanceof Uint8Array || ArrayBuffer.isView(body)) {
          state.body = body;
        } else if (typeof ReadableStream !== 'undefined' && body instanceof ReadableStream) {
          state.body = body;
        } else {
          state.body = typeof body === 'string' ? body : String(body);
        }
      }
      return res;
    },
    send(body) {
      return res.end(body);
    },
  };
  return { res, state };
}

/* 各接口的 CORS 预检和响应头由业务代码自己设置，这里只负责路由 */
export default {
  async fetch(request, env, ctx) {
    /* 把 Workers 的绑定暴露给 _lib/env.js 的 getEnv()，
       bcryptjs / neon 等模块在任意深度都能读到环境变量 */
    globalThis.__ENV__ = env || {};

    const req = await adaptRequest(request, env);
    const { res, state } = makeResCollector();

    /* 取出路径里 /api/ 之后的那一段 */
    const m = /\/api\/([a-zA-Z0-9_-]+)/.exec(req.path || '');
    const seg = m ? m[1].toLowerCase() : '';

    try {
      switch (seg) {
        case 'auth':
          await authHandler(req, res);
          break;
        case 'data':
          await dataHandler(req, res);
          break;
        case 'admin':
          await adminHandler(req, res);
          break;
        case 'profile':
          await profileHandler(req, res);
          break;
        case 'content':
          await contentHandler(req, res);
          break;
        /* v3.6.4：班徽代理（跨域图床 → 同源可画） */
        case 'badge':
          await badgeHandler(req, res);
          break;
        /* v4.7.9：作业里的图片直链代理（图床没 CORS，浏览器画不进 canvas） */
        case 'img':
          await imgHandler(req, res);
          break;
        /* v4.7.11：按访客 IP 定位（班级岛天气用），拿不到就回修水 */
        case 'geo':
          await geoHandler(req, res);
          break;
        /* v4.7.11：班级文件中转站（手机 ↔ 电脑 ↔ 班级电脑，KB 级小文件） */
        case 'files':
          await filesHandler(req, res);
          break;
        case 'games':
          await gamesHandler(req, res);
          break;
        case 'study':
          /* v2.6.0：学习卡片联网内容代理（今日诗词 / 有道词典）
             —— 这两个上游没有 CORS 头，浏览器直连会被拦，必须中转 */
          await studyHandler(req, res);
          break;
        case 'scores':
          /* v2.7.0（第四十三轮）：成绩分析。
             服务器只搬数据、不算账 —— 排名 / 均分 / 分数段 / 上线人数
             全部由浏览器实时算，这里只返回原始分。 */
          await scoresHandler(req, res);
          break;
        case 'votes':
          /* v3.5.6（投票管理）：班级投票。表见 ensureSchema。 */
          await votesHandler(req, res);
          break;
        case 'island':
          /* v4.23.1：/api/island/snapshot 交给整包快照同步接口（ClassIsland 插件 M7）；
             v4.25.8：/api/island/actions 交给 control.js（插件上报动作清单，PUT/POST 插件令牌、GET 管理员）；
             其余路径仍是首页班级岛配置（公开读、管理员写）。 */
          if (/^\/api\/island\/actions\/?$/.test(req.path || '')) await controlHandler(req, res);
          else if (/^\/api\/island\/(snapshot|capture)\/?$/.test(req.path || '')) await snapshotHandler(req, res);
          else await islandHandler(req, res);
          break;
        case 'boards':
          /* v3.8.4（站主）：板块分享链接 —— 链接只指向板块，内容现查数据库。
             游客凭 token 可解析，其它动作（建/改/撤销）仅管理员。 */
          await boardsHandler(req, res);
          break;
        case 'exams':
          /* v4.10.6（站主）：考试看板（Novora）接入 —— 大屏读今天的考试，
             后台同步整份快照、新增考试并写回。数据放 KV，不占 Neon。 */
          await examsHandler(req, res);
          break;
        case 'music':
    /* v3.5.20：按歌名+歌手补全歌曲时长（VoiceHub 的 durationSeconds 全空） */
    await musicHandler(req, res);
    break;
  case 'vh':
          /* v3.5.13（站主 #3）：VoiceHub 点歌平台只读代理。
             上游实例无 CORS 头，浏览器直连会被拦，走这里中转。 */
          await voicehubHandler(req, res);
          break;
        /* v4.23.0（站主）：ClassIsland 插件远程指令（V5 模块 D 提前落地）
           GET /api/commands（插件令牌 + HMAC 签名）、POST /api/commands/{id}/receipt、
           管理端新建 / 撤销 / 列表。表 site_commands / site_command_receipts。 */
        case 'commands':
          await commandsHandler(req, res);
          break;
        /* v4.25.0（站主）：插件控制页接口（独立 control.html 的身份门、老师二维码凭证、
           通知模板入库、控制页入口设置）。表 site_control / site_notice_templates。 */
        case 'control':
          await controlHandler(req, res);
          break;
        /* v4.25.2（站主）：课表与时间表（结构化课表 + 作息，site_settings.timetable）；
           公开读（带今日课表 today）、管理员保存（rev 乐观锁）。 */
        case 'timetable':
          await timetableHandler(req, res);
          break;
        default:
          /* 404 也要回 CORS 头，否则跨域下浏览器会把响应整个拦掉，
             前端只看到含糊的 "Failed to fetch"，分不清是路径写错还是后端没配 */
          cors(req, res);
          res.statusCode = 404;
          res.setHeader('Content-Type', 'application/json; charset=utf-8');
          res.end(JSON.stringify({ ok: false, error: '未知接口：/api/' + (seg || '(空)') }));
      }
    } catch (e) {
      console.error('[worker]', seg, e && e.stack ? e.stack : e);
      cors(req, res);
      res.statusCode = 500;
      res.setHeader('Content-Type', 'application/json; charset=utf-8');
      res.end(JSON.stringify({ ok: false, error: '服务器内部错误' }));
    }

    /* 204/304 在 Web 标准里不允许带响应体，Workers 的 Response 构造器
       会对非空 body 直接抛 TypeError。必须传 null。
       （Vercel 的 Node ServerResponse 没这个限制，所以这里要单独处理。） */
    const noBody = state.statusCode === 204 || state.statusCode === 304;

    /* 构建标记：由 CI 注入（wrangler.toml 的 [vars] BUILD_SHA）。
       存在的意义是**可验证** —— 自动部署后 curl 一下响应头，
       就能确认线上跑的是不是刚推上去的那份代码。
       不是为了好看：本项目踩过「job 全绿、线上却还是旧代码」的坑，
       有个能一眼核对的标记，排查成本从「猜」降到「看一眼」。
       本地开发时没这个变量，就不输出这个头。 */
    if (env && env.BUILD_SHA) state.headers['X-Build-Sha'] = String(env.BUILD_SHA);
    /* 代码版本号：不管谁部署的（CI 还是 Cloudflare Git 集成），都会带上它 */
    state.headers['X-Api-Ver'] = API_VER;
    /* 2026-10-08：触发一次重部署，让 Cloudflare 新配的 ADMIN_SECRETS_KEY 变量
       被运行中的 Worker 读到（改环境变量不会自动重部署，需重新发布一次）。 */

    return new Response(noBody ? null : state.body, {
      status: state.statusCode,
      headers: state.headers,
    });
  },

  /* ------------------------------------------------------------
     定时任务：每天自动备份一次（Cloudflare Cron Trigger）
     —— 配置见 wrangler.toml。没配 KV 时会直接跳过，不会报错。
     ------------------------------------------------------------ */
  async scheduled(event, env, ctx) {
    globalThis.__ENV__ = env || {};
    /* ① 成绩缓存日备份（原有） */
    try {
      const m = await import('./scores.js');
      const r = await m.runDailyBackup();
      console.log('[cron] daily backup:', JSON.stringify(r));
    } catch (e) {
      console.error('[cron] daily backup failed:', e && e.stack ? e.stack : e);
    }
    /* ② v3.9.8：全量数据快照（data_backups）—— 站主要求「每次更新能自动备份一次」，
       以前 cron 只备成绩，业务数据一直没进快照。 */
    try {
      const day = new Date().toISOString().slice(0, 10);
      const r2 = await runAutoBackup('auto-' + day);
      console.log('[cron] data backup:', JSON.stringify(r2));
    } catch (e) {
      console.error('[cron] data backup failed:', e && e.stack ? e.stack : e);
    }
  },
};
