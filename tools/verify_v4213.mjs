/* v4.21.3 验收：安静阈值 50dB + 其他科目并入两栏排序（第15周真实数据） */
import { chromium } from 'playwright-core';
import fs from 'node:fs';
const BASE = process.env.BASE || 'http://127.0.0.1:8124';
const items = JSON.parse(fs.readFileSync('/tmp/content_items.json','utf8'));
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const json = (o) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });
let pass=0, fail=0;
const t=(n,ok,x)=>{ if(ok){pass++;console.log('  ✓ '+n);}else{fail++;console.log('  ✗ '+n+'  ['+JSON.stringify(x)+']');} };

const ctx = await browser.newContext({ viewport:{ width:1366, height:900 } });
const page = await ctx.newPage();
await page.route('**/api/**', async (route)=>{
  const u=new URL(route.request().url());
  if(u.pathname.endsWith('/api/content')) return route.fulfill(json({ ok:true, items, serverTime:Date.now() }));
  if(u.pathname.endsWith('/api/auth')) return route.fulfill(json({ ok:true, user:{ id:1, role:'admin', status:'active' } }));
  if(u.pathname.endsWith('/api/island')) return route.fulfill(json({ ok:true, data:{ on:true } }));
  return route.fulfill(json({ ok:true }));
});
await page.addInitScript(()=>{
  localStorage.setItem('cls_login_guide_v1','1');
  localStorage.setItem('cls_welcome_v1','1');
  localStorage.setItem('cls_auth', JSON.stringify({ token:'mock', user:{ id:1, displayName:'验收', role:'admin' } }));
});
await page.goto(BASE+'/index.html?big=1', { waitUntil:'domcontentloaded' });
await page.waitForTimeout(1400);
await page.evaluate(()=>{
  document.getElementById('clsSplash')?.remove();
  [...document.querySelectorAll('.tour-mask,.guide-mask')].forEach(e=>e.remove());
  [...document.querySelectorAll('div,section')].forEach(e=>{
    if(e.children.length && /欢迎来到5班服务站/.test(e.textContent||'') && e.textContent.length<1200) e.style.display='none';
  });
});

/* 1) 安静阈值：源规则 + 面板区间文字 */
const db = await page.evaluate(()=>{
  if(typeof BIG?.dbOpen==='function') BIG.dbOpen();   /* 打开面板触发 dbRulesPaint */
  const rules=[...document.querySelectorAll('#bhwDbRules .bhw-dbrule')].map(e=>e.textContent);
  return { rules, ruleText: document.getElementById('bhwDbRules')?.textContent||'' };
});
t('分贝面板安静区间显示 0–50 dB', /0–50\s*dB/.test(db.ruleText), db.ruleText);

/* 2) 切到第15周，触发 renderHw + layoutCards */
const res = await page.evaluate(()=>{
  const hw=(window.SITE_DATA?.holidayHomeworks||[]).find(x=>/第15周/.test(x.title||''));
  if(!hw) return { err:'no hw in SITE_DATA', keys:Object.keys(window.SITE_DATA||{}).filter(k=>/hw|homework/i.test(k)) };
  BIG.hwId = hw.id;
  BIG.renderHw();
  BIG.layoutCards();
  const names = (sel)=>[...document.querySelectorAll(sel)].map(e=>e.querySelector('.bhw-subj-h b')?.textContent||'?');
  return {
    colA: names('#bhwColA>.bhw-subj'),
    colB: names('#bhwColB>.bhw-subj'),
    other: names('#bhwOther>.bhw-subj'),
    otherEmpty: !document.getElementById('bhwOther')?.children.length,
  };
});
console.log('  排布:', JSON.stringify(res));
t('第15周数据加载成功', !res.err, res);
t('「其他」出现在第二栏(colB)', (res.colB||[]).includes('其他'), res);
t('「其他」不再留在底部 other', res.otherEmpty && !(res.other||[]).includes('其他'), res);
t('7 张卡全在主两栏', ((res.colA||[]).length+(res.colB||[]).length)===7, res);

await browser.close();
console.log('\n结果 '+pass+' / '+(pass+fail));
process.exit(fail?1:0);
