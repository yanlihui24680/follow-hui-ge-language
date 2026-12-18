/* 探测：把「取到 blob」到「开始出声」的耗时分段测量
 * A 路径：fetch → new Audio(blobURL) → play        （当前实现）
 * B 路径：fetch → 建 Audio 元素并预解码 → play      （预热元素方案）
 */
import { spawn } from 'node:child_process';

const EXE = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9561, UD = 'C:/Users/AI/AppData/Local/Temp/cdp-warm-probe';
const BASE = process.env.BASE || 'https://113.44.234.166';

const chrome = spawn(EXE, ['--headless=new', `--remote-debugging-port=${PORT}`,
  `--user-data-dir=${UD}`, '--no-sandbox', '--disable-dev-shm-usage',
  '--autoplay-policy=no-user-gesture-required', 'about:blank'], { stdio: 'ignore' });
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

const out = await cdp.eval(`(async () => {
  const words = ['abandonment','benevolent','candid','diligent','ephemeral',
                 'fortitude','gregarious','hackneyed','iconoclast','jubilation',
                 'laconic','meticulous','nuance','obfuscate','perspicacious'];
  const A = [], B = [], F = [];
  async function fetchBlob(w) {
    const r = await fetch('/api/tts?text=' + encodeURIComponent(w) + '&accent=us&rate=1.0');
    return await r.blob();
  }
  // A：现实现 —— 每次新建 Audio
  for (const w of words.slice(0, 8)) {
    const t0 = performance.now();
    const blob = await fetchBlob(w);
    const tFetch = performance.now() - t0;
    const url = URL.createObjectURL(blob);
    const a = new Audio(url);
    const tp = performance.now();
    await new Promise((res, rej) => {
      a.onplaying = res; a.onerror = rej;
      a.play().catch(rej);
      setTimeout(rej, 8000);
    });
    const tPlay = performance.now() - tp;
    A.push({fetch: +tFetch.toFixed(1), play: +tPlay.toFixed(1)});
    URL.revokeObjectURL(url);
  }
  // B：预热元素 —— 建元素预解码后再播
  for (const w of words.slice(8)) {
    const blob = await fetchBlob(w);
    const url = URL.createObjectURL(blob);
    const a = new Audio(url);
    a.preload = 'auto';
    a.load();
    await new Promise(res => {
      if (a.readyState >= 3) return res();
      a.oncanplaythrough = res; a.oncanplay = res;
      setTimeout(res, 3000);
    });
    const tp = performance.now();
    await new Promise((res, rej) => {
      a.onplaying = res; a.onerror = rej;
      a.play().catch(rej);
      setTimeout(rej, 8000);
    });
    B.push({play: +(performance.now() - tp).toFixed(1)});
    URL.revokeObjectURL(url);
  }
  // F：blob 已在 JS 缓存 + 新建 Audio（第二次点击现状）
  const blob2 = await fetchBlob('meticulous');
  const u2 = URL.createObjectURL(blob2);
  for (let i = 0; i < 3; i++) {
    const a = new Audio(u2);
    const tp = performance.now();
    await new Promise((res, rej) => {
      a.onplaying = res; a.onerror = rej;
      a.play().catch(rej);
      setTimeout(rej, 8000);
    });
    F.push(+(performance.now() - tp).toFixed(1));
  }
  URL.revokeObjectURL(u2);
  return {A, B, F};
})()`);

console.log('A 路径（现实现 fetch→新建Audio→播）:');
out.A.forEach((x, i) => console.log('   ', i, 'fetch', x.fetch + 'ms', ' 播', x.play + 'ms'));
console.log('B 路径（预热元素已解码→播）:');
out.B.forEach((x, i) => console.log('   ', i, '播', x.play + 'ms'));
console.log('F 路径（blob复现 + 新建Audio，即第二次点击）:', out.F.join(', '), 'ms');

const avg = a => a.length ? (a.reduce((s, x) => s + x, 0) / a.length).toFixed(1) : '-';
console.log('');
console.log('A 平均播延迟:', avg(out.A.map(x => x.play)), 'ms');
console.log('B 平均播延迟:', avg(out.B.map(x => x.play)), 'ms');
console.log('F 平均播延迟:', avg(out.F), 'ms');
chrome.kill();
process.exit(0);
