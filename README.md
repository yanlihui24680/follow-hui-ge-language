# 跟着辉哥学外语

> **背单词练口语，跟读发音自动打分，永久免费零广告，十一词库功能全。**

一个零依赖、可私有部署的英语单词学习平台。11 个词库 / 67,477 词，
覆盖音标释义、例句、短语搭配、同近义词与同根词形；跟读录音在**浏览器本地**
完成声学评分，录音不上传服务器。

**在线体验**：<https://113.44.234.166/>

![桌面端界面](docs/images/screenshot-desktop.png)

---

## 目录

- [功能特性](#功能特性)
- [界面预览](#界面预览)
- [技术栈](#技术栈)
- [快速开始](#快速开始)
- [生产部署](#生产部署)
- [项目结构](#项目结构)
- [测试](#测试)
- [安全设计](#安全设计)
- [常见问题](#常见问题)
- [许可与致谢](#许可与致谢)

---

## 功能特性

### 学习

| 能力 | 说明 |
|---|---|
| **11 个词库** | 四六级、考研、专四专八、高考、雅思、托福、GRE、SAT、GMAT、商务英语、初高中，共 67,477 词，**各库进度完全独立** |
| **音标 + 释义 + 例句** | 美英双音标、词性与中文释义、例句（附中文翻译）、短语搭配、同近义词、同根词形 |
| **四种学习模式** | 新词 / 到期复习 / 弱词 / 生词本 |
| **SRS 间隔重复** | 自研调度：熟练度分三档，到期时间按复习次数与正确率递增，弱词自动进入优先队列 |
| **跟读自动评分** | 录音后浏览器本地做声学分析（Otsu 静音判定 + FFT 频谱 + 倒谱形状比对），给出 0–100 分与四个维度明细。**录音不上传服务器** |
| **全局搜索** | 顶部搜索框，按单词或中文释义即时匹配，回车查看详情 |
| **随堂测验** | 听音选义 / 看义拼写两种题型，可选学习范围 |
| **学习统计** | 总览、近 7 日趋势、60 天打卡热力图、按词库拆分掌握率 |
| **学习计时** | 显示「本次 / 今日」学习时长，切走页面自动暂停并同步到服务端 |

### 账号

| 能力 | 说明 |
|---|---|
| **注册登录** | 用户名 2–30 字符（仅限文字、数字、`_`、`-`、`.`）；PBKDF2-HMAC-SHA256 / 12 万轮加盐存储 |
| **登录限流** | 同一账号连续输错 **5 次**密码后，后续登录必须先过图形验证码（服务端现画 SVG，校验一次即作废） |
| **忘记密码** | 三步流程：账号 + 渠道（安全邮箱 / 手机）→ 6 位验证码 → 设置新密码。重置后旧密码与全部会话立即失效 |
| **账号设置** | 绑定/更换邮箱与手机号、修改密码、查看学习时长，均需当前密码确认 |
| **每日励志语** | 登录页显示一句中英双语的励志语，每天换一句（同一天全站一致） |

### 工程

| 能力 | 说明 |
|---|---|
| **零第三方运行时依赖** | 后端只用 Python 标准库（`http.server` / `sqlite3` / `hashlib` / `smtplib`）；前端原生 JS，无框架、无构建步骤 |
| **零依赖 HTTPS** | Caddy 自动为裸 IP 签发 Let's Encrypt 短期证书（6 天）并自动续期 |
| **完整回归体系** | 285 项自动化测试：服务端端到端 + Chrome CDP + Playwright（WebKit / 真实 Chrome 双内核） |
| **安全加固** | CSP（`script-src 'self'`）、全站事件委托零内联属性、用户名字符白名单、图形验证码、HTTP 安全响应头 |

---

## 界面预览

| 学习页 | 单词详情 | 移动端 |
|---|---|---|
| ![学习页](docs/images/screenshot-study.png) | ![单词详情](docs/images/screenshot-word-detail.png) | ![移动端](docs/images/screenshot-mobile.png) |

---

## 技术栈

| 层 | 选型 |
|---|---|
| **后端** | Python 3.9+（开发环境 3.12），仅标准库：`http.server` + `sqlite3` + `hashlib` + `smtplib` + `secrets` |
| **可选依赖** | `edge-tts` —— 服务端 Neural 音色语音合成；未安装时自动降级到浏览器系统 TTS，站点其余功能不受影响 |
| **前端** | 原生 JavaScript / CSS，无框架无打包；`HTMLAudioElement` 播放、`MediaRecorder` 录音、`AudioContext` + FFT 做声学分析 |
| **数据库** | SQLite（WAL 模式），单文件、零运维 |
| **反向代理** | Caddy 2：自动 HTTPS（Let's Encrypt IP 短期证书）、HTTP→HTTPS 跳转、安全响应头、HTTP/2 + HTTP/3 |
| **进程管理** | systemd |
| **测试** | Python 标准库脚本 + Chrome DevTools Protocol + Playwright（WebKit 内核 / 真实 Chrome 内核） |

---

## 快速开始

### 环境要求

- Python 3.9 及以上（**无需 pip install**，主程序零依赖）
- 选装：`edge-tts`（服务端语音合成）
- 选装：Node.js + Playwright（仅跑浏览器端测试需要）

### 三步启动

```bash
# 1. 获取词库（约 155MB，分块断点续传 + 逐字节校验，多源自动回退）
bash deploy/fetch_books.sh

# 2. 导入数据库（自动复用原 id，学习进度不丢）
python3 import_words.py --all

# 3. 启动
python3 server.py 8001
```

浏览器打开 <http://127.0.0.1:8001/> 即可。

**首次启动**会自动建库并创建管理员账号 `admin`。若未配置 `CET6_ADMIN_PASS`
环境变量，服务会**随机生成**一个管理员口令并打印到启动日志（源码里不保留任何
默认口令，避免公开仓库等于没有密码）：

```
[init] 未配置 CET6_ADMIN_PASS，已为管理员账号 admin 生成随机口令：xxxx
```

请立刻把这个口令写进环境变量：

```bash
export CET6_ADMIN_PASS='你的口令'
export CET6_ADMIN_USER='admin'
export CET6_HOST='127.0.0.1'
```

### 开启服务端语音合成（可选）

```bash
pip3 install edge-tts
```

装不上也不影响使用，前端会自动回落到浏览器自带语音。

---

## 生产部署

推荐 **Caddy + systemd**：Caddy 负责 HTTPS、跳转与安全响应头，
Python 后端**只监听 127.0.0.1**，不对公网暴露。

```bash
# 一键重部署：传代码 → 写 systemd → 写 Caddyfile → 重启 → 自检
bash deploy/deploy.sh

# 改管理员密码（交互式，不回显，自动登录自检）
bash deploy/set_admin_password.sh
```

`deploy.sh` 的行为：

| 步骤 | 说明 |
|---|---|
| 上传代码 | 只传 `server.py` 等模块与 `static/`，**不传数据库与词库** |
| 导入词库 | 服务器本地执行 `import_words.py --all`，按 `word` 复用原 id，**学习进度不丢** |
| 写 systemd | `cet6-site.service`，`Restart=always`，`EnvironmentFile=/etc/cet6-site.env` |
| 写 Caddyfile | 从 `deploy/Caddyfile.tpl` 渲染，先 `caddy validate` 再重启，**配置不合法会中止部署** |
| 预热音频 | 后台跑 `prewarm_tts.py`，把全部单词的音频提前合成入库，避免首次发音等待 2 秒 |

### 服务器环境变量（`/etc/cet6-site.env`，权限 600）

| 变量 | 必填 | 说明 |
|---|---|---|
| `CET6_ADMIN_PASS` | 建议 | 管理员口令 |
| `CET6_ADMIN_USER` | 否 | 管理员账号名，默认 `admin` |
| `CET6_HOST` | **是** | 后端监听地址，**必须为 `127.0.0.1`**，否则会绕过 Caddy 直接暴露公网 |
| `CET6_SMTP_HOST` / `_PORT` / `_USER` / `_PASS` / `_FROM` | 否 | 配置后「忘记密码」的验证码走邮箱投递 |
| `CET6_SMS_WEBHOOK` | 否 | 配置后验证码走短信（POST JSON `{phone, text}`） |

> 未配置邮件 / 短信通道时，验证码会进入「管理员代发」模式：
> 保留在数据库里，由管理员在**管理后台 → 密码重置申请**中查看并转达。

### Caddyfile 要点

```caddyfile
{
    default_sni __SERVER_IP__      # 裸 IP 访问客户端不发 SNI，不设则握手报 internal error
}
__SERVER_IP__ {
    tls {
        issuer acme {
            profile shortlived           # IP 证书必须用短期 profile（有效期 6 天）
            disable_tlsalpn_challenge    # IP 证书仅支持 HTTP-01 挑战
        }
    }
    header {
        Strict-Transport-Security "max-age=31536000"
        X-Content-Type-Options "nosniff"
        X-Frame-Options "DENY"
        Referrer-Policy "strict-origin-when-cross-origin"
        Permissions-Policy "microphone=(self), camera=(), geolocation=(), payment=(), usb=()"
        Cross-Origin-Opener-Policy "same-origin"
        Cross-Origin-Resource-Policy "same-origin"
        Content-Security-Policy "default-src 'self'; script-src 'self'; ..."
        -Server
    }
    reverse_proxy 127.0.0.1:8002
}
```

---

## 项目结构

```
cet6-site/
├── server.py                 # 后端主程序（1320 行）：HTTP 路由、鉴权、SQLite、SRS、多词库
├── sec_module.py             # 安全模块（362 行）：登录限流、图形验证码、每日励志语、验证码投递
├── tts_module.py             # 服务端语音合成调度（325 行）：worker 池 + 内存 LRU + 磁盘缓存
├── tts_worker.py             # edge-tts 合成子进程
├── prewarm_tts.py            # 音频批量预热（断点续跑 + 高并发）
├── import_words.py           # JSONL → SQLite 导入（多词库 + id 复用，可重跑）
├── words_data.py             # 人工精校高频词
├── quotes_data.py            # 每日励志语库（36 条中英双语）
├── verify_books.py           # 词库文件完整性校验
├── static/
│   ├── index.html            # SPA 骨架（503 行）
│   ├── app.js                # 全部前端逻辑（2116 行）
│   ├── pronun.js             # 跟读声学评分引擎（670 行：Otsu + FFT + 倒谱）
│   └── style.css             # 响应式样式 + 深浅主题（814 行）
├── docs/                     # 项目规范 / 代码说明 / 使用说明 / 词库来源（四份文档）
├── deploy/                   # 一键部署、Caddyfile 模板、systemd 单元、词库下载脚本
└── data/                     # 运行期数据（不入库，见 data/README.md）
```

代码规模：后端 2,072 行 · 前端 4,103 行 · 工具脚本 844 行 · 测试 2,558 行。

---

## 测试

```bash
# 服务端端到端（临时库 + 进程内启动，不碰正式数据）
python3 test_e2e2.py           # 46 项  主回归
python3 test_tts.py <BASE>     # 13 项  TTS 专项（含并发一致性）
python3 test_books_api.py <BASE>  # 43 项  多词库 API
python3 test_newfeat.py        # 58 项  新增功能后端专项

# 浏览器端（Node.js + Playwright / Chrome CDP）
node test_pronun.mjs           # 42 项  跟读自动评分
node test_tts_latency.mjs      # 18 项  发音延迟
node test_ios_compat.mjs       # 24 项  iOS Safari 兼容性（WebKit 内核）
node test_security.mjs         # 38 项  安全专项
node test_newui.mjs            # 49 项  新增功能 UI（iOS + 安卓双内核）
```

合计 **285 项**。运行浏览器端测试需要：

```bash
npm install --registry=https://registry.npmmirror.com playwright
PLAYWRIGHT_DOWNLOAD_HOST=https://cdn.npmmirror.com/binaries/playwright npx playwright install webkit
```

**为什么 iOS 必须用 WebKernel 测**：Chrome 与 Safari 在「命中测试」和
`backface-visibility` 上行为不同，iPhone 独有的问题在 Chrome 上完全测不出来。

更详细的测试说明见 [`docs/02-程序代码说明.md`](docs/02-程序代码说明.md) §七。

---

## 安全设计

| 面向 | 措施 |
|---|---|
| **注入** | 全站零内联事件属性，统一 `data-act` + 事件委托；数据只作为属性值传递，永不进入 JS 源码；服务端用户名字符白名单 |
| **暴力破解** | 同账号连续 5 次失败强制图形验证码；IP 级兜底阈值与临时封禁；计数只存内存，带时间窗 |
| **会话** | HttpOnly + SameSite=Lax Cookie；改密 / 重置密码立即踢掉全部会话 |
| **口令** | PBKDF2-HMAC-SHA256 / 12 万轮 / 每账号独立随机盐；恒定时间比较；源码中无默认口令 |
| **传输** | 全站 HTTPS；80 / 8001 端口强制跳转；HTTP/2 + HTTP/3 |
| **响应头** | CSP（`script-src 'self'`）、`X-Frame-Options: DENY`、`nosniff`、Referrer-Policy、Permissions-Policy、COOP / CORP；`Server` 头不暴露运行环境 |
| **数据** | 数据库、音频缓存、词库原始文件全部不入库；录音不上传服务器；跟读评分在浏览器本地完成 |

---

## 常见问题

**Q：跟读评分准不准？**
用浏览器本地声学分析：Otsu 类间方差自动定阈切分静音（固定比例门限在有环境噪声时会失效），
FFT 取频谱，比较倒谱形状判断变速，谱质心抬升识别噪声。
自洽性表现为「标准音自评 ≥ 90 分」，变速会被识别并扣分。

**Q：为什么不用云端语音识别？**
`SpeechRecognition` 需要把音频送到 Google 识别服务器，国内网络不可用，表现为「点了没反应」。
改为本地分析后，**所有主流浏览器都能用**，且录音不出设备。

**Q：手机端发音没声音？**
发音由服务端合成（Neural 音色），Android Chrome 的系统 TTS 常出现「点了没声音」，
因此服务端 TTS 是必选兜底。iOS 还要求 `play()` 必须在用户手势的同一任务内调用，
前端为此预建热元素池，在点击瞬间同步播放。

**Q：可以加自己的词库吗？**
可以。把 JSONL 放进 `data/books/`，格式参考上游仓库，
然后 `python3 import_words.py --all`，脚本按 `word` 复用原 id，学习进度不丢。

**Q：为什么仓库里没有词库文件？**
词库约 155MB，且来自公开上游仓库。`bash deploy/fetch_books.sh` 可一键复现，
下载过程分块断点续传并逐字节校验。

---

## 许可与致谢

- **本项目源码**：MIT License，见 [`LICENSE`](LICENSE)
- **词库数据**：[KyleBing/english-vocabulary](https://github.com/KyleBing/english-vocabulary)（BSD-3-Clause），
  更早的词条整理自 [kajweb/dict](https://github.com/kajweb/dict)。详见 [`NOTICE`](NOTICE) 与 [`docs/04-词库数据来源说明.md`](docs/04-词库数据来源说明.md)
- **语音合成**：[edge-tts](https://github.com/rany2/edge-tts)（MIT），封装的微软 Edge 在线 TTS 接口，**免费但非官方**
- **单词兜底发音**：[有道词典](https://dict.youdao.com/dictvoice) 的 MP3 接口，免费非官方，仅作第三层兜底
- **HTTPS 证书**：Let's Encrypt（Caddy 自动申请与续期）

---

## 文档

| 文档 | 内容 |
|---|---|
| [`docs/01-项目规范提示词.md`](docs/01-项目规范提示词.md) | 产品定位、功能规格、API 规格、部署规格、质量门槛、已知坑位清单 |
| [`docs/02-程序代码说明.md`](docs/02-程序代码说明.md) | 逐模块代码说明、部署脚本、测试说明、坑位与代码对照表 |
| [`docs/03-网站使用说明.md`](docs/03-网站使用说明.md) | 面向使用者的操作手册（含 iPhone / Mac 与安卓说明） |
| [`docs/04-词库数据来源说明.md`](docs/04-词库数据来源说明.md) | 词库来源、许可与合规说明 |

---

<p align="center">
  <sub>跟着辉哥学外语 · 背单词练口语，跟读发音自动打分，永久免费零广告，十一词库功能全。</sub>
</p>
