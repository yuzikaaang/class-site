/* v4.19.11 视觉验收：姓名列固定 70px 窄宽度、4 字姓名完整显示
   本地起服务 + mock 后端（行带 no 字段）+ 真浏览器截图 */
import { chromium } from '/root/.nvm/versions/node/v22.13.1/lib/node_modules/playwright/index.mjs';

const BASE = 'http://127.0.0.1:8117';
const OUT = '/workspace/v4.19.11_2026-12-03_成绩单姓名列收窄贴合内容/截图';
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const json = (o) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });

const SUBJECTS = [
  { key: 'chinese', name: '语文', full: 150, graded: false },
  { key: 'math', name: '数学', full: 150, graded: false },
  { key: 'physics', name: '物理', full: 100, graded: false },
];
const exams = [
  { id: 2, name: '第一次段考', date: '2026-10-13', endDate: '2026-10-14', type: '考试', subjects: SUBJECTS, cutlines: [], status: 'published' },
  { id: 1, name: '九月月考', date: '2026-09-20', type: '考试', subjects: SUBJECTS, cutlines: [], status: 'published' },
];
function mkRows(examId) {
  const plan = [['余子康', '250518'], ['欧阳娜娜', '250519'], ['李四', '250520'], ['王五', '250521']];
  return plan.map(([name, no], i) => {
    const r = { id: examId * 100 + i, uid: 900 + i, name, no, mine: name === '余子康', s: {}, schoolRank: i + 3 };
    SUBJECTS.forEach((s, k) => { r.s[s.key] = { raw: [138, 142, 91][k] - i * 4, assigned: null, rank: i + 1 }; });
    return r;
  });
}

const ctx = await browser.newContext({ viewport: { width: 390, height: 844 }, deviceScaleFactor: 1 });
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
      return route.fulfill(json({ ok: true, exam: exams.find((e) => e.id === id) || exams[0], rows: mkRows(id) }));
    }
    if (a === 'me') return route.fulfill(json({ ok: true, items: [] }));
  }
  return route.fulfill(json({ ok: true }));
});

/* ① 我的画像：考试切换条 + 管理员「查看画像」选人（学号显示） */
await page.goto(BASE + '/index.html#/scores/me', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2600);
const me = await page.evaluate(() => ({
  authRole: (window.AUTH && AUTH.user && AUTH.user.role) || '(none)',
  isAdmin: typeof scIsAdmin === 'function' ? scIsAdmin() : 'no-fn',
  examBar: (document.querySelector('.sc-me-exam') || {}).textContent || '',
  opts: [...document.querySelectorAll('.sc-me-exam option')].map((o) => o.textContent.trim()),
  sel: (document.querySelector('.sc-me-exam select') || {}).value || '',
  viewName: (document.getElementById('scVPickCur') || {}).textContent || '',
  tabMe: (document.querySelector('#scTabs .on') || {}).textContent || '',
  searchHint: (document.getElementById('scVPickInp') || {}).placeholder || '',
}));
console.log('画像页:', JSON.stringify(me));
/* 关掉首次进入的站弹窗 / 引导遮罩，让截图露出内容本身 */
await page.evaluate(() => {
  document.querySelectorAll('body > div, body > section').forEach(function(el){
    var cs = getComputedStyle(el);
    if((cs.position === 'fixed' && parseFloat(cs.zIndex || 0) > 100) || /mask|overlay|splash|popup|modal/i.test(el.className || '')){
      try{ el.remove(); }catch(e){}
    }
  });
});
await page.waitForTimeout(200);
await page.screenshot({ path: OUT + '/我的画像-考试切换条与准考证号.png', fullPage: true });

/* ② 全班成绩单：编号跟在姓名下方小字，表头无独立列 */
await page.evaluate(() => { if (typeof scSetTab === 'function') scSetTab('board'); });
await page.waitForTimeout(800);
const board = await page.evaluate(() => ({
  headers: [...document.querySelectorAll('.sc-tbl.sc-fix2 thead th')].map((t) => t.textContent.trim()),
  firstRow: [...document.querySelectorAll('.sc-tbl.sc-fix2 tbody tr:first-child td')].map((t) => t.textContent.trim()),
  nameCellNo: (document.querySelector('.sc-tbl.sc-fix2 tbody tr:first-child .sc-name .sc-sid') || {}).textContent || '',
}));
console.log('成绩单:', JSON.stringify(board));
const widths = await page.evaluate(() => {
  const th = document.querySelector('.sc-tbl.sc-fix2 th:nth-child(2)');
  const tds = [...document.querySelectorAll('.sc-tbl.sc-fix2 td:nth-child(2)')];
  const nameTd = tds.find(t => (t.textContent||'').includes('欧阳'));
  return {
    thW: th ? Math.round(th.getBoundingClientRect().width) : null,
    nameCellW: nameTd ? Math.round(nameTd.getBoundingClientRect().width) : null,
    nameScroll: nameTd ? nameTd.scrollWidth : null,
    nameClient: nameTd ? nameTd.clientWidth : null,
    sample: tds.slice(0,4).map(t => (t.textContent||'').trim()),
  };
});
console.log('列宽测量:', JSON.stringify(widths));
await page.evaluate(() => {
  document.querySelectorAll('body > div, body > section').forEach(function(el){
    var cs = getComputedStyle(el);
    if((cs.position === 'fixed' && parseFloat(cs.zIndex || 0) > 100) || /mask|overlay|splash|popup|modal/i.test(el.className || '')){
      try{ el.remove(); }catch(e){}
    }
  });
});
await page.waitForTimeout(200);
const tbl = await page.$('.sc-tbl.sc-fix2');
if(tbl) await tbl.screenshot({ path: OUT + '/表格局部.png' });

console.log('JS 报错:', errs.length ? errs.join(' | ') : '无');
const ok = me.opts.length === 2 && me.sel === '2' && /250518/.test(me.viewName)
  && /准考证号/.test(me.searchHint)
  && !board.headers.some((h) => h.includes('学号') || h.includes('准考证'))
  && board.nameCellNo === '250518' && errs.length === 0;
console.log(ok ? '\n✓ 视觉验收通过' : '\n✗ 视觉验收有失败项');
await browser.close();
process.exit(ok ? 0 : 1);
