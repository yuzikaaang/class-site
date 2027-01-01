/* ============================================================================
 * 插件在线状态（v4.25.5，对接插件《网站对接清单》§1）
 * ----------------------------------------------------------------------------
 * 思路：插件本身每 30 秒拉一次 /api/commands、执行后写回执、每 5 分钟同步快照，
 * 这些请求就是天然的在线信号。服务端把它们最后一次出现的时间记进
 * site_settings.plugin_status（不新建表、不动 schema），控制页据此显示
 * 「在线 / 离线（最后活跃 x 分钟前）」。
 *
 * 存储形状（site_settings 单个键，读改写）：
 *   { lastSeenMs, lastVia, lastPullMs?, lastReceiptMs?, lastSnapshotMs?,
 *     device?, version? }
 * 判定：ONLINE_MS 内活跃过算在线（默认 120 秒；插件轮询间隔默认 30 秒，
 * 同时兼容把间隔调到 60–90 秒的情况）。
 * ========================================================================= */

import { getSql, getSiteSetting, setSiteSetting } from './db.js';

export const PLUGIN_ONLINE_MS = 120 * 1000;
const KEY = 'plugin_status';

function iso8(ms) {
  if (!ms) return null;
  return new Date(Number(ms) + 8 * 3600000).toISOString().slice(0, 19) + '+08:00';
}

/** 把毫秒时间戳整理成给前端看的在线状态（不暴露冗余字段） */
export function pluginStatusView(raw) {
  const st = (raw && typeof raw === 'object' && !Array.isArray(raw)) ? raw : null;
  const lastMs = st && Number(st.lastSeenMs) ? Number(st.lastSeenMs) : 0;
  const now = Date.now();
  const online = !!lastMs && (now - lastMs) <= PLUGIN_ONLINE_MS;
  const agoSec = lastMs ? Math.max(0, Math.round((now - lastMs) / 1000)) : null;
  return {
    known: lastMs > 0,
    online,
    lastSeenMs: lastMs || null,
    lastSeenAt: iso8(lastMs),
    agoSec,
    lastVia: st ? String(st.lastVia || '') : '',
    lastPullAt: iso8(st && st.lastPullMs),
    lastReceiptAt: iso8(st && st.lastReceiptMs),
    lastSnapshotAt: iso8(st && st.lastSnapshotMs),
    device: st ? String(st.device || '') : '',
    version: st ? String(st.version || '') : '',
    thresholdSec: Math.round(PLUGIN_ONLINE_MS / 1000),
  };
}

/**
 * 记录一次插件活动。失败静默（在线状态只是展示信息，绝不能拖垮指令拉取）。
 * @param {object} req   Worker 请求对象
 * @param {'pull'|'receipt'|'snapshot'|'capture'} via 来自哪类请求
 * @param {{device?:string, version?:string}} [extra]
 */
export async function touchPlugin(req, via, extra) {
  try {
    const sql = getSql();
    const prev = await getSiteSetting(sql, KEY, null);
    const cur = (prev && typeof prev === 'object' && !Array.isArray(prev)) ? prev : {};
    const now = Date.now();
    const next = { ...cur, lastSeenMs: now, lastVia: String(via || '') };
    if (via === 'pull') next.lastPullMs = now;
    if (via === 'receipt') next.lastReceiptMs = now;
    if (via === 'snapshot') next.lastSnapshotMs = now;
    if (extra && extra.device) next.device = String(extra.device).slice(0, 64);
    if (extra && extra.version) next.version = String(extra.version).slice(0, 40);
    await setSiteSetting(sql, KEY, next);
  } catch (e) {
    /* 忽略：在线状态写失败不影响主流程 */
  }
}

/** 读取当前插件在线状态（给控制页 / 列表接口用） */
export async function getPluginStatus() {
  try {
    const raw = await getSiteSetting(getSql(), KEY, null);
    return pluginStatusView(raw);
  } catch (e) {
    return pluginStatusView(null);
  }
}
