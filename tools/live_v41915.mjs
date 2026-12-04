/* v4.19.15 线上验收：大屏导航不置顶 + 管理员切别人画像显示完整历史 */
import { chromium } from '/root/.nvm/versions/node/v22.13.1/lib/node_modules/playwright/index.mjs';

const SITE = 'https://yuzikaaang.github.io/class-site/';
const browser = await chromium.launch({
  executablePath: '/root/.cache/ms-playwright/chromium-1208/chrome-linux64/chrome',
  args: ['--no-sandbox'],
});
const json = (o) => ({ status: 200, contentType: 'application/json', body: JSON.stringify(o) });

const SUBJECTS = [
  { key: 'chinese', name: '语文', full: 150, graded: false },
  { key: 'math', name: '数学', full: 150, graded: false },
  { key: 'english', name: '英语', full: 150, graded: false },
  { key: 'physics', name: '物理', full: 100, graded: false },
  { key: 'chemistry', name: '化学', full: 100, graded: true },
  { key: 'biology', name: '生物', full: 100, graded: true },
];
const exams = [
  { id: 3, name: '第三次段考', date: '2026-12-02', type: '考试', subjects: SUBJECTS, cutlines: [], status: 'published' },
  { id: 2, name: '第二次段考', date: '2026-11-13', type: '考试', subjects: SUBJECTS, cutlines: [], status: 'published' },
  { id: 1, name: '第一次段考', date: '2026-10-13', type: '考试', subjects: SUBJECTS, cutlines: [], status: 'published' },
];
const NAMES = [['钱七','1229050006'],['赵六','1229050005'],['王五','1229050004'],['李四','1229050003'],['余子康','1229050001']];
function mkRows(examId) {
  return NAMES.map(([name, no], i) => {
    const r = { id: examId * 100 + i, uid: 900 + i, name, no, s: {}, schoolRank: i + 3 };
    SUBJECTS.forEach((s, k) => {
      const v = [90,95,88,70,72,68][k] - i * 6 + (examId - 1) * 3;
      r.s[s.key] = { raw: v, assigned: s.graded ? v + 8 : null, rank: i + 1 };
    });
    return r;
  });
}
/* 目标同学（赵六 uid=901）的历次成绩 —— 只有 3 次，分数 trend 明显 */
function mkMe(uid, name) {
  return exams.map((e, k) => {
    const r = mkRows(e.id).find(x => x.uid === uid) || mkRows(e.id)[1];
    return {
      examId: e.id, name: e.name, date: e.date, type: '考试',
      subjects: SUBJECTS, cutlines: [], gradeRef: null,
      s: r.s, schoolRank: r.schoolRank, leagueRank: null,
    };
  });
}

let pass = 0, fail = 0;
const t = (ok, n, x) => { if (ok) { pass++; console.log('  ✓ ' + n + (x ? '  [' + x + ']' : '')); } else { fail++; console.log('  ✗ ' + n + (x ? '  [' + x + ']' : '')); } };

/* ============ A. 大屏导航不置顶 ============ */
{
  const ctx = await browser.newContext({ viewport: { width: 1600, height: 900 } });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message.slice(0, 120)));
  await page.addInitScript(() => {
    localStorage.setItem('cls_login_guide_v1', '1');
    localStorage.setItem('cls_welcome_v1', '1');
    localStorage.setItem('cls_auth', JSON.stringify({ token: 'x', user: { id: 900, displayName: '钱七', role: 'admin' } }));
  });
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith('/api/auth')) return route.fulfill(json({ ok: true, user: { id: 900, displayName: '钱七', role: 'admin' } }));
    if (u.pathname.endsWith('/api/scores')) {
      const a = u.searchParams.get('action');
      if (a === 'list') return route.fulfill(json({ ok: true, exams, config: { access: 'published' } }));
      if (a === 'board') return route.fulfill(json({ ok: true, exam: exams[0], rows: mkRows(exams[0].id) }));
      if (a === 'me') return route.fulfill(json({ ok: true, items: mkMe(900, '钱七') }));
    }
    return route.fulfill(json({ ok: true }));
  });
  await page.goto(SITE + 'index.html?big=1&r=' + Date.now(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3000);
  const navStyle = await page.evaluate(() => {
    const sb = document.querySelector('.sidebar');
    if (!sb) return null;
    const cs = getComputedStyle(sb);
    return { position: cs.position, top: cs.top, zIndex: cs.zIndex };
  });
  console.log('  大屏导航样式:', JSON.stringify(navStyle));
  t(navStyle && navStyle.position === 'relative', '大屏板块导航条不再 sticky（position:relative）');
  t(errs.length === 0, 'A 零 JS 报错', errs.join(' | '));
  await ctx.close();
}

/* ============ B. 管理员切别人画像显示完整历史 ============ */
{
  const ctx = await browser.newContext({ viewport: { width: 1400, height: 900 } });
  const page = await ctx.newPage();
  const errs = []; page.on('pageerror', e => errs.push(e.message.slice(0, 120)));
  let meQueries = [];
  await page.addInitScript(() => {
    localStorage.setItem('cls_login_guide_v1', '1');
    localStorage.setItem('cls_welcome_v1', '1');
    localStorage.setItem('cls_auth', JSON.stringify({ token: 'x', user: { id: 900, displayName: '钱七', role: 'admin' } }));
  });
  await page.route('**/api/**', async (route) => {
    const u = new URL(route.request().url());
    if (u.pathname.endsWith('/api/auth')) return route.fulfill(json({ ok: true, user: { id: 900, displayName: '钱七', role: 'admin' } }));
    if (u.pathname.endsWith('/api/scores')) {
      const a = u.searchParams.get('action');
      if (a === 'list') return route.fulfill(json({ ok: true, exams, config: { access: 'published' } }));
      if (a === 'board') return route.fulfill(json({ ok: true, exam: exams[0], rows: mkRows(exams[0].id) }));
      if (a === 'me') {
        const who = u.searchParams.get('who'); const uid = u.searchParams.get('uid');
        if (who || uid) meQueries.push({ who, uid });
        return route.fulfill(json({ ok: true, items: mkMe(uid ? Number(uid) : 900, who || '钱七') }));
      }
    }
    return route.fulfill(json({ ok: true }));
  });
  await page.goto(SITE + 'index.html#/scores/me?r=' + Date.now(), { waitUntil: 'domcontentloaded', timeout: 60000 });
  await page.waitForTimeout(3200);
  await page.evaluate(() => {
    try { if (typeof AUTH !== 'undefined') AUTH.user = { id: 900, displayName: '钱七', role: 'admin' }; } catch (e) {}
    const g = document.getElementById('loginGuideMask'); if (g) g.style.display = 'none';
  });
  await page.evaluate(() => { try { scRenderPane(); } catch (e) {} });
  await page.waitForTimeout(800);

  /* 本人历史条数（钱七） */
  const selfLen = await page.evaluate(() => (SC.meSelf || SC.me || []).length);
  console.log('  本人历次条数:', selfLen);

  /* 切到别人（赵六 uid=901） */
  await page.evaluate(() => {
    var row = SC.rows.find(r => r.name === '赵六');
    if (row) scViewPick(String(row.id));
  });
  await page.waitForTimeout(1200);
  const state = await page.evaluate(() => ({
    viewAs: SC.viewAs,
    meLen: (SC.me || []).length,
    viewMeKey: SC.viewMeKey,
    trend: !!document.body.innerHTML.match(/各科进退步|总分趋势|年级进退步/),
  }));
  console.log('  切他人后:', JSON.stringify(state), '查询:', JSON.stringify(meQueries));
  t(meQueries.length >= 1 && meQueries[0].who === '赵六' && meQueries[0].uid === '901', '切他人时后端按 who/uid 查了赵六的历次');
  t(state.meLen === 3, 'SC.me 指向赵六的完整 3 次历次成绩');
  t(state.viewMeKey && state.viewMeKey.indexOf('u901') >= 0, 'viewMeKey 记录当前看的人');
  t(state.trend, '画像里历史模块（进退步/趋势）已渲染');

  /* 切回本人 */
  await page.evaluate(() => {
    var row = SC.rows.find(r => r.name === '钱七');
    if (row) scViewPick(String(row.id));
  });
  await page.waitForTimeout(600);
  const back = await page.evaluate(() => ({ viewAs: SC.viewAs, meLen: (SC.me || []).length, viewMeKey: SC.viewMeKey }));
  console.log('  切回本人:', JSON.stringify(back));
  t(back.viewAs === null, '切回本人后 viewAs 清空');
  t(back.meLen === selfLen, '切回本人后恢复本人历次数据');
  t(errs.length === 0, 'B 零 JS 报错', errs.join(' | '));
  await ctx.close();
}

console.log('\n' + (fail === 0 ? '✓ v4.19.15 线上验收全部通过' : '✗ 有 ' + fail + ' 项失败') + '（' + pass + '/' + (pass + fail) + '）');
await browser.close();
process.exit(fail === 0 ? 0 : 1);
