/* v4.19.11 视觉验收：姓名列固定 70px 窄宽度、4 字姓名完整显示
   本地起服务 + mock 后端（行带 no 字段）+ 真浏览器截图 */
import { chromium } from '/root/.nvm/versions/node/v22.13.1/lib/node_modules/playwright/index.mjs';

const BASE = 'http://127.0.0.1:8117';
const OUT = '/tmp/shotcheck2';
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


/* ===== v4.19.12 手机端选人弹层交互测试 ===== */
await page.goto(BASE + '/index.html#/scores/me', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2600);
// 关掉弹窗遮罩
await page.evaluate(() => {
  document.querySelectorAll('body > div, body > section').forEach(function(el){
    var cs = getComputedStyle(el);
    if((cs.position === 'fixed' && parseFloat(cs.zIndex || 0) > 100) || /mask|overlay|splash|popup|modal/i.test(el.className || '')){
      try{ el.remove(); }catch(e){}
    }
  });
});
const snap = () => page.evaluate(() => {
  var pop = document.getElementById('scVPickPop');
  var inp = document.getElementById('scVPickInp');
  var list = document.getElementById('scVPickList');
  return {
    popExists: !!pop,
    popHidden: pop ? pop.hidden : null,
    parentIsBody: pop ? pop.parentNode === document.body : false,
    inputFocused: inp ? document.activeElement === inp : false,
    itemCount: list ? list.querySelectorAll('.sc-vpick-item').length : 0,
    firstItems: list ? [...list.querySelectorAll('.sc-vpick-nm')].slice(0,4).map(x=>x.textContent.trim()) : [],
    cur: (document.getElementById('scVPickCur')||{}).textContent||'',
  };
});
let ok=true; function chk(c,m){ console.log((c?'  ✓ ':'  ✗ ')+m); if(!c) ok=false; }

console.log('① 点按钮打开弹层');
await page.click('#scVPickBtn');
await page.waitForTimeout(150);
let s1=await snap();
console.log('   ',JSON.stringify(s1));
chk(s1.popExists && s1.popHidden===false, '弹层打开');
chk(s1.parentIsBody, '弹层挂在 body');
chk(s1.itemCount>=4, '列表有选项（'+s1.itemCount+'）');
chk(s1.inputFocused, '输入框已聚焦');
await page.screenshot({ path: '/workspace/v4.19.12_2026-12-03_手机画像选人与成绩姓名修复/截图/手机-选人弹层打开.png' });

console.log('② 模拟软键盘弹出（dispatch resize + scroll）');
await page.evaluate(() => {
  window.dispatchEvent(new Event('resize'));
  window.dispatchEvent(new Event('scroll'));
});
await page.waitForTimeout(120);
let s2=await snap();
console.log('   ',JSON.stringify(s2));
chk(s2.popHidden===false, '键盘弹出后弹层仍在（关键修复点）');
chk(s2.itemCount>=4, '选项仍在');

console.log('③ 输入筛选（模拟打字）');
await page.fill('#scVPickInp','李四');
await page.waitForTimeout(120);
let s3=await snap();
console.log('   ',JSON.stringify(s3));
chk(s3.popHidden===false, '打字时弹层仍在');
chk(s3.itemCount===1 && s3.firstItems[0]==='李四', '筛选到李四');

console.log('④ 键盘弹出后再点选');
await page.evaluate(() => {
  window.dispatchEvent(new Event('resize'));
});
await page.waitForTimeout(80);
await page.evaluate(() => {
  var b=[...document.querySelectorAll('.sc-vpick-item')].find(x=>x.textContent.includes('李四'));
  if(b) b.click();
});
await page.waitForTimeout(400);
let s4=await snap();
console.log('   ',JSON.stringify(s4));
chk(s4.popHidden===true, '关闭弹层并切换');
chk(/李四/.test(s4.cur), '当前画像切到李四（'+s4.cur+'）');

console.log('JS 报错:', errs.length?errs.join(' | '):'无');
chk(errs.length===0,'零 JS 报错');
console.log(ok?'\n✓ v4.19.12 手机选人交互全部通过':'\n✗ 有失败项');
await browser.close(); process.exit(ok?0:1);
