/* v4.20.0 美化基线截图：主站前台/大屏/设置 + admin 后台
   本地起服务 + mock 后端 + 注入管理员登录态，真实浏览器截图 */
import { chromium } from 'playwright-core';

const BASE = 'http://127.0.0.1:8119';
const OUT = '/workspace/_v420_baseline';
import fs from 'node:fs';
fs.mkdirSync(OUT, { recursive: true });

const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const json = (o) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });

async function mockApi(page) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    const p = u.pathname;
    if (p.endsWith('/api/auth')) {
      const a = u.searchParams.get('action');
      if (a === 'me') return route.fulfill(json({ ok: true, user: { id: 900, username: 'aibot', displayName: 'AI 助手', role: 'admin', status: 'active', title: '' } }));
      return route.fulfill(json({ ok: true, user: { id: 900, displayName: 'AI 助手', role: 'admin' } }));
    }
    if (p.endsWith('/api/content')) return route.fulfill(json({ ok: true, items: {}, serverTime: Date.now() }));
    if (p.endsWith('/api/island')) return route.fulfill(json({ ok: true, data: { on: true, term: '2026 年秋季 · 高二上', startDate: '2026-09-01', components: ['time', 'weather', 'week', 'term'], banner: { mon: '升 数数语英化 物物体劳', tue: '英 英备备备语 化生物数' }, days: {}, holidays: [], photo: '' } }));
    if (p.endsWith('/api/scores')) {
      const a = u.searchParams.get('action');
      if (a === 'list') return route.fulfill(json({ ok: true, exams: [], config: { access: 'published' } }));
      if (a === 'me') return route.fulfill(json({ ok: true, items: [] }));
      return route.fulfill(json({ ok: true }));
    }
    if (p.endsWith('/api/boards')) return route.fulfill(json({ ok: true, meta: { cats: [] } }));
    return route.fulfill(json({ ok: true }));
  });
}

const errs = [];
const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 }, deviceScaleFactor: 1 });
const page = await ctx.newPage();
page.on('pageerror', (e) => errs.push('index:' + e.message.slice(0, 120)));
await mockApi(page);
await page.addInitScript(() => {
  localStorage.setItem('cls_login_guide_v1', '1');
  localStorage.setItem('cls_welcome_v1', '1');
  localStorage.setItem('cls_auth', JSON.stringify({ token: 'mock', user: { id: 900, displayName: 'AI 助手', role: 'admin' } }));
});

// 前台首页（亮色）
await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(2500);
await page.evaluate(() => { document.getElementById('clsSplash')?.remove(); });
await page.screenshot({ path: OUT + '/01_首页_亮色.png', fullPage: true });

// 前台首页（暗色）
await page.evaluate(() => { document.documentElement.classList.add('dark'); const t = document.getElementById('themeToggle'); if (t) t.textContent = '☀️'; });
await page.waitForTimeout(600);
await page.screenshot({ path: OUT + '/02_首页_暗色.png', fullPage: true });

// 设置弹窗
await page.evaluate(() => { document.documentElement.classList.remove('dark'); try { openSettings(); } catch (e) {} });
await page.waitForTimeout(600);
await page.screenshot({ path: OUT + '/03_设置弹窗.png' });

// 大屏模式
await page.evaluate(() => { try { closeSettings(); } catch (e) {} document.documentElement.classList.add('big-mode'); });
await page.waitForTimeout(1200);
await page.screenshot({ path: OUT + '/04_大屏模式.png', fullPage: true });

// admin 后台
const page2 = await ctx.newPage();
page2.on('pageerror', (e) => errs.push('admin:' + e.message.slice(0, 120)));
await mockApi(page2);
await page2.addInitScript(() => {
  localStorage.setItem('cls_auth', JSON.stringify({ token: 'mock', user: { id: 900, username: 'aibot', displayName: 'AI 助手', role: 'admin', status: 'active', title: '' } }));
});
await page2.goto(BASE + '/admin.html', { waitUntil: 'domcontentloaded' });
await page2.waitForTimeout(2000);
await page2.screenshot({ path: OUT + '/05_后台.png', fullPage: true });

console.log('页面错误:', errs.length ? errs.join(' | ') : '无');
console.log('截图输出:', OUT);
await browser.close();
