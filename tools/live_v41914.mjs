/* v4.19.14 线上验收：画像选人列表按本次考试排名排序 + 名次徽章 */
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
/* 关键：准考证号越大，分数越高 —— 排名顺序与编号顺序相反，才能验证排序真的改了 */
function mkRows(examId) {
  const plan = [
    ['余子康','1229050001'],  /* 编号最小，分数最低 → 应排最后 */
    ['欧阳娜娜','1229050002'],
    ['李四','1229050003'],
    ['王五','1229050004'],
    ['赵六','1229050005'],
    ['钱七','1229050006'],    /* 编号最大，分数最高 → 应排第 1 */
  ];
  return plan.map(([name, no], i) => {
    const r = { id: examId * 100 + i, uid: 900 + i, name, no, mine: name === '钱七', s: {}, schoolRank: i + 3 };
    SUBJECTS.forEach((s, k) => {
      const base = [60,70,65,40,40,40][k] + i * 12;  /* i 越大分越高 */
      r.s[s.key] = { raw: base, assigned: s.graded ? base + 5 : null, rank: 6 - i };
    });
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
    token: 'mock-token', user: { id: 905, displayName: '钱七', role: 'admin' },
  }));
});
await page.route('**/api/**', async (route) => {
  const u = new URL(route.request().url());
  if (u.pathname.endsWith('/api/auth')) {
    return route.fulfill(json({ ok: true, user: { id: 905, displayName: '钱七', role: 'admin' } }));
  }
  if (u.pathname.endsWith('/api/scores')) {
    const a = u.searchParams.get('action');
    if (a === 'list') return route.fulfill(json({ ok: true, exams, config: { access: 'published' } }));
    if (a === 'board') {
      const id = Number(u.searchParams.get('exam') || 2);
      return route.fulfill(json({ ok: true, exam: exams.find(e => e.id === id) || exams[0], rows: mkRows(id) }));
    }
    if (a === 'me') return route.fulfill(json({ ok: true, items: [] }));
  }
  return route.fulfill(json({ ok: true }));
});

let pass = 0, fail = 0;
const t = (n, ok, x) => { if (ok) { pass++; console.log('  ✓ ' + n + (x ? '  [' + x + ']' : '')); } else { fail++; console.log('  ✗ ' + n + (x ? '  [' + x + ']' : '')); } };

await page.goto(SITE + 'index.html#/scores/me?r=' + Date.now(), { waitUntil: 'domcontentloaded', timeout: 60000 });
await page.waitForTimeout(3200);
await page.evaluate(() => {
  try { if (typeof AUTH !== 'undefined') AUTH.user = { id: 905, displayName: '钱七', role: 'admin' }; } catch (e) {}
  const g = document.getElementById('loginGuideMask'); if (g) g.style.display = 'none';
});
await page.evaluate(() => { try { scRenderPane(); } catch (e) {} });
await page.waitForTimeout(800);

/* 打开选人弹层 */
await page.evaluate(() => { try { scVPickOpen(); } catch (e) {} });
await page.waitForTimeout(400);

const snap = await page.evaluate(() => {
  const list = document.getElementById('scVPickList');
  const foot = document.getElementById('scVPickFoot');
  const items = list ? [...list.querySelectorAll('.sc-vpick-item')] : [];
  return {
    count: items.length,
    rows: items.map(el => ({
      rank: (el.querySelector('.sc-vpick-rk') || {}).textContent || '',
      name: (el.querySelector('.sc-vpick-nm') || {}).textContent || '',
      sid: (el.querySelector('.sc-vpick-sid') || {}).textContent || '',
    })),
    foot: foot ? foot.textContent : '',
  };
});
console.log('  列表:', JSON.stringify(snap.rows));
console.log('  底部:', snap.foot);

t(snap.count === 6, '选人列表 6 人');
t(snap.rows[0].name === '钱七', '第 1 位是分数最高的钱七（编号最大）');
t(snap.rows[snap.rows.length - 1].name === '余子康', '最后一位是分数最低的余子康（编号最小）');
t(snap.rows[0].rank === '1', '第 1 位名次徽章显示 1');
t(snap.rows[1].rank === '2', '第 2 位名次徽章显示 2');
const ranks = snap.rows.map(r => Number(r.rank)).filter(n => !isNaN(n));
t(ranks.every((v, i) => i === 0 || v >= ranks[i - 1]), '名次徽章递增（按排名排序）');
t(/按本次考试排名排序/.test(snap.foot), '底部提示为「按本次考试排名排序」');
t(!/按准考证号排序/.test(snap.foot), '底部不再写「按准考证号排序」');

/* 搜索仍能筛人 */
await page.evaluate(() => { try { scVPickType('李四'); } catch (e) {} });
await page.waitForTimeout(250);
const filtered = await page.evaluate(() => {
  const list = document.getElementById('scVPickList');
  return list ? [...list.querySelectorAll('.sc-vpick-nm')].map(x => x.textContent.trim()) : [];
});
t(filtered.length === 1 && filtered[0] === '李四', '搜索「李四」仍能精确筛选');

t(errs.length === 0, '零 JS 报错', errs.join(' | '));
console.log('\n' + (fail === 0 ? '✓ v4.19.14 线上验收全部通过' : '✗ 有 ' + fail + ' 项失败') + '（' + pass + '/' + (pass + fail) + '）');
await browser.close();
process.exit(fail === 0 ? 0 : 1);
