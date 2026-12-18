# -*- coding: utf-8 -*-
"""安全模块：登录限流、图形验证码、每日励志语、验证码投递。

零依赖（只用标准库），与 server.py 解耦；server.py 通过
``import sec_module`` 使用，导入失败时降级为「不启用图形验证码」，
不影响站点其余功能。

主要能力
--------
1. **登录限流**：同一 (IP, 用户名) 连续输错密码达 ``LOGIN_FAIL_MAX`` 次后，
   该账号后续登录必须先通过图形验证码；同一 IP 累计失败更多时，全站登录都要
   验证码；再多则临时封禁该 IP。所有计数带时间窗，过期自动失效。
2. **图形验证码**：服务端用 SVG 现画（4 位字符 + 干扰线 + 噪点），不引入
   Pillow 之类的依赖。验证码只存在内存里，带 id 与过期时间，
   校验一次即作废（防重放）。
3. **每日励志语**：按日期取种子，同一天全站一致。
4. **验证码投递**：可插拔通道 —— SMTP 邮箱 → 短信 webhook → 管理员代发。
   三种都没有配置时，验证码留在数据库里，由管理员在后台查看并转达。
"""
import hashlib
import os
import secrets
import smtplib
import ssl
import threading
import time
import urllib.request
from email.mime.text import MIMEText

try:
    import quotes_data
except Exception:  # pragma: no cover
    quotes_data = None

# ---------------- 可调参数 ----------------
LOGIN_FAIL_MAX = 5          # (IP,用户名) 连续失败多少次后要验证码
LOGIN_FAIL_WINDOW = 15 * 60 # 失败计数有效期（秒）
# IP 级兜底阈值刻意放得高：移动运营商的 CGNAT 会让很多用户共用同一个出口 IP，
# 阈值太低会导致一个用户输错密码，把同一网络下的所有人都逼到验证码。
# 主防线是「按 (IP,用户名)」的 5 次阈值；IP 级只用于兜住「换用户名挨个试」的情况。
IP_FAIL_MAX = 50            # 单 IP 累计失败达此数 → 该 IP 所有账号都要验证码
IP_FAIL_WINDOW = 30 * 60    # IP 级计数有效期（秒）
IP_BLOCK_MAX = 100          # 单 IP 累计失败达此数 → 临时封禁
IP_BLOCK_WINDOW = 10 * 60   # 封禁时长（秒）
CAPTCHA_TTL = 300           # 图形验证码有效期（秒）
CAPTCHA_MAX = 2000          # 内存中最多保留的图形验证码个数
CAPTCHA_LEN = 4             # 图形验证码位数

# 验证码（重置密码用）
RESET_TTL = 600             # 重置验证码有效期（秒）
RESET_MAX_PER_HOUR = 5      # 同一账号每小时最多申请次数
RESET_MAX_ATTEMPTS = 5      # 同一验证码最多试错次数

_LOCK = threading.Lock()
_FAILS = {}     # "ip|user" -> [次数, 最后失败时间戳]
_IP_FAILS = {}  # ip -> [次数, 最后失败时间戳, 封禁截止时间戳]
_CAPTCHAS = {}  # captcha_id -> [验证码, 过期时间戳]

# 去掉易混字符：0/O、1/I/L、2/Z 不放（手机上手写辨认太痛苦）
_ALPHABET = "3456789ABCDEFGHJKMNPQRSTUVWXYZ"


# ---------------- 失败计数 ----------------
def _sweep(now):
    """清掉过期计数，防止字典无限增长。"""
    for k in [k for k, v in _FAILS.items() if now - v[1] > LOGIN_FAIL_WINDOW]:
        _FAILS.pop(k, None)
    for k in [k for k, v in _IP_FAILS.items() if now - v[1] > IP_FAIL_WINDOW]:
        _IP_FAILS.pop(k, None)
    for k in [k for k, v in _CAPTCHAS.items() if v[1] < now]:
        _CAPTCHAS.pop(k, None)


def _key(ip, username):
    return "%s|%s" % (ip or "-", (username or "").lower())


def fail_count(ip, username):
    """该 (IP,用户名) 当前有效窗口内的连续失败次数。"""
    now = int(time.time())
    with _LOCK:
        _sweep(now)
        v = _FAILS.get(_key(ip, username))
        if not v:
            return 0
        if now - v[1] > LOGIN_FAIL_WINDOW:
            return 0
        return v[0]


def note_fail(ip, username):
    """记一次失败，返回该 (IP,用户名) 的累计失败次数。"""
    now = int(time.time())
    with _LOCK:
        _sweep(now)
        k = _key(ip, username)
        v = _FAILS.get(k)
        if not v or now - v[1] > LOGIN_FAIL_WINDOW:
            v = [0, 0]
        v[0] += 1
        v[1] = now
        _FAILS[k] = v
        iv = _IP_FAILS.get(ip)
        if not iv:
            iv = [0, 0, 0]
        iv[0] += 1
        iv[1] = now
        _IP_FAILS[ip] = iv
        return v[0]


def clear_fail(ip, username):
    """登录成功后清零计数。"""
    with _LOCK:
        _FAILS.pop(_key(ip, username), None)


def clear_all_fails(ip=None, username=None):
    """清除失败计数（管理员手动放行误锁用户）。

    ip 与 username 都不给 → 全清；只给一个 → 只清对应的那部分。
    返回清除的条数。
    """
    with _LOCK:
        n = 0
        if ip and username:
            k = _key(ip, username)
            if k in _FAILS:
                _FAILS.pop(k)
                n += 1
            v = _IP_FAILS.get(ip)
            if v:
                v[0] = 0
                v[2] = 0
                n += 1
            return n
        if ip:
            for k in [k for k in _FAILS if k.startswith(ip + "|")]:
                _FAILS.pop(k)
                n += 1
            if ip in _IP_FAILS:
                _IP_FAILS[ip] = [0, 0, 0]
                n += 1
            return n
        if username:
            for k in [k for k in _FAILS if k.endswith("|" + username.lower())]:
                _FAILS.pop(k)
                n += 1
            return n
        n = len(_FAILS) + len(_IP_FAILS)
        _FAILS.clear()
        _IP_FAILS.clear()
        return n


def ip_fail_count(ip):
    now = int(time.time())
    with _LOCK:
        _sweep(now)
        v = _IP_FAILS.get(ip)
        if not v or now - v[1] > IP_FAIL_WINDOW:
            return 0
        return v[0]


def ip_blocked(ip):
    """该 IP 是否被临时封禁。"""
    now = int(time.time())
    with _LOCK:
        _sweep(now)
        v = _IP_FAILS.get(ip)
        if not v:
            return 0
        if v[2] > now:
            return v[2] - now
        return 0


def need_captcha(ip, username):
    """本次登录是否必须先过图形验证码。"""
    if ip_blocked(ip):
        return True
    if fail_count(ip, username) >= LOGIN_FAIL_MAX:
        return True
    if ip_fail_count(ip) >= IP_FAIL_MAX:
        return True
    return False


def failures_left(ip, username):
    """距离触发验证码还剩几次机会（不小于 0）。"""
    return max(0, LOGIN_FAIL_MAX - fail_count(ip, username))


# ---------------- 图形验证码 ----------------
def make_captcha_svg(code):
    """把验证码画成 SVG（服务端现画，无第三方依赖）。

    手机上要能看清，所以：字号大（30px）、底色浅、干扰线细而淡。
    """
    w, h = 168, 56
    p = ['<svg xmlns="http://www.w3.org/2000/svg" width="%d" height="%d" viewBox="0 0 %d %d" '
         'role="img" aria-label="图形验证码">' % (w, h, w, h)]
    p.append('<rect width="%d" height="%d" rx="8" fill="#f1f3fb"/>' % (w, h))
    # 干扰线
    for _ in range(4):
        x1, y1 = secrets.randbelow(w), secrets.randbelow(h)
        x2, y2 = secrets.randbelow(w), secrets.randbelow(h)
        c = "#%02x%02x%02x" % (secrets.randbelow(120) + 60, secrets.randbelow(120) + 60,
                               secrets.randbelow(140) + 60)
        p.append('<path d="M%d %d L%d %d" stroke="%s" stroke-width="1.2" fill="none" '
                 'opacity=".55"/>' % (x1, y1, x2, y2, c))
    # 字符
    step = (w - 24) / max(1, len(code))
    for i, ch in enumerate(code):
        x = 12 + step * i + step / 2
        y = h / 2 + secrets.randbelow(7) - 3
        rot = secrets.randbelow(26) - 13
        c = "#%02x%02x%02x" % (secrets.randbelow(110) + 40, secrets.randbelow(110) + 40,
                               secrets.randbelow(120) + 40)
        p.append('<text x="%.1f" y="%.1f" font-family="Georgia,serif" font-size="30" '
                 'font-weight="bold" fill="%s" text-anchor="middle" '
                 'transform="rotate(%d %.1f %.1f)">%s</text>' % (x, y, c, rot, x, y, ch))
    # 噪点
    for _ in range(26):
        p.append('<circle cx="%d" cy="%d" r="1" fill="#8b8fa6" opacity=".32"/>'
                 % (secrets.randbelow(w), secrets.randbelow(h)))
    p.append('</svg>')
    return "".join(p)


def new_captcha():
    """生成一个新的图形验证码，返回 (id, svg)。"""
    now = int(time.time())
    code = "".join(secrets.choice(_ALPHABET) for _ in range(CAPTCHA_LEN))
    cid = secrets.token_urlsafe(12)
    with _LOCK:
        _sweep(now)
        # 超过上限时丢最早的一条，避免内存无限增长
        if len(_CAPTCHAS) >= CAPTCHA_MAX:
            oldest = sorted(_CAPTCHAS.items(), key=lambda kv: kv[1][1])[:100]
            for k, _v in oldest:
                _CAPTCHAS.pop(k, None)
        _CAPTCHAS[cid] = [code, now + CAPTCHA_TTL]
    return cid, make_captcha_svg(code)


def check_captcha(cid, code):
    """校验图形验证码；无论成功失败都立即作废（防重放）。"""
    now = int(time.time())
    cid = (cid or "").strip()
    code = (code or "").strip().upper()
    if not cid or not code:
        return False
    with _LOCK:
        _sweep(now)
        v = _CAPTCHAS.pop(cid, None)
    if not v:
        return False
    if v[1] < now:
        return False
    return secrets.compare_digest(v[0].upper(), code)


# ---------------- 每日励志语 ----------------
def daily_quote(day_seed=None):
    """取当天的励志语，返回 {"en":..., "zh":..., "day":...}。"""
    day = day_seed or time.strftime("%Y-%m-%d")
    if quotes_data is None:
        return {"en": "Keep going!", "zh": "继续加油！", "day": day}
    en, zh = quotes_data.pick(day)
    return {"en": en, "zh": zh, "day": day}


# ---------------- 重置密码验证码投递 ----------------
SMTP_HOST = os.environ.get("CET6_SMTP_HOST", "")
SMTP_PORT = int(os.environ.get("CET6_SMTP_PORT", "465") or 465)
SMTP_USER = os.environ.get("CET6_SMTP_USER", "")
SMTP_PASS = os.environ.get("CET6_SMTP_PASS", "")
SMTP_FROM = os.environ.get("CET6_SMTP_FROM", "") or SMTP_USER
SMS_WEBHOOK = os.environ.get("CET6_SMS_WEBHOOK", "")
SITE_NAME = os.environ.get("CET6_SITE_NAME", "跟着辉哥学外语")


def delivery_channel():
    """当前可用的投递通道：email / sms / admin。"""
    if SMTP_HOST and SMTP_USER:
        return "email"
    if SMS_WEBHOOK:
        return "sms"
    return "admin"


def _send_email(to, subject, body):
    msg = MIMEText(body, "plain", "utf-8")
    msg["Subject"] = subject
    msg["From"] = SMTP_FROM
    msg["To"] = to
    ctx = ssl.create_default_context()
    if SMTP_PORT == 465:
        srv = smtplib.SMTP_SSL(SMTP_HOST, SMTP_PORT, timeout=15, context=ctx)
    else:
        srv = smtplib.SMTP(SMTP_HOST, SMTP_PORT, timeout=15)
        srv.starttls(context=ctx)
    try:
        if SMTP_USER:
            srv.login(SMTP_USER, SMTP_PASS)
        srv.sendmail(SMTP_FROM, [to], msg.as_string())
    finally:
        try:
            srv.quit()
        except Exception:
            pass
    return True


def _send_sms(phone, body):
    payload = b'{"phone":"' + phone.encode("utf-8") + b'","text":"' + \
        body.encode("utf-8") + b'"}'
    req = urllib.request.Request(SMS_WEBHOOK, data=payload,
                                 headers={"Content-Type": "application/json"})
    with urllib.request.urlopen(req, timeout=15) as r:
        return 200 <= r.status < 300


def deliver_code(channel, target, code, username=""):
    """把重置密码验证码送到用户绑定的渠道。

    返回 (ok: bool, how: str, detail: str)。how 为实际使用的通道：
    email / sms / admin（admin = 管理员代发兜底，验证码留在库里由管理员查看）。
    """
    text = ("【%s】密码重置验证码：%s，10 分钟内有效。若非本人操作请忽略。"
            % (SITE_NAME, code))
    try:
        if channel == "email" and SMTP_HOST and SMTP_USER:
            _send_email(target, "%s 密码重置验证码" % SITE_NAME, text)
            return True, "email", "验证码已发送到邮箱 %s" % mask_value(target)
        if channel == "sms" and SMS_WEBHOOK:
            _send_sms(target, text)
            return True, "sms", "验证码已发送到手机 %s" % mask_value(target)
    except Exception as e:  # 投递失败不静默吞掉，让调用方决定怎么提示
        return False, delivery_channel(), "发送失败：%s" % (e.__class__.__name__)
    # 兜底：交给管理员代发
    return True, "admin", "本机未配置邮件/短信通道，验证码已转交管理员代发"


def mask_value(v):
    """脱敏显示：abc***@x.com / 138****8888。"""
    v = (v or "").strip()
    if not v:
        return ""
    if "@" in v:
        name, _, dom = v.partition("@")
        head = name[:2] if len(name) > 2 else name[:1]
        return "%s***@%s" % (head, dom)
    if len(v) >= 7:
        return v[:3] + "****" + v[-2:]
    return v[:1] + "***"


def make_code(n=6):
    return "".join(secrets.choice("0123456789") for _ in range(n))
