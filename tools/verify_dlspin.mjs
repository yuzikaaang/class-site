/* v4.21.4 验收：下载按钮点击即时转圈反馈 + 完成/失败恢复（直接测 flBlobDownload） */
import { chromium } from 'playwright-core';
const BASE = process.env.BASE || 'http://127.0.0.1:8128';
const browser = await chromium.launch({ executablePath:'/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome', args:['--no-sandbox'] });
let pass=0,fail=0;
const t=(n,ok,x)=>{ if(ok){pass++;console.log('  ✓ '+n);}else{fail++;console.log('  ✗ '+n+'  ['+JSON.stringify(x)+']');} };
const ctx=await browser.newContext({viewport:{width:1280,height:900}});
const page=await ctx.newPage();
/* 让下载请求延迟 700ms，模拟"卡一下" */
await page.route('**/dltest.bin*', async r=>{
  await new Promise(res=>setTimeout(res,700));
  return r.fulfill({status:200,contentType:'application/octet-stream',body:Buffer.from('DATA')});
});
await page.route('**/api/**', async r=>{
  const j={ok:true,items:{},user:{id:1,role:'admin',status:'active'},data:{on:true}};
  return r.fulfill({status:200,contentType:'application/json',body:JSON.stringify(j)});
});
await page.goto(BASE+'/index.html',{waitUntil:'domcontentloaded'});
await page.waitForTimeout(1200);

/* 在页面里造一个下载按钮，调用核心函数 */
const before = await page.evaluate(()=>{
  document.getElementById('clsSplash')?.remove();
  var host=document.createElement('div'); host.id='dlProbe';
  host.innerHTML='<button id="dlBtn" class="dl">下载</button><div id="dlMsg" class="fl-msg"></div>';
  document.body.appendChild(host);
  window.__dlMsg = function(txt,cls){ document.getElementById('dlMsg').textContent=txt; };
  /* 把 flMsg 临时指向探针，避免依赖真实节点 */
  if(typeof flMsg==='function'){ /* 保持原样，消息写到真实 flMsg2 无妨 */ }
  window.flBlobDownload('/dltest.bin?x=1','测试PPT.pptx','已开始下载',document.getElementById('dlBtn'));
  return document.getElementById('dlBtn').textContent;
});
/* 点击后立刻（函数同步进入 busy 态） */
const during = await page.evaluate(()=>{
  const e=document.getElementById('dlBtn');
  return {txt:e.textContent,dis:e.disabled,spin:!!e.querySelector('.fl-spin'),cls:e.className};
});
t('调用后立刻进入下载中', /下载中/.test(during.txt), during);
t('spinner 出现', during.spin, during);
t('按钮禁用防重复点', during.dis===true, during);
t('fl-dling 类已加', /fl-dling/.test(during.cls), during);
/* 等下载完成 */
await page.waitForTimeout(1500);
const after = await page.evaluate(()=>{
  const e=document.getElementById('dlBtn');
  return {txt:e.textContent,dis:e.disabled,spin:!!e.querySelector('.fl-spin'),cls:e.className};
});
t('完成后按钮恢复原文', after.txt==='下载' && after.dis===false && !after.spin, after);
t('完成后移除 fl-dling', !/fl-dling/.test(after.cls), after);

/* 失败路径：404 */
await page.route('**/dlfail.bin*', r=>r.fulfill({status:404,body:'nope'}));
await page.evaluate(()=>window.flBlobDownload('/dlfail.bin','x.pptx','',document.getElementById('dlBtn')));
await page.waitForTimeout(300);
const failed = await page.evaluate(()=>({txt:document.getElementById('dlBtn').textContent,dis:document.getElementById('dlBtn').disabled}));
t('失败后按钮也恢复', failed.txt==='下载' && failed.dis===false, failed);
await browser.close();
console.log('\n结果 '+pass+' / '+(pass+fail));
process.exit(fail?1:0);
