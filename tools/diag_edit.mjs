/* 诊断：编辑态下添加"其他"科目后卡片是否掉回单栏 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const BASE = process.env.BASE || 'http://127.0.0.1:8126';
const items = JSON.parse(fs.readFileSync('/tmp/content_latest.json','utf8'));
const browser = await chromium.launch({ executablePath:'/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome', args:['--no-sandbox'] });
const json = (o)=>({status:200,contentType:'application/json',body:JSON.stringify(o)});
const ctx = await browser.newContext({ viewport:{width:1366,height:900} });
const page = await ctx.newPage();
page.on('dialog', async d=>{ await d.accept('政治'); });  // hwQuickSubj('其他') 的 prompt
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
  const names=(sel)=>[...document.querySelectorAll(sel)].map(e=>e.querySelector('.bhw-subj-h b,.bhw-in')?.textContent||e.querySelector('.bhw-subj-h b')?.textContent||'?');
  return { colA:names('#bhwColA>.bhw-subj'), colB:names('#bhwColB>.bhw-subj'),
    focus: document.activeElement?.tagName, editOn: !!document.querySelector('.bhw-in') };
});

await page.evaluate(()=>BIG.hwJumpTo('2026-12-12'));
await page.waitForTimeout(400);
console.log('[1] 只读态:', JSON.stringify(await layout()));

await page.evaluate(()=>BIG.hwEditToggle());
await page.waitForTimeout(400);
console.log('[2] 进入编辑态:', JSON.stringify(await layout()));

await page.evaluate(()=>BIG.hwQuickSubj('其他'));  // 弹 prompt→政治
await page.waitForTimeout(400);
console.log('[3] 添加"其他"(政治)后:', JSON.stringify(await layout()));

await page.evaluate(()=>BIG.hwEditToggle());
await page.waitForTimeout(400);
console.log('[4] 切回只读态:', JSON.stringify(await layout()));

await page.evaluate(()=>BIG.hwJumpTo('2026-12-13'));
await page.waitForTimeout(400);
console.log('[5] 切到周日:', JSON.stringify(await layout()));

await browser.close();
