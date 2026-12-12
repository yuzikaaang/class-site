/* 诊断：第15周周末作业，量两栏卡片与底部「其他」卡片的真实边界 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const BASE = process.env.BASE || 'http://127.0.0.1:8123';
const items = JSON.parse(fs.readFileSync('/tmp/content_items.json','utf8'));
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const json = (o) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
const ctx = await browser.newContext({ viewport: { width: 1366, height: 900 } });
const page = await ctx.newPage();
await page.route('**/api/**', async (route) => {
  const u = new URL(route.request().url());
  if (u.pathname.endsWith('/api/content')) return route.fulfill(json({ ok:true, items, serverTime: Date.now() }));
  if (u.pathname.endsWith('/api/auth')) return route.fulfill(json({ ok:true, user:{ id:1, role:'admin', status:'active' } }));
  if (u.pathname.endsWith('/api/island')) return route.fulfill(json({ ok:true, data:{ on:true } }));
  return route.fulfill(json({ ok:true }));
});
await page.addInitScript(() => {
  localStorage.setItem('cls_login_guide_v1','1');
  localStorage.setItem('cls_welcome_v1','1');
  localStorage.setItem('cls_auth', JSON.stringify({ token:'mock', user:{ id:1, displayName:'诊断', role:'admin' } }));
});
await page.goto(BASE + '/index.html?big=1', { waitUntil:'domcontentloaded' });
await page.waitForTimeout(1500);
await page.evaluate(() => {
  document.getElementById('clsSplash')?.remove();
  document.querySelectorAll('.tour-mask,.guide-mask').forEach(e=>e.remove());
  /* 关掉欢迎弹窗：按文字找到并移除整个遮罩/弹层 */
  [...document.querySelectorAll('div,section')].forEach(e=>{
    if(e.children.length && /欢迎来到5班服务站/.test(e.textContent||'') && e.textContent.length<1200){
      e.style.display='none';
    }
  });
});

/* 用 BIG 提供的能力定位到第15周；先打印可选期次 */
const info = await page.evaluate(() => {
  const sel = document.getElementById('bhwTermSel') || document.querySelector('.bhw-termsel') || document.querySelector('select');
  const opts = sel ? [...sel.options].map(o=>({v:o.value,t:o.textContent})) : [];
  return { hasSel: !!sel, selId: sel && sel.id, opts, bigKeys: Object.keys(window.BIG||{}).filter(k=>/hw|term|list/i.test(k)) };
});
console.log('期次选择:', JSON.stringify(info.opts.filter(o=>/15/.test(o.t))), '| bigKeys:', info.bigKeys.join(','));

/* 直接把第15周数据塞给 BIG 渲染，避免依赖下拉交互 */
const rendered = await page.evaluate((hw) => {
  if (typeof BIG?.hwRender === 'function') { BIG.hwRender(hw); return 'hwRender'; }
  if (typeof BIG?.hwSelect === 'function') { BIG.hwSelect(hw.id); return 'hwSelect'; }
  return 'no-render-api';
}, (items.holiday_homeworks||[]).find(x=>/第15周/.test(x.title||'')) );
console.log('渲染方式:', rendered);
await page.waitForTimeout(600);

const boxes = await page.evaluate(() => {
  const rect = (el) => { if(!el) return null; const r=el.getBoundingClientRect(); return {x:Math.round(r.x),y:Math.round(r.y),w:Math.round(r.width),h:Math.round(r.height)}; };
  const grid = document.querySelector('.bhw-grid');
  const foot = document.getElementById('bhwOther');
  const colA = document.getElementById('bhwColA');
  const colB = document.getElementById('bhwColB');
  const cols = [...document.querySelectorAll('#bhwColA>.bhw-subj,#bhwColB>.bhw-subj')].map(rect);
  const others = [...document.querySelectorAll('#bhwOther>.bhw-subj')].map(rect);
  return {
    grid: rect(grid), foot: rect(foot), colA: rect(colA), colB: rect(colB),
    gridPadRight: grid?getComputedStyle(grid).paddingRight:null,
    footPadRight: foot?getComputedStyle(foot).paddingRight:null,
    cols, others,
    colNames: [...document.querySelectorAll('#bhwColA>.bhw-subj,#bhwColB>.bhw-subj')].map(e=>e.querySelector('.bhw-subj-h b')?.textContent),
    otherNames: [...document.querySelectorAll('#bhwOther>.bhw-subj')].map(e=>e.querySelector('.bhw-subj-h b')?.textContent),
  };
});
console.log(JSON.stringify(boxes,null,2));
await page.evaluate(()=>{const f=document.getElementById('bhwOther');f.scrollIntoView({block:'end'});});
await page.waitForTimeout(150);
await page.screenshot({path:'/tmp/hw15_after_bottom.png',fullPage:false});
console.log('screenshot saved');
await browser.close();
