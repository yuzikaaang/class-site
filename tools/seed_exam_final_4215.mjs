#!/usr/bin/env node
/* v4.21.5 一次性：把「期末考试」重要日期（含高二/高一考试范围）写入云端 important_dates。
   幂等：同名条目覆盖更新，其余条目原样保留。口令不进仓库。 */
import fs from 'node:fs';

const API = process.env.CLS_API || 'https://api.classsite.dpdns.org';
const USER = process.env.CLS_AI_USER || 'aibot';
const PASS = process.env.CLS_AI_PASS
  || (fs.existsSync(process.env.HOME + '/.cls_ai_pass')
      ? fs.readFileSync(process.env.HOME + '/.cls_ai_pass', 'utf8').trim() : '');
const APPLY = process.argv.includes('--apply');
if (!PASS) { console.error('✗ 缺口令'); process.exit(1); }

const scope = [
  { sub: '高二·语文', txt: '选择性必修上册和中册' },
  { sub: '高二·数学', txt: '选择性必修一全册（北师大版）' },
  { sub: '高二·英语', txt: '选择性必修一 + 选择性必修二 unit 1 — unit 3' },
  { sub: '高二·物理', txt: '必修三全册 + 选择性必修一全册' },
  { sub: '高二·化学', txt: '选必一全册，选必二第一章、第二章' },
  { sub: '高二·生物', txt: '必修二第六章至选择性必修二第二章' },
  { sub: '高二·历史', txt: '选必一全册 + 选必二第一单元、第二单元' },
  { sub: '高二·地理', txt: '选必一 + 选必二第一、二、三章' },
  { sub: '高二·政治', txt: '必修四 + 选修一' },
  { sub: '高一·语文', txt: '必修上' },
  { sub: '高一·数学', txt: '必修一全册（北师大版）' },
  { sub: '高一·英语', txt: '必修一 + 必修二 unit 1、unit 2' },
  { sub: '高一·物理', txt: '必修一，必修二第一章' },
  { sub: '高一·化学', txt: '必修一全册' },
  { sub: '高一·生物', txt: '必修1第1章到第5章' },
  { sub: '高一·历史', txt: '纲要上 1—19 课' },
  { sub: '高一·地理', txt: '必修一' },
  { sub: '高一·政治', txt: '必修一、必修二全部内容' }
];
const exam = { name: '期末考试', date: '2027-01-26T08:00:00', endDate: '2027-01-27', scope };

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
let list = items.important_dates;
if (typeof list === 'string') { try { list = JSON.parse(list); } catch { list = []; } }
if (!Array.isArray(list)) list = [];
console.log('云端现有重要日期 ' + list.length + ' 条：' + list.map(x => x.name).join(' / '));

const idx = list.findIndex(x => x && x.name === exam.name);
if (idx >= 0) { console.log('已存在「期末考试」→ 覆盖更新'); list[idx] = exam; }
else { console.log('追加「期末考试」1 条'); list.push(exam); }

if (!APPLY) { console.log('\n--dry：未写库。加 --apply 生效。'); process.exit(0); }

const wr = await fetch(API + '/api/content', {
  method: 'PUT', headers: { 'Content-Type': 'application/json', ...H },
  body: JSON.stringify({ items: { important_dates: list } })
});
const wj = await wr.json();
if (!wj || wj.ok === false) { console.error('✗ 写入失败：' + JSON.stringify(wj).slice(0, 300)); process.exit(1); }
console.log('✓ 已写入云端 important_dates，共 ' + list.length + ' 条');

const rr = await fetch(API + '/api/content', { headers: H });
const rj = await rr.json();
const back = (rj.items || {}).important_dates || [];
const found = back.find(x => x && x.name === '期末考试');
console.log('✓ 回读校验：' + (found ? ('期末考试 ' + found.scope.length + ' 科，' + found.date + ' → ' + found.endDate) : '未找到'));
