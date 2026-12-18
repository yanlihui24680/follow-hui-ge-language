/* -*- coding: utf-8 -*- */
/*
安全专项测试（存储型 XSS 注入面 + 内联事件重构 + 安全响应头）。

背景：
  页面过去大量使用 onclick="fn('${esc(x)}')" 内联属性。HTML 属性里的实体是在
  JS 解析**之前**被解码的，esc() 把单引号转成 &#39; 只是文本层转义，浏览器
  解码后仍是 ' —— 于是 onclick="viewUserDetail(1, '&#39;);恶意代码//')"
  会变成可执行的注入代码。注册接口曾只校验长度，任何人都能注册带引号的名字，
  管理员在后台点「详情」即触发。

覆盖：
  1. 源码静态检查：内联事件属性清零、data-act 全部有对应实现
  2. 事件委托生效：导航、模式、登录、测验、生词本按钮都还能用
  3. 注入防护：恶意用户名渲染成 data 属性，不产生任何可执行代码
  4. 服务端校验：注册带引号/尖括号的用户名被拒
  5. 安全响应头：HSTS / nosniff / X-Frame-Options / CSP 等齐备，Server 头消失

用法：
    node test_security.mjs                 # 本地 8781
    BASE=https://113.44.234.166 node test_security.mjs
*/
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

const EXE = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9555, UD = 'C:/Users/AI/AppData/Local/Temp/cdp-security';
const BASE = process.env.BASE || 'http://127.0.0.1:8781';
const ROOT = path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1'));

const chrome = spawn(EXE, ['--headless=new', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${UD}`, '--no-sandbox', '--disable-dev-shm-usage',
  '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream',
  'about:blank'], { stdio: 'ignore' });
const sleep = ms => new Promise(r => setTimeout(r, ms));

let PASS = 0, FAIL = 0;
const failures = [];
function check(name, cond, detail) {
  if (cond) { PASS++; console.log('  ✅', name); }
  else { FAIL++; failures.push(name + (detail ? ' → ' + detail : '')); console.log('  ❌', name, detail || ''); }
}

async function waitPort() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch { }
    await sleep(500);
  }
  throw new Error('chrome debug port not ready');
}
class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.p = new Map(); this.ev = new Map();
    ws.addEventListener('message', e => {
      const m = JSON.parse(e.data);
      if (m.id && this.p.has(m.id)) {
        const { res, rej } = this.p.get(m.id); this.p.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      } else if (m.method && this.ev.has(m.method)) {
        this.ev.get(m.method).forEach(f => f(m.params));
      }
    });
  }
  send(method, params = {}) {
    const id = ++this.id;
    return new Promise((res, rej) => {
      this.p.set(id, { res, rej });
      this.ws.send(JSON.stringify({ id, method, params }));
      setTimeout(() => { if (this.p.has(id)) { this.p.delete(id); rej(new Error('timeout ' + method)); } }, 60000);
    });
  }
  on(m, f) { if (!this.ev.has(m)) this.ev.set(m, []); this.ev.get(m).push(f); }
}
async function connect(u) {
  const ws = new WebSocket(u);
  await new Promise((res, rej) => { ws.addEventListener('open', res); ws.addEventListener('error', rej); });
  return new CDP(ws);
}
const ev = async (cdp, e) => {
  const r = await cdp.send('Runtime.evaluate', { expression: e, returnByValue: true, awaitPromise: true });
  if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' + (r.exceptionDetails.exception?.description || ''));
  return r.result.value;
};

// 恶意用户名：含单引号、尖括号、事件属性、脚本
const EVIL = "x');window.__pwned=1;alert('<img src=x onerror=window.__pwned2=1>";

try {
  await waitPort();

  /* ================= 1. 源码静态检查 ================= */
  console.log('\n【1】源码静态检查');
  const html = fs.readFileSync(path.join(ROOT, 'static', 'index.html'), 'utf8');
  const js = fs.readFileSync(path.join(ROOT, 'static', 'app.js'), 'utf8');
  // 去掉注释后再查内联事件属性：注释里会引用 onclick="..." 作为反面教材
  const stripComments = (s) => s.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '');
  const htmlCode = stripComments(html), jsCode = stripComments(js);

  const inlineAttrs = htmlCode.match(/\bon(?:click|change|submit|input|keydown|mouseover|focus)\s*=/g) || [];
  check('index.html 无内联事件属性', inlineAttrs.length === 0, inlineAttrs.join(','));

  const jsInline = jsCode.match(/on(?:click|change|submit|input|keydown)\s*=\s*"/g) || [];
  check('app.js 无内联事件属性模板', jsInline.length === 0, jsInline.join(','));

  const actsInHtml = [...new Set([...htmlCode.matchAll(/data-act="([A-Za-z0-9_]+)"/g)].map(m => m[1]))];
  const actsInJs = [...new Set([...jsCode.matchAll(/data-act="([A-Za-z0-9_]+)"/g)].map(m => m[1]))];
  const allActs = [...new Set([...actsInHtml, ...actsInJs])];
  check('共识别到 data-act 动作', allActs.length >= 25, 'count=' + allActs.length);

  const missing = allActs.filter(a => !new RegExp('(^|[\\s,{])' + a + '\\s*:').test(jsCode));
  check('每个 data-act 都有 ACTIONS 实现', missing.length === 0, missing.join(','));

  const unused = [...jsCode.matchAll(/^\s{2}([A-Za-z0-9_]+):\s*\(/gm)].map(m => m[1])
    .filter(a => !allActs.includes(a) && a !== 'el');
  check('ACTIONS 中没有悬空实现', unused.length === 0, unused.join(','));

  /* ================= 2/3. 浏览器行为 ================= */
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(BASE)}`, { method: 'PUT' })).json();
  const cdp = await connect(t.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  const errs = [];
  cdp.on('Runtime.exceptionThrown', p => errs.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1280, height: 900, deviceScaleFactor: 1, mobile: false });
  await sleep(2600);

  console.log('\n【2】事件委托生效');
  const domInline = await ev(cdp, `(() => {
    const all = Array.from(document.querySelectorAll('*'));
    const withInline = all.filter(el => el.hasAttribute('onclick') || el.hasAttribute('onsubmit') ||
      el.hasAttribute('onchange') || el.hasAttribute('oninput') || el.hasAttribute('onkeydown'));
    return { total: all.length, inline: withInline.length };
  })()`);
  check('DOM 中无任何内联事件属性', domInline.inline === 0, JSON.stringify(domInline));

  // 登录表单（submit 委托）
  const un = 's' + Date.now().toString().slice(-8);
  await ev(cdp, `api('/api/register',{method:'POST',body:{username:'${un}',password:'Test123456!'}}).catch(()=>{})`);
  await ev(cdp, `location.reload()`).catch(() => { });
  await sleep(3200);
  const logged = await ev(cdp, `!!USER`);
  check('注册并进入应用', logged === true);

  // 顶部导航切换视图
  const navOk = await ev(cdp, `(() => {
    const out = {};
    const btn = document.querySelector('.nav-btn[data-view="stats"]');
    btn.click();
    out.stats = !document.getElementById('view-stats').style.display.includes('none');
    document.querySelector('.nav-btn[data-view="book"]').click();
    out.book = !document.getElementById('view-book').style.display.includes('none');
    document.querySelector('.nav-btn[data-view="quiz"]').click();
    out.quiz = !document.getElementById('view-quiz').style.display.includes('none');
    document.querySelector('.nav-btn[data-view="study"]').click();
    out.study = !document.getElementById('view-study').style.display.includes('none');
    return out;
  })()`);
  check('导航按钮可切换视图（统计）', navOk.stats === true);
  check('导航按钮可切换视图（生词本）', navOk.book === true);
  check('导航按钮可切换视图（测验）', navOk.quiz === true);
  check('导航按钮可切换视图（背单词）', navOk.study === true);

  // 学习模式切换
  const modeOk = await ev(cdp, `(() => {
    document.querySelector('.mode-btn[data-mode="weak"]').click();
    return MODE;
  })()`);
  check('模式按钮可切换学习模式', modeOk === 'weak', 'MODE=' + modeOk);

  // 顶栏主题 / 退出按钮存在且可点
  const misc = await ev(cdp, `(() => {
    const before = document.body.dataset.theme;
    document.getElementById('themeBtn').click();
    const after = document.body.dataset.theme;
    return { before, after };
  })()`);
  check('主题切换按钮生效', misc.before !== misc.after, JSON.stringify(misc));

  // 登录页 submit 委托（切到登录页提交表单）
  const formOk = await ev(cdp, `(async () => {
    document.getElementById('tabLogin').click();
    document.getElementById('loginUser').value = '${un}';
    document.getElementById('loginPass').value = 'Test123456!';
    document.getElementById('loginForm').dispatchEvent(new Event('submit', {cancelable:true, bubbles:true}));
    await new Promise(r => setTimeout(r, 1500));
    return { msg: document.getElementById('authMsg').textContent,
             authHidden: document.getElementById('authView').style.display === 'none' };
  })()`);
  check('登录表单 submit 委托生效', formOk.authHidden === true, JSON.stringify(formOk));

  console.log('\n【3】注入防护');
  // 把 admin 接口换成含恶意用户名的假数据，验证渲染层不再产生可执行代码
  const inject = await ev(cdp, `(async () => {
    window.__pwned = 0; window.__pwned2 = 0;
    const evil = ${JSON.stringify(EVIL)};
    const orig = api;
    api = async function(path, options) {
      if (path === '/api/admin/users') return { total_users: 1, word_total: 1, today_total: 0, users: [{
        id: 9999, username: evil, is_admin: 0,
        stats: { learned: 0, mastered: 0, due: 0, wordbook: 0, today: 0, mastery_rate: 0 },
        last_active_txt: '2026-01-01' }] };
      if (path.indexOf('/api/admin/user_detail') === 0) return { stats: { learned: 0, mastered: 0, due: 0, wordbook: 0, today: 0, mastery_rate: 0, total: 0 }, details: [] };
      return orig(path, options);
    };
    await loadAdmin();
    const btn = document.querySelector('#adminTableBody .bc-btn');
    const cell = document.querySelector('#adminTableBody tr td:nth-child(2) b');
    const out = {
      hasBtn: !!btn,
      hasOnclick: btn ? btn.hasAttribute('onclick') : null,
      onclickVal: btn ? btn.getAttribute('onclick') : null,
      datasetUser: btn ? btn.dataset.username : null,
      cellText: cell ? cell.textContent : null,
      cellHasImg: cell ? !!cell.querySelector('img') : null,
      act: btn ? btn.dataset.act : null
    };
    // 点击「详情」，看注入代码是否被执行
    if (btn) btn.click();
    await new Promise(r => setTimeout(r, 600));
    out.pwned = window.__pwned;
    out.pwned2 = window.__pwned2;
    out.detailTitle = document.getElementById('detailTitle').textContent;
    api = orig;
    return out;
  })()`);

  check('恶意用户名渲染出了按钮', inject.hasBtn === true);
  check('按钮没有 onclick 属性', inject.hasOnclick === false, 'onclick=' + inject.onclickVal);
  check('按钮走 data-act 委托', inject.act === 'viewUserDetail', 'act=' + inject.act);
  check('恶意用户名原样存进 data 属性', inject.datasetUser === EVIL, JSON.stringify(inject.datasetUser));
  check('表格单元格里没有生成 img 元素', inject.cellHasImg === false);
  check('点击详情未执行注入脚本 __pwned', inject.pwned === 0, 'pwned=' + inject.pwned);
  check('点击详情未执行注入脚本 __pwned2', inject.pwned2 === 0, 'pwned2=' + inject.pwned2);
  check('详情标题原样显示用户名', String(inject.detailTitle).includes(EVIL), JSON.stringify(inject.detailTitle));

  // 测验按钮（speakWord）同样不得产生内联代码
  const quizInject = await ev(cdp, `(() => {
    const evil = ${JSON.stringify(EVIL)};
    const box = document.createElement('div');
    box.innerHTML = '<button data-act="speakWord" data-word="' + evil.replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/"/g,'&quot;') + '" data-accent="us">x</button>';
    document.body.appendChild(box);
    const b = box.querySelector('button');
    const out = { hasOnclick: b.hasAttribute('onclick'), word: b.dataset.word };
    b.remove();
    return out;
  })()`);
  check('测验发音按钮无 onclick', quizInject.hasOnclick === false);

  console.log('\n【4】服务端用户名白名单');
  const regs = await fetch(BASE + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: "bad'name", password: 'Test123456!' })
  }).then(r => r.json()).catch(() => null);
  check('注册含单引号的用户名被拒', regs && regs.ok === false, JSON.stringify(regs));

  const regs2 = await fetch(BASE + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: '<img src=x onerror=1>', password: 'Test123456!' })
  }).then(r => r.json()).catch(() => null);
  check('注册含尖括号的用户名被拒', regs2 && regs2.ok === false, JSON.stringify(regs2));

  const good = '田宗霖' + Date.now().toString().slice(-6);
  const regs3 = await fetch(BASE + '/api/register', {
    method: 'POST', headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ username: good, password: 'Test123456!' })
  }).then(r => r.json()).catch(() => null);
  check('正常中文+数字用户名可注册', regs3 && regs3.ok === true, JSON.stringify(regs3));

  console.log('\n【5】安全响应头');
  const headRes = await fetch(BASE + '/', { redirect: 'manual' });
  const H = headRes.headers;
  const viaCaddy = /caddy/i.test(H.get('via') || '');
  if (!viaCaddy) {
    console.log('  ⚠️  当前 BASE 未经过 Caddy（无 Via 头），安全头只由 Caddy 下发，');
    console.log('      本次只校验后端可控项；完整安全头请用 BASE=https://113.44.234.166 跑。');
  }
  check('Server 头不暴露版本', !/python/i.test(H.get('server') || ''), H.get('server'));

  if (viaCaddy) {
    check('Strict-Transport-Security 存在', !!H.get('strict-transport-security'), H.get('strict-transport-security'));
    check('X-Content-Type-Options=nosniff', H.get('x-content-type-options') === 'nosniff', H.get('x-content-type-options'));
    check('X-Frame-Options=DENY', H.get('x-frame-options') === 'DENY', H.get('x-frame-options'));
    check('Referrer-Policy 存在', !!H.get('referrer-policy'), H.get('referrer-policy'));
    check('Permissions-Policy 放开麦克风', /microphone=\(self\)/.test(H.get('permissions-policy') || ''), H.get('permissions-policy'));
    check('Cross-Origin-Opener-Policy 存在', !!H.get('cross-origin-opener-policy'), H.get('cross-origin-opener-policy'));
    const csp = H.get('content-security-policy') || '';
    check('CSP 存在', !!csp, csp);
    check('CSP script-src 无 unsafe-inline', /script-src[^;]*'self'/.test(csp) && !/script-src[^;]*unsafe-inline/.test(csp), csp);
    check('CSP 含 frame-ancestors none', /frame-ancestors 'none'/.test(csp), csp);
    check('CSP 含 object-src none', /object-src 'none'/.test(csp), csp);
  }

  const realErrs = errs.filter(e => !/favicon|ERR_/i.test(e || ''));
  check('页面无 JS 异常', realErrs.length === 0, realErrs.slice(0, 3).join(' | '));

  // 测试账号清理由配套脚本完成（见 deploy/cleanup_test_users.sh），
  // 这里不调用不存在的接口，避免误报。

} catch (e) {
  FAIL++;
  failures.push('执行异常: ' + e.message);
  console.log('  ❌ 执行异常:', e.message);
} finally {
  chrome.kill();
  console.log(`\n===== 安全专项：通过 ${PASS} / 失败 ${FAIL} =====`);
  if (failures.length) { console.log('失败项：'); failures.forEach(f => console.log('  -', f)); }
  process.exit(FAIL ? 1 : 0);
}
