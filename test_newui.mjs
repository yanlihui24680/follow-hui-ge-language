/* -*- coding: utf-8 -*- */
/*
新增功能 UI 端到端测试。

设计要点：限流是「按 (IP, 用户名) + 按 IP」双维度计数的，测试用真实请求打，
若复用长期运行的本地服务，IP 级计数会跨轮次累积，导致行为不可预期。
因此本测试**自己拉起一台专用服务**（临时库 + 独立端口），保证每轮行为一致；
如果设置了 BASE 环境变量，再对线上站点补一轮只读冒烟（不跑失败次数，
避免污染线上 IP 的失败计数）。

覆盖：
1. 登录页：每日励志语（中英双语）、退出/主题按钮为 SVG（不再渲染成白框）、忘记密码入口
2. 登录限流：连续 5 次密码错误 → 图形验证码出现 → 读出 SVG 里的字符 → 正确验证码 + 正确密码登录成功
3. 忘记密码：三步流程、渠道切换、未绑定渠道的提示
4. 账号设置：弹窗可打开、邮箱/手机/改密/学习时长四个区块齐全、绑定邮箱成功
5. 学习计时：显示、随时间增长、切走页面后停止、回到学习页继续
6. 移动端适配：iPhone（WebKit）与安卓（真实 Chrome/Blink）各尺寸无横向溢出、按钮不被遮挡

用法：
    node test_newui.mjs                       # 起专用服务跑全量
    BASE=https://113.44.234.166 node test_newui.mjs   # 额外跑线上冒烟
*/
import { webkit, chromium, devices } from 'playwright';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const PUBLIC = process.env.BASE || '';
const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));
const sleep = ms => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
const failures = [];
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ✅ ' + name + (detail ? '  ' + detail : '')); }
  else {
    fail++; failures.push(name + (detail ? ' → ' + detail : ''));
    console.log('  ❌ ' + name + (detail ? '  ' + detail : ''));
  }
}

const ACCOUNTS = [];
function mkUser(tag) {
  const u = tag + String(Date.now() % 1000000).slice(-6);
  ACCOUNTS.push(u);
  return u;
}
const PWD = 'Test123456!';

const READ_CAPTCHA = `Array.from(document.querySelectorAll('#captchaImg text')).map(t=>t.textContent).join('')`;

/** 拉起一台专用服务（临时库 + 独立端口），保证限流行为每轮一致 */
async function startServer() {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cet6-ui-'));
  const dbPath = path.join(tmpDir, 'cet6.db');
  const src = path.join(ROOT, 'data', 'cet6.db');
  if (fs.existsSync(src)) fs.copyFileSync(src, dbPath);
  else fs.writeFileSync(dbPath, '');
  const port = 8790 + Math.floor(Math.random() * 90);
  const proc = spawn('python3', ['server.py'], {
    cwd: ROOT,
    env: { ...process.env, CET6_DB: dbPath, CET6_HOST: '127.0.0.1', CET6_PORT: String(port) },
    stdio: 'ignore',
  });
  const base = 'http://127.0.0.1:' + port;
  for (let i = 0; i < 60; i++) {
    try {
      const r = await fetch(base + '/api/health');
      if (r.ok) return { base, proc, tmpDir };
    } catch { }
    await sleep(300);
  }
  proc.kill();
  throw new Error('专用测试服务启动失败');
}

async function register(page, user) {
  return page.evaluate(async ([u, p]) => {
    let r = await fetch('/api/register', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: p })
    });
    if (r.status !== 200) r = await fetch('/api/login', {
      method: 'POST', headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ username: u, password: p })
    });
    return r.status;
  }, [user, PWD]);
}

// ================================================================
// 功能主流程（对专用服务跑，行为确定）
// ================================================================
async function runFunctional(browser, BASE) {
  console.log('\n########## 功能主流程（专用服务 ' + BASE + '）##########');
  const ctx = await browser.newContext({ ...devices['iPhone 13'] });
  const page = await ctx.newPage();
  const jsErrors = [];
  page.on('pageerror', e => jsErrors.push(e.message));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 40000 });
  await sleep(2500);

  console.log('\n【1】登录页');
  const quote = await page.evaluate(() => ({
    zh: (document.getElementById('dqZh') || {}).textContent || '',
    en: (document.getElementById('dqEn') || {}).textContent || '',
    day: (document.getElementById('dqDay') || {}).textContent || '',
    visible: !document.getElementById('dailyQuote').classList.contains('hidden'),
  }));
  check('励志语区块可见', quote.visible);
  check('励志语有中文', quote.zh.length > 4, quote.zh);
  check('励志语有英文', quote.en.length > 8, quote.en);
  check('励志语带日期', /^\d{4}-\d{2}-\d{2}$/.test(quote.day), quote.day);

  const icon = await page.evaluate(() => {
    const b = document.querySelector('[data-act="logout"]');
    const svg = b ? b.querySelector('svg') : null;
    return { hasSvg: !!svg, paths: svg ? svg.querySelectorAll('path').length : 0, text: b ? b.textContent.trim() : '' };
  });
  check('退出按钮使用 SVG 图标（不再是 emoji 字符）', icon.hasSvg && icon.paths > 0,
    JSON.stringify({ hasSvg: icon.hasSvg, paths: icon.paths }));
  check('退出按钮内没有残留文字字符', icon.text === '', JSON.stringify(icon.text));
  const theme = await page.evaluate(() => {
    const b = document.getElementById('themeBtn');
    return { hasSvg: !!b.querySelector('svg'), text: b.textContent.trim() };
  });
  check('主题按钮也是 SVG 图标', theme.hasSvg && theme.text === '', JSON.stringify(theme));
  check('登录页有「忘记密码」入口', await page.evaluate(() =>
    !!document.querySelector('[data-act="openForgot"]')));

  console.log('\n【2】连续 5 次密码错误 → 图形验证码');
  const user = mkUser('ios');
  await register(page, user);
  await page.evaluate(() => fetch('/api/logout', { method: 'POST' }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(2500);

  let captchaAt = 0;
  for (let i = 1; i <= 5; i++) {
    await page.fill('#loginUser', user);
    await page.fill('#loginPass', 'wrong-' + i);
    await page.click('#loginForm button[type="submit"]');
    await sleep(800);
    const shown = await page.evaluate(() =>
      !document.getElementById('captchaRow').classList.contains('hidden'));
    if (shown && !captchaAt) captchaAt = i;
  }
  check('第 5 次密码错误后出现图形验证码', captchaAt === 5, '第 ' + captchaAt + ' 次出现');

  const capInfo = await page.evaluate(`(() => {
    const t = Array.from(document.querySelectorAll('#captchaImg text'));
    const box = document.getElementById('captchaImg').getBoundingClientRect();
    return { n: t.length, code: ${READ_CAPTCHA}, w: Math.round(box.width), h: Math.round(box.height) };
  })()`);
  check('验证码 SVG 渲染出 4 个字符', capInfo.n === 4, JSON.stringify(capInfo));
  check('验证码图片有实际尺寸', capInfo.w > 80 && capInfo.h > 30, `${capInfo.w}x${capInfo.h}`);

  const msg5 = await page.evaluate(() => document.getElementById('authMsg').textContent);
  check('提示语说明需要图形验证码', /图形验证码/.test(msg5), msg5);

  await page.fill('#captchaInput', capInfo.code);
  await page.fill('#loginPass', PWD);
  await page.click('#loginForm button[type="submit"]');
  await sleep(2500);
  const logged = await page.evaluate(() => !document.getElementById('app').classList.contains('hidden'));
  check('正确验证码 + 正确密码 → 登录成功', logged);

  const sized = await page.evaluate(() => {
    const b = document.querySelector('[data-act="logout"]');
    const r = b.getBoundingClientRect();
    return { w: Math.round(r.width), h: Math.round(r.height) };
  });
  check('退出按钮尺寸正常', sized.w >= 30 && sized.h >= 30, `${sized.w}x${sized.h}`);

  console.log('\n【3】忘记密码流程');
  await page.evaluate(() => fetch('/api/logout', { method: 'POST' }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(2200);
  await page.click('[data-act="openForgot"]');
  await sleep(600);
  check('忘记密码面板已打开', await page.evaluate(() =>
    !document.getElementById('forgotPanel').classList.contains('hidden')));
  check('步骤指示显示 3 步', await page.evaluate(() =>
    document.querySelectorAll('.forgot-steps .fs-item').length === 3));
  check('渠道可选邮箱与手机', await page.evaluate(() =>
    document.querySelectorAll('.fp-chip').length === 2));
  await page.click('.fp-chip[data-arg="phone"]');
  check('可切换到手机渠道', await page.evaluate(() =>
    document.querySelector('.fp-chip[data-arg="phone"]').classList.contains('active')));
  await page.fill('#fpUser', user);
  await page.click('[data-act="sendResetCode"]');
  await sleep(1600);
  const fpMsg = await page.evaluate(() => document.getElementById('fpMsg').textContent);
  check('未绑定渠道时给出明确提示', /尚未绑定|绑定/.test(fpMsg), fpMsg);
  await page.click('[data-act="closeForgot"]');
  await sleep(500);

  console.log('\n【4】账号设置');
  await page.fill('#loginUser', user);
  await page.fill('#loginPass', PWD);
  await page.click('#loginForm button[type="submit"]');
  await sleep(2500);
  await page.click('[data-act="openSettings"]');
  await sleep(1800);
  const set = await page.evaluate(() => ({
    open: !document.getElementById('modal').classList.contains('hidden'),
    blocks: document.querySelectorAll('#modalContent .set-block').length,
    hasEmail: !!document.getElementById('setEmail'),
    hasPhone: !!document.getElementById('setPhone'),
    hasPwd: !!document.getElementById('setOldPwd'),
    hasTime: !!document.querySelector('#modalContent .set-time'),
  }));
  check('设置弹窗已打开', set.open);
  check('四个设置区块齐全', set.blocks === 4, 'blocks=' + set.blocks);
  check('可绑定安全邮箱', set.hasEmail);
  check('可绑定手机号', set.hasPhone);
  check('可修改密码', set.hasPwd);
  check('显示学习时长', set.hasTime);

  await page.fill('#setEmail', 'ios-ui@example.com');
  await page.fill('#setEmailPwd', PWD);
  await page.click('[data-act="saveContact"][data-arg="email"]');
  await sleep(1800);
  const bound = await page.evaluate(() =>
    (document.querySelector('#modalContent .set-block .set-badge') || {}).textContent || '');
  check('绑定邮箱成功并回显', /已绑定/.test(bound), bound);

  console.log('\n【5】学习计时');
  await page.click('.modal-close');
  await sleep(700);
  const t0 = await page.evaluate(() => ({
    s: document.getElementById('timerSession').textContent,
    t: document.getElementById('timerToday').textContent,
    shown: !document.getElementById('studyTimer').classList.contains('hidden'),
  }));
  check('学习页显示计时组件', t0.shown);
  check('本次计时格式为 分:秒', /^\d{2}:\d{2}$/.test(t0.s), JSON.stringify(t0));
  check('今日计时格式为 分:秒', /^\d{2}:\d{2}$/.test(t0.t), JSON.stringify(t0));
  await sleep(4500);
  const t1 = await page.evaluate(() => document.getElementById('timerSession').textContent);
  check('本次计时随时间增长', t1 !== t0.s, t0.s + ' → ' + t1);

  await page.click('.nav-btn[data-view="stats"]');
  await sleep(1500);
  const t2 = await page.evaluate(() => document.getElementById('timerSession').textContent);
  await sleep(3000);
  const t3 = await page.evaluate(() => document.getElementById('timerSession').textContent);
  check('切到别的页面后计时停止', t2 === t3, t2 + ' vs ' + t3);
  await page.click('.nav-btn[data-view="study"]');
  await sleep(1200);
  const t4 = await page.evaluate(() => document.getElementById('timerSession').textContent);
  await sleep(3000);
  const t5 = await page.evaluate(() => document.getElementById('timerSession').textContent);
  check('回到学习页后继续计时', t5 !== t4, t4 + ' → ' + t5);

  console.log('\n【6】iPhone 布局与遮挡');
  for (const w of [390, 375, 360]) {
    await page.setViewportSize({ width: w, height: 844 });
    await sleep(700);
    const ov = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(w + 'px 无横向溢出', ov <= 0, '溢出 ' + ov + 'px');
  }
  await page.setViewportSize({ width: 390, height: 844 });
  await sleep(600);
  const hitLogout = await page.evaluate(() => {
    const b = document.querySelector('[data-act="logout"]');
    if (!b) return { ok: false, why: 'no button' };
    const r = b.getBoundingClientRect();
    if (r.width === 0) return { ok: false, why: 'zero size' };
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { ok: !!(top && b.contains(top)), top: top ? top.tagName : null };
  });
  check('退出按钮可被命中（未被遮挡）', hitLogout.ok, hitLogout.why || hitLogout.top);

  const realErrors = jsErrors.filter(e => !/playback failed/i.test(e));
  check('无 JS 运行时错误', realErrors.length === 0, realErrors.join('; '));

  await ctx.close();
}

// ================================================================
// 安卓（真实 Chrome / Blink 内核）
// ================================================================
async function runAndroid(browser, BASE) {
  console.log('\n########## Android · Chrome / Blink 内核 ##########');
  const ctx = await browser.newContext({ ...devices['Pixel 7'], ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  const jsErrors = [];
  page.on('pageerror', e => jsErrors.push(e.message));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 40000 });
  await sleep(2500);

  console.log('\n【1】登录页（安卓）');
  const q = await page.evaluate(() => ({
    zh: (document.getElementById('dqZh') || {}).textContent || '',
    en: (document.getElementById('dqEn') || {}).textContent || '',
    visible: !document.getElementById('dailyQuote').classList.contains('hidden'),
  }));
  check('励志语可见且中英双语', q.visible && q.zh.length > 4 && q.en.length > 8,
    q.zh + ' / ' + q.en);
  const icon = await page.evaluate(() => {
    const b = document.querySelector('[data-act="logout"]');
    return { hasSvg: !!(b && b.querySelector('svg')), text: b ? b.textContent.trim() : '' };
  });
  check('退出按钮为 SVG 且无文字残留', icon.hasSvg && icon.text === '', JSON.stringify(icon));

  console.log('\n【2】安卓上的限流与验证码');
  const user = mkUser('and');
  await register(page, user);
  await page.evaluate(() => fetch('/api/logout', { method: 'POST' }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(2200);
  let captchaAt = 0;
  for (let i = 1; i <= 5; i++) {
    await page.fill('#loginUser', user);
    await page.fill('#loginPass', 'bad-' + i);
    await page.click('#loginForm button[type="submit"]');
    await sleep(700);
    const shown = await page.evaluate(() =>
      !document.getElementById('captchaRow').classList.contains('hidden'));
    if (shown && !captchaAt) captchaAt = i;
  }
  check('安卓上第 5 次失败后验证码出现', captchaAt === 5, '第 ' + captchaAt + ' 次出现');
  const code = await page.evaluate(READ_CAPTCHA);
  check('验证码字符可读出', code.length === 4, code);
  await page.fill('#captchaInput', code);
  await page.fill('#loginPass', PWD);
  await page.click('#loginForm button[type="submit"]');
  await sleep(2500);
  check('安卓上验证码登录成功', await page.evaluate(() =>
    !document.getElementById('app').classList.contains('hidden')));

  console.log('\n【3】安卓布局与遮挡');
  for (const w of [412, 393, 360]) {
    await page.setViewportSize({ width: w, height: 915 });
    await sleep(700);
    const ov = await page.evaluate(() =>
      document.documentElement.scrollWidth - document.documentElement.clientWidth);
    check(w + 'px 无横向溢出', ov <= 0, '溢出 ' + ov + 'px');
  }
  await page.setViewportSize({ width: 412, height: 915 });
  await sleep(600);
  const hit = await page.evaluate(() => {
    const b = document.querySelector('[data-act="logout"]');
    const r = b.getBoundingClientRect();
    const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
    return { ok: !!(top && b.contains(top)), w: Math.round(r.width), h: Math.round(r.height) };
  });
  check('退出按钮可命中', hit.ok, JSON.stringify(hit));

  await page.evaluate(() => fetch('/api/logout', { method: 'POST' }));
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(2000);
  const authOv = await page.evaluate(() => {
    const card = document.querySelector('.auth-card');
    const q = document.getElementById('dailyQuote');
    return {
      doc: document.documentElement.scrollWidth - document.documentElement.clientWidth,
      cardW: Math.round(card.getBoundingClientRect().width),
      quoteRight: Math.round(q.getBoundingClientRect().right),
      vw: window.innerWidth,
    };
  });
  check('登录页无横向溢出', authOv.doc <= 0, '溢出 ' + authOv.doc + 'px');
  check('励志语不超出卡片', authOv.quoteRight <= authOv.vw + 1, JSON.stringify(authOv));

  const realErrors = jsErrors.filter(e => !/playback failed/i.test(e));
  check('无 JS 运行时错误', realErrors.length === 0, realErrors.join('; '));

  await ctx.close();
}

// ================================================================
// 线上冒烟（只读 + 正常登录，不跑失败次数，避免污染线上 IP 计数）
// ================================================================
async function runPublic(browser, BASE) {
  console.log('\n########## 线上站点冒烟 ' + BASE + ' ##########');
  const ctx = await browser.newContext({ ...devices['iPhone 13'], ignoreHTTPSErrors: true });
  const page = await ctx.newPage();
  const jsErrors = [];
  page.on('pageerror', e => jsErrors.push(e.message));
  await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 40000 });
  await sleep(2500);

  const q = await page.evaluate(() => ({
    zh: (document.getElementById('dqZh') || {}).textContent || '',
    en: (document.getElementById('dqEn') || {}).textContent || '',
    visible: !document.getElementById('dailyQuote').classList.contains('hidden'),
  }));
  check('线上：励志语可见且中英双语', q.visible && q.zh.length > 4 && q.en.length > 8, q.zh);

  const icon = await page.evaluate(() => {
    const b = document.querySelector('[data-act="logout"]');
    return { hasSvg: !!(b && b.querySelector('svg')), text: b ? b.textContent.trim() : '' };
  });
  check('线上：退出按钮为 SVG', icon.hasSvg && icon.text === '', JSON.stringify(icon));

  const cap = await page.evaluate(async () => {
    const r = await fetch('/api/captcha');
    const d = await r.json();
    return { ok: d.ok, hasSvg: (d.svg || '').includes('<svg'), id: !!d.captcha_id };
  });
  check('线上：验证码接口可用', cap.ok && cap.hasSvg && cap.id, JSON.stringify(cap));

  const user = mkUser('pub');
  const st = await register(page, user);
  check('线上：注册/登录成功', st === 200, 'HTTP ' + st);
  await page.reload({ waitUntil: 'domcontentloaded' });
  await sleep(3000);
  check('线上：已进入学习页', await page.evaluate(() =>
    !document.getElementById('app').classList.contains('hidden')));
  check('线上：学习页有计时组件', await page.evaluate(() =>
    !document.getElementById('studyTimer').classList.contains('hidden')));

  await page.click('[data-act="openSettings"]');
  await sleep(1800);
  check('线上：账号设置弹窗可打开', await page.evaluate(() =>
    !document.getElementById('modal').classList.contains('hidden')));
  await page.click('.modal-close');

  const ov = await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check('线上：iPhone 宽度无横向溢出', ov <= 0, '溢出 ' + ov + 'px');

  const realErrors = jsErrors.filter(e => !/playback failed/i.test(e));
  check('线上：无 JS 运行时错误', realErrors.length === 0, realErrors.join('; '));

  await ctx.close();
}

// ================================================================
(async () => {
  console.log('=== 新增功能 UI 测试 ===');
  const srv = await startServer();
  console.log('专用测试服务：' + srv.base);
  const iosBrowser = await webkit.launch();
  let androidBrowser = null;
  try {
    androidBrowser = await chromium.launch({ channel: 'chrome' });
  } catch (e) {
    console.log('⚠️ 未能启动系统 Chrome（' + e.message.split('\n')[0] + '），安卓部分跳过');
  }
  try {
    await runFunctional(iosBrowser, srv.base);
    if (androidBrowser) await runAndroid(androidBrowser, srv.base);
    if (PUBLIC) {
      const b2 = await chromium.launch({ channel: 'chrome' }).catch(() => null);
      const b3 = b2 || await webkit.launch();
      await runPublic(b3, PUBLIC);
      if (b2) await b2.close(); else await b3.close();
    }
  } catch (e) {
    fail++;
    failures.push('执行异常: ' + e.message);
    console.log('  ❌ 执行异常:', e.message);
  } finally {
    await iosBrowser.close();
    if (androidBrowser) await androidBrowser.close();
    srv.proc.kill();
    try { fs.rmSync(srv.tmpDir, { recursive: true, force: true }); } catch (e) { }
  }

  console.log('\n========================================');
  console.log('通过 ' + pass + ' / 失败 ' + fail);
  console.log('========================================');
  console.log('测试账号（需清理）: ' + ACCOUNTS.join(', '));
  if (failures.length) {
    console.log('失败项：');
    failures.forEach(f => console.log('  -', f));
  }
  process.exit(fail > 0 ? 1 : 0);
})();
