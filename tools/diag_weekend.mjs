/* 诊断：周末作业里「其他」卡在周六/周日的排布，覆盖所有含"其他"的期次 */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const BASE = process.env.BASE || 'http://127.0.0.1:8125';
const items = JSON.parse(fs.readFileSync('/tmp/content_latest.json','utf8'));
const browser = await chromium.launch({ executablePath:'/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome', args:['--no-sandbox'] });
const json = (o)=>({status:200,contentType:'application/json',body:JSON.stringify(o)});
const ctx = await browser.newContext({ viewport:{width:1366,height:900} });
const page = await ctx.newPage();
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

const hw = items.holiday_homeworks || [];
const withOther = hw.filter(x=>(x.items||[]).some(i=>String(i.subject).trim()==='其他'));
console.log('含「其他」科目的期次:', withOther.map(x=>x.title+'('+x.start+'~'+x.end+')').join(' ; '));

async function snap(anchor, label){
  await page.evaluate((a)=>{ BIG.hwJumpTo(a); }, anchor);
  await page.waitForTimeout(400);
  const res = await page.evaluate((a)=>{
    const cur = BIG.currentHw ? BIG.currentHw() : null;
    const names=(sel)=>[...document.querySelectorAll(sel)].map(e=>e.querySelector('.bhw-subj-h b')?.textContent||'?');
    return {
      hwTitle: document.querySelector('.bhw-sel')?.selectedOptions[0]?.textContent||'',
      colA: names('#bhwColA>.bhw-subj'),
      colB: names('#bhwColB>.bhw-subj'),
      other: names('#bhwOther>.bhw-subj'),
      otherKids: document.getElementById('bhwOther')?.children.length,
    };
  }, anchor);
  console.log('\n['+label+' anchor='+anchor+']', JSON.stringify(res));
  return res;
}

/* 第15周周末作业：周六 12-12 / 周日 12-13 */
for(const d of ['2026-12-11','2026-12-12','2026-12-13']){
  await snap(d, d==='2026-12-12'?'周六':d==='2026-12-13'?'周日':'周五');
}
/* 暑假作业（含其他）：任一天 */
await snap('2026-08-26','暑假某天');

await browser.close();
