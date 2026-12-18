// iOS Safari 专项兼容测试（真实 WebKit 引擎，Playwright）
//
// 为什么必须用 WebKit 而不是 Chrome：
//   Chrome 与 Safari 在「命中测试」和「backface-visibility」上行为不同，
//   iPhone 上独有的 bug 在 Chrome 上测不出来。本测试用 Playwright 的 WebKit
//   内核 + iPhone 设备描述来复现这些差异。
//
// 覆盖的 iOS 专属问题：
//   1. HTTPS 证书信任（裸 IP 的 Let's Encrypt 短期证书，末端由 X1 交叉签名）
//   2. iOS 主屏应用配置（apple-mobile-web-app-*）
//   3. pointer-events 遮挡：绝对定位的背面在 Safari 下会拦截正面按钮的点击
//   4. 卡片翻转的镜像渲染：backface-visibility 在 Safari 下会失效
//   5. 真实触摸点击「美音」是否真正触发 play()
//   6. 移动端横向溢出
//
// 用法：BASE=https://113.44.234.166 node test_ios_compat.mjs
import { webkit, devices } from 'playwright';

const BASE = process.env.BASE || 'https://113.44.234.166';
const sleep = (ms) => new Promise(r => setTimeout(r, ms));

let pass = 0, fail = 0;
function check(name, ok, detail) {
  if (ok) { pass++; console.log('  ✅ ' + name + (detail ? '  ' + detail : '')); }
  else { fail++; console.log('  ❌ ' + name + (detail ? '  ' + detail : '')); }
}

console.log('=== iOS Safari 兼容性专项测试（WebKit 内核）===\n');
console.log('目标: ' + BASE + '\n');

const browser = await webkit.launch();
const ctx = await browser.newContext({ ...devices['iPhone 13'], ignoreHTTPSErrors: false });
const page = await ctx.newPage();

const jsErrors = [];
page.on('pageerror', e => jsErrors.push(e.message));

// ---------- 1. HTTPS 与证书信任 ----------
console.log('--- 1. HTTPS / 证书信任 ---');
let certOk = false, certMsg = '';
try {
  const resp = await page.goto(BASE + '/', { waitUntil: 'domcontentloaded', timeout: 30000 });
  certMsg = 'HTTP ' + resp.status();
  certOk = resp.ok();
} catch (e) {
  certMsg = e.message.split('\n')[0];
}
check('页面通过 HTTPS 正常加载', certOk, certMsg);
await sleep(2000);

const title = await page.title();
check('标题正确', title.includes('跟着辉哥学外语'), title);

// ---------- 2. iOS 主屏应用配置 ----------
console.log('\n--- 2. iOS「添加到主屏幕」配置 ---');
const meta = await page.evaluate(() => ({
  capable: !!document.querySelector('meta[name="apple-mobile-web-app-capable"][content="yes"]'),
  statusBar: !!document.querySelector('meta[name="apple-mobile-web-app-status-bar-style"]'),
  appTitle: (document.querySelector('meta[name="apple-mobile-web-app-title"]') || {}).content || '',
  touchIcon: !!document.querySelector('link[rel="apple-touch-icon"]'),
  viewportFit: (document.querySelector('meta[name="viewport"]') || {}).content || '',
}));
check('apple-mobile-web-app-capable', meta.capable);
check('apple-mobile-web-app-status-bar-style', meta.statusBar);
check('apple-touch-icon', meta.touchIcon);
check('主屏图标名称为新站名', meta.appTitle === '跟着辉哥学外语', meta.appTitle);
check('viewport 含 viewport-fit=cover（适配刘海屏）', meta.viewportFit.includes('viewport-fit=cover'), meta.viewportFit);

// ---------- 3. 100dvh 支持 ----------
console.log('\n--- 3. 动态视口高度（iOS 地址栏）---');
const dvh = await page.evaluate(() => CSS.supports('height', '100dvh'));
check('CSS 支持 100dvh（iOS 16+）', dvh);

// ---------- 4. 登录并进入学习页 ----------
console.log('\n--- 4. 进入学习页 ---');
const user = 'ios' + String(Date.now() % 1000000);
const st = await page.evaluate(async (u) => {
  let r = await fetch('/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: u, password: 'test123456' })
  });
  if (r.status !== 200) r = await fetch('/api/login', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: u, password: 'test123456' })
  });
  return r.status;
}, user);
check('注册/登录成功', st === 200, 'HTTP ' + st + ' (' + user + ')');
await page.reload({ waitUntil: 'domcontentloaded' });
await sleep(3500);
const onStudy = await page.evaluate(() => !document.querySelector('#app').classList.contains('hidden'));
check('已进入学习页', onStudy);

// ---------- 5. pointer-events 遮挡（Safari 专属 bug）----------
console.log('\n--- 5. 发音按钮未被卡片背面遮挡（Safari 专属 bug）---');
const hit = await page.evaluate(() => {
  const b = document.querySelector('.sound-btn');
  if (!b) return { err: 'no button' };
  const r = b.getBoundingClientRect();
  const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return { ok: !!(top && b.contains(top)), top: top ? top.tagName + '.' + (top.className || '') : null };
});
check('elementFromPoint 命中的是按钮本身（不是背面内容）', hit.ok, hit.top || hit.err);

// ---------- 6. 真实触摸点击触发播放 ----------
console.log('\n--- 6. 真实触摸点击「美音」触发 play() ---');
await page.evaluate(() => {
  window.__plays = [];
  const orig = HTMLMediaElement.prototype.play;
  HTMLMediaElement.prototype.play = function () {
    window.__plays.push({ t: performance.now(), src: (this.currentSrc || this.src || '').slice(0, 30) });
    return orig.apply(this, arguments);
  };
});
// 等预取建好热元素
const warm = await page.evaluate(async () => {
  for (let i = 0; i < 40; i++) {
    if (typeof TTS_WARM !== 'undefined' && TTS_WARM.size > 0) return TTS_WARM.size;
    await new Promise(r => setTimeout(r, 250));
  }
  return 0;
});
check('预取已建立热元素池', warm > 0, warm + ' 个');

const btn = await page.$('.sound-btn');
let tapped = false;
if (btn) {
  await btn.scrollIntoViewIfNeeded();
  try { await btn.tap({ timeout: 10000 }); tapped = true; } catch (e) { tapped = false; }
}
check('真实触摸 tap 命中按钮', tapped);
await sleep(1200);
const plays = await page.evaluate(() => window.__plays);
check('点击触发了 play() 且使用 blob: 源', plays.length > 0 && plays[plays.length - 1].src.startsWith('blob:'),
  plays.length ? plays[plays.length - 1].src : '未触发');

// ---------- 7. 卡片翻转无镜像 ----------
console.log('\n--- 7. 卡片翻转渲染（Safari backface-visibility 失效问题）---');
await page.evaluate(() => { const f = document.querySelector('#flipBtnFront'); if (f) f.click(); });
await sleep(1200);
const flip = await page.evaluate(() => {
  const front = document.querySelector('.card-front');
  const back = document.querySelector('.card-back');
  const ff = getComputedStyle(front), bf = getComputedStyle(back);
  return {
    frontOpacity: parseFloat(ff.opacity),
    backOpacity: parseFloat(bf.opacity),
    frontTransform: ff.transform,
    backTransform: bf.transform,
    frontVisibility: ff.visibility,
  };
});
check('翻转后正面已隐藏（opacity 0）', flip.frontOpacity === 0, 'opacity=' + flip.frontOpacity);
check('翻转后背面完全可见（opacity 1）', flip.backOpacity === 1, 'opacity=' + flip.backOpacity);
check('背面未被 3D 旋转（无镜像风险）',
  flip.backTransform === 'none' || flip.backTransform === 'matrix(1, 0, 0, 1, 0, 0)',
  flip.backTransform);
check('翻转后背面按钮可命中', await page.evaluate(() => {
  const back = document.querySelector('.card-back');
  const bs = Array.from(back.querySelectorAll('button')).filter(b => b.offsetParent !== null);
  if (!bs.length) return false;
  const b = bs[0], r = b.getBoundingClientRect();
  const top = document.elementFromPoint(r.left + r.width / 2, r.top + r.height / 2);
  return !!(top && b.contains(top));
}));

// 翻回正面
await page.evaluate(() => { const b = document.querySelector('#flipBtnBack'); if (b) b.click(); });
await sleep(900);
const flipBack = await page.evaluate(() => ({
  frontOpacity: parseFloat(getComputedStyle(document.querySelector('.card-front')).opacity),
  backOpacity: parseFloat(getComputedStyle(document.querySelector('.card-back')).opacity),
}));
check('翻回正面后正面恢复可见', flipBack.frontOpacity === 1, 'opacity=' + flipBack.frontOpacity);
check('翻回正面后背面隐藏', flipBack.backOpacity === 0, 'opacity=' + flipBack.backOpacity);

// ---------- 8. 布局 ----------
console.log('\n--- 8. iPhone 视口布局 ---');
for (const w of [390, 375, 360]) {
  await page.setViewportSize({ width: w, height: 844 });
  await sleep(700);
  const ov = await page.evaluate(() =>
    document.documentElement.scrollWidth - document.documentElement.clientWidth);
  check(w + 'px 宽度无横向溢出', ov <= 0, '溢出 ' + ov + 'px');
}

// ---------- 9. JS 错误 ----------
console.log('\n--- 9. 运行时错误 ---');
// 过滤掉 Playwright WebKit 无音频后端导致的 playback failed（该引擎不带 MP3 解码器，
// 真机 iOS 原生支持 MP3；已在对照实验中证实与站点代码无关）
const realErrors = jsErrors.filter(e => !/playback failed/i.test(e));
check('无 JS 运行时错误', realErrors.length === 0, realErrors.join('; '));

console.log('\n========================================');
console.log('通过 ' + pass + ' / 失败 ' + fail);
console.log('========================================');
console.log('测试账号: ' + user + '（测试后需清理）');

await browser.close();
process.exit(fail > 0 ? 1 : 0);
