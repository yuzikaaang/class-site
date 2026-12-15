/* 诊断：编辑态焦点导致 layoutCards 早退 → 单栏 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const BASE = process.env.BASE || 'http://127.0.0.1:8127';
const items = JSON.parse(fs.readFileSync('/tmp/content_latest.json','utf8'));
/* 把第15周周末作业改到未来，绕过"历史作业"编辑确认 */
const hw = items.holiday_homeworks.find(x=>/第15周/.test(x.title||''));
hw.start='2026-12-20'; hw.end='2026-12-22';
const browser = await chromium.launch({ executablePath:'/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome', args:['--no-sandbox'] });
const json = (o)=>({status:200,contentType:'application/json',body:JSON.stringify(o)});
const ctx = await browser.newContext({ viewport:{width:1366,height:900} });
const page = await ctx.newPage();
page.on('dialog', async d=>{ await d.accept('政治'); });
await page.route('**/api/**', async r=>{
  const u=new URL(r.request().url());
  if(u.pathname.endsWith('/api/content')) return r.fulfill(json({ok:true,items,serverTime:Date.now()}));
  if(u.pathname.endsWith('/api/auth')) return r.fulfill(json({ok:true,user:{id:1,role:'admin',status:'active'}}));
  if(u.pathname.endsWith('/api/island')) return r.fulfill(json({ok:true,data:{on:true}}));
  return r.fulfill(json({ok:true}));
});
await page.addInitScript(()=>{
  localStorage.setItem('cls_login_guide_v1','1');
  localStorage.setItem('cls_welcome_v1','1');
  localStorage.setItem('cls_auth', JSON.stringify({token:'mock',user:{id:1,displayName:'诊断',role:'admin'}}));
});
await page.goto(BASE+'/index.html?big=1',{waitUntil:'domcontentloaded'});
await page.waitForTimeout(1400);
await page.evaluate(()=>{ document.getElementById('clsSplash')?.remove(); document.querySelectorAll('.tour-mask,.guide-mask').forEach(e=>e.remove()); });

const layout = ()=>page.evaluate(()=>{
  const names=(sel)=>[...document.querySelectorAll(sel)].map(e=>e.querySelector('.bhw-subj-h b')?.textContent||e.querySelector('.bhw-in')?.value||'?');
  return { colA:names('#bhwColA>.bhw-subj'), colB:names('#bhwColB>.bhw-subj'),
    focus: document.activeElement?.tagName+':'+(document.activeElement?.className||''),
    editInputs: document.querySelectorAll('.bhw-in').length };
});

await page.evaluate(()=>BIG.hwJumpTo('2026-12-21'));
await page.waitForTimeout(400);
console.log('[1] 只读态:', JSON.stringify(await layout()));

await page.evaluate(()=>BIG.hwEditToggle());
await page.waitForTimeout(300);
console.log('[2] 编辑态:', JSON.stringify(await layout()));

/* 聚焦到 colA 里的第一个输入框，再触发一次 renderHw + scheduleLayout */
await page.evaluate(()=>{
  const inp=document.querySelector('#bhwColA .bhw-in');
  if(inp){ inp.focus(); }
});
await page.waitForTimeout(50);
await page.evaluate(()=>BIG.renderHw());  // 会调 scheduleLayout(50ms)
await page.waitForTimeout(400);
console.log('[3] 焦点在输入框+重绘后:', JSON.stringify(await layout()));

await page.evaluate(()=>document.activeElement.blur());
await page.evaluate(()=>BIG.relayout());
await page.waitForTimeout(300);
console.log('[4] blur+重排后:', JSON.stringify(await layout()));

await browser.close();
