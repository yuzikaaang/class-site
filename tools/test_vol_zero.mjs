/* v4.19.16：验证大屏时钟翻页音效/白噪音音量拖到 0 后滑块仍可拖回 */
import { chromium } from 'playwright-core';

const BASE = 'http://localhost:8118';
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
let pass = 0, fail = 0;
const t = (n, c, d) => {
  if (c) { pass++; console.log('  ✓ ' + n); }
  else { fail++; console.log('  ✗ ' + n + (d ? '  → ' + d : '')); }
};

const ctx = await browser.newContext({ viewport: { width: 1280, height: 900 } });
const page = await ctx.newPage();
const errs = [];
page.on('pageerror', (e) => errs.push(e.message));
await page.goto(BASE + '/clock.html', { waitUntil: 'domcontentloaded' });
await page.waitForTimeout(700);

/* 打开「更多」设置面板 */
await page.evaluate(() => {
  const b = document.getElementById('aboutBtn');
  if (b) b.click();
});
await page.waitForTimeout(300);

/* 检查两个音量滑块的交互能力 */
async function probe(inpId, rowId, valId) {
  return await page.evaluate(({ inpId, rowId, valId }) => {
    const inp = document.getElementById(inpId);
    const row = document.getElementById(rowId);
    const val = document.getElementById(valId);
    if (!inp || !row) return { ok: false, why: '元素不存在' };
    const cs = getComputedStyle(row);
    /* 拖到 0 */
    inp.value = 0;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    const afterZero = {
      rowCls: row.className,
      pointerEvents: getComputedStyle(row).pointerEvents,
      inputDisabled: inp.disabled,
      inputPevents: getComputedStyle(inp).pointerEvents,
      val: val ? val.textContent : null,
      /* 滑块中心点能否命中 input 本身（未被遮挡） */
      hit: (function () {
        const r = inp.getBoundingClientRect();
        const el = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
        return el === inp;
      })(),
    };
    /* 再拖回 70 */
    inp.value = 70;
    inp.dispatchEvent(new Event('input', { bubbles: true }));
    const afterBack = {
      rowCls: row.className,
      val: val ? val.textContent : null,
    };
    return { ok: true, afterZero, afterBack };
  }, { inpId, rowId, valId });
}

/* ---------- 白噪音 ---------- */
const noise = await probe('noiseVolInp', 'noiseVolRow', 'noiseVolVal');
t('白噪音滑块存在', noise.ok, noise.why);
if (noise.ok) {
  t('白噪音音量 0 时行灰化(is-off)', /is-off/.test(noise.afterZero.rowCls), noise.afterZero.rowCls);
  t('白噪音音量 0 时行 pointer-events 非 none', noise.afterZero.pointerEvents !== 'none', noise.afterZero.pointerEvents);
  t('白噪音音量 0 时滑块未被禁用', !noise.afterZero.inputDisabled && noise.afterZero.inputPevents !== 'none', JSON.stringify(noise.afterZero));
  t('白噪音音量 0 时滑块中心可命中', noise.afterZero.hit, '中心被遮挡');
  t('白噪音拖回 70 后灰化解除', !/is-off/.test(noise.afterBack.rowCls), noise.afterBack.rowCls);
  t('白噪音拖回 70 后显示 70%', /70%/.test(noise.afterBack.val || ''), noise.afterBack.val);
}

/* ---------- 翻页音效 ---------- */
const flip = await probe('flipVolInp', 'flipVolRow', 'flipVolVal');
t('翻页音效滑块存在', flip.ok, flip.why);
if (flip.ok) {
  t('翻页音效音量 0 时滑块未被禁用', !flip.afterZero.inputDisabled && flip.afterZero.inputPevents !== 'none', JSON.stringify(flip.afterZero));
  t('翻页音效音量 0 时滑块中心可命中', flip.afterZero.hit, '中心被遮挡');
  t('翻页音效拖回 70 后显示 70%', /70%/.test(flip.afterBack.val || ''), flip.afterBack.val);
}

/* ---------- 音色关闭时音量条仍可交互 ---------- */
const flipOff = await page.evaluate(() => {
  const inp = document.getElementById('flipVolInp');
  const row = document.getElementById('flipVolRow');
  const b = document.querySelector('#flipSndRow button[data-fsnd="off"]');
  if (b) b.click();
  return {
    rowCls: row.className,
    pointerEvents: getComputedStyle(row).pointerEvents,
    inputPevents: getComputedStyle(inp).pointerEvents,
  };
});
t('音色关闭时行仍灰化', /is-off/.test(flipOff.rowCls), flipOff.rowCls);
t('音色关闭时音量条仍可交互', flipOff.pointerEvents !== 'none' && flipOff.inputPevents !== 'none', JSON.stringify(flipOff));

t('页面无脚本错误', errs.length === 0, errs.join(' | '));

await browser.close();
console.log('\n结果: ' + pass + ' 通过, ' + fail + ' 失败');
process.exit(fail ? 1 : 0);
