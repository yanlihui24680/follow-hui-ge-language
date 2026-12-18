/* 真实点击路径测量（不需要登录）：
 * 把卡片上的单词换成目标词，然后派发真实鼠标/触摸事件点击「美音」按钮，
 * 用 Proxy 包装 Audio 捕获每个实例的 'playing' 时刻，与点击时刻做差。
 *
 * 关注两条路径：
 *   冷路径 —— 浏览器完全没有该词的缓存与热元素（fetch + 解码全走一遍）
 *   热路径 —— 预取已建好热元素并解码（点击即响）
 */
import { spawn } from 'node:child_process';

const EXE = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9587, UD = 'C:/Users/AI/AppData/Local/Temp/cdp-click-probe';
const BASE = process.env.BASE || 'https://113.44.234.166';

const chrome = spawn(EXE, ['--headless=new', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${UD}`, '--no-sandbox', '--disable-dev-shm-usage',
  'about:blank'], { stdio: 'ignore' });   // 不加 autoplay 豁免：更接近真实浏览器
const sleep = ms => new Promise(r => setTimeout(r, ms));

async function waitPort() {
  for (let i = 0; i < 60; i++) {
    try { const r = await fetch(`http://127.0.0.1:${PORT}/json/version`); if (r.ok) return; } catch { }
    await sleep(500);
  }
  throw new Error('chrome debug port not ready');
}

class CDP {
  constructor(ws) {
    this.ws = ws; this.id = 0; this.p = new Map();
    ws.addEventListener('message', e => {
      const m = JSON.parse(e.data);
      if (m.id && this.p.has(m.id)) {
        const { res, rej } = this.p.get(m.id); this.p.delete(m.id);
        m.error ? rej(new Error(m.error.message)) : res(m.result);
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
  async eval(expr) {
    const r = await this.send('Runtime.evaluate', { expression: expr, awaitPromise: true, returnByValue: true });
    if (r.exceptionDetails) throw new Error(r.exceptionDetails.text + ' ' +
      (r.exceptionDetails.exception && r.exceptionDetails.exception.description || ''));
    return r.result.value;
  }
}

await waitPort();
const targets = await (await fetch(`http://127.0.0.1:${PORT}/json/list`)).json();
const page = targets.find(t => t.type === 'page');
const ws = new WebSocket(page.webSocketDebuggerUrl);
await new Promise(r => ws.addEventListener('open', r));
const cdp = new CDP(ws);
await cdp.send('Runtime.enable');
await cdp.send('Page.enable');
await cdp.send('Page.navigate', { url: BASE });
await sleep(3000);

// 装上 Audio 探针，并让学习卡片可见（/api/tts 是公开接口，无需登录）
await cdp.eval(`(() => {
  window.__plays = [];
  const _A = window.Audio;
  window.Audio = new Proxy(_A, {
    construct(t, args) {
      const a = Reflect.construct(t, args);
      a.addEventListener('playing', () => window.__plays.push(performance.now()));
      return a;
    }
  });
  const auth = document.getElementById('authView');
  if (auth) auth.style.display = 'none';
  const app = document.getElementById('app');
  if (app) app.classList.remove('hidden');
  const vs = document.getElementById('view-study');
  if (vs) vs.style.display = 'block';
  return true;
})()`);

async function clickWord(word, label, mobile) {
  const box = await cdp.eval(`(() => {
    const cw = document.getElementById('cardWord');
    if (cw) cw.textContent = ${JSON.stringify(word)};
    const b = [...document.querySelectorAll('.sound-btn')].find(x => /美音/.test(x.textContent||''));
    if (!b) return null;
    b.scrollIntoView({block:'center'});
    const r = b.getBoundingClientRect();
    return {x: r.left + r.width/2, y: r.top + r.height/2,
            w: r.width, h: r.height, vis: !!(r.width && r.height)};
  })()`);
  if (!box) { console.log(label, '未找到美音按钮'); return -1; }
  await sleep(300);
  const before = await cdp.eval('window.__plays.length');
  // 在页面内记录真实点击发生的时刻（避开 CDP 派发的往返延迟）
  await cdp.eval(`(() => { window.__clickT = 0;
    document.addEventListener('click', () => { if (!window.__clickT) window.__clickT = performance.now(); }, true);
    return true; })()`);
  if (mobile) {
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: box.x, y: box.y }] });
    await sleep(60);
    await cdp.send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
  } else {
    await cdp.send('Input.dispatchMouseEvent', { type: 'mousePressed', x: box.x, y: box.y, button: 'left', clickCount: 1 });
    await sleep(40);
    await cdp.send('Input.dispatchMouseEvent', { type: 'mouseReleased', x: box.x, y: box.y, button: 'left', clickCount: 1 });
  }
  let dt = -1;
  for (let i = 0; i < 120; i++) {
    const n = await cdp.eval('window.__plays.length');
    if (n > before) {
      const t = await cdp.eval('window.__plays[window.__plays.length-1]');
      const c = await cdp.eval('window.__clickT');
      dt = t - (c || 0);
      break;
    }
    await sleep(25);
  }
  console.log(`${label}  词=${word}  点击→出声: ${dt.toFixed(1)}ms`);
  return dt;
}

console.log('=== 真实点击路径（桌面 1440x900）===');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1440, height: 900, deviceScaleFactor: 1, mobile: false });
await sleep(600);
const cold = await clickWord('ephemeral', '[冷词首击]', false);
await sleep(2600);
const warm2 = await clickWord('ephemeral', '[同词二击]', false);
await sleep(2600);
const cold2 = await clickWord('quixotic', '[另一冷词]', false);

// 预取路径：先让前端预取（等价于卡片渲染时自动预取），再点击
await cdp.eval(`(async () => {
  if (typeof prefetchTTS === 'function') prefetchTTS('perspicacious', 'us', 1.0);
  await new Promise(r => setTimeout(r, 2500));
  return true;
})()`);
const warm = await clickWord('perspicacious', '[预取后首击]', false);

console.log('\n=== 真实点击路径（移动 390x844，触摸）===');
await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
await sleep(800);
await cdp.eval(`(async () => {
  if (typeof prefetchTTS === 'function') prefetchTTS('ubiquitous', 'us', 1.0);
  await new Promise(r => setTimeout(r, 2500));
  return true;
})()`);
const mWarm = await clickWord('ubiquitous', '[移动·预取后]', true);
await sleep(2600);
const mCold = await clickWord('sesquipedalian', '[移动·冷词]', true);

console.log('\n汇总: 桌面 冷', cold.toFixed(0) + 'ms /', cold2.toFixed(0) + 'ms',
  ' 热', warm.toFixed(0) + 'ms  二次', warm2.toFixed(0) + 'ms',
  ' | 移动 热', mWarm.toFixed(0) + 'ms  冷', mCold.toFixed(0) + 'ms');
chrome.kill();
process.exit(0);
