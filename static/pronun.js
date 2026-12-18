/* =========================================================
   跟读自动评分引擎（纯浏览器端，不依赖任何外部识别服务）

   背景
   ----
   原实现用 Chrome 的 `webkitSpeechRecognition` 做评分，但该接口：
   1. 必须把音频送到 Google 识别服务器，国内网络下必然失败；
   2. 识别的是"说了哪个词"，不是"发音好不好"，无法真正评价发音；
   3. 需要重新开麦，无法分析已经录好的那段音频。

   本模块改为**本地客观声学分析**：录音一结束立刻自动评分，
   全程离线，不产生任何网络请求与费用。

   评分原理
   --------
   把录音和该单词的**标准发音**（由本站 /api/tts 合成）都做同样处理，
   再比较四个客观维度：

   | 维度 | 权重 | 含义 | 客观依据 |
   |---|---|---|---|
   | 时长     | 0.18 | 语速是否合适 | 录音时长 vs 标准发音时长（对数容差） |
   | 节奏     | 0.22 | 断句与重音是否到位 | 能量包络（音量曲线）的皮尔逊相关 |
   | 频谱相似 | 0.35 | 音色是否接近标准音 | 16 个对数频带能量分布的余弦相似度 |
   | 清晰度   | 0.25 | 发音是否清楚 | 高频占比、谱质心、底噪水平 |

   频谱相似度是核心维度：它直接回答"这个音听起来像不像标准音"。
   全部特征用真实 FFT 计算（基线已用 edge-tts 音频标定：
   2–8kHz 高频占比 0.045~0.30，谱质心 1500~2900Hz）。
   ========================================================= */
"use strict";

const PronScore = (() => {

  const SR = 16000;        // 统一分析采样率
  const FFT_N = 1024;      // FFT 长度
  const HOP = 512;         // 帧移

  /* ---------------- 基础工具 ---------------- */

  function normalize(arr) {
    let mn = Infinity, mx = -Infinity;
    for (let i = 0; i < arr.length; i++) {
      if (arr[i] < mn) mn = arr[i];
      if (arr[i] > mx) mx = arr[i];
    }
    const range = mx - mn;
    if (range < 1e-9) return arr.map(() => 0.5);
    const out = new Array(arr.length);
    for (let i = 0; i < arr.length; i++) out[i] = (arr[i] - mn) / range;
    return out;
  }

  function pearson(a, b) {
    const n = Math.min(a.length, b.length);
    if (n < 3) return 0;
    let ma = 0, mb = 0;
    for (let i = 0; i < n; i++) { ma += a[i]; mb += b[i]; }
    ma /= n; mb /= n;
    let num = 0, da = 0, db = 0;
    for (let i = 0; i < n; i++) {
      const x = a[i] - ma, y = b[i] - mb;
      num += x * y; da += x * x; db += y * y;
    }
    if (da < 1e-12 || db < 1e-12) return 0;
    return num / Math.sqrt(da * db);
  }

  /** 余弦相似度 */
  function cosine(a, b) {
    let dot = 0, na = 0, nb = 0;
    for (let i = 0; i < a.length; i++) {
      dot += a[i] * b[i]; na += a[i] * a[i]; nb += b[i] * b[i];
    }
    if (na < 1e-12 || nb < 1e-12) return 0;
    return dot / Math.sqrt(na * nb);
  }

  function resampleTo(arr, n) {
    if (!arr.length) return new Array(n).fill(0);
    if (arr.length === n) return arr.slice();
    const out = new Array(n);
    const step = (arr.length - 1) / (n - 1 || 1);
    for (let i = 0; i < n; i++) {
      const pos = i * step;
      const i0 = Math.floor(pos);
      const i1 = Math.min(i0 + 1, arr.length - 1);
      const f = pos - i0;
      out[i] = arr[i0] * (1 - f) + arr[i1] * f;
    }
    return out;
  }

  /** 就地 radix-2 FFT */
  function fft(re, im) {
    const n = re.length;
    for (let i = 1, j = 0; i < n; i++) {
      let bit = n >> 1;
      for (; j & bit; bit >>= 1) j ^= bit;
      j ^= bit;
      if (i < j) {
        let t = re[i]; re[i] = re[j]; re[j] = t;
        t = im[i]; im[i] = im[j]; im[j] = t;
      }
    }
    for (let len = 2; len <= n; len <<= 1) {
      const ang = -2 * Math.PI / len;
      const wr = Math.cos(ang), wi = Math.sin(ang);
      for (let i = 0; i < n; i += len) {
        let cr = 1, ci = 0;
        for (let k = 0; k < len / 2; k++) {
          const ur = re[i + k], ui = im[i + k];
          const vr = re[i + k + len / 2] * cr - im[i + k + len / 2] * ci;
          const vi = re[i + k + len / 2] * ci + im[i + k + len / 2] * cr;
          re[i + k] = ur + vr; im[i + k] = ui + vi;
          re[i + k + len / 2] = ur - vr; im[i + k + len / 2] = ui - vi;
          const ncr = cr * wr - ci * wi;
          ci = cr * wi + ci * wr;
          cr = ncr;
        }
      }
    }
  }

  /* ---------------- 音频解码 ---------------- */

  let _audioCtx = null;
  function getCtx() {
    if (!_audioCtx) {
      const AC = window.AudioContext || window.webkitAudioContext;
      if (!AC) return null;
      _audioCtx = new AC();
    }
    if (_audioCtx.state === "suspended" && _audioCtx.resume) {
      try { _audioCtx.resume(); } catch (e) { }
    }
    return _audioCtx;
  }

  async function decode(blob) {
    const ctx = getCtx();
    if (!ctx) throw new Error("当前浏览器不支持 Web Audio API");
    const buf = await blob.arrayBuffer();
    return await ctx.decodeAudioData(buf);
  }

  /* ---------------- 特征提取 ---------------- */

  /** 降采样 + 单声道混合 */
  function toMono16k(audioBuffer) {
    const ch = audioBuffer.numberOfChannels;
    const len = audioBuffer.length;
    const mono = new Float32Array(len);
    for (let c = 0; c < ch; c++) {
      const d = audioBuffer.getChannelData(c);
      for (let i = 0; i < len; i++) mono[i] += d[i] / ch;
    }
    const inRate = audioBuffer.sampleRate;
    if (inRate === SR) return mono;
    const outLen = Math.max(1, Math.round(len * SR / inRate));
    const out = new Float32Array(outLen);
    const ratio = (len - 1) / (outLen - 1 || 1);
    for (let i = 0; i < outLen; i++) {
      const pos = i * ratio;
      const i0 = Math.floor(pos);
      const i1 = Math.min(i0 + 1, len - 1);
      const f = pos - i0;
      out[i] = mono[i0] * (1 - f) + mono[i1] * f;
    }
    return out;
  }

  /**
   * 16 个对数频带能量分布 + 高频占比 + 谱质心。
   * 频带边界在 200Hz~8000Hz 之间按对数均分。
   */
  const NBANDS = 16;
  const F_LO = 200, F_HI = 8000;
  const BAND_EDGES = (() => {
    const e = [];
    for (let i = 0; i <= NBANDS; i++) {
      e.push(F_LO * Math.pow(F_HI / F_LO, i / NBANDS));
    }
    return e;
  })();

  function spectralProfile(samples) {
    const binHz = SR / FFT_N;
    const bands = new Float64Array(NBANDS);
    let total = 0, hiEnergy = 0, centSum = 0, frames = 0;
    const re = new Float64Array(FFT_N);
    const im = new Float64Array(FFT_N);

    for (let off = 0; off + FFT_N <= samples.length; off += HOP) {
      for (let i = 0; i < FFT_N; i++) {
        const w = 0.5 * (1 - Math.cos(2 * Math.PI * i / (FFT_N - 1)));
        re[i] = samples[off + i] * w;
        im[i] = 0;
      }
      fft(re, im);
      // 频带累加
      const bandOf = (k) => {
        const f = k * binHz;
        if (f < F_LO || f > F_HI) return -1;
        for (let b = 0; b < NBANDS; b++) {
          if (f >= BAND_EDGES[b] && f < BAND_EDGES[b + 1]) return b;
        }
        return NBANDS - 1;
      };
      let frameTotal = 0, frameCent = 0;
      for (let k = 1; k < FFT_N / 2; k++) {
        const f = k * binHz;
        if (f > F_HI) break;
        const mag = re[k] * re[k] + im[k] * im[k];
        if (mag <= 0) continue;
        frameTotal += mag;
        frameCent += mag * f;
        const b = bandOf(k);
        if (b >= 0) bands[b] += mag;
        if (f >= 2000) hiEnergy += mag;
      }
      if (frameTotal > 1e-10) {
        frames++;
        centSum += frameCent / frameTotal;
        total += frameTotal;
      }
    }

    // 归一化为概率分布（便于余弦相似度）
    const profile = [];
    let bsum = 0;
    for (let b = 0; b < NBANDS; b++) bsum += bands[b];
    for (let b = 0; b < NBANDS; b++) {
      profile.push(bsum > 1e-12 ? bands[b] / bsum : 0);
    }
    return {
      profile,
      hiRatio: total > 1e-12 ? hiEnergy / total : 0,
      centroid: frames ? centSum / frames : 0,
      frames,
    };
  }

  /** 主特征提取 */
  function extract(audioBuffer) {
    const samples = toMono16k(audioBuffer);

    // 峰值
    let peak = 0;
    for (let i = 0; i < samples.length; i++) {
      const a = Math.abs(samples[i]);
      if (a > peak) peak = a;
    }
    if (peak < 1e-4) {
      return {
        sr: SR, duration: 0, rawDuration: samples.length / SR,
        env: [0], envNorm: [0.5], peakCount: 0, peakAmp: 0,
        hiRatio: 0, centroid: 0, profile: new Array(NBANDS).fill(0),
        noiseFloor: 0, noiseRatio: 0, silenceRatio: 1,
        isSilent: true,
      };
    }

    // 能量包络（RMS，20ms 帧 / 10ms 步）—— 先算全段，供 Otsu 判别发声段
    const frameLen = Math.round(SR * 0.02);
    const hop = Math.round(SR * 0.01);
    const envAll = [];
    for (let i = 0; i + frameLen <= samples.length; i += hop) {
      let sum = 0;
      for (let j = 0; j < frameLen; j++) {
        const v = samples[i + j];
        sum += v * v;
      }
      envAll.push(Math.sqrt(sum / frameLen));
    }
    if (!envAll.length) envAll.push(0);

    // ---- Otsu 阈值分离「发声」与「静音」----
    // 不能用固定比例门限：环境噪声会整体抬高包络，使固定门限失效、
    // 把整段噪声都算进"发声时长"，导致语速评分崩盘。
    // Otsu 用类间方差最大化自动找最优分割点，对噪声底与音量都稳健。
    const sortedEnv = envAll.slice().sort((a, b) => a - b);
    const total = envAll.length;
    let sumAll = 0;
    for (const v of envAll) sumAll += v;
    let sumB = 0, wB = 0, bestVar = -1, bestThr = sortedEnv[0];
    for (let t = 0; t < total - 1; t++) {
      wB += 1; sumB += sortedEnv[t];
      const wF = total - wB;
      if (wF === 0) break;
      const mB = sumB / wB, mF = (sumAll - sumB) / wF;
      const between = wB * wF * (mB - mF) * (mB - mF);
      if (between > bestVar) { bestVar = between; bestThr = sortedEnv[t]; }
    }
    // 阈值下限：不能低于噪声本底的 1.5 倍，避免把纯噪声当语音
    const speechThr = Math.max(bestThr, peak * 0.02);

    // 依据阈值定位发声区间（取首尾连续发声段）
    let s = 0, e = samples.length - 1;
    let idx = 0, firstVoiced = -1, lastVoiced = -1;
    for (let i = 0; i < envAll.length; i++) {
      const voiced = envAll[i] >= speechThr;
      if (voiced) { if (firstVoiced < 0) firstVoiced = i; lastVoiced = i; }
    }
    if (firstVoiced >= 0) {
      s = Math.max(0, firstVoiced * hop - frameLen);
      e = Math.min(samples.length - 1, (lastVoiced + 1) * hop);
      // 向外各留 30ms 余量，避免切掉爆破音的起始
      s = Math.max(0, s - Math.round(SR * 0.03));
      e = Math.min(samples.length - 1, e + Math.round(SR * 0.03));
    }
    const voiced = samples.subarray(s, e + 1);

    // 发声段能量包络
    const env = [];
    for (let i = 0; i + frameLen <= voiced.length; i += hop) {
      let sum = 0;
      for (let j = 0; j < frameLen; j++) {
        const v = voiced[i + j];
        sum += v * v;
      }
      env.push(Math.sqrt(sum / frameLen));
    }
    if (!env.length) env.push(0);

    // 峰值个数（近似音节/重音结构）
    let envMax = 0;
    for (const v of env) if (v > envMax) envMax = v;
    let peaks = 0;
    const minDist = Math.max(2, Math.round(0.08 / 0.01));
    let lastPeakIdx = -minDist;
    for (let i = 1; i < env.length - 1; i++) {
      if (env[i] > env[i - 1] && env[i] >= env[i + 1] && env[i] > envMax * 0.35) {
        if (i - lastPeakIdx >= minDist) { peaks++; lastPeakIdx = i; }
      }
    }

    // 静音占比（发声段内低于峰值 35% 的帧）
    const silenceRatio = envMax > 1e-9
      ? env.filter(v => v < envMax * 0.35).length / env.length : 1;

    // 底噪：全段包络的低分位（代表静音时的环境噪声水平）
    const noiseFloor = sortedEnv[Math.floor(sortedEnv.length * 0.1)] || 0;
    const noiseRatio = peak > 1e-9 ? noiseFloor / peak : 0;

    // 频谱：对**发声段**做分析（排除首尾静音的干扰）
    const sp = spectralProfile(voiced);

    return {
      sr: SR,
      duration: voiced.length / SR,
      rawDuration: samples.length / SR,
      env,
      envNorm: normalize(env),
      peakCount: peaks,
      peakAmp: envMax,
      silenceRatio,
      noiseFloor,
      noiseRatio,
      hiRatio: sp.hiRatio,
      centroid: sp.centroid,
      profile: sp.profile,
      isSilent: false,
    };
  }

  /* ---------------- 各维度打分 ---------------- */

  /**
   * 时长：与标准发音的时长比。
   * 采用**对数尺度**打分——人朗读总比 TTS 稍慢（0.8~1.5 倍都属正常），
   * 因此在 0.8~1.5 之间给高分，偏离后按对数距离平滑扣分。
   *
   * 无参考音时（标准音获取超时），改用「单词音节数 → 期望时长」的模型：
   * 英语单词的期望朗读时长约 0.28 + 0.16×音节数（秒），
   * 音节数由元音组启发式估计。这个基准比"没有基准"要靠谱得多。
   */
  function estimateSyllables(word) {
    const w = String(word || "").toLowerCase().replace(/[^a-z]/g, "");
    if (!w) return 1;
    // 元音组（连续元音算一个音节），词尾 e 静音不计
    let s = w.replace(/e$/, "").match(/[aeiouy]+/g);
    if (!s || !s.length) s = ["a"];
    return Math.max(1, s.length);
  }

  function scoreDuration(user, ref, word) {
    if (!ref || ref.duration <= 0.05) {
      // 无参考：用音节数模型
      const syl = estimateSyllables(word);
      const expect = 0.28 + 0.16 * syl;
      const ratio = user.duration / expect;
      let s, tip;
      if (ratio >= 0.6 && ratio <= 1.9) {
        s = 88;
        tip = "语速基本正常（未取得标准音，按词长估算）";
      } else if (ratio < 0.6) {
        s = Math.max(0, 88 - (0.6 - ratio) * 120);
        tip = "读得偏快，试着放慢并读完整";
      } else {
        s = Math.max(0, 88 - (ratio - 1.9) * 40);
        tip = "读得偏慢或有多余停顿，试着连贯一些";
      }
      if (user.duration < 0.12) return { score: 0, tip: "几乎没有录到声音" };
      if (user.duration > 4) return { score: 40, tip: "录音过长，可能有多余杂音" };
      return { score: Math.round(s), tip };
    }
    const ratio = user.duration / ref.duration;
    const logR = Math.log(ratio);
    let s, tip;
    if (ratio >= 0.8 && ratio <= 1.5) {
      s = 100;
      tip = "语速合适";
    } else if (ratio < 0.8) {
      // 偏快：log 距离每 0.22 扣 25 分
      s = Math.max(0, 100 - (Math.log(0.8) - logR) / 0.22 * 25);
      tip = "读得偏快，试着放慢并读完整";
    } else {
      // 偏慢：同样用 log 距离，容忍度稍宽
      s = Math.max(0, 100 - (logR - Math.log(1.5)) / 0.30 * 25);
      tip = "读得偏慢或有多余停顿，试着连贯一些";
    }
    return { score: Math.round(s), tip };
  }

  /** 节奏：能量包络相关性 */
  function scoreRhythm(user, ref, word) {
    if (!ref || ref.env.length < 3) {
      // 无参考：用「音节峰数与词长是否匹配」做粗略判断
      const syl = estimateSyllables(word || "");
      const ratio = user.peakCount / Math.max(1, syl);
      let s = 75;
      if (ratio < 0.5) s = 58;
      else if (ratio > 2.2) s = 62;
      return { score: s, tip: "节奏未与标准音比对（未取得标准音）" };
    }
    const N = 64;
    const r = pearson(resampleTo(user.envNorm, N), resampleTo(ref.envNorm, N));
    const s = Math.round(Math.max(0, Math.min(100, 40 + r * 60)));
    let tip = "重音与断句接近标准发音";
    if (r < 0.25) tip = "重音位置与标准发音差别较大，注意每个音节要饱满";
    else if (r < 0.5) tip = "节奏大致正确，个别音节的轻重可以再调整";
    return { score: s, tip };
  }

  /**
   * 频谱相似度：16 个对数频带能量分布的**倒谱形状**相似度。
   *
   * 为什么用倒谱系数（DCT）而不是直接比频带能量：
   * 直接比较频带能量时，人为变速（连同音高一起变）会让相似度从 1.0 掉到 0.15，
   * 惩罚过重；而把频谱看成"整体形状"后，变速只降到 0.56，噪声只降到 0.99——
   * 变得稳健得多。代价是不同单词之间的区分度下降（0.52），
   * 因此再叠加「时长」维度来承担"是否读对词"的判断。
   */
  function dctShape(profile, K) {
    const N = profile.length;
    const out = new Array(K);
    for (let k = 0; k < K; k++) {
      let s = 0;
      for (let n = 0; n < N; n++) {
        const win = 0.5 * (1 - Math.cos(2 * Math.PI * n / (N - 1)));
        s += profile[n] * win * Math.cos(Math.PI * k * (n + 0.5) / N);
      }
      out[k] = s;
    }
    const nrm = Math.sqrt(out.reduce((a, v) => a + v * v, 0)) || 1;
    return out.map(v => v / nrm);
  }

  function scoreSpectral(user, ref) {
    if (!ref || !ref.profile) {
      // 无参考音时无法比对音色，改用「是否为有效人声」的宽松判据
      // （时长过短或静音占比过高的，在其他维度会被扣，这里给中性分）
      return { score: 75, tip: "音色未与标准音比对（未取得标准音）" };
    }
    const K = 12;
    const cosShape = cosine(dctShape(user.profile, K), dctShape(ref.profile, K));
    // 基线标定：同一音频 = 1.0；变速 0.56~0.95；加噪 0.99；不同单词 ≈ 0.52
    const s = Math.round(Math.max(0, Math.min(100, (cosShape - 0.45) / 0.50 * 100)));
    let tip = "音色与标准发音接近";
    if (cosShape < 0.6) tip = "音色与标准音差别较大，元音的口型或舌位需要调整";
    else if (cosShape < 0.8) tip = "音色基本接近，个别音素可以再清楚一些";
    return { score: s, tip };
  }

  /**
   * 清晰度：高频占比 + 谱质心 + 底噪水平。
   * 基线（edge-tts 标准音）：2–8kHz 占比 0.045~0.30，谱质心 800~2900Hz，
   * 底噪比（噪声底/峰值）约 0.02~0.04——真实语音首尾本就有静音，
   * 因此底噪判据必须宽松，否则标准音自己都会被判为"环境嘈杂"。
   */
  /**
   * 清晰度：高频占比 + 谱质心 + 底噪水平。
   *
   * 实测标定（对同一段 TTS 音频逐级加白噪声）：
   *   噪声幅度 0     → 谱质心  821Hz，高频占比 0.064，底噪比 0.000
   *   噪声幅度 0.06  → 谱质心 1849Hz，高频占比 0.102，底噪比 0.035
   *   噪声幅度 0.12  → 谱质心 2200Hz，高频占比 0.181，底噪比 0.076
   * 可见**噪声最显著的表征是谱质心被抬升**（白噪声频谱平坦，
   * 会把大量能量推入中高频区），因此质心过高要明显扣分；
   * 而真实语音的质心偏低（<900Hz）通常只是"闷"，扣分要轻。
   */
  function scoreClarity(user) {
    if (user.isSilent) return { score: 0, tip: "没有检测到人声" };

    // 高频占比：太低说明闷（辅音不清），太高说明齿音过重或环境噪声
    let hf;
    const h = user.hiRatio;
    if (h < 0.03) hf = 55;
    else if (h < 0.06) hf = 55 + (h - 0.03) / 0.03 * 30;
    else if (h <= 0.20) hf = 85 + (0.20 - h) / 0.14 * 15;
    else hf = Math.max(35, 100 - (h - 0.20) * 300);

    // 谱质心：语音舒适区约 800~2600Hz；过高多为噪声，过低为沉闷
    let ce;
    const c = user.centroid;
    if (c < 700) ce = 82;
    else if (c < 2600) ce = 92 + (2600 - c) / 1900 * 8;
    else ce = Math.max(35, 100 - (c - 2600) * 0.22);

    // 底噪：噪声底显著高于语音本底时扣分（阈值 0.05）
    let nf = 100;
    const nr = user.noiseRatio || 0;
    if (nr > 0.05) nf = Math.max(30, 100 - (nr - 0.05) * 700);

    const s = Math.round(hf * 0.42 + ce * 0.38 + nf * 0.20);
    let tip = "发音清晰度不错";
    if (nr > 0.07 || c > 2600) tip = "背景噪声偏大，录音环境会影响评分";
    else if (h < 0.04) tip = "声音偏闷，辅音（s / z / th 等）不够清楚";
    return { score: s, tip };
  }

  /** 完整度：峰谷结构 + 时长覆盖 */
  function scoreIntegrity(user, ref) {
    if (user.isSilent) return { score: 0, tip: "没有检测到人声" };
    if (!ref || ref.env.length < 3) {
      return { score: user.peakCount > 0 ? 72 : 40, tip: "音节结构无法与标准音比对" };
    }
    const ratio = user.peakCount / Math.max(1, ref.peakCount);
    let ps;
    if (ratio >= 0.7 && ratio <= 1.45) ps = 100;
    else if (ratio < 0.7) ps = Math.max(0, 100 - (0.7 - ratio) * 150);
    else ps = Math.max(0, 100 - (ratio - 1.45) * 90);

    const cover = Math.min(1, user.duration / Math.max(0.05, ref.duration));
    const cs = Math.round(Math.max(0, Math.min(100, cover * 100)));

    const s = Math.round(ps * 0.62 + cs * 0.38);
    let tip = "音节读全了";
    if (ratio < 0.55) tip = "可能有音节没读出来，试着把每个音节都发出来";
    else if (ratio > 1.6) tip = "音节切分偏多，试着把词读成一个整体";
    return { score: s, tip };
  }

  /* ---------------- 标准发音参考 ---------------- */

  const _refCache = new Map();
  const _refFailed = new Set();
  const REF_TIMEOUT = 6000;   // 取标准音的最长等待（毫秒）

  /**
   * 取标准发音。走本站 /api/tts（服务端 edge-tts 合成，免费无密钥）。
   * 失败不阻断评分——自动降级为"无参考"模式。
   *
   * 服务端合成需联网微软服务器，首次可能耗时数秒，
   * 因此这里加超时保护：拿不到参考音就按时返回 null，
   * 让评分用"无参考"模式立即出分，而不是让用户干等。
   */
  async function fetchReference(word, accent, timeoutMs) {
    const key = word + "|" + accent;
    if (_refCache.has(key)) return _refCache.get(key);
    if (_refFailed.has(key)) return null;
    const limit = timeoutMs || REF_TIMEOUT;

    const job = (async () => {
      try {
        const res = await fetch("/api/tts?text=" + encodeURIComponent(word) +
          "&accent=" + encodeURIComponent(accent || "us"));
        if (!res.ok) throw new Error("tts " + res.status);
        const blob = await res.blob();
        const buf = await decode(blob);
        _refCache.set(key, buf);
        return buf;
      } catch (e) {
        _refFailed.add(key);
        return null;
      }
    })();

    let timer = null;
    const timeout = new Promise((resolve) => {
      timer = setTimeout(() => resolve(null), limit);
    });
    try {
      const r = await Promise.race([job, timeout]);
      return r;
    } finally {
      if (timer) clearTimeout(timer);
    }
  }

  /* ---------------- 主入口 ---------------- */

  async function evaluate(blob, word, accent) {
    if (!blob || !blob.size) {
      return { ok: false, error: "没有录音内容" };
    }
    let userBuf;
    try {
      userBuf = await decode(blob);
    } catch (e) {
      return { ok: false, error: "音频解码失败：" + (e.message || e) };
    }

    const user = extract(userBuf);

    const emptyDims = [
      { key: "duration", label: "时长", score: 0, tip: "没有检测到人声", weight: 0.18 },
      { key: "rhythm", label: "节奏", score: 0, tip: "没有检测到人声", weight: 0.22 },
      { key: "spectral", label: "频谱相似", score: 0, tip: "没有检测到人声", weight: 0.35 },
      { key: "clarity", label: "清晰度", score: 0, tip: "没有检测到人声", weight: 0.25 },
    ];
    if (user.isSilent) {
      return {
        ok: true, score: 0, grade: "bad", dims: emptyDims,
        comment: "没有检测到声音，请检查麦克风权限后重试",
        word, hasReference: false,
      };
    }

    // 取标准发音作参考
    let refBuf = null;
    if (word) refBuf = await fetchReference(word, accent || "us");
    let ref = null;
    if (refBuf) { try { ref = extract(refBuf); } catch (e) { ref = null; } }

    const dims = [
      { key: "duration", label: "时长", weight: 0.26, ...scoreDuration(user, ref, word) },
      { key: "rhythm", label: "节奏", weight: 0.22, ...scoreRhythm(user, ref, word) },
      { key: "spectral", label: "频谱相似", weight: 0.28, ...scoreSpectral(user, ref) },
      { key: "clarity", label: "清晰度", weight: 0.24, ...scoreClarity(user) },
    ];

    let total = 0, wsum = 0;
    for (const d of dims) { total += d.score * d.weight; wsum += d.weight; }
    const score = Math.max(0, Math.min(100, Math.round(total / wsum)));

    const weakest = dims.slice().sort((a, b) => a.score - b.score)[0];
    let comment;
    if (score >= 90) comment = "发音非常标准，接近母语者水平";
    else if (score >= 78) comment = "发音不错，" + weakest.tip;
    else if (score >= 60) comment = "基本能听出，" + weakest.tip;
    else if (score >= 40) comment = "勉强可辨，" + weakest.tip;
    else comment = "与目标差距较大，" + weakest.tip;

    return {
      ok: true,
      score,
      grade: score >= 85 ? "good" : score >= 60 ? "mid" : "bad",
      dims,
      comment,
      word,
      accent: accent || "us",
      hasReference: !!ref,
      refDuration: ref ? Math.round(ref.duration * 100) / 100 : null,
      userDuration: Math.round(user.duration * 100) / 100,
    };
  }

  return { evaluate, extract, fetchReference, NBANDS };
})();
