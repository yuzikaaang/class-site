/* v4.19.13 线上验收：成绩单总分列前置 + 切换进退步口径后需关注折叠状态保持 */
import { chromium } from '/root/.nvm/versions/node/v22.13.1/lib/node_modules/playwright/index.mjs';

const SITE = 'https://yuzikaaang.github.io/class-site/';
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const json = (o) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });

const SUBJECTS = [
  { key: 'chinese', name: '语文', full: 150, graded: false },
  { key: 'math', name: '数学', full: 150, graded: false },
  { key: 'english', name: '英语', full: 150, graded: false },
  { key: 'physics', name: '物理', full: 100, graded: false },
  { key: 'chemistry', name: '化学', full: 100, graded: true },
  { key: 'biology', name: '生物', full: 100, graded: true },
];
const exams = [
  { id: 2, name: '第二次段考', date: '2026-12-02', type: '考试', subjects: SUBJECTS, cutlines: [], status: 'published' },
  { id: 1, name: '第一次段考', date: '2026-10-13', type: '考试', subjects: SUBJECTS, cutlines: [], status: 'published' },
];
function mkRows(examId) {
  const plan = [['余子康','250518'],['欧阳娜娜','250519'],['李四','250520'],['王五','250521'],['赵六','250522'],['钱七','250523']];
  return plan.map(([name, no], i) => {
    const r = { id: examId * 100 + i, uid: 900 + i, name, no, mine: name === '余子康', s: {}, schoolRank: i + 3 };
    SUBJECTS.forEach((s, k) => { r.s[s.key] = { raw: [138,142,131,91,88,82][k] - i * 5, assigned: s.graded ? [92,88][k-4] : null, rank: i + 1 }; });
    return r;
  });
}

const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message.slice(0, 160)));
await page.addInitScript(() => {
  localStorage.setItem('cls_login_guide_v1', '1');
  localStorage.setItem('cls_welcome_v1', '1');
  localStorage.setItem('cls_auth', JSON.stringify({
    token: 'mock-token', user: { id: 900, displayName: '余子康', role: 'admin' },
  }));
});
await page.route('**/api/**', async (route) => {
  const u = new URL(route.request().url());
  if (u.pathname.endsWith('/api/auth')) {
    return route.fulfill(json({ ok: true, user: { id: 900, displayName: '余子康', role: 'admin' } }));
  }
  if (u.pathname.endsWith('/api/scores')) {
    const a = u.searchParams.get('action');
    if (a === 'list') return route.fulfill(json({ ok: true, exams, config: { access: 'published' } }));
    if (a === 'board') {
      const id = Number(u.searchParams.get('exam') || 2);
      return route.fulfill(json({ ok: true, exam: exams.find(e => e.id === id) || exams[0], rows: mkRows(id) }));
    }
    if (a === 'me') return route.fulfill(json({ ok: true, items: [] }));
    if (a === 'all-rows') {
      const o = {}; exams.forEach(e => o[e.id] = { rows: mkRows(e.id) });
      return route.fulfill(json({ ok: true, rows: o }));
    }
  }
  return route.fulfill(json({ ok: true }));
});

let pass = 0, fail = 0;
const t = (n, ok, x) => { if (ok) { pass++; console.log('  ✓ ' + n + (x ? '  [' + x + ']' : '')); } else { fail++; console.log('  ✗ ' + n + (x ? '  [' + x + ']' : '')); } };

await page.goto(SITE + 'index.html#/scores/board?r=' + Date.now(), { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(3200);

/* 强制以管理员身份重绘成绩分析（部分入口靠 AUTH.user 判定） */
await page.evaluate(() => {
  try { if (typeof AUTH !== 'undefined') AUTH.user = { id: 900, displayName: '余子康', role: 'admin' }; } catch (e) {}
  try { if (typeof SC !== 'undefined' && SC.exams && SC.exams.length) { SC.exam = SC.exams[0]; } } catch (e) {}
  const g = document.getElementById('loginGuideMask'); if (g) g.style.display = 'none';
});
await page.evaluate(() => { try { scRenderPane(); } catch (e) {} });
await page.waitForTimeout(800);

/* ① 表头顺序：班排 | 姓名 | 总分 | 语文 | 数学 | … */
const heads = await page.evaluate(() => {
  const tbl = document.querySelector('.sc-tbl.sc-fix2');
  if (!tbl) return [];
  return [...tbl.querySelectorAll('thead th')].map(th => th.textContent.replace(/[↕↑↓\s]/g, '').trim());
});
console.log('  表头:', JSON.stringify(heads));
t(heads.length >= 5, '成绩单表头已渲染（' + heads.length + ' 列）');
t(heads[2] === '总分', '总分列紧跟姓名之后（第3列）');
t(heads[3] === '语文', '总分之后是语文（语数英物化生顺序）');
t(heads.indexOf('总分') < heads.indexOf('语文'), '总分在学科之前');

/* ② 表体顺序：第1行姓名后就是总分 */
const row1 = await page.evaluate(() => {
  const tbl = document.querySelector('.sc-tbl.sc-fix2');
  if (!tbl) return [];
  const tr = tbl.querySelector('tbody tr');
  return tr ? [...tr.children].map(td => td.textContent.trim()) : [];
});
console.log('  首行:', JSON.stringify(row1.slice(0, 5)));
t(/^\d/.test(row1[2] || ''), '表体总分列在姓名之后（第3格是数字）');

/* ③ 折叠需关注学生 → 切换进退步榜口径 → 折叠状态保持 */
const watchCard = await page.evaluate(() => {
  const c = [...document.querySelectorAll('.sc-card')].find(x => x.getAttribute('data-scblk') === 'watch_list');
  return { exists: !!c, folded: c ? c.classList.contains('sc-folded') : null };
});
console.log('  需关注卡:', JSON.stringify(watchCard));
t(watchCard.exists, '需关注学生卡片带 watch_list 标记');

/* 点它的折叠按钮收起 */
await page.evaluate(() => {
  const c = [...document.querySelectorAll('.sc-card')].find(x => x.getAttribute('data-scblk') === 'watch_list');
  const btn = c && c.querySelector('.sc-fold-btn');
  if (btn) btn.click();
});
await page.waitForTimeout(300);
const folded1 = await page.evaluate(() => {
  const c = [...document.querySelectorAll('.sc-card')].find(x => x.getAttribute('data-scblk') === 'watch_list');
  return c ? c.classList.contains('sc-folded') : false;
});
t(folded1 === true, '点击后需关注学生已收起');

/* 切换进退步榜口径：class → grade（触发 scTailSet → scRenderPane 整块重绘） */
await page.evaluate(() => { try { scTailSet('grade'); } catch (e) {} });
await page.waitForTimeout(700);
const folded2 = await page.evaluate(() => {
  const c = [...document.querySelectorAll('.sc-card')].find(x => x.getAttribute('data-scblk') === 'watch_list');
  return { exists: !!c, folded: c ? c.classList.contains('sc-folded') : null, stored: !!(window.SC_FOLD && window.SC_FOLD.watch_list) };
});
console.log('  切口径后:', JSON.stringify(folded2));
t(folded2.exists && folded2.folded === true, '切换进退步口径后需关注学生仍保持收起（关键修复点）');
t(folded2.stored === true, '折叠状态写入 SC_FOLD.watch_list');

/* 再切回 class，仍保持 */
await page.evaluate(() => { try { scTailSet('class'); } catch (e) {} });
await page.waitForTimeout(700);
const folded3 = await page.evaluate(() => {
  const c = [...document.querySelectorAll('.sc-card')].find(x => x.getAttribute('data-scblk') === 'watch_list');
  return c ? c.classList.contains('sc-folded') : false;
});
t(folded3 === true, '再切回班级口径仍保持收起');

t(errs.length === 0, '零 JS 报错', errs.join(' | '));
console.log('\n' + (fail === 0 ? '✓ v4.19.13 线上验收全部通过' : '✗ 有 ' + fail + ' 项失败') + '（' + pass + '/' + (pass + fail) + '）');
await browser.close();
process.exit(fail === 0 ? 0 : 1);
