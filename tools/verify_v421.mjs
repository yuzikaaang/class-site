/* v4.21.0 文件中转站分片：真浏览器验证提示按身份切换 + 分片函数就位 */
import { chromium } from 'playwright-core';
const BASE = 'http://127.0.0.1:8121';
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const json = (o) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
let pass = 0, fail = 0;
const t = (name, ok, x) => { if (ok) { pass++; console.log('  ✓ ' + name); } else { fail++; console.log('  ✗ ' + name + '  [' + x + ']'); } };
async function mockApi(page, role) {
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith('/api/auth')) return route.fulfill(json({ ok: true, user: { id: 1, username: 'u', displayName: '测试', role, status: 'active' } }));
    if (u.pathname.endsWith('/api/content')) return route.fulfill(json({ ok: true, items: {}, serverTime: Date.now() }));
    if (u.pathname.endsWith('/api/island')) return route.fulfill(json({ ok: true, data: { on: true, term: '', components: [], days: {}, holidays: [] } }));
    return route.fulfill(json({ ok: true }));
  });
}
async function open(role) {
  const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
  const page = await ctx.newPage();
  await mockApi(page, role);
  await page.addInitScript((r) => {
    localStorage.setItem('cls_login_guide_v1', '1');
    localStorage.setItem('cls_welcome_v1', '1');
    localStorage.setItem('cls_auth', JSON.stringify({ token: 'mock', user: { id: 1, displayName: '测试', role: r } }));
  }, role);
  await page.goto(BASE + '/index.html', { waitUntil: 'domcontentloaded' });
  await page.waitForTimeout(1800);
  await page.evaluate(() => { document.getElementById('clsSplash')?.remove(); document.querySelectorAll('.tour-mask,.guide-mask').forEach(e => e.remove()); });
  await page.evaluate(() => window.openFiles && window.openFiles());
  await page.waitForTimeout(400);
  return { ctx, page };
}
{
  const { ctx, page } = await open('user');
  const tip = await page.locator('#flDropTip').textContent();
  t('普通用户看到 24MB 上限', /24MB/.test(tip), tip);
  const hasFn = await page.evaluate(() => typeof window.flUploadChunked === 'function' && typeof window.flCanUpload === 'function');
  t('分片函数就位', hasFn);
  const regularBig = await page.evaluate(() => window.flCanUpload(30 * 1024 * 1024));
  t('普通用户 30MB 判定为不可传', regularBig === false, regularBig);
  await ctx.close();
}
{
  const { ctx, page } = await open('admin');
  const tip = await page.locator('#flDropTip').textContent();
  t('管理员看到「不限大小」', /不限大小/.test(tip), tip);
  const adminBig = await page.evaluate(() => window.flCanUpload(30 * 1024 * 1024));
  t('管理员 30MB 判定为可传', adminBig === true, adminBig);
  const overCap = await page.evaluate(() => window.flCanUpload(5 * 1024 * 1024 * 1024));
  t('超过 4GB 仍拒绝', overCap === false, overCap);
  await ctx.close();
}
await browser.close();
console.log('\n结果 ' + pass + ' / ' + (pass + fail));
process.exit(fail ? 1 : 0);
