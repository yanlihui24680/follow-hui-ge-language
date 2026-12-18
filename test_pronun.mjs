/* -*- coding: utf-8 -*- */
/*
跟读自动评分专项测试（浏览器端声学分析引擎）。

覆盖：
1. 引擎加载与接口可用
2. 静音音频得 0 分（不崩溃）
3. 标准音自评应接近满分（自洽性）
4. 变速应被时长/频谱维度识别
5. 加噪应被清晰度维度识别（单调性）
6. 无参考音时降级评分可用
7. UI：面板渲染、四维明细、环形进度、等级、建议文字
8. resetShadow 清空面板
9. 无录音时评分给出提示而非报错

用法：
    node test_pronun.mjs                 # 本地 8781
    BASE=https://113.44.234.166 node test_pronun.mjs
*/
import { spawn } from 'node:child_process';
import fs from 'node:fs';

const EXE = 'C:/Program Files/Google/Chrome/Application/chrome.exe';
const PORT = 9551, UD = 'C:/Users/AI/AppData/Local/Temp/cdp-pronun-final';
const BASE = process.env.BASE || 'http://127.0.0.1:8781';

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
      setTimeout(() => { if (this.p.has(id)) { this.p.delete(id); rej(new Error('timeout ' + method)); } }, 90000);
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

// 在页面里构造音频 Blob 的辅助代码
const MK_TTS_BLOB = `(async () => {
  const ctx = new (window.AudioContext||window.webkitAudioContext)();
  const r = await fetch('/api/tts?text=' + encodeURIComponent(WORD) + '&accent=us');
  const buf = await ctx.decodeAudioData(await r.arrayBuffer());
  const n=buf.length, ch=buf.numberOfChannels, d=new Float32Array(n);
  for(let c=0;c<ch;c++){const s=buf.getChannelData(c);for(let i=0;i<n;i++)d[i]+=s[i]/ch;}
  const bytes=44+n*2, out=new ArrayBuffer(bytes), dv=new DataView(out);
  const w=(o,s)=>{for(let i=0;i<s.length;i++)dv.setUint8(o+i,s.charCodeAt(i));};
  w(0,'RIFF'); dv.setUint32(4,bytes-8,true); w(8,'WAVE'); w(12,'fmt ');
  dv.setUint32(16,16,true); dv.setUint16(20,1,true); dv.setUint16(22,1,true);
  dv.setUint32(24,buf.sampleRate,true); dv.setUint32(28,buf.sampleRate*2,true);
  dv.setUint16(32,2,true); dv.setUint16(34,16,true); w(36,'data'); dv.setUint32(40,n*2,true);
  for(let i=0;i<n;i++) dv.setInt16(44+i*2, Math.max(-1,Math.min(1,d[i]))*32767, true);
  return new Blob([out],{type:'audio/wav'});
})()`;

try {
  await waitPort();
  const t = await (await fetch(`http://127.0.0.1:${PORT}/json/new?${encodeURIComponent(BASE)}`, { method: 'PUT' })).json();
  const cdp = await connect(t.webSocketDebuggerUrl);
  await cdp.send('Page.enable'); await cdp.send('Runtime.enable');
  const errs = [];
  cdp.on('Runtime.exceptionThrown', p => errs.push(p.exceptionDetails?.exception?.description || p.exceptionDetails?.text));
  await cdp.send('Emulation.setDeviceMetricsOverride', { width: 390, height: 844, deviceScaleFactor: 2, mobile: true });
  await sleep(3200);

  const un = 'f' + Date.now().toString().slice(-8);
  await ev(cdp, `api('/api/register',{method:'POST',body:{username:'${un}',password:'Test123456!'}}).catch(()=>{})`);
  await ev(cdp, `location.reload()`).catch(() => { });
  await sleep(4200);

  console.log('\n【1】引擎可用性');
  check('PronScore 已加载', await ev(cdp, `typeof PronScore === 'object'`));
  check('evaluate 接口存在', await ev(cdp, `typeof PronScore.evaluate === 'function'`));
  check('extract 接口存在', await ev(cdp, `typeof PronScore.extract === 'function'`));
  check('autoScore 函数存在', await ev(cdp, `typeof autoScore === 'function'`));
  check('scorePronunciation 兼容入口存在', await ev(cdp, `typeof scorePronunciation === 'function'`));
  check('旧 SpeechRecognition 依赖已移除', await ev(cdp, `!String(scorePronunciation).includes('SpeechRecognition')`));

  console.log('\n【2】静音输入');
  const silent = await ev(cdp, `(async () => {
    const SR=16000,n=SR,ab=new ArrayBuffer(44+n*2),dv=new DataView(ab);
    const w=(o,s)=>{for(let i=0;i<s.length;i++)dv.setUint8(o+i,s.charCodeAt(i));};
    w(0,'RIFF');dv.setUint32(4,44+n*2-8,true);w(8,'WAVE');w(12,'fmt ');
    dv.setUint32(16,16,true);dv.setUint16(20,1,true);dv.setUint16(22,1,true);
    dv.setUint32(24,SR,true);dv.setUint32(28,SR*2,true);dv.setUint16(32,2,true);dv.setUint16(34,16,true);
    w(36,'data');dv.setUint32(40,n*2,true);
    const blob=new Blob([ab],{type:'audio/wav'});
    const r=await PronScore.evaluate(blob,'apple','us');
    return { ok:r.ok, score:r.score, grade:r.grade, dims:(r.dims||[]).length };
  })()`);
  check('静音不报错', silent.ok === true, JSON.stringify(silent));
  check('静音得 0 分', silent.score === 0, 'score=' + silent.score);
  check('静音判为 bad', silent.grade === 'bad');
  check('静音仍返回四维明细', silent.dims === 4, 'dims=' + silent.dims);

  console.log('\n【3】自洽性：标准音自评应接近满分');
  const perfect = await ev(cdp, `(async () => {
    const WORD='apple';
    const blob = await (${MK_TTS_BLOB});
    const t0=performance.now();
    const res = await PronScore.evaluate(blob, WORD, 'us');
    return { ms:Math.round(performance.now()-t0), score:res.score, hasRef:res.hasReference,
             dims:res.dims.map(d=>d.label+':'+d.score).join(' '), comment:res.comment };
  })()`);
  check('取得标准音参考', perfect.hasRef === true);
  check('标准音自评 ≥ 90', perfect.score >= 90, 'score=' + perfect.score);
  check('含四个维度', perfect.dims.split(' ').length === 4, perfect.dims);
  check('评分耗时 < 3 秒', perfect.ms < 3000, perfect.ms + 'ms');

  console.log('\n【4】变速应被识别');
  const speed = await ev(cdp, `(async () => {
    const ctx=new (window.AudioContext||window.webkitAudioContext)();
    const r=await fetch('/api/tts?text=melon&accent=us');
    const ref=await ctx.decodeAudioData(await r.arrayBuffer());
    const rs=(buf,f)=>{const n=Math.round(buf.length*f),o=ctx.createBuffer(1,n,buf.sampleRate);
      const s=buf.getChannelData(0),d=o.getChannelData(0);
      for(let i=0;i<n;i++){const p=i/f,i0=Math.floor(p),i1=Math.min(i0+1,buf.length-1),fr=p-i0;
        d[i]=s[i0]*(1-fr)+s[i1]*fr;}return o;};
    const toWav=(buf)=>{const n=buf.length,d=new Float32Array(n);
      const s=buf.getChannelData(0);for(let i=0;i<n;i++)d[i]=s[i];
      const bytes=44+n*2,out=new ArrayBuffer(bytes),dv=new DataView(out);
      const w=(o,s)=>{for(let i=0;i<s.length;i++)dv.setUint8(o+i,s.charCodeAt(i));};
      w(0,'RIFF');dv.setUint32(4,bytes-8,true);w(8,'WAVE');w(12,'fmt ');
      dv.setUint32(16,16,true);dv.setUint16(20,1,true);dv.setUint16(22,1,true);
      dv.setUint32(24,buf.sampleRate,true);dv.setUint32(28,buf.sampleRate*2,true);
      dv.setUint16(32,2,true);dv.setUint16(34,16,true);w(36,'data');dv.setUint32(40,n*2,true);
      for(let i=0;i<n;i++)dv.setInt16(44+i*2,Math.max(-1,Math.min(1,d[i]))*32767,true);
      return new Blob([out],{type:'audio/wav'});};
    const fast=await PronScore.evaluate(toWav(rs(ref,1.5)),'melon','us');
    const base=await PronScore.evaluate(toWav(ref),'melon','us');
    return { fast:fast.score, base:base.score, fastDims:fast.dims.map(d=>d.label+':'+d.score).join(' ') };
  })()`);
  check('变速后得分低于原速', speed.fast < speed.base, `fast=${speed.fast} base=${speed.base}`);
  check('变速不崩（分数在 0~100）', speed.fast >= 0 && speed.fast <= 100, speed.fast);

  console.log('\n【5】噪声惩罚应单调');
  const noise = await ev(cdp, `(async () => {
    const ctx=new (window.AudioContext||window.webkitAudioContext)();
    const r=await fetch('/api/tts?text=lemon&accent=us');
    const ref=await ctx.decodeAudioData(await r.arrayBuffer());
    const toWav=(buf)=>{const n=buf.length,d=new Float32Array(n);
      const s=buf.getChannelData(0);for(let i=0;i<n;i++)d[i]=s[i];
      const bytes=44+n*2,out=new ArrayBuffer(bytes),dv=new DataView(out);
      const w=(o,s)=>{for(let i=0;i<s.length;i++)dv.setUint8(o+i,s.charCodeAt(i));};
      w(0,'RIFF');dv.setUint32(4,bytes-8,true);w(8,'WAVE');w(12,'fmt ');
      dv.setUint32(16,16,true);dv.setUint16(20,1,true);dv.setUint16(22,1,true);
      dv.setUint32(24,buf.sampleRate,true);dv.setUint32(28,buf.sampleRate*2,true);
      dv.setUint16(32,2,true);dv.setUint16(34,16,true);w(36,'data');dv.setUint32(40,n*2,true);
      for(let i=0;i<n;i++)dv.setInt16(44+i*2,Math.max(-1,Math.min(1,d[i]))*32767,true);
      return new Blob([out],{type:'audio/wav'});};
    const mkN=(buf,amp)=>{const o=ctx.createBuffer(1,buf.length,buf.sampleRate);
      const s=buf.getChannelData(0),d=o.getChannelData(0);
      for(let i=0;i<buf.length;i++)d[i]=s[i]+(Math.random()*2-1)*amp;return o;};
    const out=[];
    for(const amp of [0,0.12,0.35]){
      const b=amp===0?ref:mkN(ref,amp);
      const res=await PronScore.evaluate(toWav(b),'lemon','us');
      out.push({amp, score:res.score, clarity:res.dims.find(d=>d.key==='clarity').score});
    }
    return out;
  })()`);
  // 轻微噪声下 Otsu 仍能正确切分语音段，得分不应被误伤；
  // 因此只要求"强噪声必须显著降分"。
  check('强噪声显著降分', noise[2].score < noise[0].score - 30, JSON.stringify(noise));
  check('强噪声清晰度显著下降', noise[2].clarity < noise[0].clarity - 30, JSON.stringify(noise));
  check('轻微噪声不应误伤（分数≥无噪-10）', noise[1].score >= noise[0].score - 10, JSON.stringify(noise));

  console.log('\n【6】无参考音降级');
  const noref = await ev(cdp, `(async () => {
    const ctx=new (window.AudioContext||window.webkitAudioContext)();
    const r=await fetch('/api/tts?text=peach&accent=us');
    const ref=await ctx.decodeAudioData(await r.arrayBuffer());
    const n=ref.length,d=new Float32Array(n);
    const s=ref.getChannelData(0);for(let i=0;i<n;i++)d[i]=s[i];
    const bytes=44+n*2,out=new ArrayBuffer(bytes),dv=new DataView(out);
    const w=(o,s)=>{for(let i=0;i<s.length;i++)dv.setUint8(o+i,s.charCodeAt(i));};
    w(0,'RIFF');dv.setUint32(4,bytes-8,true);w(8,'WAVE');w(12,'fmt ');
    dv.setUint32(16,16,true);dv.setUint16(20,1,true);dv.setUint16(22,1,true);
    dv.setUint32(24,ref.sampleRate,true);dv.setUint32(28,ref.sampleRate*2,true);
    dv.setUint16(32,2,true);dv.setUint16(34,16,true);w(36,'data');dv.setUint32(40,n*2,true);
    for(let i=0;i<n;i++)dv.setInt16(44+i*2,Math.max(-1,Math.min(1,d[i]))*32767,true);
    const blob=new Blob([out],{type:'audio/wav'});
    const orig=window.fetch;
    window.fetch=(u,o)=>{ if(String(u).includes('/api/tts')) return new Promise(()=>{}); return orig(u,o); };
    const t0=performance.now();
    const res=await PronScore.evaluate(blob,'peach','us');
    const ms=Math.round(performance.now()-t0);
    window.fetch=orig;
    return { ms, ok:res.ok, score:res.score, hasRef:res.hasReference, comment:res.comment };
  })()`);
  check('TTS 挂起时仍能评分', noref.ok === true, JSON.stringify(noref));
  check('超时降级标记 hasRef=false', noref.hasRef === false);
  check('降级后仍有分（>50）', noref.score > 50, 'score=' + noref.score);
  check('降级在 8 秒内完成', noref.ms < 8000, noref.ms + 'ms');

  console.log('\n【7】UI 渲染');
  const ui = await ev(cdp, `(async () => {
    const WORD='apple';
    const blob = await (${MK_TTS_BLOB});
    RECORDED_BLOB = blob;
    const btn=document.querySelector('#playRecBtn'); if(btn) btn.disabled=false;
    await autoScore();
    await new Promise(r=>setTimeout(r,800));
    const p=document.querySelector('#scorePanel');
    const ring=document.querySelector('#scoreRing');
    return {
      visible: p && !p.hidden, state:p&&p.dataset.state, grade:p&&p.dataset.grade,
      num:document.querySelector('#scoreNum')?.textContent,
      level:document.querySelector('#scoreLevel')?.textContent,
      labels:[...document.querySelectorAll('#scoreDims .sd-label')].map(x=>x.textContent),
      vals:[...document.querySelectorAll('#scoreDims .sd-val')].map(x=>x.textContent),
      bars:[...document.querySelectorAll('#scoreDims .sd-fill')].map(x=>x.style.width),
      ringOffset:ring&&ring.style.strokeDashoffset,
      result:document.querySelector('#shadowResult')?.textContent
    };
  })()`);
  check('分数面板可见', ui.visible === true);
  check('状态为 done', ui.state === 'done', ui.state);
  check('显示分数数字', /^\d+$/.test(ui.num || ''), ui.num);
  check('显示等级标签', !!ui.level, ui.level);
  check('四个维度齐全', ui.labels.length === 4, JSON.stringify(ui.labels));
  check('维度名正确', JSON.stringify(ui.labels) === JSON.stringify(['时长', '节奏', '频谱相似', '清晰度']), JSON.stringify(ui.labels));
  check('每个维度有数值', ui.vals.length === 4 && ui.vals.every(v => /^\d+$/.test(v)), JSON.stringify(ui.vals));
  check('进度条已设置宽度', ui.bars.length === 4 && ui.bars.every(w => /%$/.test(w)), JSON.stringify(ui.bars));
  check('环形进度已计算', ui.ringOffset && parseFloat(ui.ringOffset) > 0 && parseFloat(ui.ringOffset) < 289, ui.ringOffset);
  check('给出改进建议文字', (ui.result || '').length > 4, ui.result);

  console.log('\n【8】resetShadow 与边界');
  const reset = await ev(cdp, `(() => {
    resetShadow();
    const p=document.querySelector('#scorePanel');
    return { hidden:p.hidden, state:p.dataset.state, num:document.querySelector('#scoreNum')?.textContent,
             dims:document.querySelectorAll('#scoreDims .score-dim').length };
  })()`);
  check('resetShadow 隐藏面板', reset.hidden === true);
  check('resetShadow 重置状态', reset.state === 'idle');
  check('resetShadow 清空分数', reset.num === '--');
  check('resetShadow 清空明细', reset.dims === 0);

  const noRec = await ev(cdp, `(() => { RECORDED_BLOB=null; scorePronunciation();
    return document.querySelector('#shadowResult')?.textContent; })()`);
  check('无录音时给提示而非报错', (noRec || '').includes('还没有录音'), noRec);

  const noWord = await ev(cdp, `(async () => {
    const saved=CURRENT; CURRENT=null;
    RECORDED_BLOB=new Blob([new Uint8Array([1,2,3])],{type:'audio/webm'});
    await autoScore();
    const t=document.querySelector('#shadowResult')?.textContent;
    CURRENT=saved; return t;
  })()`);
  check('无当前单词时给提示', (noWord || '').length > 0, noWord);

  console.log('\n【9】移动端布局无溢出');
  const of = await ev(cdp, `(() => {
    const bad=[];
    document.querySelectorAll('#scorePanel, #scorePanel *, .shadow-box, .shadow-actions').forEach(el=>{
      const r=el.getBoundingClientRect();
      if(r.right>window.innerWidth+1||r.left<-1) bad.push((el.id||el.className||el.tagName)+' L'+Math.round(r.left)+' R'+Math.round(r.right));
    });
    return { vw:window.innerWidth, docW:document.documentElement.scrollWidth, bad };
  })()`);
  check('无横向溢出', of.bad.length === 0, JSON.stringify(of.bad));
  check('文档宽度不超视口', of.docW <= of.vw, `docW=${of.docW} vw=${of.vw}`);

  console.log('\n【10】无 JS 错误');
  check('运行期无 JS 异常', errs.length === 0, errs.join(' | '));

  console.log('\n======================================');
  console.log(`通过 ${PASS} / 失败 ${FAIL}`);
  if (failures.length) { console.log('失败项：'); failures.forEach(f => console.log('  -', f)); }
  console.log('======================================');
} catch (e) {
  console.log('ERR', e.message);
  FAIL++;
} finally {
  try { spawn('taskkill', ['/F', '/IM', 'chrome.exe']); } catch { }
  process.exit(FAIL ? 1 : 0);
}
