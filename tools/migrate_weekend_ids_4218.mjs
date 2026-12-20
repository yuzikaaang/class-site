#!/usr/bin/env node
/* v4.21.8：把历史上「周末作业沿用了周作业 id（wYYYY-MM-DD）」的期次改成
   wYYYY-MM-DDwe，避免与周一~周四的周作业自动期次同 id 冲突。
   幂等：只改标题含「周末作业」且 id 不带 we 后缀的自动周 id；其余期次原样保留。
   口令不进仓库。 */
import fs from 'node:fs';

const API = process.env.CLS_API || 'https://api.classsite.dpdns.org';
const USER = process.env.CLS_AI_USER || 'aibot';
const PASS = process.env.CLS_AI_PASS
  || (fs.existsSync(process.env.HOME + '/.cls_ai_pass')
      ? fs.readFileSync(process.env.HOME + '/.cls_ai_pass', 'utf8').trim() : '');
const APPLY = process.argv.includes('--apply');
if (!PASS) { console.error('✗ 缺口令'); process.exit(1); }

const lr = await fetch(API + '/api/auth?action=login', {
  method: 'POST', headers: { 'Content-Type': 'application/json' },
  body: JSON.stringify({ username: USER, password: PASS })
});
const lj = await lr.json();
if (!lj.token) { console.error('✗ 登录失败：' + JSON.stringify(lj).slice(0, 200)); process.exit(1); }
const H = { Authorization: 'Bearer ' + lj.token };

const gr = await fetch(API + '/api/content', { headers: H });
const gj = await gr.json();
const items = (gj && gj.items) || {};
let list = items.holiday_homeworks;
if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
if (!Array.isArray(list)) list = [];
console.log('云端现有作业期次 ' + list.length + ' 条');

const ids = new Set(list.map((x) => String((x && x.id) || '')));
const changes = [];
const out = list.map((h) => {
  if (!h || typeof h !== 'object') return h;
  const id = String(h.id || '');
  const title = String(h.title || '');
  if (/^w\d{4}-\d{2}-\d{2}$/.test(id) && /周末作业/.test(title)) {
    const nid = id + 'we';
    if (ids.has(nid)) {
      console.log('  ! ' + id + ' → ' + nid + ' 已存在，跳过');
      return h;
    }
    changes.push(id + ' → ' + nid + '（' + title + '）');
    ids.add(nid);
    return Object.assign({}, h, { id: nid });
  }
  return h;
});
if (!changes.length) { console.log('✓ 无需迁移（没有沿用周作业 id 的周末作业）'); process.exit(0); }
console.log('待迁移 ' + changes.length + ' 条：\n  ' + changes.join('\n  '));
if (!APPLY) { console.log('\n--dry：未写库。加 --apply 生效。'); process.exit(0); }

const wr = await fetch(API + '/api/content', {
  method: 'PUT', headers: { 'Content-Type': 'application/json', ...H },
  body: JSON.stringify({ items: { holiday_homeworks: out } })
});
const wj = await wr.json();
if (!wj || wj.ok === false) { console.error('✗ 写入失败：' + JSON.stringify(wj).slice(0, 300)); process.exit(1); }
console.log('✓ 已写入云端 holiday_homeworks');

const rr = await fetch(API + '/api/content', { headers: H });
const rj = await rr.json();
const back = (rj.items || {}).holiday_homeworks || [];
console.log('✓ 回读校验：' + back.length + ' 条；' + back.map((h) => h.id).join(' / '));
