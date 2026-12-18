/* -*- coding: utf-8 -*-
发音延迟专项测试（浏览器端真实点击 → 实际出声耗时）。

覆盖：
1. 单词发音：点击「美音」后到音频开始播放的耗时
2. 缓存命中路径：同一词第二次点击的耗时（应显著快于第一次）
3. 语速一致性：播放音与跟读评分参考音必须是同一份（同一缓存条目）
4. 发音按钮反馈：点击后按钮出现 speaking 状态
5. 预取生效：单词卡片渲染后，后续单词的音频已进浏览器缓存
6. 无横向溢出、无 JS 报错

用法：
    node test_tts_latency.mjs                      # 本地 8781
    BASE=https://113.44.234.166 node test_tts_latency.mjs
*/
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const EXE = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9553, UD = 'C:/Users/AI/AppData/Local/Temp/cdp-tts-latency';
const BASE = process.env.BASE || 'http://127.0.0.1:8781';

const chrome = spawn(EXE, ['--headless=new', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${UD}`, '--no-sandbox', '--disable-dev-shm-usage',
  '--autoplay-policy=no-user-gesture-required',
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
        m.error ? rej(new Error(m.error.message)) : res(m.result);
      } else if (m.method && this.ev.has(m.method)) {
        this.ev.get(m.method).forEach(fn => fn(m.params));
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
  on(ev, fn) {
    if (!this.ev.has(ev)) this.ev.set(ev, []);
    this.ev.get(ev).push(fn);
  }
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', {
      expression: expr, awaitPromise: true, returnByValue: true
    });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' +
      (r.exceptionDetails.exception && r.exceptionDetails.exception.description || ''));
    return r.result.value;
  }
}

async function main() {
  console.log('=== 发音延迟专项测试 ===');
  console.log('目标站点:', BASE);
  await waitPort();

  const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
  const page = targets.find(t => t.type === 'page');
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise(r => ws.addEventListener('open', r));
  const cdp = new CDP(ws);

  const jsErrors = [];
  cdp.on('Runtime.exceptionThrown', p => {
    jsErrors.push(p.exceptionDetails.text + ' ' +
      (p.exceptionDetails.exception && p.exceptionDetails.exception.description || ''));
  });

  await cdp.send('Runtime.enable');
  await cdp.send('Page.enable');
  await cdp.send('Log.enable');
  cdp.on('Log.entryAdded', p => {
    if (p.entry.level === 'error') jsErrors.push(p.entry.text);
  });

  await cdp.send('Page.navigate', { url: BASE });
  await sleep(3500);

  // 登录（测试账号在服务器上不存在时注册一个）
  const login = await cdp.eval(`(async () => {
    const r = await fetch('/api/login', {
      method: 'POST', headers: {'Content-Type':'application/json'},
      body: JSON.stringify({username: 'ttslat' + Date.now()%100000, password: 'x'})
    }).catch(()=>null);
    return r ? r.status : 0;
  })()`);
  console.log('  登录接口状态:', login);

  await cdp.send('Page.reload');
  await sleep(3000);

  const pageState = await cdp.eval(`({
    hasApp: !!document.getElementById('view-learn'),
    hasLogin: !!document.getElementById('loginForm'),
    title: document.title
  })`);
  check('页面正常加载', !!(pageState && pageState.title), JSON.stringify(pageState));

  // ---------- 1. 单词发音耗时 ----------
  console.log('\n=== 1. 单词发音耗时 ===');
  // 说明：这里测的是「点击到拿到可播放音频」的延迟（用户等待感知的部分）。
  // 音频本身的播放时长是内容属性，不属于延迟，故单独统计。
  const lat = await cdp.eval(`(async () => {
    const out = {};
    async function timed(word, rate) {
      const t0 = performance.now();
      const resp = await fetch('/api/tts?text=' + encodeURIComponent(word) +
        '&accent=us&rate=' + rate);
      const blob = await resp.blob();
      const tFetch = performance.now() - t0;
      const url = URL.createObjectURL(blob);
      const t1 = performance.now();
      let played = 0;
      await new Promise((res, rej) => {
        const a = new Audio(url);
        a.onended = () => res();
        a.onerror = () => rej(new Error('play err'));
        a.play().catch(rej);
        // 记录「开始出声」的时刻
        a.onplaying = () => { played = performance.now() - t1; };
        setTimeout(res, 12000);
      });
      URL.revokeObjectURL(url);
      return { fetch: tFetch, playStart: played,
               total: performance.now() - t0 };
    }
    out.first = await timed('abandonment', '1.0');
    out.second = await timed('abandonment', '1.0');
    return out;
  })()`);

  console.log('  首次取音频耗时: ' + lat.first.fetch.toFixed(1) + 'ms');
  console.log('  首次开始出声:   ' + lat.first.playStart.toFixed(1) + 'ms');
  console.log('  二次取音频耗时: ' + lat.second.fetch.toFixed(1) + 'ms');
  console.log('  二次开始出声:   ' + lat.second.playStart.toFixed(1) + 'ms');
  check('单词取音频 < 500ms（服务端缓存命中）', lat.first.fetch < 500,
    lat.first.fetch.toFixed(1) + 'ms');
  check('二次取音频 < 200ms（浏览器缓存命中）', lat.second.fetch < 200,
    lat.second.fetch.toFixed(1) + 'ms');
  check('二次开始出声 < 500ms', lat.second.playStart < 500,
    lat.second.playStart.toFixed(1) + 'ms');

  // ---------- 2. 语速一致性 ----------
  console.log('\n=== 2. 播放音与评分参考音一致性 ===');
  const consistency = await cdp.eval(`(async () => {
    const w = 'abandonment';
    // 播放用 rate=1.0
    const a = await fetch('/api/tts?text=' + w + '&accent=us&rate=1.0');
    const ab = await a.arrayBuffer();
    // 评分参考音（pronun.js 不传 rate → 服务端默认 1.0）
    const b = await fetch('/api/tts?text=' + w + '&accent=us');
    const bb = await b.arrayBuffer();
    const ha = [...new Uint8Array(ab)].reduce((h,v)=>((h<<5)-h+v)|0,0);
    const hb = [...new Uint8Array(bb)].reduce((h,v)=>((h<<5)-h+v)|0,0);
    return { same: ha === hb, lenA: ab.byteLength, lenB: bb.byteLength };
  })()`);
  check('播放音与评分参考音为同一份音频', consistency.same === true,
    JSON.stringify(consistency));

  // ---------- 3. ETag / 304 ----------
  console.log('\n=== 3. 条件请求 ===');
  const etag = await cdp.eval(`(async () => {
    const r1 = await fetch('/api/tts?text=abandonment&accent=us&rate=1.0');
    const e = r1.headers.get('ETag');
    if (!e) return { hasEtag: false };
    const r2 = await fetch('/api/tts?text=abandonment&accent=us&rate=1.0',
      { headers: { 'If-None-Match': e } });
    return { hasEtag: true, etag: e, status2: r2.status };
  })()`);
  check('响应带 ETag', etag.hasEtag === true, JSON.stringify(etag));
  check('If-None-Match 返回 304', etag.status2 === 304, 'status=' + etag.status2);

  // ---------- 4. 缓存统计接口 ----------
  console.log('\n=== 4. 缓存统计 ===');
  const stats = await cdp.eval(`(async () => {
    const r = await fetch('/api/tts/stats');
    return await r.json();
  })()`);
  check('缓存统计接口可用', !!(stats && stats.ok && stats.cache),
    JSON.stringify(stats).slice(0, 120));
  if (stats && stats.cache) {
    console.log('  缓存文件数:', stats.cache.files, '  占用:', (stats.cache.bytes/1048576).toFixed(1) + 'MB');
  }

  // ---------- 5. 前端预取 ----------
  console.log('\n=== 5. 前端预取 ===');
  const prefetch = await cdp.eval(`(async () => {
    // 预取函数在点击后应把音频放进 TTS_BLOB_CACHE
    if (typeof prefetchTTS !== 'function') return { supported: false };
    const before = TTS_BLOB_CACHE.size;
    prefetchTTS('philanthropy', 'us', 1.0);
    await new Promise(r => setTimeout(r, 2500));
    return { supported: true, before, after: TTS_BLOB_CACHE.size };
  })()`);
  check('预取函数存在', prefetch.supported === true);
  check('预取后浏览器缓存增长', prefetch.after > prefetch.before,
    JSON.stringify(prefetch));

  // ---------- 6. 发音按钮反馈 ----------
  console.log('\n=== 6. 发音按钮反馈 ===');
  const feedback = await cdp.eval(`(async () => {
    if (typeof speakWordWithFeedback !== 'function') return { supported: false };
    markSpeaking(true);
    const on = document.querySelectorAll('.sound-btn.speaking').length;
    markSpeaking(false);
    const off = document.querySelectorAll('.sound-btn.speaking').length;
    return { supported: true, on, off };
  })()`);
  check('发音按钮有 speaking 反馈状态', feedback.supported && feedback.on > 0 && feedback.off === 0,
    JSON.stringify(feedback));

  // ---------- 7. 布局与报错 ----------
  console.log('\n=== 7. 布局与 JS 报错 ===');
  for (const w of [390, 375, 360]) {
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: w, height: 780, deviceScaleFactor: 2, mobile: true
    });
    await sleep(700);
    const over = await cdp.eval(`document.documentElement.scrollWidth > window.innerWidth + 1`);
    check(`${w}px 移动端无横向溢出`, over === false);
  }
  await cdp.send('Emulation.clearDeviceMetricsOverride');
  // 401 是「未登录访问受限接口」的预期响应，不算前端错误
  const realErrors = jsErrors.filter(e => !/401/.test(e));
  check('无 JS 运行时错误', realErrors.length === 0, realErrors.slice(0, 3).join(' | '));

  // ---------- 8. 热元素池（真实点击路径的首击出声延迟） ----------
  console.log('\n=== 8. 热元素池首击出声延迟 ===');
  const warm = await cdp.eval(`(async () => {
    const out = {};
    out.hasWarm = (typeof warmKeep === 'function') && (typeof TTS_WARM !== 'undefined');
    if (!out.hasWarm) return out;
    // 模拟卡片渲染时的预取：建热元素并让浏览器解码
    const words = ['abandonment', 'benevolent', 'candid', 'diligent'];
    for (const w of words) prefetchTTS(w, 'us', 1.0);
    await new Promise(r => setTimeout(r, 3000));
    out.warmSize = TTS_WARM.size;
    out.blobSize = TTS_BLOB_CACHE.size;
    // 真实点击路径：speakText → serverTTS → 热元素播放，测「开始出声」耗时
    async function clickLatency(w) {
      const t0 = performance.now();
      const h = await speakText(w, 'us', 1.0);
      const dt = performance.now() - t0;
      if (h && h.ended) await h.ended;   // 等播完，避免音频叠在一起
      return dt;
    }
    out.lat = [];
    for (const w of words) out.lat.push(+(await clickLatency(w)).toFixed(1));
    out.warmAfter = TTS_WARM.size;
    return out;
  })()`);
  check('热元素池相关函数存在', warm.hasWarm === true);
  check('预取后热元素池非空', warm.warmSize > 0,
    'warmSize=' + warm.warmSize + ' blobSize=' + warm.blobSize);
  if (Array.isArray(warm.lat) && warm.lat.length) {
    const worst = Math.max(...warm.lat);
    console.log('  各词点击→出声(ms):', warm.lat.join(', '));
    check('热元素路径点击→出声 < 150ms', worst < 150, worst + 'ms');
  } else {
    check('热元素路径点击→出声 < 150ms', false, JSON.stringify(warm).slice(0, 160));
  }

  console.log('\n=== 结果 ===');
  console.log('通过', PASS, '失败', FAIL);
  if (failures.length) { console.log('失败项:'); failures.forEach(f => console.log('  - ' + f)); }
  chrome.kill();
  process.exit(FAIL ? 1 : 0);
}

main().catch(e => { console.error('测试异常:', e); chrome.kill(); process.exit(1); });
