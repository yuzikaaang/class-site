/* v4.21.1 验收：大屏「其他作业」桌面双栏并排、窄屏单栏堆叠 */
import { chromium } from 'playwright-core';
const BASE = 'http://127.0.0.1:8122';
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const json = (o) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
let pass = 0, fail = 0;
const t = (name, ok, x) => { if (ok) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + '  [' + JSON.stringify(x) + ']'); } };

const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
const page = await ctx.newPage();
await page.route('**/api/**', async (route) => route.fulfill(json({ ok: true, items: {}, user: { id: 1, role: 'admin', status: 'active' } })));
await page.addInitScript(() => {
  localStorage.setItem('cls_login_guide_v1', '1');
  localStorage.setItem('cls_welcome_v1', '1');
  localStorage.setItem('cls_auth', JSON.stringify({ token: 'mock', user: { id: 1, displayName: '验收', role: 'admin' } }));
});
await page.goto(BASE + '/index.html?big=1', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(1200);

/* 清遮挡，并往「其他作业」容器塞两张标准卡，直接量 CSS grid 的排布 */
const setup = await page.evaluate(() => {
  document.getElementById('clsSplash')?.remove();
  document.querySelectorAll('.tour-mask,.guide-mask').forEach(e => e.remove());
  const foot = document.getElementById('bhwOther');
  if (!foot) return { err: 'no #bhwOther' };
  /* 强制祖先可见，排除大屏页隐藏态干扰 */
  let p = foot.parentElement;
  while (p && p !== document.body) { p.style.display = 'block'; p = p.parentElement; }
  foot.style.display = '';   /* 别碰 foot 自己，否则会盖掉它的 CSS display:grid */
  foot.innerHTML = ''
    + '<div class="bhw-subj"><div class="bhw-subj-h"><b>政治</b></div><div class="bhw-txt">复习第一单元</div></div>'
    + '<div class="bhw-subj"><div class="bhw-subj-h"><b>历史</b></div><div class="bhw-txt">整理时间线笔记</div></div>';
  const cards = [...foot.querySelectorAll('.bhw-subj')];
  const box = () => cards.map(c => { const r = c.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) }; });
  const cs = getComputedStyle(foot);
  return { display: cs.display, cols: cs.gridTemplateColumns, desktop: box() };
});
t('容器为 grid 两列', setup.display === 'grid' && /^\d/.test(setup.cols || '') && setup.cols.trim().split(/\s+/).length === 2, setup);
const d0 = setup.desktop[0], d1 = setup.desktop[1];
t('桌面：两张卡左右并排（同一行 y 相同）', d0 && d1 && Math.abs(d0.y - d1.y) <= 2, setup.desktop);
t('桌面：两卡各占约一半宽', d0 && d1 && d0.w > 400 && d0.w < 680 && Math.abs(d0.w - d1.w) <= 2, setup.desktop);

/* 缩到窄屏，媒体查询应退回单栏 */
await page.setViewportSize({ width: 1000, height: 900 });
await page.waitForTimeout(200);
const narrow = await page.evaluate(() => {
  const foot = document.getElementById('bhwOther');
  const cs = getComputedStyle(foot);
  const cards = [...foot.querySelectorAll('.bhw-subj')];
  const box = cards.map(c => { const r = c.getBoundingClientRect(); return { x: Math.round(r.x), y: Math.round(r.y), w: Math.round(r.width) }; });
  return { cols: cs.gridTemplateColumns, box };
});
t('窄屏：退回单列', narrow.cols.trim().split(/\s+/).length === 1, narrow.cols);
t('窄屏：两张卡上下堆叠（y 不同、等宽）',
  narrow.box[0] && narrow.box[1] && Math.abs(narrow.box[0].y - narrow.box[1].y) > 10 && Math.abs(narrow.box[0].w - narrow.box[1].w) <= 2, narrow.box);

await browser.close();
console.log('\n结果 ' + pass + ' / ' + (pass + fail));
process.exit(fail ? 1 : 0);
