/* v4.20.0 精致化层交互验收：真浏览器验证动态质感确实生效、布局无回归 */
import { chromium } from 'playwright-core';

const BASE = 'http://127.0.0.1:8119';
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const json = (o) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
let pass = 0, fail = 0;
const t = (name, ok, x) => {
  if (ok) { pass++; console.log('  ✓ ' + name + (x ? '  [' + x + ']' : '')); }
  else { fail++; console.log('  ✗ ' + name + (x ? '  [' + x + ']' : '')); }
};

async function mockApi(page) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (p.endsWith('/api/auth')) return route.fulfill(json({ ok: true, user: { id: 900, username: 'aibot', displayName: 'AI 助手', role: 'admin', status: 'active' } }));
    if (p.endsWith('/api/content')) return route.fulfill(json({ ok: true, items: {}, serverTime: Date.now() }));
    if (p.endsWith('/api/island')) return route.fulfill(json({ ok: true, data: { on: true, term: '2026 秋', components: [], days: {}, holidays: [] } }));
    if (p.endsWith('/api/scores')) return route.fulfill(json({ ok: true, exams: [], items: [] }));
    if (p.endsWith('/api/boards')) return route.fulfill(json({ ok: true, meta: { cats: [] } }));
    return route.fulfill(json({ ok: true }));
  });
}

const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message.slice(0, 120)));
await mockApi(page);
await page.addInitScript(() => {
  localStorage.setItem('cls_login_guide_v1', '1');
  localStorage.setItem('cls_welcome_v1', '1');
  localStorage.setItem('cls_auth', JSON.stringify({ token: 'mock', user: { id: 900, displayName: 'AI 助手', role: 'admin' } }));
});
await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2200);
await page.evaluate(() => { document.getElementById('clsSplash')?.remove(); document.querySelectorAll('.tour-mask,.guide-mask').forEach(e => e.remove()); });

console.log('\n【主站精致化】');
// ④ 公告卡 hover 抬升（用 mouse.move 直接定位，避开 locator.hover 的子元素拦截）
const board = page.locator('#board');
const hoverRule = await board.evaluate(e => [...document.styleSheets].some(ss => {
  try { return [...ss.cssRules].some(r => r.selectorText && r.selectorText.includes('.board:hover')); }
  catch (x) { return false; }
}));
await board.hover({ force: true });
const boardAfter = await board.evaluate(e => getComputedStyle(e).transform);
t('公告卡 hover 抬升规则生效', hoverRule && boardAfter !== 'none', 'rule=' + hoverRule + ' tf=' + boardAfter);

// ① 滚动条：computed scrollbar-color
const sbColor = await page.evaluate(() => getComputedStyle(document.documentElement).scrollbarColor);
t('细滚动条已启用（scrollbar-color）', /194, 65, 12|rgba\(194/.test(sbColor), sbColor);
// ② 班徽光环伪元素
const logoRing = await page.evaluate(() => {
  const l = document.querySelector('.logo');
  if (!l) return null;
  const s = getComputedStyle(l, '::after');
  return { content: s.content, anim: s.animationName };
});
t('班徽光环伪元素生效', logoRing && logoRing.content !== 'none' && logoRing.anim === 'logoRing', JSON.stringify(logoRing));
// ③ 侧栏按钮 hover 指示条
const sideBtn = page.locator('#bigBtn');
await sideBtn.hover();
await page.waitForTimeout(300);
const sideInd = await page.evaluate(() => {
  const b = document.getElementById('bigBtn');
  const s = getComputedStyle(b, '::before');
  return { h: s.height, bg: s.backgroundColor };
});
t('侧栏按钮 hover 左侧指示条显示', parseFloat(sideInd.h) > 0, JSON.stringify(sideInd));
// ⑤ 焦点可见环
const focusRing = await page.evaluate(() => {
  const b = document.getElementById('homeBtn');
  b.focus();
  const s = getComputedStyle(b);
  return { outline: s.outlineStyle, color: s.outlineColor, width: s.outlineWidth };
});
t('键盘焦点可见环生效', focusRing.outline !== 'none' && parseFloat(focusRing.width) >= 2, JSON.stringify(focusRing));
// ⑥ 布局无回归：主内容宽度合理、无横向溢出
const layout = await page.evaluate(() => ({
  sw: document.documentElement.scrollWidth,
  cw: document.documentElement.clientWidth,
  header: !!document.querySelector('header h1'),
  board: !!document.querySelector('#board'),
}));
t('无横向溢出 / 关键区块齐全', layout.sw <= layout.cw + 2 && layout.header && layout.board, JSON.stringify(layout));

// ⑦ 减弱动效兜底
const p3 = await (await browser.newContext({ viewport: { width: 1366, height: 900 }, reducedMotion: 'reduce' })).newPage();
await mockApi(p3);
await p3.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded' });
await p3.waitForTimeout(1500);
const logoAnim = await p3.evaluate(() => {
  const l = document.querySelector('.logo');
  return l ? getComputedStyle(l, '::after').animationName : 'none';
});
t('减弱动效下班徽光环动画关闭', logoAnim === 'none', logoAnim);

console.log('\n【后台精致化】');
const page2 = await ctx.newPage();
page2.on('pageerror', (e) => errs.push('admin:' + e.message.slice(0, 120)));
await mockApi(page2);
await page2.addInitScript(() => {
  localStorage.setItem('cls_auth', JSON.stringify({ token: 'mock', user: { id: 900, username: 'aibot', displayName: 'AI 助手', role: 'admin', status: 'active' } }));
});
await page2.goto(BASE + '/admin.html', { waitUntil: 'domcontentloaded' });
await page2.waitForTimeout(1800);
// nav-item 选中指示条
const navInd = await page2.evaluate(() => {
  const n = document.querySelector('.nav-item.on') || document.querySelector('.nav-item');
  if (!n) return null;
  const s = getComputedStyle(n, '::before');
  return { h: s.height, bg: s.backgroundColor };
});
t('后台导航选中项左侧指示条', navInd && parseFloat(navInd.h) > 0, JSON.stringify(navInd));
// stat 卡 hover 光泽
const stat = page2.locator('.stat').first();
await stat.hover();
await page2.waitForTimeout(300);
const statSheen = await page2.evaluate(() => {
  const s = document.querySelector('.stat .si');
  if (!s) return null;
  const cs = getComputedStyle(s, '::after');
  return { opacity: cs.opacity, anim: cs.animationName };
});
t('后台统计卡图标光泽扫过', statSheen && parseFloat(statSheen.opacity) > 0, JSON.stringify(statSheen));
// 版本显示
const verText = await page2.evaluate(() => document.body.innerText.match(/v4\.20\.0/)?.[0] || '');
t('后台版本显示 v4.20.0', verText === 'v4.20.0', verText);

t('两站无脚本错误', errs.length === 0, errs.join(' | ') || '无');

console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
await browser.close();
process.exit(fail ? 1 : 0);
