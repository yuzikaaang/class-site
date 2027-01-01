/* ============================================================================
 * _lib/notice.js —— 远程指令 notice 负载的校验与归一化（v4.25.0）
 * ----------------------------------------------------------------------------
 * 为什么单独抽出来：
 *   · /api/commands 新建通知要用（normNotice）
 *   · /api/control 保存通知模板要用（同一套口径）
 *   两个接口共用一份校验，避免「控制页能保存、发送时被拒」这类漂移。
 *
 * v4.25.1：
 *   · 通知标题由服务端统一生成「【身份】发来一条【定时/即时】消息」，不再让发送者手填；
 *   · 去掉 sender 字段（身份已在标题里）；voice 默认 both；
 *   · 新增 composeNoticeTitle / composeSpeakText（标题与正文一起朗读）。
 *
 * v4.25.0 通知拓展（V5 块 2）：
 *   repeat —— { count: 1–10, intervalMin: 1–120 }，服务端按次数展开成多条 notice 指令
 *             （插件端无需改动即可按 executeAt 依次弹出；payload 带 index 标明第几次）
 *   audio  —— { url, fileName, size, durationSec, sha256? }；url 走 file 指令同一套
 *             域名白名单与 https 校验，大小 ≤ 5MB、时长 ≤ 30 秒；创建通知时另建一条
 *             file 指令把音频下发到插件 Downloads（复用 file 传输链路）
 * ========================================================================= */

import { getEnv } from './env.js';

export const FILE_MAX_ITEM = 50 * 1024 * 1024;    /* 单文件 50MB */
export const FILE_MAX_TOTAL = 200 * 1024 * 1024;  /* 合计 200MB */
export const FILE_MAX_COUNT = 10;
export const AUDIO_MAX_BYTES = 5 * 1024 * 1024;   /* 音频附件 5MB */
export const AUDIO_MAX_SECONDS = 30;              /* 音频附件 30 秒 */
export const REPEAT_MAX_COUNT = 10;
export const REPEAT_MAX_INTERVAL_MIN = 120;
export const DEFAULT_FILE_HOSTS = ['api.classsite.dpdns.org'];

export function clen(s) {
  return Array.from(String(s == null ? '' : s)).length;
}

export function bad(msg) { return { error: msg }; }

/** 允许的文件/音频直链域名（环境变量 COMMANDS_FILE_HOSTS 可覆盖，逗号分隔） */
export function fileHosts() {
  const raw = getEnv('COMMANDS_FILE_HOSTS');
  const list = raw ? raw.split(',').map((x) => x.trim().toLowerCase()).filter(Boolean) : [];
  return list.length ? list : DEFAULT_FILE_HOSTS;
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** 文件名净化：去路径、去控制字符、限长（与 /api/commands 既有口径一致） */
export function cleanFileName(raw) {
  let s = String(raw == null ? '' : raw).replace(/\\/g, '/');
  s = s.split('/').pop() || '';
  s = s.replace(/[\u0000-\u001f\u007f]/g, '').trim();
  if (!s || s === '.' || s === '..') s = 'file';
  if (clen(s) > 120) {
    const arr = Array.from(s);
    const dot = arr.lastIndexOf('.');
    if (dot > 0 && arr.length - dot <= 12) {
      s = arr.slice(0, 100).join('') + arr.slice(dot).join('');
    } else {
      s = arr.slice(0, 120).join('');
    }
  }
  return s;
}

function normRepeat(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'repeat 格式不正确' };
  const count = raw.count === undefined || raw.count === null || raw.count === '' ? 1 : Number(raw.count);
  const intervalMin = raw.intervalMin === undefined || raw.intervalMin === null || raw.intervalMin === ''
    ? 5 : Number(raw.intervalMin);
  if (!Number.isInteger(count) || count < 1 || count > REPEAT_MAX_COUNT) {
    return { error: '重复次数须为 1–' + REPEAT_MAX_COUNT + ' 的整数' };
  }
  if (!Number.isInteger(intervalMin) || intervalMin < 1 || intervalMin > REPEAT_MAX_INTERVAL_MIN) {
    return { error: '重复间隔须为 1–' + REPEAT_MAX_INTERVAL_MIN + ' 分钟的整数' };
  }
  if (count <= 1) return {};
  return { repeat: { count, intervalMin } };
}

function normAudio(raw) {
  if (raw === undefined || raw === null) return {};
  if (typeof raw !== 'object' || Array.isArray(raw)) return { error: 'audio 格式不正确' };
  let u;
  try { u = new URL(String(raw.url || '')); } catch (e) { return { error: '音频直链格式不正确' }; }
  if (u.protocol !== 'https:') return { error: '音频直链必须为 https' };
  const hosts = fileHosts();
  if (!hosts.includes(u.hostname.toLowerCase())) {
    return { error: '音频直链域名不在允许列表内（仅支持 ' + hosts.join('、') + '）' };
  }
  const fileName = cleanFileName(raw.fileName || (u.pathname.split('/').pop() || 'audio'));
  const size = Number(raw.size);
  if (!Number.isFinite(size) || size < 0 || size > AUDIO_MAX_BYTES) {
    return { error: '音频大小须为 0–5MB' };
  }
  const dur = Number(raw.durationSec);
  if (!Number.isFinite(dur) || dur <= 0 || dur > AUDIO_MAX_SECONDS) {
    return { error: '音频时长须为 1–30 秒' };
  }
  const item = {
    url: u.toString(),
    fileName,
    size: Math.round(size),
    durationSec: Math.round(dur * 10) / 10,
  };
  if (raw.sha256 !== undefined && raw.sha256 !== null && String(raw.sha256) !== '') {
    const sha = String(raw.sha256).trim().toLowerCase();
    if (!/^[0-9a-f]{64}$/.test(sha)) return { error: '音频 sha256 须为 64 位十六进制' };
    item.sha256 = sha;
  }
  return { audio: item };
}

/** 职务名清洗：去掉【】与换行，最多 8 个字（通知 / 文件标题共用） */
function whoLabel(who) {
  const w = String(who == null ? '' : who).replace(/[【】\r\n\t]/g, '').trim() || '班级站';
  const arr = Array.from(w);
  return arr.length > 8 ? arr.slice(0, 8).join('') : w;
}

/**
 * 通知标题（服务端统一生成，v4.25.1）：
 *   【身份】发来一条【定时/即时】消息
 * 身份最多占 8 个字（标题整体上限 20 字），超长时截断身份。
 */
export function composeNoticeTitle(who, scheduled) {
  return '【' + whoLabel(who) + '】发来一条' + (scheduled ? '【定时】' : '【即时】') + '消息';
}

/**
 * 文件下发标题（v4.25.5）：
 *   【职务】发来N个文件
 * 例如「【班主任】发来2个文件」；N 为本次下发的文件个数（1–10）。
 */
export function composeFileTitle(who, count) {
  const n = Math.max(1, Math.min(10, Number(count) || 1));
  return '【' + whoLabel(who) + '】发来' + n + '个文件';
}

/**
 * 朗读文字（v4.25.5：只朗读正文，不朗读标题）。
 * 上限 500 字，与插件口径一致；无正文时返回空串（调用方不写 speakText）。
 */
export function composeSpeakText(title, content) {
  /* title 参数保留只为兼容旧调用，不再拼进播报文字 */
  void title;
  const c = String(content == null ? '' : content).trim();
  const arr = Array.from(c);
  return arr.length > 500 ? arr.slice(0, 500).join('') : c;
}

/**
 * notice 负载归一化（唯一裁判）。
 * 成功返回 { payload }，失败返回 { error }。
 * v4.25.1：title 可缺省（发通知时由服务端生成）；sender 不再写入；
 *   content 必填（1–500 字）；voice 缺省为 both（标题和正文都朗读）。
 */
export function normNotice(p) {
  if (!p || typeof p !== 'object') return bad('notice.payload 格式不正确');
  const title = String(p.title == null ? '' : p.title).trim();
  if (title && clen(title) > 20) return bad('通知标题最多 20 个字');
  const content = String(p.content == null ? '' : p.content);
  if (clen(content.trim()) < 1) return bad('通知正文不能为空');
  if (clen(content) > 500) return bad('通知正文最多 500 个字');
  const type = String(p.type == null || p.type === '' ? 'notice' : p.type).toLowerCase();
  if (type !== 'notice' && type !== 'urgent') return bad('通知类型只能是 notice 或 urgent');
  const voice = String(p.voice == null || p.voice === '' ? 'both' : p.voice).toLowerCase();
  if (voice !== 'none' && voice !== 'speech' && voice !== 'both') {
    return bad('语音方式只能是 none、speech 或 both');
  }
  const out = { content, type, voice };
  if (title) out.title = title;
  if (p.speakText !== undefined && p.speakText !== null && String(p.speakText) !== '') {
    const st = String(p.speakText);
    if (clen(st) > 500) return bad('播报文字最多 500 个字');
    out.speakText = st;
  }
  const rep = normRepeat(p.repeat);
  if (rep.error) return bad(rep.error);
  if (rep.repeat) out.repeat = rep.repeat;
  const aud = normAudio(p.audio);
  if (aud.error) return bad(aud.error);
  if (aud.audio) out.audio = aud.audio;
  return { payload: out };
}

/** 音频附件 → file 指令的 files 项（供 /api/commands 额外下发一条 file 指令） */
export function audioToFileItem(audio) {
  const item = { url: audio.url, fileName: audio.fileName, size: audio.size };
  if (audio.sha256) item.sha256 = audio.sha256;
  return item;
}

export { pad2 };
