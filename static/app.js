/* =========================================================
   跟着辉哥学外语 —— 前端逻辑（原生 JS，无框架无依赖）
   包含：发音朗读 / 跟读录音 / 发音评分 / 例句 / 生词本 / 测验 / 统计 / 管理
   ========================================================= */
"use strict";

/* ---------------- 全局状态 ---------------- */
let USER = null;
let PROGRESS = {};          // {word_id: {status, review_count, ...}}
let BOOK = [];              // 生词本
let QUEUE = [];             // 当前学习队列
let CURRENT = null;         // 当前单词摘要
let CURRENT_DETAIL = null;  // 当前单词详情
let MODE = "new";
let INDEX = 0;
let SHOW_UK = false;
let DETAIL_CACHE = {};
let QUIZ = { list: [], idx: 0, answered: false, type: "listen", scope: "learned" };
let ALL_WORDS = [];         // 词库样本（用于测验干扰项补齐）
let TOTAL_WORDS = 0;

/* ---------------- 多词库状态 ---------------- */
let BOOKS = [];             // 词库元数据 [{id,name,group,count}]
let CUR_BOOK = "";          // 当前选中词库 id；"" 表示全部词库
let CUR_BOOK_NAME = "全部词库";

/* ---------------- 工具 ---------------- */
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, c =>
  ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));

async function api(path, options = {}) {
  const opt = { credentials: "same-origin", headers: {}, ...options };
  if (opt.body && typeof opt.body === "object") {
    opt.headers["Content-Type"] = "application/json";
    opt.body = JSON.stringify(opt.body);
  }
  const res = await fetch(path, opt);
  const data = await res.json().catch(() => ({ ok: false, error: "服务返回异常" }));
  if (!res.ok && !data.ok) {
    // 把服务端返回的附加字段挂在 error 上（如 need_captcha / left），
    // 调用方据此决定是否弹出验证码。
    const e = new Error(data.error || "请求失败(" + res.status + ")");
    e.status = res.status;
    e.data = data;
    throw e;
  }
  return data;
}

let toastTimer = null;
function toast(msg, type = "ok") {
  const el = $("toast");
  el.textContent = msg;
  el.className = "toast show " + type;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { el.className = "toast"; }, 2600);
}

/* ---------------- 主题 ----------------
 * 图标是内联 SVG（sun / moon 两个，靠 body[data-theme] 的 CSS 显隐切换），
 * 不用 🌙 / ☀️ 这类 emoji 字符 —— 部分安卓机与 iOS 没有对应字形，会显示成白框。
 */
function toggleTheme() {
  const next = document.body.dataset.theme === "dark" ? "light" : "dark";
  document.body.dataset.theme = next;
  localStorage.setItem("cet6-theme", next);
  if ($("view-stats").style.display !== "none") drawTrend();
}
(function initTheme() {
  const saved = localStorage.getItem("cet6-theme") ||
    (window.matchMedia("(prefers-color-scheme: dark)").matches ? "dark" : "light");
  document.body.dataset.theme = saved;
})();

/* ---------------- 认证 ---------------- */
function switchAuth(mode) {
  const isLogin = mode === "login";
  $("tabLogin").classList.toggle("active", isLogin);
  $("tabReg").classList.toggle("active", !isLogin);
  $("loginForm").style.display = isLogin ? "" : "none";
  $("regForm").style.display = isLogin ? "none" : "";
  $("authMsg").textContent = "";
}

async function doLogin(e) {
  e.preventDefault();
  const username = $("loginUser").value.trim();
  const password = $("loginPass").value;
  $("authMsg").textContent = "登录中...";
  try {
    const d = await api("/api/login", {
      method: "POST",
      body: {
        username, password,
        captcha_id: CAPTCHA_ID,
        captcha_code: $("captchaInput").value.trim()
      }
    });
    showCaptcha(false);
    USER = d.user;
    enterApp();
  } catch (err) {
    const ex = err.data || {};
    $("authMsg").textContent = err.message;
    if (ex.need_captcha) {
      // 已达失败上限（或本次就是图形验证码没过）：亮出验证码并换一张
      showCaptcha(true);
    } else if (typeof ex.left === "number" && ex.left > 0 && ex.left <= 2) {
      $("authMsg").textContent = err.message + "（再错 " + ex.left + " 次将需要图形验证码）";
    }
  }
}

async function doRegister(e) {
  e.preventDefault();
  const username = $("regUser").value.trim();
  const password = $("regPass").value;
  const password2 = $("regPass2").value;
  $("authMsg").textContent = "";
  if (password !== password2) { $("authMsg").textContent = "两次密码不一致"; return; }
  $("authMsg").textContent = "注册中...";
  try {
    const d = await api("/api/register", { method: "POST", body: { username, password } });
    USER = d.user;
    enterApp();
    toast("注册成功，欢迎开始学习！");
  } catch (err) { $("authMsg").textContent = err.message; }
}

async function logout() {
  try { await api("/api/logout", { method: "POST" }); } catch (e) { }
  location.reload();
}

/* ---------------- 每日励志语 ---------------- */
async function loadDailyQuote() {
  try {
    const d = await api("/api/daily_quote");
    const q = d.quote || {};
    $("dqZh").textContent = q.zh || "";
    $("dqEn").textContent = q.en || "";
    $("dqDay").textContent = q.day || "";
  } catch (e) { /* 取不到就不显示，不影响登录 */ }
}

/* ---------------- 图形验证码 ---------------- */
let CAPTCHA_ID = "";

function showCaptcha(on) {
  const row = $("captchaRow");
  if (!row) return;
  row.classList.toggle("hidden", !on);
  if (on) refreshCaptcha();
  else { CAPTCHA_ID = ""; $("captchaInput").value = ""; }
}

async function refreshCaptcha() {
  const box = $("captchaImg");
  try {
    const d = await api("/api/captcha");
    CAPTCHA_ID = d.captcha_id;
    // SVG 由服务端生成，不含用户输入，也不会执行脚本
    box.innerHTML = d.svg;
    $("captchaInput").value = "";
    $("captchaInput").focus();
  } catch (e) {
    box.textContent = "点击重试";
  }
}

/* ---------------- 忘记密码（三步） ---------------- */
const FORGOT = { channel: "email", step: 1 };

function openForgot() {
  $("forgotPanel").classList.remove("hidden");
  $("loginForm").style.display = "none";
  $("regForm").style.display = "none";
  document.querySelector(".tabs").style.display = "none";
  $("fpUser").value = $("loginUser").value.trim();
  $("authMsg").textContent = "";
  $("fpMsg").textContent = "";
  setForgotStep(1);
}

function closeForgot() {
  $("forgotPanel").classList.add("hidden");
  $("loginForm").style.display = "";
  document.querySelector(".tabs").style.display = "";
  $("fpMsg").textContent = "";
}

function setForgotStep(n) {
  FORGOT.step = n;
  ["fpStep1", "fpStep2", "fpStep3"].forEach((id, i) => {
    $(id).classList.toggle("hidden", i + 1 !== n);
  });
  ["fs1", "fs2", "fs3"].forEach((id, i) => {
    $(id).classList.toggle("on", i + 1 <= n);
  });
}

function pickChannel(ch) {
  FORGOT.channel = ch;
  document.querySelectorAll(".fp-chip").forEach(b =>
    b.classList.toggle("active", b.dataset.arg === ch));
}

async function sendResetCode() {
  const username = $("fpUser").value.trim();
  if (!username) { $("fpMsg").textContent = "请先填写用户名"; return; }
  $("fpMsg").textContent = "发送中...";
  try {
    const d = await api("/api/password/reset/request", {
      method: "POST", body: { username, channel: FORGOT.channel }
    });
    $("fpMsg").textContent = "";
    $("fpTarget").textContent = (d.detail || "验证码已发送");
    setForgotStep(2);
  } catch (err) { $("fpMsg").textContent = err.message; }
}

async function verifyResetCode() {
  const code = $("fpCode").value.trim();
  if (!code) { $("fpMsg").textContent = "请输入验证码"; return; }
  $("fpMsg").textContent = "校验中...";
  try {
    await api("/api/password/reset/verify", {
      method: "POST",
      body: { username: $("fpUser").value.trim(), channel: FORGOT.channel, code }
    });
    $("fpMsg").textContent = "";
    setForgotStep(3);
  } catch (err) { $("fpMsg").textContent = err.message; }
}

async function confirmReset() {
  const p1 = $("fpNew1").value, p2 = $("fpNew2").value;
  if (p1.length < 6) { $("fpMsg").textContent = "新密码至少6位"; return; }
  if (p1 !== p2) { $("fpMsg").textContent = "两次输入的密码不一致"; return; }
  $("fpMsg").textContent = "提交中...";
  try {
    const d = await api("/api/password/reset/confirm", {
      method: "POST",
      body: {
        username: $("fpUser").value.trim(), channel: FORGOT.channel,
        code: $("fpCode").value.trim(), new_password: p1
      }
    });
    closeForgot();
    $("loginUser").value = $("fpUser").value.trim();
    $("loginPass").value = "";
    $("authMsg").textContent = d.detail || "密码已重置，请用新密码登录";
    $("authMsg").style.color = "var(--green)";
    setTimeout(() => { $("authMsg").style.color = ""; }, 5000);
  } catch (err) { $("fpMsg").textContent = err.message; }
}

/* ---------------- 账号设置 ---------------- */
async function openSettings() {
  $("modal").classList.remove("hidden");
  $("modalContent").innerHTML = '<p class="muted">加载中…</p>';
  try {
    const d = await api("/api/profile");
    const p = d.profile || {};
    $("modalContent").innerHTML = `
      <div class="set-title">账号设置</div>
      <div class="set-sub">${esc(USER ? USER.username : "")} · 忘记密码用的安全渠道</div>

      <div class="set-block">
        <h4>安全邮箱
          <span class="set-badge ${p.has_email ? "" : "off"}">${p.has_email ? "已绑定 " + esc(p.email_masked) : "未绑定"}</span></h4>
        <div class="set-note">忘记密码时，验证码会发到这个邮箱。</div>
        <div class="set-row">
          <input type="email" id="setEmail" placeholder="example@mail.com" autocomplete="email">
          <input type="password" id="setEmailPwd" placeholder="当前密码" autocomplete="current-password">
          <button class="primary" data-act="saveContact" data-arg="email">保存邮箱</button>
        </div>
      </div>

      <div class="set-block">
        <h4>手机号
          <span class="set-badge ${p.has_phone ? "" : "off"}">${p.has_phone ? "已绑定 " + esc(p.phone_masked) : "未绑定"}</span></h4>
        <div class="set-note">忘记密码时，验证码会发到这个手机。</div>
        <div class="set-row">
          <input type="tel" id="setPhone" placeholder="11 位手机号" autocomplete="tel">
          <input type="password" id="setPhonePwd" placeholder="当前密码" autocomplete="current-password">
          <button class="primary" data-act="saveContact" data-arg="phone">保存手机</button>
        </div>
      </div>

      <div class="set-block">
        <h4>修改密码</h4>
        <div class="set-row">
          <input type="password" id="setOldPwd" placeholder="当前密码" autocomplete="current-password">
          <input type="password" id="setNewPwd" placeholder="新密码（至少6位）" autocomplete="new-password">
          <button class="primary" data-act="changePassword">修改</button>
        </div>
      </div>

      <div class="set-block">
        <h4>学习时长</h4>
        <div class="set-time">
          <div class="st-cell"><b>${fmtHMS(p.today_seconds || 0)}</b><span>今日学习</span></div>
          <div class="st-cell"><b>${fmtHMS(p.total_seconds || 0)}</b><span>累计学习</span></div>
        </div>
      </div>`;
  } catch (e) {
    $("modalContent").innerHTML = `<p class="muted">加载失败：${esc(e.message)}</p>`;
  }
}

async function saveContact(channel) {
  const isMail = channel === "email";
  const value = $(isMail ? "setEmail" : "setPhone").value.trim();
  const pwd = $(isMail ? "setEmailPwd" : "setPhonePwd").value;
  if (!value) { toast("请填写内容", "error"); return; }
  try {
    const d = await api("/api/profile/contact", {
      method: "POST", body: { channel, value, current_password: pwd }
    });
    toast(d.detail || "已保存");
    openSettings();
  } catch (e) { toast(e.message, "error"); }
}

async function changePassword() {
  const oldp = $("setOldPwd").value, newp = $("setNewPwd").value;
  if (!oldp || !newp) { toast("请填写当前密码与新密码", "error"); return; }
  try {
    const d = await api("/api/profile/password", {
      method: "POST", body: { current_password: oldp, new_password: newp }
    });
    toast(d.detail || "密码已修改");
    closeModal();
  } catch (e) { toast(e.message, "error"); }
}

/* ---------------- 学习计时 ---------------- */
const TIMER = { session: 0, today: 0, pending: 0, tick: null };

function fmtHMS(sec) {
  sec = Math.max(0, Math.floor(sec || 0));
  const h = Math.floor(sec / 3600);
  const m = Math.floor((sec % 3600) / 60);
  const s = sec % 60;
  const pad = n => (n < 10 ? "0" + n : "" + n);
  return (h ? h + ":" + pad(m) : pad(m)) + ":" + pad(s);
}

function paintTimer() {
  const a = $("timerSession"), b = $("timerToday");
  if (a) a.textContent = fmtHMS(TIMER.session);
  if (b) b.textContent = fmtHMS(TIMER.today + TIMER.pending);
}

/** 只有「学习页可见 + 页面在前台 + 已登录」时才计入时长 */
function timerActive() {
  if (!USER) return false;
  const v = $("view-study");
  if (!v || v.style.display === "none") return false;
  return !document.hidden;
}

function flushTimer(beacon) {
  if (!TIMER.pending || !USER) return;
  const secs = TIMER.pending;
  TIMER.pending = 0;
  const body = JSON.stringify({ seconds: secs });
  if (beacon && navigator.sendBeacon) {
    // 页面卸载时必须用 sendBeacon：普通 fetch 会在文档销毁时被浏览器取消，
    // WebKit 下还会抛一条 "due to access control checks" 的 CORS 报错。
    // content-type 用 text/plain（简单类型，不触发预检），服务端只解析 body 内容。
    try {
      const ok = navigator.sendBeacon("/api/study/heartbeat",
        new Blob([body], { type: "text/plain;charset=UTF-8" }));
      if (ok) return;
    } catch (e) { }
    TIMER.pending = secs;   // 发送失败就退回计数，下一次再试
  }
  api("/api/study/heartbeat", { method: "POST", body: { seconds: secs } })
    .then(d => { TIMER.today = d.today_seconds || TIMER.today; paintTimer(); })
    .catch(() => { /* 网络失败就丢掉这一小段，不影响使用 */ });
}

function startTimer() {
  if (TIMER.tick) return;
  TIMER.tick = setInterval(() => {
    if (!timerActive()) { flushTimer(); return; }
    TIMER.session += 1;
    TIMER.pending += 1;
    paintTimer();
    if (TIMER.pending >= 30) flushTimer();
  }, 1000);
}

async function loadStudyTime() {
  try {
    const d = await api("/api/study/time");
    TIMER.today = d.today_seconds || 0;
    paintTimer();
  } catch (e) { }
}

/* ---------------- 视图 ---------------- */
function showView(view) {
  document.querySelectorAll(".view").forEach(v => v.style.display = "none");
  $("view-" + view).style.display = "";
  document.querySelectorAll(".nav-btn[data-view]").forEach(b =>
    b.classList.toggle("active", b.dataset.view === view));
  if (view === "stats") loadStats();
  if (view === "admin") loadAdmin();
  if (view === "book") loadBook();
  if (view === "quiz") { if (!QUIZ.list.length) newQuiz(); }
  if (view !== "study") flushTimer();   // 离开学习页先结算已计的时长
}

/* ---------------- 初始化 ---------------- */
async function init() {
  // 恢复上次选择的词库（仅当该词库仍存在时生效）
  try {
    const saved = localStorage.getItem("cet6_book");
    if (saved) {
      CUR_BOOK = saved;
      // CUR_BOOK_NAME 需在词库元信息加载后再校准，
      // 此处先置为占位，enterApp 内拿到 BOOKS 后会刷新。
      CUR_BOOK_NAME = "";
    }
  } catch (e) { }
  try {
    const me = await api("/api/me");
    if (me.user) USER = me.user;
  } catch (e) { }
  loadDailyQuote();
  if (USER) enterApp();
  else $("authView").style.display = "";
}

async function enterApp() {
  $("authView").style.display = "none";
  $("topbar").classList.remove("hidden");
  $("app").classList.remove("hidden");
  $("userChip").textContent = (USER.is_admin ? "👑 " : "👤 ") + USER.username;
  $("adminNav").style.display = USER.is_admin ? "" : "none";
  // 词库元信息（总量 + 干扰项样本 + 词库列表）
  try {
    const h = await api("/api/health");
    TOTAL_WORDS = h.words || 0;
    BOOKS = h.books || [];
    const sample = await api("/api/words?limit=200&offset=100");
    ALL_WORDS = sample.words || [];
  } catch (e) { }
  // 校准当前词库：localStorage 恢复的值可能已不存在，则回退到"全部词库"
  const meta = BOOKS.find(b => b.id === CUR_BOOK);
  if (CUR_BOOK && !meta) {
    CUR_BOOK = "";
    try { localStorage.removeItem("cet6_book"); } catch (e) { }
  }
  CUR_BOOK_NAME = meta ? meta.name : "全部词库";
  renderBookTabs();
  renderStatsBookFilter();
  startTimer();
  loadStudyTime();
  await Promise.all([loadProgress(), loadBook()]);
  await setMode(MODE || "new");
  loadStats();
}

/* ---------------- 词库选择 ---------------- */
/** 渲染学习页顶部的词库标签栏 */
function renderBookTabs() {
  const box = $("bookTabs");
  if (!box) return;
  // "全部词库" 虚拟标签 + 各真实词库（按 order 排序，缺失则按名称）
  const items = [{ id: "", name: "全部词库", count: TOTAL_WORDS, group: "", order: 0 }]
    .concat(BOOKS.slice().sort((a, b) => (a.order ?? 999) - (b.order ?? 999)));
  box.innerHTML = items.map(b => {
    const on = (b.id === CUR_BOOK) ? " active" : "";
    const cnt = b.count ? b.count.toLocaleString() : "0";
    return `<button class="book-tab${on}" ` +
      `data-act="switchBook" data-book-id="${esc(b.id)}" title="${esc(b.name)}">` +
      `<span class="book-tab-name">${esc(b.name)}</span>` +
      `<span class="book-tab-count">${cnt}</span></button>`;
  }).join("");
  // 同步顶部词库选择器的当前值（避免与标签栏状态不一致）
  const cur = $("bookPickerCur");
  if (cur) cur.textContent = CUR_BOOK_NAME;
}

/** 切换词库：切换后立即刷新队列、统计与侧栏 */
async function switchBook(bookId) {
  if (bookId === CUR_BOOK) return;
  CUR_BOOK = bookId || "";
  const meta = BOOKS.find(b => b.id === CUR_BOOK);
  CUR_BOOK_NAME = meta ? meta.name : "全部词库";
  // 记住选择，刷新页面后保持
  try { localStorage.setItem("cet6_book", CUR_BOOK); } catch (e) { }
  renderBookTabs();
  renderStatsBookFilter();
  // 切换词库后重新拉取队列与统计
  await setMode(MODE || "new");
  loadStats();
  toast(`已切换到「${CUR_BOOK_NAME}」`, "ok");
}

/** 统计页顶部的词库筛选（与学习页联动） */
function renderStatsBookFilter() {
  const box = $("statsBookFilter");
  if (!box) return;
  const items = [{ id: "", name: "全部" }].concat(
    BOOKS.slice().sort((a, b) => (a.order ?? 999) - (b.order ?? 999)));
  box.innerHTML = items.map(b =>
    `<button class="sbf-chip${b.id === CUR_BOOK ? " active" : ""}" ` +
    `data-act="switchBook" data-book-id="${esc(b.id)}">${esc(b.name)}</button>`).join("");
}

/** 渲染统计页的分词库明细表 */
function renderBookStats(rows) {
  const box = $("bookStatsList");
  if (!box) return;
  if (!rows || !rows.length) {
    box.innerHTML = '<div class="book-stats-empty">暂无词库数据</div>';
    return;
  }
  box.innerHTML = rows.map(r => {
    const rate = r.mastery_rate || 0;
    return `<div class="book-stat-row${r.book === CUR_BOOK ? " active" : ""}" ` +
      `data-act="switchBook" data-book-id="${esc(r.book)}" title="点击切换到该词库">` +
      `<span class="bsr-name">${esc(r.name)}</span>` +
      `<span class="bsr-rate"><i class="bsr-track"><i class="bsr-fill" style="width:${rate}%"></i></i>` +
      `<b>${rate}%</b></span>` +
      `<span class="bsr-nums">` +
      `<i class="bsr-num" data-lbl="总量">${(r.total || 0).toLocaleString()}</i>` +
      `<i class="bsr-num" data-lbl="已学">${(r.learned || 0).toLocaleString()}</i>` +
      `<i class="bsr-num green" data-lbl="已认识">${(r.mastered || 0).toLocaleString()}</i>` +
      `<i class="bsr-num orange" data-lbl="待复习">${(r.due || 0).toLocaleString()}</i>` +
      `</span>` +
      `</div>`;
  }).join("");
}

async function loadProgress() {
  const d = await api("/api/progress");
  PROGRESS = d.progress || {};
}

/* ---------------- 学习队列 ---------------- */
const MODE_LABEL = { new: "新词", review: "到期复习", weak: "弱词强化", book: "生词本" };

async function setMode(mode) {
  MODE = mode;
  document.querySelectorAll(".mode-btn").forEach(b =>
    b.classList.toggle("active", b.dataset.mode === mode));
  $("studyTitle").textContent = MODE_LABEL[mode] || "今日记忆";
  const q = CUR_BOOK ? "&book=" + encodeURIComponent(CUR_BOOK) : "";
  const d = await api("/api/queue?mode=" + mode + "&limit=50" + q);
  QUEUE = d.words || [];
  INDEX = 0;
  renderCard();
  loadStats();
  if (!QUEUE.length) {
    $("cardWord").textContent = mode === "review" ? "暂无到期单词 🎉" : "这里还没有单词";
    // 注意：这里原本写的是 $("cardPhonetic")，但页面上根本没有这个 id
    //（音标元素是 cardUs / cardPhoneticBack），一进「弱词」空队列就会抛
    // TypeError，把 setMode 后半段打断。
    const ph = $("cardPhoneticBack");
    if (ph) ph.textContent = "切换其它模式继续学习";
  }
}

const statusOf = (id) => (PROGRESS[String(id)] ? PROGRESS[String(id)].status : -1);

function renderCard() {
  if (!QUEUE.length) return;
  const w = QUEUE[INDEX];
  CURRENT = w;
  CURRENT_DETAIL = null;
  const card = $("flashcard");
  card.classList.remove("flipped");
  syncFlipLabels();
  SHOW_UK = false;

  $("cardIndex").textContent = "#" + (INDEX + 1);
  $("cardWord").textContent = w.word;
  $("cardWordBack").textContent = w.word;
  $("cardUs").textContent = w.us ? "/" + w.us + "/" : "";
  $("cardPhoneticBack").textContent = (w.us ? "/" + w.us + "/" : "") + (w.uk ? "  ·  " + w.uk : "");
  $("cardPos").textContent = w.pos || "";
  $("cardMeaning").textContent = w.meaning || "";

  const st = statusOf(w.id);
  const banner = { "-1": "未学习", "0": "未掌握", "1": "模糊", "2": "已认识" };
  const pill = $("statePill");
  pill.textContent = banner[st];
  pill.className = "state-pill st-" + st;

  $("wordPosition").textContent = (INDEX + 1) + " / " + QUEUE.length;
  updateStarBtn();
  resetShadow();

  // 卡片背面详情异步加载
  loadDetail(w.id);
  updateProgressBar();

  // 提前把当前词与后续几个词的音频拉进浏览器缓存，
  // 用户读完释义再点「发音」时音频已就绪，点击即响。
  prefetchQueue(INDEX, 4);
}

async function loadDetail(id) {
  try {
    let d = DETAIL_CACHE[id];
    if (!d) {
      const r = await api("/api/word?id=" + id);
      d = r.word;
      DETAIL_CACHE[id] = d;
    }
    CURRENT_DETAIL = d;
    renderExamples(d);
    renderPhrases(d);
    renderSyn(d);
    const enDef = $("cardEnDef");
    if (d.en_def) { enDef.textContent = "英文释义：" + d.en_def; enDef.classList.remove("hidden"); }
    else enDef.classList.add("hidden");
  } catch (e) { /* 静默 */ }
}

function highlight(text, word) {
  const safe = esc(text);
  if (!word) return safe;
  const re = new RegExp("(" + word.replace(/[.*+?^${}()|[\]\\]/g, "\\$&") + ")", "gi");
  return safe.replace(re, "<b>$1</b>");
}

function renderExamples(d) {
  const box = $("cardExamples");
  const list = (d.sentences || []).slice(0, 4);
  if (!list.length) { box.innerHTML = '<p class="muted">该词暂无例句</p>'; $("exampleBlock").classList.remove("hidden"); return; }
  box.innerHTML = list.map((s, i) => `
    <div class="ex-item">
      <button class="ex-play" title="朗读例句" data-act="speakExample">🔊</button>
      <div class="ex-en" data-t="${esc(s.en)}">${highlight(s.en, d.word)}</div>
      ${s.cn ? `<div class="ex-cn">${esc(s.cn)}</div>` : ""}
    </div>`).join("");
  box.querySelectorAll(".ex-play").forEach(b => b.dataset.t = b.parentElement.querySelector(".ex-en").dataset.t);
  $("exampleBlock").classList.remove("hidden");
}

function renderPhrases(d) {
  const block = $("phraseBlock");
  const list = d.phrases || [];
  if (!list.length) { block.classList.add("hidden"); return; }
  $("cardPhrases").innerHTML = `<div class="tag-row">` + list.slice(0, 10).map(p =>
    `<span class="tag"><b>${esc(p.p)}</b> ${esc(p.t || "")}</span>`).join("") + `</div>`;
  block.classList.remove("hidden");
}

function renderSyn(d) {
  const block = $("synBlock");
  let html = "";
  (d.synos || []).forEach(s => {
    const ws = (s.words || []).slice(0, 5).join("、");
    html += `<div class="syn-line">同近义 <b>${esc(s.tran)}</b>${ws ? " ：" + esc(ws) : ""}</div>`;
  });
  (d.rels || []).forEach(r => {
    html += `<div class="syn-line">词形 <b>${esc(r.word)}</b>${r.tran ? " " + esc(r.tran) : ""}</div>`;
  });
  if (!html) { block.classList.add("hidden"); return; }
  $("cardSyn").innerHTML = html;
  block.classList.remove("hidden");
}

function updateProgressBar() {
  const learned = Object.keys(PROGRESS).length;
  const pct = TOTAL_WORDS ? Math.min(100, learned / TOTAL_WORDS * 100) : 0;
  $("progressFill").style.width = pct + "%";
}

function flipCard(ev) {
  if (ev) ev.stopPropagation();
  $("flashcard").classList.toggle("flipped");
  syncFlipLabels();
}

/* 同步正反两面的翻卡按钮文案与状态 */
function syncFlipLabels() {
  const flipped = $("flashcard").classList.contains("flipped");
  const front = $("flipBtnFront"), back = $("flipBtnBack");
  if (front) {
    front.classList.toggle("is-hidden", flipped);
  }
  if (back) {
    back.classList.toggle("hidden", !flipped);
  }
  const actions = $("cardActions");
  if (actions) actions.classList.toggle("on-back", flipped);
  // 网格行高取两面较大值，会让短的一面留白；
  // 这里让当前可见的一面独占行高，背面用绝对定位脱离文档流。
  const inner = document.querySelector(".card-inner");
  if (inner) inner.classList.toggle("show-back", flipped);
  // 标记主区域处于「背面展开」状态（移动端据此固定返回按钮）
  const main = document.querySelector(".study-main");
  if (main) main.classList.toggle("back-open", flipped);
  syncBottomSpacer();
}

/* 移动端底部有固定按钮区（返回正面 + 掌握度），会给卡片内容留出遮挡。
   在卡片末尾插入占位块，滚动到底时内容不会被压住。 */
function syncBottomSpacer() {
  const back = document.querySelector(".card-back");
  if (!back) return;
  let spacer = document.getElementById("bottomSpacer");
  const main = document.querySelector(".study-main");
  const need = main && main.classList.contains("back-open") && window.innerWidth <= 720;
  if (need) {
    if (!spacer) {
      spacer = document.createElement("div");
      spacer.id = "bottomSpacer";
      spacer.setAttribute("aria-hidden", "true");
      back.appendChild(spacer);
    }
    spacer.style.height = "132px";
  } else if (spacer) {
    spacer.remove();
  }
}

function togglePhonetic() {
  SHOW_UK = !SHOW_UK;
  if (!CURRENT) return;
  $("cardUs").textContent = SHOW_UK
    ? (CURRENT.uk ? "/" + CURRENT.uk + "/" : "")
    : (CURRENT.us ? "/" + CURRENT.us + "/" : "");
  $("btnUk").textContent = SHOW_UK ? "美" : "英";
}

async function markWord(status, ev) {
  if (ev) ev.stopPropagation();
  if (!CURRENT) return;
  try {
    await api("/api/progress", { method: "POST", body: { word_id: CURRENT.id, status } });
    PROGRESS[String(CURRENT.id)] = {
      status, review_count: (PROGRESS[String(CURRENT.id)]?.review_count || 0) + 1
    };
    toast(status === 2 ? "已标记为认识 ✓" : status === 1 ? "已标记为模糊" : "已标记为未掌握");
    nextWord();
    loadStats();
  } catch (err) { toast(err.message, "error"); }
}

function nextWord() {
  if (!QUEUE.length) return;
  INDEX = (INDEX + 1) % QUEUE.length;
  renderCard();
}
function prevWord() {
  if (!QUEUE.length) return;
  INDEX = (INDEX - 1 + QUEUE.length) % QUEUE.length;
  renderCard();
}

/* ---------------- 生词本 ---------------- */
function updateStarBtn() {
  const btn = $("starBtn");
  if (!CURRENT) return;
  const on = BOOK.some(w => w.id === CURRENT.id);
  btn.textContent = on ? "★" : "☆";
  btn.classList.toggle("on", on);
}

async function toggleStar(ev) {
  if (ev) ev.stopPropagation();
  if (!CURRENT) return;
  const on = BOOK.some(w => w.id === CURRENT.id);
  try {
    if (on) {
      await api("/api/wordbook/remove", { method: "POST", body: { word_id: CURRENT.id } });
      toast("已移出生词本");
    } else {
      await api("/api/wordbook/add", { method: "POST", body: { word_id: CURRENT.id } });
      toast("已加入生词本 ★");
    }
    await loadBook();
    updateStarBtn();
  } catch (err) { toast(err.message, "error"); }
}

function renderBook() {
  const kw = ($("bookSearch").value || "").trim().toLowerCase();
  const list = kw ? BOOK.filter(w =>
    w.word.toLowerCase().includes(kw) || (w.meaning || "").includes(kw)) : BOOK;
  const grid = $("bookGrid");
  if (!list.length) {
    grid.innerHTML = `<div class="empty-box">生词本还是空的<br><br>
      在背单词页面点击卡片背面的 ☆ 即可收藏生词</div>`;
    return;
  }
  grid.innerHTML = list.map(w => `
    <div class="book-card">
      <div class="bc-head">
        <div>
          <div class="bc-word">${esc(w.word)}</div>
          <div class="bc-ph">/${esc(w.us || "")}/ ${w.uk ? "· /" + esc(w.uk) + "/" : ""}</div>
        </div>
        <span class="tag">${esc(w.pos || "")}</span>
      </div>
      <div class="bc-mean">${esc(w.meaning || "")}</div>
      <div class="bc-actions">
        <button class="bc-btn" data-act="speakWord" data-word="${esc(w.word)}" data-accent="us">🔊 发音</button>
        <button class="bc-btn" data-act="showWordDetail" data-id="${w.id}">📖 详情</button>
        <button class="bc-btn danger" data-act="removeBook" data-id="${w.id}">✕ 移除</button>
      </div>
    </div>`).join("");
}

async function loadBook() { await loadBookData(); renderBook(); }
async function loadBookData() {
  const d = await api("/api/wordbook");
  BOOK = d.words || [];
  const badge = $("bookBadge");
  badge.textContent = BOOK.length;
  badge.classList.toggle("hidden", BOOK.length === 0);
}

async function removeBook(id) {
  try {
    await api("/api/wordbook/remove", { method: "POST", body: { word_id: id } });
    await loadBookData();
    renderBook();
    updateStarBtn();
    toast("已移出生词本");
  } catch (err) { toast(err.message, "error"); }
}

function exportBook() {
  if (!BOOK.length) { toast("生词本为空", "error"); return; }
  const text = BOOK.map(w => `${w.word}\t/${w.us || ""}/\t${w.pos || ""}\t${w.meaning || ""}`).join("\n");
  const blob = new Blob(["词\t音标\t词性\t释义\n" + text], { type: "text/plain;charset=utf-8" });
  const a = document.createElement("a");
  a.href = URL.createObjectURL(blob);
  a.download = "生词本_" + new Date().toISOString().slice(0, 10) + ".txt";
  a.click();
  URL.revokeObjectURL(a.href);
  toast("已导出 " + BOOK.length + " 个生词");
}

/* ---------------- 发音（TTS） ----------------
 * 移动端兼容要点（Android Chrome 是重灾区）：
 *  1. getVoices() 首次调用常返回空数组，必须轮询重试，不能只靠 onvoiceschanged
 *     （部分机型 onvoiceschanged 根本不触发，导致永远无音色）
 *  2. cancel() 之后立刻 speak() 会让 Android 语音引擎进入静默状态，
 *     必须用 resume() + 延时兜底
 *  3. iOS/Safari 首次 speak 必须由用户手势直接触发，不能异步延迟
 *  4. 系统 TTS 彻底不可用时（无引擎/无网络），走有道发音接口兜底，
 *     用 <audio> 播放 mp3，保证手机上一定能听到声音
 *  5. 有道 dictvoice 只支持单词，对整句返回 500 —— 例句朗读必须走服务端
 *     TTS（/api/tts，服务器用 edge-tts 合成 Neural 音色 mp3），
 *     前端三层兜底：服务端 TTS → 系统 TTS → 有道（仅单词）
 */
let VOICES = [];
let VOICES_READY = false;
let TTS_WARMED = false;
let AUDIO_EL = null;

function loadVoices() {
  if (!window.speechSynthesis) return;
  try {
    VOICES = window.speechSynthesis.getVoices() || [];
    if (VOICES.length) VOICES_READY = true;
  } catch (e) { /* 某些内核在未授权时抛错，忽略 */ }
}

// 轮询：Android Chrome 的 voices 是异步加载的，最多等 3 秒
function waitVoices(timeout = 3000) {
  return new Promise((resolve) => {
    if (!window.speechSynthesis) return resolve([]);
    const t0 = Date.now();
    (function tick() {
      loadVoices();
      if (VOICES.length) return resolve(VOICES);
      if (Date.now() - t0 > timeout) return resolve(VOICES);
      setTimeout(tick, 120);
    })();
  });
}

if (window.speechSynthesis) {
  loadVoices();
  try { window.speechSynthesis.onvoiceschanged = loadVoices; } catch (e) {}
  // 页面隐藏后 Android 会挂起语音引擎，回到前台时重新预热
  document.addEventListener("visibilitychange", () => {
    if (!document.hidden && window.speechSynthesis) {
      try { window.speechSynthesis.resume(); } catch (e) {}
    }
  });
}

// 首次用户交互时预热语音引擎，避开 iOS 的手势限制
function warmUpTTS() {
  if (TTS_WARMED || !window.speechSynthesis) return;
  TTS_WARMED = true;
  try {
    const u = new SpeechSynthesisUtterance(" ");
    u.volume = 0; u.rate = 10;
    window.speechSynthesis.speak(u);
  } catch (e) {}
}
["pointerdown", "touchstart", "keydown"].forEach(ev =>
  document.addEventListener(ev, warmUpTTS, { once: true, passive: true })
);

function pickVoice(accent) {
  if (!VOICES.length) loadVoices();
  const want = accent === "uk" ? "en-GB" : "en-US";
  let v = VOICES.find(x => x.lang === want && /Google|Microsoft|Natural|Siri/i.test(x.name));
  if (!v) v = VOICES.find(x => x.lang === want);
  if (!v) v = VOICES.find(x => /^en[-_]/i.test(x.lang));
  return v;
}

/* 兜底通道：有道词典发音 mp3（type=1 美音 / type=2 英音） */
function youdaoAudio(word, accent) {
  const type = accent === "uk" ? 2 : 1;
  const url = "https://dict.youdao.com/dictvoice?audio=" +
    encodeURIComponent(word) + "&type=" + type;
  return new Promise((resolve, reject) => {
    try {
      if (!AUDIO_EL) {
        AUDIO_EL = new Audio();
        AUDIO_EL.preload = "auto";
      }
      AUDIO_EL.pause();
      AUDIO_EL.src = url;
      AUDIO_EL.oncanplaythrough = () => { AUDIO_EL.play().then(resolve).catch(reject); };
      AUDIO_EL.onerror = () => reject(new Error("audio load failed"));
      AUDIO_EL.load();
      setTimeout(() => {
        if (AUDIO_EL.paused && !AUDIO_EL.ended) { try { AUDIO_EL.play().then(resolve).catch(reject); } catch (e) { reject(e); } }
      }, 300);
    } catch (e) { reject(e); }
  });
}

/* 用系统 TTS 朗读，返回 Promise 以便失败时走兜底 */
function speakViaTTS(text, accent, rate, timeoutMs = 2200) {
  return new Promise((resolve, reject) => {
    try {
      const synth = window.speechSynthesis;
      synth.cancel();
      // Android 引擎在 cancel 后短暂不可用，先 resume 再延时发声
      try { synth.resume(); } catch (e) {}
      const u = new SpeechSynthesisUtterance(text);
      const v = pickVoice(accent);
      if (v) u.voice = v;
      u.lang = accent === "uk" ? "en-GB" : "en-US";
      u.rate = rate;
      u.pitch = 1;
      let started = false;
      u.onstart = () => { started = true; };
      u.onend = () => resolve("tts");
      u.onerror = (e) => {
        if (e && e.error === "interrupted" && started) return resolve("tts");
        reject(new Error((e && e.error) || "tts error"));
      };
      // 兜底计时：超时内没开始发声就判定 TTS 不可用
      setTimeout(() => { if (!started) reject(new Error("tts timeout")); }, timeoutMs);
      setTimeout(() => { try { synth.speak(u); } catch (e) { reject(e); } }, 60);
    } catch (e) { reject(e); }
  });
}

/* ---------- 服务端 TTS 通道（首选） ----------
 * 手机上系统 TTS 常无声，有道接口又只支持单词，例句朗读必须由服务器合成。
 * 服务器用 edge-tts 生成 Neural 音色 mp3，这里请求 /api/tts 拿到音频后播放。
 *
 * 提速要点（服务器端已做磁盘缓存后，这里配套的三处优化）：
 *  1. 缓存键必须含 rate —— 否则「慢速朗读」会命中正常速音频（历史缺陷）。
 *  2. 缓存容量从 60 提到 200，并改用 LRU 淘汰，避免整表清空。
 *  3. fetch 带上 If-None-Match，命中浏览器缓存时走 304，不重复下载。
 */
let SERVER_TTS_OK = true;      // 服务端不可用后置 false，避免每次都白等一轮
const TTS_BLOB_CACHE = new Map();   // text|accent|rate -> Blob（浏览器端再缓存一层）
const TTS_BLOB_MAX = 200;
const TTS_ETAG = new Map();         // 同键 -> ETag，用于条件请求

/* ---------------- 发音「热元素池」 ----------------
 * 探针实测（公网 Chrome，对同一批词重复取音后播放）：
 *   取到 blob 后「新建 Audio 再播」→ 首次出声 ~450ms，其后每次 ~19ms
 *   提前把 Audio 元素建好并解码 → 出声 0.1~0.3ms
 * 原因：新建元素每次都要重走一遍「建流 → 解码 → 送音频线程」；
 * 而元素一旦建好并解码过，play() 基本是瞬时的。
 * 所以给「当前卡片 + 后续几个词」各留一个热元素，点击即响。
 *
 * 注意事项：
 *  1. 热元素必须连 blob URL 一起保存——提前 revoke 会让元素失效；
 *  2. 淘汰时先 pause + 清 src，再 revoke，避免解码中途被打断；
 *  3. 只保留少量（默认 6 个），内存占用可忽略；
 *  4. 复用同一个元素重播时要把 currentTime 归零，否则会「接着播」。
 */
const TTS_WARM = new Map();     // key -> {audio, url}
const TTS_WARM_MAX = 6;

/**
 * iOS Safari 的自动播放策略（关键约束）：
 *   audio.play() 必须在「用户手势的同一个任务」内调用。
 *   一旦跨过 await（哪怕只是 await 一个已 resolve 的 Promise），
 *   Safari 就会认为手势已过期，play() 直接抛 NotAllowedError —— 表现为「点了没声音」。
 *
 * 解法：热元素在卡片渲染时就已经建好（src 指向 blob URL），
 *   点击时**不需要再 fetch**，因此可以在点击处理器里「同步」调用 play()，
 *   把播放动作完整留在手势任务内。
 *
 * 注意：不需要等元素 readyState >= 2。Safari 只在 play() 的调用时刻检查手势，
 *   元素数据没加载完也不影响——它会先缓冲，加载完自动出声。
 */
function playInGesture(key) {
  const warm = TTS_WARM.get(key);
  if (!warm) return null;               // 还没热元素 → 只能走冷路径
  try {
    return playAudioElement(warm.audio); // 同步调用，手势保留
  } catch (e) {
    return null;
  }
}

function warmRelease(key) {
  const it = TTS_WARM.get(key);
  if (!it) return;
  try { it.audio.pause(); it.audio.removeAttribute("src"); it.audio.load(); } catch (e) { }
  try { URL.revokeObjectURL(it.url); } catch (e) { }
  TTS_WARM.delete(key);
}

/** 为某个词建一个已解码的热元素；已有则直接复用 */
function warmKeep(key, blob) {
  if (TTS_WARM.has(key)) return TTS_WARM.get(key);
  const url = URL.createObjectURL(blob);
  const audio = new Audio(url);
  audio.preload = "auto";
  try { audio.load(); } catch (e) { }
  const it = { audio: audio, url: url };
  TTS_WARM.set(key, it);
  while (TTS_WARM.size > TTS_WARM_MAX) {
    const oldest = TTS_WARM.keys().next().value;
    warmRelease(oldest);
  }
  return it;
}

/**
 * 播放一个 Audio 元素。
 * 返回 {started, ended}：
 *   started —— 开始出声（play() 兑现 / playing 事件）时兑现
 *   ended   —— 音频播完（或出错）时兑现，**永不 reject**，避免调用方悬挂
 */
function playAudioElement(a) {
  let resolveEnd;
  const ended = new Promise(res => { resolveEnd = res; });
  let begun = false;
  let timer = null;
  const started = new Promise((resolve, reject) => {
    const cleanup = () => {
      a.removeEventListener("playing", onPlaying);
      a.removeEventListener("error", onError);
      a.removeEventListener("ended", onEnded);
      if (timer) { clearTimeout(timer); timer = null; }
    };
    const onPlaying = () => {
      if (begun) return;
      begun = true;
      // 服务端音频真正出声了 → 停掉可能正在播的系统 TTS，避免两路声音叠加
      try { if (window.speechSynthesis) window.speechSynthesis.cancel(); } catch (e) { }
      resolve();
    };
    const onError = () => {
      cleanup();
      if (!begun) { begun = true; reject(new Error("playback failed")); }
      resolveEnd();
    };
    const onEnded = () => {
      onPlaying();
      cleanup();
      resolveEnd();
    };
    // 用 addEventListener 而不是 onxxx 属性：同一个热元素被连点两次时，
    // 两次调用各自的回调都要收到事件，用属性会被后一次覆盖。
    a.addEventListener("playing", onPlaying);
    a.addEventListener("error", onError);
    a.addEventListener("ended", onEnded);
    // 复用元素重播：回到开头，否则会「接着上次的位置播」
    try { if (a.readyState >= 1 && a.currentTime) a.currentTime = 0; } catch (e) { }
    const p = a.play();
    if (p && typeof p.then === "function") p.then(onPlaying).catch(onError);
    timer = setTimeout(() => {
      cleanup();
      if (!begun) { begun = true; reject(new Error("playback timeout")); }
      resolveEnd();
    }, 15000);
  });
  return { started: started, ended: ended };
}

async function serverTTS(text, accent = "us", rate = 0.9) {
  if (!SERVER_TTS_OK) throw new Error("server tts disabled");
  const key = text + "|" + accent + "|" + rate;

  /* ---- 快路径：热元素已建好 → 同步播放，保住 iOS 的用户手势 ----
   * 这一段刻意放在任何 await 之前。Safari 要求 play() 与用户手势同任务，
   * 只要先 await 一下 fetch，手势就失效，表现为「点了没声音」。
   * 元素是否解码完成不影响：Safari 只在 play() 调用时刻检查手势。 */
  const warmHit = TTS_WARM.get(key);
  if (warmHit) {
    try {
      const h = playAudioElement(warmHit.audio);
      return h;
    } catch (e) {
      warmRelease(key);   // 元素失效则重建
    }
  }

  let blob = TTS_BLOB_CACHE.get(key);
  if (!blob) {
    const q = new URLSearchParams({ text: text.slice(0, 300), accent: accent, rate: String(rate) });
    const headers = {};
    const etag = TTS_ETAG.get(key);
    if (etag) headers["If-None-Match"] = etag;
    const resp = await fetch("/api/tts?" + q.toString(), { method: "GET", headers });
    if (resp.status === 304) {
      // 浏览器本地已有副本但 JS 侧缓存已淘汰，取回浏览器缓存的音频
      blob = await resp.clone().blob().catch(() => null);
      if (!blob || blob.size < 512) throw new Error("tts 304 but no body");
    } else {
      if (!resp.ok) throw new Error("tts http " + resp.status);
      blob = await resp.blob();
      if (!blob || blob.size < 512) throw new Error("tts empty body");
      const newEtag = resp.headers.get("ETag");
      if (newEtag) TTS_ETAG.set(key, newEtag);
    }
    // LRU 淘汰：只删最旧的一条，而不是整表清空
    if (TTS_BLOB_CACHE.size >= TTS_BLOB_MAX) {
      const oldest = TTS_BLOB_CACHE.keys().next().value;
      TTS_BLOB_CACHE.delete(oldest);
      TTS_ETAG.delete(oldest);
    }
    TTS_BLOB_CACHE.set(key, blob);
  } else {
    // 命中 JS 缓存时刷新顺序，保持 LRU 语义
    TTS_BLOB_CACHE.delete(key);
    TTS_BLOB_CACHE.set(key, blob);
  }

  // 1) 保证热池里有这个词（没有就建一个并让浏览器开始解码）
  if (!TTS_WARM.has(key)) {
    try { warmKeep(key, blob); } catch (e) { /* 极端情况走下面的兜底 */ }
  }
  const warm = TTS_WARM.get(key);
  if (warm) {
    try {
      const h = playAudioElement(warm.audio);
      await h.started;
      return h;
    } catch (e) {
      // 热元素失效（例如 blob URL 已被回收）→ 丢弃，回退到一次性元素
      warmRelease(key);
    }
  }

  // 2) 兜底：热池建不起来时，用一次性元素播
  const url = URL.createObjectURL(blob);
  const a = new Audio(url);
  a.preload = "auto";
  const h = playAudioElement(a);
  try {
    await h.started;
  } catch (e) {
    try { URL.revokeObjectURL(url); } catch (e2) { }
    throw e;
  }
  h.ended.then(() => { try { URL.revokeObjectURL(url); } catch (e) { } });
  return h;
}

async function speakText(text, accent = "us", rate = 0.9, preferAudio = null, ttsFired = false) {
  if (!text) return;
  const clean = String(text).trim();
  const isWord = /^[A-Za-z][A-Za-z' -]*$/.test(clean);
  // preferAudio: null=自动判断, true=只用音频文件, false=只用系统 TTS
  const useAudioFirst = preferAudio === null ? isWord : preferAudio;

  // 1) 服务端 TTS：例句的唯一可靠通道；单词也优先用它（Neural 音色，质量更高）
  if (useAudioFirst || !isWord) {
    try {
      // 返回播放句柄（{started, ended}），供按钮反馈等处判断「播到哪了」
      return await serverTTS(clean, accent, rate);
    } catch (e) {
      if (e && /disabled/.test(e.message || "")) SERVER_TTS_OK = false;
      // 服务端不可用，继续下一层
    }
  }

  // 2) 系统 TTS（若已在手势内点火过，则跳过，避免两路声音重叠）
  if (window.speechSynthesis && !ttsFired) {
    try {
      if (!VOICES_READY) await waitVoices(1200);
      await speakViaTTS(text, accent, rate, isWord ? 2200 : 6000);
      return;
    } catch (e) { /* 继续尝试音频文件 */ }
  }

  // 3) 有道 mp3 兜底（仅单词有效）
  if (isWord) {
    try {
      await youdaoAudio(clean, accent);
      return;
    } catch (e) { /* 全部失败 */ }
  }

  if (!window.speechSynthesis) {
    toast("当前浏览器不支持语音朗读", "error");
    return;
  }
  toast("朗读失败，可改用「跟读」或「发音评分」", "error");
}

/* ---------------- 发音 ----------------
 * 语速统一说明：
 * 单词、例句一律用 rate=1.0（正常语速）。原因有三：
 *  1) 跟读评分的参考音取自 /api/tts 默认语速 1.0，播放音与参考音一致，
 *     用户听到的就是评分依据，口型与节奏对齐，分数更可信；
 *  2) 语速不同 → 缓存键不同 → 同一段文字要存两份音频，预热覆盖率减半；
 *  3) 1.0 就是考试真实语速，无需额外放慢。
 * 需要放慢时用「🐢 慢速」按钮（rate=0.5），该档位很少用，按需合成即可。
 */
function speakWord(word, accent = "us") {
  if (!word) return;
  speakText(word, accent, 1.0);
}

/* ---------------- 发音按钮反馈 ----------------
 * 点击后立刻给出视觉反馈（按钮高亮 + 脉冲），让用户知道「已经点到了」。
 * 命中缓存时音频几乎瞬时，按钮闪一下即恢复；未命中时脉冲持续到播放结束。
 */
function markSpeaking(on) {
  const btns = document.querySelectorAll(".sound-btn");
  btns.forEach(b => b.classList.toggle("speaking", !!on));
}

// 防止「连点两次」时前一次的 finally 把后一次的反馈提前关掉
let SPEAK_TOKEN = 0;

async function speakWordWithFeedback(word, accent = "us") {
  if (!word) return;
  const token = ++SPEAK_TOKEN;
  markSpeaking(true);

  /* ---- 第一步：同步播放（保住 iOS 用户手势）----
   * Safari 要求 play() 与用户手势同任务。热元素在卡片渲染时就建好了，
   * 所以在这里——任何 await 之前——就把声音放出来。 */
  const rate = 1.0;
  const key = word + "|" + accent + "|" + rate;
  let h = null;
  try { h = playInGesture(key); } catch (e) { h = null; }

  try {
    if (h) {
      // 热路径：已经出声，等它播完即可
      if (h.ended) await h.ended;
      return;
    }
    // 冷路径：热元素还没建好（用户点得比预取快）。
    // 此时任何 await 都会让 iOS Safari 丢失用户手势，
    // 服务端音频的 play() 可能被拒（NotAllowedError）。
    // 所以先「同步」把系统 TTS 叫起来——它在手势内调用一定有效，
    // 至少保证用户听到声音；服务端音频随后由 serverTTS 接手。
    let ttsFired = false;
    try { ttsFired = iOSSyncTTS(word, accent, rate); } catch (e) { ttsFired = false; }
    const h2 = await speakText(word, accent, rate, null, ttsFired);
    if (h2 && h2.ended) await h2.ended;
  } finally {
    if (token === SPEAK_TOKEN) markSpeaking(false);
  }
}

/**
 * 在用户手势内同步调用系统 TTS。
 * iOS Safari 的 speechSynthesis 必须在手势任务内调用才有效，
 * 且不能 await —— 这里刻意不做任何等待，纯粹「点火」即走。
 *
 * 返回 true 表示已点火。调用方据此跳过后续的系统 TTS 层，避免两路声音重叠。
 */
function iOSSyncTTS(text, accent, rate) {
  if (!window.speechSynthesis) return false;
  try {
    const synth = window.speechSynthesis;
    synth.cancel();
    const u = new SpeechSynthesisUtterance(text);
    const v = pickVoice(accent);
    if (v) u.voice = v;
    u.lang = accent === "uk" ? "en-GB" : "en-US";
    u.rate = rate;
    u.pitch = 1;
    u.onerror = () => { /* 忽略：可能被后发的服务端音频打断 */ };
    synth.speak(u);
    return true;
  } catch (e) { return false; }
}

/* ---------------- 发音预取 ----------------
 * 提速的关键补充：服务端磁盘缓存解决的是「重复点击」，但用户第一次点某个
 * 词时仍要等。这里在单词卡片渲染时，后台提前把当前词与后续几个词的音频
 * 拉到浏览器缓存里——用户读完释义再点，音频早已就绪，点击即响。
 *
 * 预取不只把 Blob 存下来，还顺手建好「热元素」并让浏览器完成解码：
 * 这样用户点下去时不必再走一遍「建流 → 解码」，出声可降到毫秒级。
 *
 * 约束：
 *  1. 只用 requestIdleCallback / 低优先级，**绝不能影响界面响应**；
 *  2. 同一时刻最多 2 个在途请求，避免和用户主动点击抢带宽；
 *  3. 失败静默——预取只是锦上添花，绝不能影响正常发音流程。
 */
const PREFETCH_MAX_INFLIGHT = 2;
let prefetchInFlight = 0;
const prefetchPending = new Set();

function prefetchTTS(text, accent, rate) {
  if (!text || !SERVER_TTS_OK) return;
  const key = text + "|" + accent + "|" + rate;
  if (prefetchPending.has(key)) return;
  if (TTS_BLOB_CACHE.has(key)) {
    // Blob 已在缓存但还没有热元素 → 补建一个（用户先点过、或上次预热失败）
    if (!TTS_WARM.has(key)) {
      try { warmKeep(key, TTS_BLOB_CACHE.get(key)); } catch (e) { /* 忽略 */ }
    }
    return;
  }
  if (prefetchInFlight >= PREFETCH_MAX_INFLIGHT) return;

  prefetchPending.add(key);
  prefetchInFlight++;
  const q = new URLSearchParams({ text: text.slice(0, 300), accent: accent, rate: String(rate) });
  fetch("/api/tts?" + q.toString(), { method: "GET" })
    .then(async (resp) => {
      if (!resp.ok) throw new Error("http " + resp.status);
      const blob = await resp.blob();
      if (!blob || blob.size < 512) throw new Error("empty");
      if (TTS_BLOB_CACHE.size >= TTS_BLOB_MAX) {
        const oldest = TTS_BLOB_CACHE.keys().next().value;
        TTS_BLOB_CACHE.delete(oldest);
        TTS_ETAG.delete(oldest);
      }
      TTS_BLOB_CACHE.set(key, blob);
      const etag = resp.headers.get("ETag");
      if (etag) TTS_ETAG.set(key, etag);
      // 顺手建热元素并预解码：点击时省掉整个解码过程
      try { warmKeep(key, blob); } catch (e) { /* 预热失败不影响发音 */ }
    })
    .catch(() => { /* 预取失败无感知，忽略 */ })
    .finally(() => {
      prefetchPending.delete(key);
      prefetchInFlight--;
    });
}

/** 低优先级调度：优先用 requestIdleCallback，没有则用 setTimeout 兜底 */
function schedulePrefetch(fn) {
  if (typeof window.requestIdleCallback === "function") {
    window.requestIdleCallback(fn, { timeout: 2000 });
  } else {
    setTimeout(fn, 300);
  }
}

/** 预取当前词及后续若干词，覆盖用户「读完再点」的行为 */
function prefetchQueue(fromIndex, count) {
  if (!QUEUE.length) return;
  for (let i = 0; i < count; i++) {
    const w = QUEUE[(fromIndex + i) % QUEUE.length];
    if (!w || !w.word) continue;
    schedulePrefetch(() => prefetchTTS(w.word, "us", 1.0));
  }
}

/* ---------------- 跟读录音 + 发音评分 ---------------- */
let MEDIA_RECORDER = null;
let RECORDED_BLOB = null;
let RECORDED_URL = null;
const SECURE_OK = window.isSecureContext;

function resetShadow() {
  if (MEDIA_RECORDER && MEDIA_RECORDER.state === "recording") {
    try { MEDIA_RECORDER.stop(); } catch (e) { }
  }
  MEDIA_RECORDER = null;
  RECORDED_BLOB = null;
  if (RECORDED_URL) { URL.revokeObjectURL(RECORDED_URL); RECORDED_URL = null; }
  const btn = document.querySelector("#playRecBtn");
  if (btn) btn.disabled = true;
  // 清空分数面板
  const panel = $("scorePanel");
  if (panel) {
    panel.hidden = true;
    panel.dataset.state = "idle";
    panel.dataset.grade = "";
    const dims = $("scoreDims");
    if (dims) dims.innerHTML = "";
    const num = $("scoreNum");
    if (num) num.textContent = "--";
    const lv = $("scoreLevel");
    if (lv) lv.textContent = "";
  }
  const res = $("shadowResult");
  if (res) {
    res.className = "shadow-result";
    res.textContent = SECURE_OK
      ? "录完音会自动给出跟读得分"
      : "当前为 HTTP 环境，浏览器禁用麦克风；启用 HTTPS 后即可录音跟读与评分";
  }
}

async function startRecording() {
  if (!SECURE_OK || !navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) {
    toast("需 HTTPS 环境才能录音跟读", "error");
    const res = $("shadowResult");
    res.textContent = "⚠️ 当前是 HTTP 环境，浏览器出于安全策略禁用了麦克风。启用 HTTPS 后可录音跟读与评分。";
    return;
  }
  if (MEDIA_RECORDER && MEDIA_RECORDER.state === "recording") {
    MEDIA_RECORDER.stop();
    return;
  }
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    const chunks = [];
    // MIME 必须跟随浏览器实际产出，不能硬编码 audio/webm：
    //   Chrome/Edge 支持 audio/webm；iOS Safari 只支持 audio/mp4（AAC）。
    // 硬编码 webm 会让 iOS 上录出的 MP4 数据被标成 webm，回放与解码行为都不可预期。
    const preferType = (window.MediaRecorder && MediaRecorder.isTypeSupported &&
      MediaRecorder.isTypeSupported("audio/mp4")) ? "audio/mp4" : "";
    MEDIA_RECORDER = preferType
      ? new MediaRecorder(stream, { mimeType: preferType })
      : new MediaRecorder(stream);
    MEDIA_RECORDER.ondataavailable = (e) => { if (e.data.size) chunks.push(e.data); };
    MEDIA_RECORDER.onstop = () => {
      stream.getTracks().forEach(t => t.stop());
      // 用实际 chunk 的 MIME 兜底（iOS 产出 mp4，桌面产出 webm）
      const realType = (chunks[0] && chunks[0].type) ||
        (MEDIA_RECORDER && MEDIA_RECORDER.mimeType) || "audio/webm";
      RECORDED_BLOB = new Blob(chunks, { type: realType });
      if (RECORDED_URL) URL.revokeObjectURL(RECORDED_URL);
      RECORDED_URL = URL.createObjectURL(RECORDED_BLOB);
      $("playRecBtn").disabled = false;
      // 录音一结束立即自动评分，无需再点按钮
      autoScore();
    };
    MEDIA_RECORDER.start();
    const btn = document.querySelector(".shadow-btn");
    btn.classList.add("recording");
    btn.textContent = "■ 停止录音";
    const res = $("shadowResult");
    res.textContent = "录音中…请朗读该单词，再次点击按钮结束";
    setTimeout(() => {
      if (MEDIA_RECORDER && MEDIA_RECORDER.state === "recording") MEDIA_RECORDER.stop();
    }, 8000);
  } catch (err) {
    toast("无法访问麦克风: " + err.message, "error");
  }
}

function playRecording() {
  if (!RECORDED_URL) { toast("还没有录音", "error"); return; }
  const a = new Audio(RECORDED_URL);
  a.play().catch(() => toast("回放失败", "error"));
}

/* ---------------- 跟读自动评分 ----------------
   旧实现依赖 Chrome 的 webkitSpeechRecognition：需连 Google 服务器（国内不可用），
   且识别的是"说了哪个词"而非"发音好不好"。现改为纯本地客观声学分析（pronun.js），
   录音结束后自动出分，全程离线、无外部服务依赖。
   ------------------------------------------------------------------ */

/** 评分进行中 */
let SCORING = false;

/**
 * 自动评分：录音结束后调用，也可由按钮手动触发。
 * 无录音时给出提示而不报错。
 */
async function autoScore() {
  if (SCORING) return;
  const word = CURRENT ? CURRENT.word : "";
  const res = $("shadowResult");
  if (!RECORDED_BLOB || !RECORDED_BLOB.size) {
    res.className = "shadow-result mid";
    res.textContent = "还没有录音，请先点「开始跟读」";
    return;
  }
  if (!word) {
    res.className = "shadow-result mid";
    res.textContent = "当前没有选中的单词";
    return;
  }
  SCORING = true;
  setScoreState("scoring");
  res.className = "shadow-result";
  res.textContent = "正在评分…";

  try {
    const accent = SHOW_UK ? "uk" : "us";
    const r = await PronScore.evaluate(RECORDED_BLOB, word, accent);
    if (!r.ok) {
      res.className = "shadow-result bad";
      res.textContent = "评分失败：" + (r.error || "未知原因");
      setScoreState("error");
      return;
    }
    renderScore(r);
  } catch (e) {
    res.className = "shadow-result bad";
    res.textContent = "评分异常：" + (e.message || e);
    setScoreState("error");
  } finally {
    SCORING = false;
  }
}

/** 兼容旧调用入口（按钮 / 文档引用） */
function scorePronunciation() {
  autoScore();
}

/** 分数区状态：idle / scoring / done / error */
function setScoreState(state) {
  const box = $("scorePanel");
  if (!box) return;
  box.dataset.state = state;
  const sp = $("scoreSpinner");
  if (sp) sp.style.display = (state === "scoring") ? "" : "none";
}

/** 渲染分数面板：总分 + 四维明细 */
function renderScore(r) {
  const panel = $("scorePanel");
  const ring = $("scoreRing");
  const num = $("scoreNum");
  const lv = $("scoreLevel");
  const dims = $("scoreDims");
  const res = $("shadowResult");
  if (!panel || !ring || !num || !dims) return;

  panel.hidden = false;
  panel.dataset.grade = r.grade;
  setScoreState("done");

  // 环形进度条：半径 46，周长 2πr ≈ 289
  const C = 2 * Math.PI * 46;
  const pct = Math.max(0, Math.min(100, r.score)) / 100;
  ring.style.strokeDasharray = C.toFixed(1);
  ring.style.strokeDashoffset = (C * (1 - pct)).toFixed(1);

  num.textContent = r.score;
  if (lv) {
    lv.textContent = r.score >= 90 ? "优秀" : r.score >= 78 ? "良好"
      : r.score >= 60 ? "及格" : r.score >= 40 ? "待改进" : "需加强";
  }

  // 四维明细条
  dims.innerHTML = r.dims.map(d => {
    const w = Math.max(3, Math.min(100, d.score));
    const cls = d.score >= 85 ? "good" : d.score >= 60 ? "mid" : "bad";
    return `<div class="score-dim">
      <span class="sd-label">${esc(d.label)}</span>
      <span class="sd-bar"><i class="sd-fill ${cls}" style="width:${w}%"></i></span>
      <span class="sd-val ${cls}">${d.score}</span>
    </div>`;
  }).join("");

  // 底部文字说明
  if (res) {
    res.className = "shadow-result";
    const refTxt = r.hasReference ? "" : "（未取得标准音，仅按通用指标评估）";
    res.textContent = r.comment + refTxt;
  }
}

/* ---------------- 全局搜索（生词查询） ---------------- */
let searchTimer = null;
function onSearchInput() {
  clearTimeout(searchTimer);
  searchTimer = setTimeout(runSearch, 220);
}

async function runSearch() {
  const q = $("globalSearch").value.trim();
  const panel = $("searchPanel");
  if (!q) { panel.classList.add("hidden"); return; }
  try {
    const d = await api("/api/search?q=" + encodeURIComponent(q) + "&limit=25" +
      (CUR_BOOK ? "&book=" + encodeURIComponent(CUR_BOOK) : ""));
    const res = d.results || [];
    if (!res.length) {
      panel.innerHTML = '<div class="search-empty">没有找到相关单词</div>';
    } else {
      panel.innerHTML = res.map(w => `
        <div class="search-item" data-id="${w.id}" data-act="showWordDetail">
          <span class="sw">${esc(w.word)}</span>
          <span class="sm">${esc(w.meaning || "")}</span>
          <span class="sp">${w.us ? "/" + esc(w.us) + "/" : ""}</span>
        </div>`).join("");
    }
    panel.classList.remove("hidden");
  } catch (e) { panel.classList.add("hidden"); }
}

function closeSearchPanel() {
  $("searchPanel").classList.add("hidden");
}

/* ---------------- 单词详情弹窗 ---------------- */
async function showWordDetail(id) {
  const modal = $("modal");
  modal.classList.remove("hidden");
  $("modalContent").innerHTML = '<p class="muted">加载中…</p>';
  try {
    let d = DETAIL_CACHE[id];
    if (!d) {
      const r = await api("/api/word?id=" + id);
      d = r.word;
      DETAIL_CACHE[id] = d;
    }
    const inBook = BOOK.some(w => w.id === d.id);
    $("modalContent").innerHTML = `
      <div class="mw">${esc(d.word)}</div>
      <div class="mph">/${esc(d.us || "")}/ ${d.uk ? "· /" + esc(d.uk) + "/" : ""} &nbsp; ${esc(d.pos || "")}</div>
      <div class="meaning" style="margin-top:10px">${esc(d.meaning || "")}</div>
      ${d.en_def ? `<div class="en-def">英文释义：${esc(d.en_def)}</div>` : ""}
      <div style="display:flex;gap:8px;margin:16px 0;flex-wrap:wrap">
        <button class="shadow-btn" data-act="speakWord" data-word="${esc(d.word)}" data-accent="us">🔊 美音</button>
        <button class="shadow-btn" data-act="speakWord" data-word="${esc(d.word)}" data-accent="uk">🔊 英音</button>
        <button class="shadow-btn" data-act="speakSlow" data-t="${esc(d.word)}">🐢 慢速</button>
        <button class="shadow-btn accent" data-act="toggleBookFromModal" data-id="${d.id}" data-inbook="${inBook ? 1 : 0}">${inBook ? "★ 已在生词本" : "☆ 加入生词本"}</button>
      </div>
      ${(d.sentences || []).length ? `<div class="block-title">📖 例句</div>` +
        d.sentences.slice(0, 5).map(s => `
          <div class="ex-item">
            <button class="ex-play" title="朗读例句">🔊</button>
            <div class="ex-en">${highlight(s.en, d.word)}</div>
            ${s.cn ? `<div class="ex-cn">${esc(s.cn)}</div>` : ""}
          </div>`).join("") : ""}
      ${(d.phrases || []).length ? `<div class="block-title" style="margin-top:14px">🔗 短语搭配</div>
        <div class="tag-row">${d.phrases.slice(0, 12).map(p =>
          `<span class="tag"><b>${esc(p.p)}</b> ${esc(p.t || "")}</span>`).join("")}</div>` : ""}
      ${(d.synos || []).length || (d.rels || []).length ? `<div class="block-title" style="margin-top:14px">🧩 同近义 & 词形</div>
        ${(d.synos || []).map(s => `<div class="syn-line">同近义 <b>${esc(s.tran)}</b>${s.words && s.words.length ? " ：" + esc(s.words.slice(0, 5).join("、")) : ""}</div>`).join("")}
        ${(d.rels || []).map(r => `<div class="syn-line">词形 <b>${esc(r.word)}</b>${r.tran ? " " + esc(r.tran) : ""}</div>`).join("")}` : ""}
    `;
    $("modalContent").querySelectorAll(".ex-play").forEach((b, i) => {
      b.onclick = () => speakText(d.sentences[i].en, "us", 1.0);
    });
  } catch (e) {
    $("modalContent").innerHTML = '<p class="muted">加载失败</p>';
  }
}

async function toggleBookFromModal(id, inBook) {
  try {
    if (inBook) await api("/api/wordbook/remove", { method: "POST", body: { word_id: id } });
    else await api("/api/wordbook/add", { method: "POST", body: { word_id: id } });
    await loadBookData();
    updateStarBtn();
    closeModal();
    toast(inBook ? "已移出生词本" : "已加入生词本 ★");
  } catch (e) { toast(e.message, "error"); }
}

function closeModal() { $("modal").classList.add("hidden"); }

/* ---------------- 测验 ---------------- */
async function newQuiz() {
  QUIZ.type = $("quizType").value;
  QUIZ.scope = $("quizScope").value;
  let pool = [];
  // 测验跟随当前所选词库
  const bq = CUR_BOOK ? "&book=" + encodeURIComponent(CUR_BOOK) : "";
  if (QUIZ.scope === "book") {
    pool = BOOK.map(w => w);
  } else if (QUIZ.scope === "learned") {
    const ids = Object.keys(PROGRESS);
    const all = await api("/api/words?limit=200" + bq);
    const map = new Map(all.words.map(w => [String(w.id), w]));
    pool = ids.map(id => map.get(id)).filter(Boolean);
    if (pool.length < 4) {
      const more = await api("/api/words?limit=200&offset=200" + bq);
      pool = pool.concat(more.words);
    }
  } else {
    const all = await api("/api/words?limit=200" + bq);
    pool = all.words;
  }
  if (!pool.length) { toast("当前范围没有可用单词", "error"); return; }
  // 打乱
  for (let i = pool.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [pool[i], pool[j]] = [pool[j], pool[i]];
  }
  QUIZ.list = pool.slice(0, 10);
  QUIZ.idx = 0;
  renderQuiz();
}

function renderQuiz() {
  if (!QUIZ.list.length) return;
  const w = QUIZ.list[QUIZ.idx];
  QUIZ.answered = false;
  $("quizProgress").textContent = `第 ${QUIZ.idx + 1} / ${QUIZ.list.length} 题`;
  $("quizFeedback").textContent = "";
  $("quizFeedback").className = "quiz-feedback";
  $("quizNextBtn").classList.add("hidden");
  $("quizOptions").innerHTML = "";
  $("quizInputWrap").classList.add("hidden");

  if (QUIZ.type === "listen") {
    $("quizPrompt").innerHTML = `<button class="sound-btn" data-act="speakWord" data-word="${esc(w.word)}" data-accent="us">🔊 点击播放</button>`;
    // 从候选池中挑 3 个干扰项（不足时用词库前若干词补齐）
    const opts = [w];
    const distractors = QUIZ.list.filter(x => x.id !== w.id);
    for (let i = 0; i < distractors.length && opts.length < 4; i++) opts.push(distractors[i]);
    if (opts.length < 4) {
      const extra = ALL_WORDS.filter(x => !opts.find(o => o.id === x.id));
      for (let i = 0; i < extra.length && opts.length < 4; i++) opts.push(extra[i]);
    }
    for (let k = opts.length - 1; k > 0; k--) {
      const j = Math.floor(Math.random() * (k + 1));
      [opts[k], opts[j]] = [opts[j], opts[k]];
    }
    $("quizOptions").innerHTML = opts.map(o =>
      `<button class="quiz-opt" data-id="${o.id}" data-act="answerQuiz">${esc(o.meaning || "")}</button>`).join("");
  } else {
    $("quizPrompt").textContent = w.meaning || "";
    $("quizInputWrap").classList.remove("hidden");
    $("quizInput").value = "";
  }
}

function answerQuiz(id, el) {
  if (QUIZ.answered) return;
  QUIZ.answered = true;
  const w = QUIZ.list[QUIZ.idx];
  const fb = $("quizFeedback");
  document.querySelectorAll(".quiz-opt").forEach(b => b.disabled = true);
  if (Number(id) === Number(w.id)) {
    el.classList.add("right");
    fb.className = "quiz-feedback ok";
    fb.textContent = "✅ 正确！" + w.word;
    speakWord(w.word, "us");
  } else {
    el.classList.add("wrong");
    fb.className = "quiz-feedback err";
    fb.textContent = "❌ 正确答案：" + w.word + "（" + (w.meaning || "") + "）";
    const right = document.querySelector(`.quiz-opt[data-id="${w.id}"]`);
    if (right) right.classList.add("right");
  }
  $("quizNextBtn").classList.remove("hidden");
}

function submitSpell() {
  if (QUIZ.answered) return;
  QUIZ.answered = true;
  const w = QUIZ.list[QUIZ.idx];
  const val = ($("quizInput").value || "").trim();
  const fb = $("quizFeedback");
  if (val.toLowerCase() === w.word.toLowerCase()) {
    fb.className = "quiz-feedback ok";
    fb.textContent = "✅ 拼写正确！" + w.word;
    speakWord(w.word, "us");
  } else {
    fb.className = "quiz-feedback err";
    fb.textContent = "❌ 拼写错误，正确答案：" + w.word;
  }
  $("quizNextBtn").classList.remove("hidden");
}

function nextQuiz() {
  if (QUIZ.idx < QUIZ.list.length - 1) { QUIZ.idx++; renderQuiz(); }
  else { toast("本轮测验完成 🎉", "ok"); newQuiz(); }
}

/* ---------------- 统计 ---------------- */
async function loadStats() {
  try {
    const q = CUR_BOOK ? "?book=" + encodeURIComponent(CUR_BOOK) : "";
    const d = await api("/api/stats" + q);
    const s = d.stats;
    const set = (id, v) => $(id).textContent = v;
    set("statTotal", s.total); set("statLearned", s.learned); set("statMastered", s.mastered);
    set("statDue", s.due); set("statReviews", s.reviews); set("statStreak", s.streak);
    set("miniTotal", s.total); set("miniLearned", s.learned);
    set("miniMastered", s.mastered); set("miniDue", s.due);
    set("miniRate", s.mastery_rate + "%");
    $("dueCount").textContent = s.due ? "(" + s.due + ")" : "";
    // 侧栏标题注明当前词库口径
    const miniLbl = document.querySelector(".study-side .mini-stat span");
    const hint = $("bookPickerCur");
    if (hint) hint.textContent = CUR_BOOK_NAME;

    const again = s.learned - s.mastered - s.familiar;
    const pct = (n) => (s.total ? (n / s.total * 100) + "%" : "0%");
    $("distMastered").style.width = pct(s.mastered);
    $("distFamiliar").style.width = pct(s.familiar);
    $("distAgain").style.width = pct(again);
    $("distNew").style.width = pct(s.unlearned);
    set("distMasteredVal", s.mastered); set("distFamiliarVal", s.familiar);
    set("distAgainVal", again); set("distNewVal", s.unlearned);
    $("masteryText").textContent = s.mastery_rate + "%";
    $("masteryRing").style.setProperty("--p", s.mastery_rate + "%");

    $("goalText").textContent = s.today + " / " + s.goal;
    $("goalFill").style.width = s.today_rate + "%";
    $("streakNum").textContent = s.streak;

    // 分词库明细
    if (s.by_book) renderBookStats(s.by_book);
    if (s.books && !BOOKS.length) { BOOKS = s.books; renderBookTabs(); }
    renderStatsBookFilter();

    drawTrend(s.trend);
    loadHeatmap();
  } catch (err) { /* 忽略 */ }
}

function drawTrend(trend) {
  const box = $("trendChart");
  if (!box) return;
  const data = trend || [];
  const max = Math.max(1, ...data.map(d => d.count));
  // 用 DOM 柱状图渲染：不依赖 canvas，兼容性最佳且随主题自适应
  // 高度用绝对像素计算，避免百分比在隐藏容器中解析失败
  const MAXH = 132;
  const grid = '<div class="trend-grid">' +
    [0.25, 0.5, 0.75, 1].map(r => `<i style="bottom:${Math.round(r * MAXH)}px"></i>`).join('') +
    '</div>';
  box.innerHTML = grid + data.map(d => {
    const h = d.count ? Math.max(8, Math.round(d.count / max * MAXH)) : 3;
    return `<div class="trend-col" title="${d.day}：${d.count} 词">
      <div class="trend-bar" style="height:${h}px">
        <span class="trend-val">${d.count || ""}</span>
      </div>
    </div>`;
  }).join("");
  const ax = $("trendAxis");
  if (ax) ax.innerHTML = data.map(d => `<span>${d.day.slice(5)}</span>`).join("");
}

async function loadHeatmap() {
  try {
    const d = await api("/api/heatmap?days=60");
    const items = d.items || [];
    const map = new Map(items.map(i => [i.day, i.count]));
    const box = $("heatmap");
    let html = "";
    const today = new Date();
    for (let i = 59; i >= 0; i--) {
      const dt = new Date(today.getTime() - i * 86400000);
      const key = dt.toISOString().slice(0, 10);
      const n = map.get(key) || 0;
      const lv = n === 0 ? "" : n < 5 ? " l1" : n < 15 ? " l2" : n < 30 ? " l3" : " l4";
      html += `<div class="hm-cell${lv}" title="${key}: ${n} 词"></div>`;
    }
    box.innerHTML = html;
  } catch (e) { }
}

async function editGoal() {
  const cur = $("goalText").textContent.split("/")[1] || "20";
  const v = prompt("设置每日学习目标（词数）", cur.trim());
  if (!v) return;
  const n = parseInt(v, 10);
  if (!n || n < 5) { toast("请输入不小于 5 的数字", "error"); return; }
  try {
    await api("/api/settings", { method: "POST", body: { daily_goal: n } });
    loadStats();
    toast("目标已更新为 " + n + " 词/天");
  } catch (e) { toast(e.message, "error"); }
}

async function resetProgress() {
  if (!confirm("确定要清空全部学习进度吗？此操作不可恢复。")) return;
  try {
    await api("/api/reset_progress", { method: "POST" });
    PROGRESS = {};
    DETAIL_CACHE = {};
    setMode(MODE);
    loadStats();
    toast("学习进度已重置");
  } catch (err) { toast(err.message, "error"); }
}

/* ---------------- 管理后台 ---------------- */
async function loadAdmin() {
  try {
    const d = await api("/api/admin/users");
    $("adminUserCount").textContent = d.total_users;
    $("adminWordTotal").textContent = d.word_total;
    const todayTotal = d.users.reduce((a, u) => a + (u.stats.today || 0), 0);
    $("adminTodayTotal").textContent = todayTotal;
    $("adminTableBody").innerHTML = d.users.map(u => `
      <tr>
        <td>${u.id}</td>
        <td><b>${esc(u.username)}</b></td>
        <td>${u.is_admin ? '<span class="badge admin">管理员</span>' : '<span class="badge user">用户</span>'}</td>
        <td>${u.stats.learned}</td>
        <td>${u.stats.mastered}</td>
        <td>${u.stats.due}</td>
        <td>${u.stats.wordbook}</td>
        <td>${u.stats.today}</td>
        <td><b class="blue">${u.stats.mastery_rate}%</b></td>
        <td>${esc(u.last_active_txt)}</td>
        <td><button class="bc-btn" data-act="viewUserDetail" data-id="${u.id}" data-username="${esc(u.username)}">详情</button></td>
      </tr>`).join("");
  } catch (err) { toast(err.message, "error"); }
}

async function viewUserDetail(uid, username) {
  try {
    const d = await api("/api/admin/user_detail?user_id=" + uid);
    $("adminDetail").style.display = "";
    $("detailTitle").textContent = username + " 的学习详情";
    const s = d.stats;
    $("detailStats").innerHTML = `
      <div class="dstat"><b>${s.total}</b><span>词库总量</span></div>
      <div class="dstat"><b>${s.learned}</b><span>已学习</span></div>
      <div class="dstat"><b class="green">${s.mastered}</b><span>已认识</span></div>
      <div class="dstat"><b>${s.familiar}</b><span>模糊</span></div>
      <div class="dstat"><b>${d.wordbook}</b><span>生词本</span></div>
      <div class="dstat"><b>${s.today}</b><span>今日学习</span></div>
      <div class="dstat"><b class="blue">${s.mastery_rate}%</b><span>掌握率</span></div>`;
    const label = { 2: "✅ 认识", 1: "😕 模糊", 0: "⏭ 未掌握" };
    $("detailList").innerHTML = d.details.length
      ? d.details.map(x => `<div class="drow">
          <span class="dw">${esc(x.word)}</span>
          <span class="dm">${esc(x.meaning)}</span>
          <span class="ds">${label[x.status]}</span>
          <span class="dt">${x.review_count}次 · ${esc(x.updated_at)}</span>
        </div>`).join("")
      : '<p class="muted">该用户还没有学习记录</p>';
    $("adminDetail").scrollIntoView({ behavior: "smooth" });
  } catch (err) { toast(err.message, "error"); }
}
function closeDetail() { $("adminDetail").style.display = "none"; }

/* ---------------- 键盘快捷键 ---------------- */
document.addEventListener("keydown", (e) => {
  if ($("app").classList.contains("hidden")) return;
  if (["INPUT", "TEXTAREA", "SELECT"].includes(document.activeElement.tagName)) return;
  if (!$("modal").classList.contains("hidden")) {
    if (e.key === "Escape") closeModal();
    return;
  }
  if ($("view-study").style.display === "none") return;
  if (e.key === " ") { e.preventDefault(); flipCard(); }
  else if (e.key === "1") markWord(2);
  else if (e.key === "2") markWord(1);
  else if (e.key === "3") markWord(0);
  else if (e.key === "ArrowRight") nextWord();
  else if (e.key === "ArrowLeft") prevWord();
});

/* ---------------- 事件委托：交互统一走 data-act ----------------
 * 为什么不再用 onclick="fn('${esc(x)}')"：
 *   HTML 属性中的实体是在 JS 解析**之前**被浏览器解码的。esc() 把单引号
 *   转成 &#39; 只是文本层转义，浏览器解码后仍然是 ' —— 于是
 *     onclick="viewUserDetail(1, '&#39;);恶意代码//')"
 *   会变成一段可执行的注入代码（注册接口曾允许任意字符的用户名，
 *   管理员在后台点「详情」即触发，可直接以管理员身份调用接口）。
 *   改为 data-* 属性后，数据只作为字符串值传递，永远不进入 JS 源码，
 *   顺带让 CSP 的 script-src 可以去掉 'unsafe-inline'。
 */
const ACTIONS = {
  /* 视图 / 模式 */
  showView: (el) => showView(el.dataset.arg),
  setMode: (el) => setMode(el.dataset.arg),
  switchBook: (el) => switchBook(el.dataset.bookId),
  switchAuth: (el) => switchAuth(el.dataset.arg),
  toggleTheme: () => toggleTheme(),
  logout: () => logout(),
  studyBookMode: () => { showView("study"); setMode("book"); },
  /* 卡片 */
  flipCard: (el, ev) => flipCard(ev),
  togglePhonetic: () => togglePhonetic(),
  toggleStar: (el, ev) => toggleStar(ev),
  markWord: (el, ev) => markWord(Number(el.dataset.arg), ev),
  prevWord: () => prevWord(),
  nextWord: () => nextWord(),
  editGoal: () => editGoal(),
  /* 发音 */
  speakCard: (el) => speakWordWithFeedback($("cardWord").textContent, el.dataset.accent),
  speakWord: (el) => speakWord(el.dataset.word, el.dataset.accent),
  speakSlow: (el) => speakText(el.dataset.t, "us", 0.5, false),
  speakExample: (el) => speakText(el.dataset.t, "us", 1.0),
  /* 跟读 */
  startRecording: () => startRecording(),
  playRecording: () => playRecording(),
  scorePronunciation: () => scorePronunciation(),
  /* 生词本 */
  renderBook: () => renderBook(),
  exportBook: () => exportBook(),
  showWordDetail: (el) => showWordDetail(Number(el.dataset.id)),
  removeBook: (el) => removeBook(Number(el.dataset.id)),
  toggleBookFromModal: (el) => toggleBookFromModal(Number(el.dataset.id), el.dataset.inbook === "1"),
  /* 测验 */
  newQuiz: () => newQuiz(),
  submitSpell: () => submitSpell(),
  nextQuiz: () => nextQuiz(),
  answerQuiz: (el) => answerQuiz(Number(el.dataset.id), el),
  enterSubmitSpell: (el, ev) => {
    if (ev.key !== "Enter") return;
    ev.preventDefault();
    submitSpell();
  },
  /* 统计 / 管理 */
  resetProgress: () => resetProgress(),
  loadAdmin: () => loadAdmin(),
  closeDetail: () => closeDetail(),
  viewUserDetail: (el) => viewUserDetail(Number(el.dataset.id), el.dataset.username),
  /* 表单 */
  doLogin: (el, ev) => doLogin(ev),
  doRegister: (el, ev) => doRegister(ev),
  /* 图形验证码 */
  refreshCaptcha: () => refreshCaptcha(),
  /* 忘记密码 */
  openForgot: () => openForgot(),
  closeForgot: () => closeForgot(),
  pickChannel: (el) => pickChannel(el.dataset.arg),
  sendResetCode: () => sendResetCode(),
  verifyResetCode: () => verifyResetCode(),
  confirmReset: () => confirmReset(),
  /* 账号设置 */
  openSettings: () => openSettings(),
  saveContact: (el) => saveContact(el.dataset.arg),
  changePassword: () => changePassword(),
  /* 弹窗 */
  closeModal: () => closeModal(),
};

/** 找到事件源所属的 data-act 元素 */
function actTarget(ev) {
  const t = ev.target;
  if (!t || !t.closest) return null;
  return t.closest("[data-act]");
}

function runAction(el, ev) {
  const fn = el && el.dataset ? ACTIONS[el.dataset.act] : null;
  if (!fn) return;
  fn(el, ev);
}

document.addEventListener("click", (ev) => {
  const el = actTarget(ev);
  if (!el) return;
  // 表单本身带 data-act 时，表单的提交要交给 submit 事件处理；
  // 这里必须跳过，否则点一下「登录」会同时触发 click 与 submit，登录两次。
  if (el.tagName === "FORM") return;
  runAction(el, ev);
});

document.addEventListener("submit", (ev) => {
  const el = actTarget(ev);
  if (!el) return;
  ev.preventDefault();
  runAction(el, ev);
});

// input / change / keydown 只认「事件源自己」上的 data-act。
// 否则输入框里打字会冒泡到外层表单的 data-act 上，
// 表现为每敲一个字就提交一次登录 / 重新加载一次测验。
document.addEventListener("input", (ev) => {
  const t = ev.target;
  if (!t || !t.matches || !t.matches("[data-act]")) return;
  runAction(t, ev);
});

document.addEventListener("change", (ev) => {
  const t = ev.target;
  if (!t || !t.matches || !t.matches("[data-act]")) return;
  runAction(t, ev);
});

document.addEventListener("keydown", (ev) => {
  const t = ev.target;
  if (!t || !t.matches || !t.matches("[data-act]")) return;
  runAction(t, ev);
});

/* 切到后台 / 关闭页面时结算学习时长，避免最后一段没记上 */
document.addEventListener("visibilitychange", () => { flushTimer(true); });
window.addEventListener("pagehide", () => { flushTimer(true); });

document.addEventListener("click", (e) => {
  if (!e.target.closest(".search-wrap")) closeSearchPanel();
});
document.addEventListener("DOMContentLoaded", () => {
  $("globalSearch").addEventListener("input", onSearchInput);
  $("globalSearch").addEventListener("keydown", (e) => {
    if (e.key === "Enter") {
      const first = $("searchPanel").querySelector(".search-item");
      if (first) { showWordDetail(Number(first.dataset.id)); closeSearchPanel(); }
    }
    if (e.key === "Escape") closeSearchPanel();
  });
  window.addEventListener("resize", () => {
    if ($("view-stats").style.display !== "none") drawTrend();
    syncBottomSpacer();
  });
});

init();
