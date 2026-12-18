#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
跟着辉哥学外语 —— 后端（零依赖，仅 Python 标准库）
http.server + sqlite3 + hashlib + secrets

功能：
  · 用户注册/登录（PBKDF2 加盐）/ 会话
  · 四千余条六级词库（美英双音标、中英释义、例句、短语搭配、同近义、同根词形）
  · 学习模式：新词 / 到期复习(SRS) / 弱词 / 生词本
  · 生词本收藏与查询
  · 学习进度持久化、间隔重复调度
  · 统计：总览、7 日趋势、打卡热力图、连续天数
  · 管理后台：查看所有用户学习进度与明细

运行：python3 server.py [端口]     默认 8001
"""
import os
import sys
import json
import time
import gzip
import hmac
import hashlib
import re
import secrets
import sqlite3
import threading
from http.server import ThreadingHTTPServer, BaseHTTPRequestHandler
from urllib.parse import urlparse, parse_qs

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
STATIC_DIR = os.path.join(BASE_DIR, "static")
DB_PATH = os.environ.get("CET6_DB") or os.path.join(DATA_DIR, "cet6.db")


def valid_username(name):
    """用户名字符白名单。

    为什么必须校验：用户名会进入管理后台的表格。若直接拼进
    onclick="viewUserDetail(1, '<用户名>')" 这类内联 JS，
    含单引号的名字会在 HTML 实体解码后变成可执行的注入代码
    （注册接口曾只校验长度，攻击者可借此在管理员会话里执行脚本）。
    这里从数据源头把危险字符挡掉；前端也已改为 data-* 属性传值。
    允许：中日韩等 Unicode 字母数字、下划线、连字符、点。
    """
    if not name or not (2 <= len(name) <= 30):
        return False
    for ch in name:
        if ch.isalnum() or ch in "_-.":
            continue
        return False
    return True


# 找回渠道的取值格式校验
EMAIL_RE = re.compile(r"^[A-Za-z0-9._%+\-]+@[A-Za-z0-9.\-]+\.[A-Za-z]{2,}$")
PHONE_RE = re.compile(r"^1[3-9]\d{9}$")


# 词库元数据兜底表：库中已有词条但 books 表缺记录时使用
# 格式: book_id -> (显示名, 分组, 排序)
BOOK_META = {
    "cet4": ("大学英语四级", "国内考纲", 10),
    "cet6": ("大学英语六级", "国内考纲", 20),
    "kaoyan": ("考研词汇", "国内考纲", 30),
    "tem4": ("英语专业四级", "国内考纲", 40),
    "tem8": ("英语专业八级", "国内考纲", 50),
    "gaokao": ("高考词汇", "国内考纲", 60),
    "ielts": ("雅思词汇", "留学考试", 70),
    "toefl": ("托福词汇", "留学考试", 80),
    "gre": ("GRE 词汇", "留学考试", 90),
    "sat": ("SAT 词汇", "留学考试", 100),
    "gmat": ("GMAT 词汇", "留学考试", 110),
    "biz": ("商务英语", "专项用途", 120),
    "zhongx": ("初中词汇", "专项用途", 130),
    "rjgaoz": ("人教高中", "专项用途", 140),
    "bsgaoz": ("北师高中", "专项用途", 150),
    "wycz": ("外研社初中", "专项用途", 160),
}
os.makedirs(DATA_DIR, exist_ok=True)

# 服务端语音合成（可选依赖：edge-tts）。导入失败时 /api/tts 返回 503，
# 前端自动回落到浏览器自带语音，功能不中断。
try:
    import tts_module
except Exception:  # pragma: no cover
    tts_module = None

# 安全模块（登录限流 / 图形验证码 / 每日励志语 / 验证码投递）。
# 导入失败时降级为「不启用图形验证码」，站点其余功能不受影响。
try:
    import sec_module
except Exception:  # pragma: no cover
    sec_module = None

DB_LOCK = threading.Lock()
ADMIN_USER = os.environ.get("CET6_ADMIN_USER", "admin")
# 兼容旧变量名 CET6_KLFUA_WQEQ（早期 deploy.sh 误写，导致服务回落到默认密码）
_admin_pw_env = (os.environ.get("CET6_ADMIN_PASS")
                 or os.environ.get("CET6_KLFUA_WQEQ"))
# 未配置环境变量时，**不使用写在源码里的默认口令**：
# 源码一旦公开，那个口令对所有人都是已知的，等于没有密码。
# 改为首次启动随机生成一个并打印到日志里（见 init_db）。
ADMIN_PASS = _admin_pw_env
DAY = 86400


# ---------------- 数据库 ----------------
def db():
    conn = sqlite3.connect(DB_PATH, timeout=15)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    return conn


def init_db():
    with DB_LOCK, db() as c:
        c.executescript("""
        CREATE TABLE IF NOT EXISTS users (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            username TEXT UNIQUE NOT NULL,
            salt TEXT NOT NULL,
            pwd_hash TEXT NOT NULL,
            is_admin INTEGER NOT NULL DEFAULT 0,
            daily_goal INTEGER NOT NULL DEFAULT 20,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS sessions (
            token TEXT PRIMARY KEY,
            user_id INTEGER NOT NULL,
            created_at INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS words (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            word TEXT UNIQUE NOT NULL,
            us TEXT, uk TEXT, pos TEXT,
            meaning TEXT, en_def TEXT, star INTEGER DEFAULT 0,
            detail TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_words_word ON words(word);
        CREATE TABLE IF NOT EXISTS wordbook (
            user_id INTEGER NOT NULL,
            word_id INTEGER NOT NULL,
            note TEXT DEFAULT '',
            created_at INTEGER NOT NULL,
            PRIMARY KEY(user_id, word_id)
        );
        CREATE TABLE IF NOT EXISTS progress (
            user_id INTEGER NOT NULL,
            word_id INTEGER NOT NULL,
            status INTEGER NOT NULL DEFAULT 0,
            review_count INTEGER NOT NULL DEFAULT 0,
            correct_count INTEGER NOT NULL DEFAULT 0,
            due_at INTEGER NOT NULL DEFAULT 0,
            interval_days REAL NOT NULL DEFAULT 0,
            ease REAL NOT NULL DEFAULT 2.5,
            updated_at INTEGER NOT NULL,
            PRIMARY KEY(user_id, word_id)
        );
        CREATE TABLE IF NOT EXISTS study_log (
            user_id INTEGER NOT NULL,
            day TEXT NOT NULL,
            count INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(user_id, day)
        );
        CREATE TABLE IF NOT EXISTS study_time (
            user_id INTEGER NOT NULL,
            day TEXT NOT NULL,
            seconds INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY(user_id, day)
        );
        CREATE TABLE IF NOT EXISTS reset_codes (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            user_id INTEGER NOT NULL,
            channel TEXT NOT NULL,
            target TEXT NOT NULL,
            code TEXT NOT NULL,
            created_at INTEGER NOT NULL,
            expires_at INTEGER NOT NULL,
            used INTEGER NOT NULL DEFAULT 0,
            attempts INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS idx_reset_user ON reset_codes(user_id, created_at);
        """)

        # 旧版 progress 表结构升级（word_id 由旧词序迁移为新词库 id）
        # 注意：索引必须在升级完成后再建，否则旧表缺列会导致 executescript 整体失败
        cols = [r[1] for r in c.execute("PRAGMA table_info(progress)")]
        if "due_at" not in cols:
            c.execute("""CREATE TABLE progress_new (
                user_id INTEGER NOT NULL, word_id INTEGER NOT NULL,
                status INTEGER NOT NULL DEFAULT 0, review_count INTEGER NOT NULL DEFAULT 0,
                correct_count INTEGER NOT NULL DEFAULT 0, due_at INTEGER NOT NULL DEFAULT 0,
                interval_days REAL NOT NULL DEFAULT 0, ease REAL NOT NULL DEFAULT 2.5,
                updated_at INTEGER NOT NULL, PRIMARY KEY(user_id, word_id))""")
            c.execute("""INSERT OR IGNORE INTO progress_new
                (user_id, word_id, status, review_count, correct_count, due_at,
                 interval_days, ease, updated_at)
                SELECT user_id, CAST(word_id AS INTEGER), status, review_count,
                       review_count, 0, 0, 2.5, updated_at FROM progress""")
            c.execute("DROP TABLE progress")
            c.execute("ALTER TABLE progress_new RENAME TO progress")
        c.execute("CREATE INDEX IF NOT EXISTS idx_progress_due ON progress(user_id, due_at)")

        # 通用补列：旧版库中已存在的表不会因 CREATE TABLE IF NOT EXISTS 获得新列
        for tbl, col, ddl in [
            ("users", "daily_goal", "daily_goal INTEGER NOT NULL DEFAULT 20"),
            ("users", "is_admin", "is_admin INTEGER NOT NULL DEFAULT 0"),
            ("users", "email", "email TEXT NOT NULL DEFAULT ''"),
            ("users", "phone", "phone TEXT NOT NULL DEFAULT ''"),
        ]:
            have = [r[1] for r in c.execute("PRAGMA table_info(%s)" % tbl)]
            if have and col not in have:
                c.execute("ALTER TABLE %s ADD COLUMN %s %s" % (tbl, col, ddl))

        # 多词库：books 元数据表
        c.execute("""CREATE TABLE IF NOT EXISTS books (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            group_name TEXT DEFAULT '',
            order_no INTEGER DEFAULT 0,
            count INTEGER DEFAULT 0
        )""")

        # 多词库迁移：words 表由 word UNIQUE 改为 (word, book) 联合唯一。
        # 重建表时保留原 id —— progress / wordbook 通过 word_id 关联 words.id，
        # id 不变则历史学习进度天然不丢。
        wcols = [r[1] for r in c.execute("PRAGMA table_info(words)")]
        if wcols:
            has_book = "book" in wcols
            has_new_uniq = False
            for idx in c.execute("PRAGMA index_list(words)"):
                info = list(c.execute("PRAGMA index_info(%s)" % idx[1]))
                if idx[2] == 1 and [i[2] for i in info] == ["word", "book"]:
                    has_new_uniq = True
                    break
            if not (has_book and has_new_uniq):
                sys.stderr.write("[migrate] words 表升级为多词库结构（保留原 id）\n")
                c.execute("ALTER TABLE words RENAME TO words_old")
                c.execute("""CREATE TABLE words (
                    id INTEGER PRIMARY KEY AUTOINCREMENT,
                    word TEXT NOT NULL,
                    book TEXT NOT NULL DEFAULT 'cet6',
                    us TEXT, uk TEXT, pos TEXT,
                    meaning TEXT, en_def TEXT, star INTEGER DEFAULT 0,
                    detail TEXT,
                    UNIQUE(word, book)
                )""")
                if has_book:
                    c.execute("""INSERT INTO words
                        (id,word,book,us,uk,pos,meaning,en_def,star,detail)
                        SELECT id,word,COALESCE(book,'cet6'),us,uk,pos,meaning,en_def,star,detail
                        FROM words_old""")
                else:
                    c.execute("""INSERT INTO words
                        (id,word,book,us,uk,pos,meaning,en_def,star,detail)
                        SELECT id,word,'cet6',us,uk,pos,meaning,en_def,star,detail
                        FROM words_old""")
                c.execute("DROP TABLE words_old")
                c.execute("CREATE INDEX IF NOT EXISTS idx_words_word ON words(word)")
                c.execute("CREATE INDEX IF NOT EXISTS idx_words_book ON words(book)")

        # 补齐 books 元数据：库中已有词条但元数据缺失的（例如旧单库迁移来的 cet6）
        for r in c.execute("SELECT book, COUNT(*) AS n FROM words GROUP BY book").fetchall():
            if not c.execute("SELECT 1 FROM books WHERE id=?", (r["book"],)).fetchone():
                c.execute("INSERT OR REPLACE INTO books(id,name,group_name,order_no,count) "
                          "VALUES(?,?,?,?,?)",
                          (r["book"], BOOK_META.get(r["book"], (r["book"], "", 999))[0],
                           BOOK_META.get(r["book"], (r["book"], "", 999))[1],
                           BOOK_META.get(r["book"], (r["book"], "", 999))[2], r["n"]))
                sys.stderr.write("[migrate] 补录词库元数据: %s (%d 词)\n" % (r["book"], r["n"]))

        # 管理员账号（幂等；密码以环境变量为准）
        #
        # 1) 配置了 CET6_ADMIN_PASS：每次启动都以环境变量为准（改环境变量即改密码）。
        # 2) 没配置：账号不存在时随机生成一个口令并打印到日志；账号已存在则保留原口令，
        #    避免每次重启都把管理员密码换掉。
        row = c.execute("SELECT id FROM users WHERE username=?", (ADMIN_USER,)).fetchone()
        if not ADMIN_PASS and row:
            c.execute("UPDATE users SET is_admin=1 WHERE username=?", (ADMIN_USER,))
        else:
            pwd = ADMIN_PASS or secrets.token_urlsafe(12)
            salt, ph = hash_password(pwd)
            if not row:
                c.execute("INSERT INTO users(username,salt,pwd_hash,is_admin,daily_goal,created_at)"
                          " VALUES(?,?,?,1,20,?)", (ADMIN_USER, salt, ph, int(time.time())))
            else:
                c.execute("UPDATE users SET is_admin=1, salt=?, pwd_hash=? WHERE username=?",
                          (salt, ph, ADMIN_USER))
            if not ADMIN_PASS:
                sys.stderr.write("[init] 未配置 CET6_ADMIN_PASS，已为管理员账号 %s 生成随机口令：%s\n"
                                 % (ADMIN_USER, pwd))
                sys.stderr.write("[init] 请立即记录该口令并写入 /etc/cet6-site.env 的 CET6_ADMIN_PASS\n")


def hash_password(password, salt=None):
    salt = salt or secrets.token_hex(16)
    ph = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt), 120000)
    return salt, ph.hex()


def verify_password(password, salt, expected):
    ph = hashlib.pbkdf2_hmac("sha256", password.encode("utf-8"), bytes.fromhex(salt), 120000)
    return hmac.compare_digest(ph.hex(), expected)


# ---------------- 会话 ----------------
def create_session(uid):
    token = secrets.token_urlsafe(32)
    with DB_LOCK, db() as c:
        c.execute("INSERT INTO sessions(token,user_id,created_at) VALUES(?,?,?)",
                  (token, uid, int(time.time())))
    return token


def user_from_token(token):
    if not token:
        return None
    with DB_LOCK, db() as c:
        row = c.execute("SELECT u.* FROM sessions s JOIN users u ON u.id=s.user_id "
                        "WHERE s.token=?", (token,)).fetchone()
    return dict(row) if row else None


def parse_cookie(header):
    out = {}
    if not header:
        return out
    for part in header.split(";"):
        if "=" in part:
            k, v = part.split("=", 1)
            out[k.strip()] = v.strip()
    return out


# ---------------- 词库 ----------------
def word_summary(row):
    """词库摘要（不含大字段，用于列表/队列/搜索）"""
    return {"id": row["id"], "word": row["word"], "us": row["us"], "uk": row["uk"],
            "pos": row["pos"], "meaning": row["meaning"], "star": row["star"],
            "book": row["book"] if "book" in row.keys() else "cet6"}


def word_detail(row):
    d = {"id": row["id"], "word": row["word"], "us": row["us"], "uk": row["uk"],
         "pos": row["pos"], "meaning": row["meaning"], "en_def": row["en_def"],
         "star": row["star"], "book": row["book"] if "book" in row.keys() else "cet6"}
    try:
        d.update(json.loads(row["detail"] or "{}"))
    except Exception:
        pass
    d.setdefault("sentences", [])
    d.setdefault("synos", [])
    d.setdefault("rels", [])
    d.setdefault("phrases", [])
    return d


def list_books(c):
    """词库列表（元数据 + 实际词数），供前端渲染词库选择器"""
    rows = c.execute(
        "SELECT book, COUNT(*) AS n FROM words GROUP BY book").fetchall()
    counts = {r["book"]: r["n"] for r in rows}
    meta = {}
    for r in c.execute("SELECT * FROM books ORDER BY order_no"):
        meta[r["id"]] = {"id": r["id"], "name": r["name"], "group": r["group_name"],
                         "order": r["order_no"]}
    out = []
    for bid, n in sorted(counts.items(), key=lambda kv: meta.get(kv[0], {}).get("order", 999)):
        m = meta.get(bid, {})
        out.append({"id": bid, "name": m.get("name", bid), "group": m.get("group", ""),
                    "count": n, "order": m.get("order", 999)})
    return out


# ---------------- SRS（间隔重复） ----------------
def srs_update(row, status):
    """返回 (due_at, interval_days, ease, correct_count)"""
    now = int(time.time())
    ease = row["ease"] if row else 2.5
    interval = row["interval_days"] if row else 0
    reps = row["review_count"] if row else 0
    correct = row["correct_count"] if row else 0

    if status == 2:                       # 认识
        ease = min(2.8, ease + 0.1)
        if reps <= 0:
            interval = 1
        elif reps == 1:
            interval = 2
        else:
            interval = max(1, round(interval * ease))
        correct += 1
        due = now + int(interval * DAY)
    elif status == 1:                     # 模糊
        ease = max(1.3, ease - 0.2)
        interval = 1
        due = now + DAY
    else:                                 # 未掌握
        ease = max(1.3, ease - 0.3)
        interval = 0
        due = now + 600                   # 10 分钟后再现
    return due, interval, ease, correct


# ---------------- 统计 ----------------
def day_str(ts=None):
    return time.strftime("%Y-%m-%d", time.localtime(ts or time.time()))


def scalar(c, sql, params=()):
    """安全取单值：无匹配行时返回 0"""
    row = c.execute(sql, params).fetchone()
    if row is None:
        return 0
    v = row[0]
    return 0 if v is None else v


def user_stats(uid, c, book=""):
    """用户统计。book 非空时只统计该词库内的单词。"""
    now = int(time.time())
    if book:
        r = c.execute("""SELECT COUNT(*) AS learned,
                                SUM(CASE WHEN p.status=2 THEN 1 ELSE 0 END) AS mastered,
                                SUM(CASE WHEN p.status=1 THEN 1 ELSE 0 END) AS familiar,
                                SUM(p.review_count) AS reviews,
                                SUM(CASE WHEN p.due_at>0 AND p.due_at<=? THEN 1 ELSE 0 END) AS due
                         FROM progress p JOIN words w ON w.id=p.word_id
                         WHERE p.user_id=? AND w.book=?""", (now, uid, book)).fetchone()
        total = c.execute("SELECT COUNT(*) FROM words WHERE book=?", (book,)).fetchone()[0]
    else:
        r = c.execute("""SELECT COUNT(*) AS learned,
                                SUM(CASE WHEN status=2 THEN 1 ELSE 0 END) AS mastered,
                                SUM(CASE WHEN status=1 THEN 1 ELSE 0 END) AS familiar,
                                SUM(review_count) AS reviews,
                                SUM(CASE WHEN due_at>0 AND due_at<=? THEN 1 ELSE 0 END) AS due
                         FROM progress WHERE user_id=?""", (now, uid)).fetchone()
        total = c.execute("SELECT COUNT(*) FROM words").fetchone()[0]
    learned = r["learned"] or 0
    mastered = r["mastered"] or 0
    familiar = r["familiar"] or 0
    wb = c.execute("SELECT COUNT(*) FROM wordbook WHERE user_id=?", (uid,)).fetchone()[0]
    today = c.execute("SELECT COALESCE(SUM(count),0) FROM study_log WHERE user_id=? AND day=?",
                      (uid, day_str())).fetchone()[0]
    streak = 0
    d = time.time()
    for i in range(400):
        day = day_str(d - i * DAY)
        n = scalar(c, "SELECT count FROM study_log WHERE user_id=? AND day=?", (uid, day))
        if n and n > 0:
            streak += 1
        elif i > 0:
            break
    goal = scalar(c, "SELECT daily_goal FROM users WHERE id=?", (uid,)) or 20
    return {
        "total": total, "learned": learned, "mastered": mastered, "familiar": familiar,
        "unlearned": max(0, total - learned), "reviews": r["reviews"] or 0,
        "due": r["due"] or 0, "wordbook": wb, "today": today, "goal": goal,
        "streak": streak,
        "mastery_rate": round(mastered / total * 100, 1) if total else 0.0,
        "today_rate": min(100, round(today / goal * 100)) if goal else 0,
    }


def stats_by_book(uid, c):
    """按词库分组的统计明细：每个库的总量/已学/已认识/待复习/掌握率。"""
    now = int(time.time())
    rows = c.execute("""SELECT w.book,
                                COUNT(*) AS total,
                                SUM(CASE WHEN p.word_id IS NOT NULL THEN 1 ELSE 0 END) AS learned,
                                SUM(CASE WHEN p.status=2 THEN 1 ELSE 0 END) AS mastered,
                                SUM(CASE WHEN p.status=1 THEN 1 ELSE 0 END) AS familiar,
                                SUM(CASE WHEN p.due_at>0 AND p.due_at<=? THEN 1 ELSE 0 END) AS due
                         FROM words w
                         LEFT JOIN progress p ON p.word_id=w.id AND p.user_id=?
                         GROUP BY w.book""", (now, uid)).fetchall()
    meta = {b["id"]: b for b in list_books(c)}
    out = []
    for r in rows:
        total = r["total"] or 0
        mastered = r["mastered"] or 0
        learned = r["learned"] or 0
        m = meta.get(r["book"], {})
        out.append({
            "book": r["book"],
            "name": m.get("name", r["book"]),
            "group": m.get("group", ""),
            "total": total,
            "learned": learned,
            "mastered": mastered,
            "familiar": r["familiar"] or 0,
            "due": r["due"] or 0,
            "unlearned": max(0, total - learned),
            "mastery_rate": round(mastered / total * 100, 1) if total else 0.0,
        })
    out.sort(key=lambda x: meta.get(x["book"], {}).get("order", 999))
    return out


# ---------------- HTTP 处理 ----------------
class Handler(BaseHTTPRequestHandler):
    server_version = "CET6/2.0"
    protocol_version = "HTTP/1.1"

    def version_string(self):
        # 默认实现会带上 Python 版本号（"CET6/2.0 Python/3.12.3"），
        # 等于对外暴露运行环境细节，这里只保留产品标识。
        return "CET6"

    def log_message(self, fmt, *args):
        sys.stderr.write("[%s] %s - %s\n" % (
            time.strftime("%Y-%m-%d %H:%M:%S"), self.address_string(), fmt % args))

    # ---------- 响应工具 ----------
    def _send(self, code, body, content_type="application/json; charset=utf-8", extra=None):
        if isinstance(body, str):
            body = body.encode("utf-8")
        headers = {"Content-Type": content_type, "Cache-Control": "no-store"}
        # gzip 压缩（词库列表较大）
        #
        # 注意：**只压缩文本类响应**。MP3/WAV 等音视频本身已是压缩格式，
        # 再 gzip 一遍既浪费 CPU，又会让浏览器把响应体当作
        # "Content-Encoding: gzip 的 audio/mpeg" —— 部分浏览器据此判定
        # 缓存条目不可复用，导致每次发音都要重新下载（实测慢 1.9s）。
        if (len(body) > 1024
                and "gzip" in (self.headers.get("Accept-Encoding") or "")
                and not content_type.startswith(("audio/", "video/"))):
            body = gzip.compress(body, 6)
            headers["Content-Encoding"] = "gzip"
        headers["Content-Length"] = str(len(body))
        if extra:
            headers.update(extra)
        try:
            self.send_response(code)
            for k, v in headers.items():
                self.send_header(k, v)
            self.end_headers()
            if self.command != "HEAD":
                self.wfile.write(body)
        except (BrokenPipeError, ConnectionResetError):
            pass

    def ok(self, data, cookie=None):
        extra = {"Set-Cookie": cookie} if cookie else None
        self._send(200, json.dumps(data, ensure_ascii=False), extra=extra)

    def err(self, code, msg, extra=None):
        payload = {"ok": False, "error": msg}
        if extra:
            payload.update(extra)
        self._send(code, json.dumps(payload, ensure_ascii=False))

    def read_json(self):
        try:
            n = int(self.headers.get("Content-Length") or 0)
        except ValueError:
            n = 0
        if n <= 0:
            return {}
        raw = self.rfile.read(n)
        try:
            return json.loads(raw.decode("utf-8"))
        except Exception:
            return {}

    # ---------- 分发 ----------
    def do_GET(self):
        parsed = urlparse(self.path)
        qs = parse_qs(parsed.query)
        if parsed.path.startswith("/api/"):
            return self._guard(lambda: self.api_get(parsed.path, qs))
        return self._guard(lambda: self.serve_static(parsed.path))

    def do_POST(self):
        parsed = urlparse(self.path)
        return self._guard(lambda: self.api_post(parsed.path))

    def do_HEAD(self):
        return self.do_GET()

    def _guard(self, fn):
        try:
            fn()
        except (BrokenPipeError, ConnectionResetError):
            pass
        except Exception as ex:
            import traceback
            traceback.print_exc()
            try:
                self.err(500, "服务器内部错误: %s" % ex)
            except Exception:
                pass

    def current_user(self):
        cookies = parse_cookie(self.headers.get("Cookie"))
        return user_from_token(cookies.get("cet6_token"))

    def client_ip(self):
        """取真实客户端 IP（用于登录限流）。

        后端只监听 127.0.0.1，真实 IP 由 Caddy 通过 X-Forwarded-For 传来。
        注意：客户端可以伪造 XFF，所以取**最右侧**一项 —— 那是 Caddy 追加的
        真实对端地址；自己伪造的那些排在左边，直接忽略。
        """
        xff = self.headers.get("X-Forwarded-For")
        if xff:
            parts = [p.strip() for p in xff.split(",") if p.strip()]
            if parts:
                return parts[-1]
        return self.client_address[0] if self.client_address else "-"

    # ---------- 静态文件 ----------
    def serve_static(self, path):
        if path in ("/", "/index.html"):
            filename = "index.html"
        else:
            filename = path.lstrip("/")
        safe = os.path.normpath(filename).replace("\\", "/")
        if safe.startswith(".."):
            return self.err(403, "禁止访问")
        full = os.path.join(STATIC_DIR, safe)
        if not os.path.isfile(full):
            return self.err(404, "文件不存在")
        ext = os.path.splitext(full)[1].lower()
        ctype = {".html": "text/html; charset=utf-8", ".css": "text/css; charset=utf-8",
                 ".js": "application/javascript; charset=utf-8", ".ico": "image/x-icon",
                 ".png": "image/png", ".svg": "image/svg+xml"}.get(ext, "application/octet-stream")
        with open(full, "rb") as f:
            data = f.read()
        self._send(200, data, content_type=ctype)

    # ---------- GET 接口 ----------
    def api_get(self, path, qs):
        user = self.current_user()

        if path == "/api/me":
            return self.ok({"ok": True, "user": user})

        # 每日励志语（未登录也能取，登录页要用）
        if path == "/api/daily_quote":
            if sec_module is None:
                return self.ok({"ok": True, "quote": {"en": "Keep going!",
                                                       "zh": "继续加油！",
                                                       "day": time.strftime("%Y-%m-%d")}})
            return self.ok({"ok": True, "quote": sec_module.daily_quote()})

        # 图形验证码：连续输错密码后由前端拉取
        if path == "/api/captcha":
            if sec_module is None:
                return self.err(503, "验证码服务不可用")
            cid, svg = sec_module.new_captcha()
            return self.ok({"ok": True, "captcha_id": cid, "svg": svg,
                            "expires_in": sec_module.CAPTCHA_TTL})

        # 账号资料：绑定的找回渠道 + 学习时长
        if path == "/api/profile":
            if not user:
                return self.err(401, "请先登录")
            with DB_LOCK, db() as c:
                row = c.execute("SELECT email, phone FROM users WHERE id=?",
                                (user["id"],)).fetchone()
                today = scalar(c, "SELECT seconds FROM study_time WHERE user_id=? AND day=?",
                               (user["id"], day_str()))
                total = scalar(c, "SELECT SUM(seconds) FROM study_time WHERE user_id=?",
                               (user["id"],)) or 0
            email = (row["email"] or "") if row else ""
            phone = (row["phone"] or "") if row else ""
            mask = sec_module.mask_value if sec_module else (lambda v: v)
            return self.ok({"ok": True, "profile": {
                "email": email, "phone": phone,
                "email_masked": mask(email), "phone_masked": mask(phone),
                "has_email": bool(email), "has_phone": bool(phone),
                "today_seconds": int(today or 0), "total_seconds": int(total or 0)}})

        # 学习时长（单独取，便于前端低频刷新）
        if path == "/api/study/time":
            if not user:
                return self.err(401, "请先登录")
            with DB_LOCK, db() as c:
                today = scalar(c, "SELECT seconds FROM study_time WHERE user_id=? AND day=?",
                               (user["id"], day_str()))
                total = scalar(c, "SELECT SUM(seconds) FROM study_time WHERE user_id=?",
                               (user["id"],)) or 0
            return self.ok({"ok": True, "today_seconds": int(today or 0),
                            "total_seconds": int(total or 0)})

        if path == "/api/health":
            with DB_LOCK, db() as c:
                n = c.execute("SELECT COUNT(*) FROM words").fetchone()[0]
                books = list_books(c)
            return self.ok({"ok": True, "words": n, "books": books})

        # 服务端语音合成：手机端发音兜底（Android Chrome 系统 TTS 常无声）
        if path == "/api/tts":
            text = (qs.get("text", [""])[0] or "").strip()
            accent = (qs.get("accent", ["us"])[0] or "us").lower()
            if accent not in ("us", "uk"):
                accent = "us"
            try:
                rate = float(qs.get("rate", ["1.0"])[0] or 1.0)
            except (TypeError, ValueError):
                rate = 1.0
            if not text:
                return self.err(400, "缺少 text 参数")
            if len(text) > 300:
                text = text[:300]
            if tts_module is None:
                return self.err(503, "服务端语音合成不可用")
            data = tts_module.synthesize(text, accent, rate)
            if not data:
                return self.err(503, "语音合成失败")
            # ETag：同一文本/音色/语速的音频内容恒定，客户端可复用本地副本，
            # 二次请求由 304 秒回，不再重复下载音频数据。
            etag = '"%s"' % hashlib.md5(data).hexdigest()
            if self.headers.get("If-None-Match") == etag:
                self.send_response(304)
                self.send_header("ETag", etag)
                self.send_header("Cache-Control", "public, max-age=86400")
                self.send_header("Content-Length", "0")
                self.end_headers()
                return
            return self._send(200, data, content_type="audio/mpeg",
                              extra={"Cache-Control": "public, max-age=86400",
                                     "ETag": etag})

        # TTS 缓存统计（运维排查用）
        if path == "/api/tts/stats":
            if tts_module is None:
                return self.err(503, "服务端语音合成不可用")
            st = tts_module.cache_stats()
            return self.ok({"ok": True, "cache": st})

        if path == "/api/words":
            limit = min(int(qs.get("limit", ["50"])[0] or 50), 200)
            offset = max(int(qs.get("offset", ["0"])[0] or 0), 0)
            q = (qs.get("q", [""])[0] or "").strip().lower()
            book = (qs.get("book", [""])[0] or "").strip()
            with DB_LOCK, db() as c:
                if q:
                    like = "%" + q + "%"
                    if book:
                        rows = c.execute(
                            "SELECT * FROM words WHERE book=? AND "
                            "(lower(word) LIKE ? OR meaning LIKE ?) "
                            "ORDER BY id LIMIT ? OFFSET ?",
                            (book, like, like, limit, offset)).fetchall()
                        total = c.execute(
                            "SELECT COUNT(*) FROM words WHERE book=? AND "
                            "(lower(word) LIKE ? OR meaning LIKE ?)",
                            (book, like, like)).fetchone()[0]
                    else:
                        rows = c.execute(
                            "SELECT * FROM words WHERE lower(word) LIKE ? OR meaning LIKE ? "
                            "ORDER BY id LIMIT ? OFFSET ?", (like, like, limit, offset)).fetchall()
                        total = c.execute(
                            "SELECT COUNT(*) FROM words WHERE lower(word) LIKE ? OR meaning LIKE ?",
                            (like, like)).fetchone()[0]
                else:
                    if book:
                        rows = c.execute(
                            "SELECT * FROM words WHERE book=? ORDER BY id LIMIT ? OFFSET ?",
                            (book, limit, offset)).fetchall()
                        total = c.execute(
                            "SELECT COUNT(*) FROM words WHERE book=?", (book,)).fetchone()[0]
                    else:
                        rows = c.execute("SELECT * FROM words ORDER BY id LIMIT ? OFFSET ?",
                                         (limit, offset)).fetchall()
                        total = c.execute("SELECT COUNT(*) FROM words").fetchone()[0]
            return self.ok({"ok": True, "total": total, "words": [word_summary(r) for r in rows]})

        if path == "/api/word":
            wid = int(qs.get("id", ["0"])[0] or 0)
            with DB_LOCK, db() as c:
                row = c.execute("SELECT * FROM words WHERE id=?", (wid,)).fetchone()
            if not row:
                return self.err(404, "单词不存在")
            return self.ok({"ok": True, "word": word_detail(row)})

        if path == "/api/search":
            q = (qs.get("q", [""])[0] or "").strip().lower()
            limit = min(int(qs.get("limit", ["30"])[0] or 30), 100)
            book = (qs.get("book", [""])[0] or "").strip()
            if not q:
                return self.ok({"ok": True, "results": []})
            like = "%" + q + "%"
            with DB_LOCK, db() as c:
                if book:
                    rows = c.execute(
                        "SELECT * FROM words WHERE book=? AND "
                        "(lower(word) LIKE ? OR meaning LIKE ?) "
                        "ORDER BY (lower(word)=?) DESC, LENGTH(word) ASC LIMIT ?",
                        (book, like, like, q, limit)).fetchall()
                else:
                    rows = c.execute(
                        "SELECT * FROM words WHERE lower(word) LIKE ? OR meaning LIKE ? "
                        "ORDER BY (lower(word)=?) DESC, LENGTH(word) ASC LIMIT ?",
                        (like, like, q, limit)).fetchall()
            return self.ok({"ok": True, "results": [word_summary(r) for r in rows]})

        if path == "/api/queue":
            if not user:
                return self.err(401, "请先登录")
            mode = (qs.get("mode", ["new"])[0] or "new")
            limit = min(int(qs.get("limit", ["20"])[0] or 20), 100)
            book = (qs.get("book", [""])[0] or "").strip()
            now = int(time.time())
            with DB_LOCK, db() as c:
                # book 条件：为空表示"全部词库"，否则限定在该库内
                if mode == "review":
                    if book:
                        rows = c.execute(
                            "SELECT w.* FROM progress p JOIN words w ON w.id=p.word_id "
                            "WHERE p.user_id=? AND p.due_at<=? AND w.book=? "
                            "ORDER BY p.due_at ASC LIMIT ?",
                            (user["id"], now, book, limit)).fetchall()
                    else:
                        rows = c.execute(
                            "SELECT w.* FROM progress p JOIN words w ON w.id=p.word_id "
                            "WHERE p.user_id=? AND p.due_at<=? ORDER BY p.due_at ASC LIMIT ?",
                            (user["id"], now, limit)).fetchall()
                elif mode == "weak":
                    if book:
                        rows = c.execute(
                            "SELECT w.* FROM progress p JOIN words w ON w.id=p.word_id "
                            "WHERE p.user_id=? AND p.status<2 AND w.book=? "
                            "ORDER BY p.updated_at DESC LIMIT ?",
                            (user["id"], book, limit)).fetchall()
                    else:
                        rows = c.execute(
                            "SELECT w.* FROM progress p JOIN words w ON w.id=p.word_id "
                            "WHERE p.user_id=? AND p.status<2 ORDER BY p.updated_at DESC LIMIT ?",
                            (user["id"], limit)).fetchall()
                elif mode == "book":
                    if book:
                        rows = c.execute(
                            "SELECT w.* FROM wordbook b JOIN words w ON w.id=b.word_id "
                            "WHERE b.user_id=? AND w.book=? ORDER BY b.created_at DESC LIMIT ?",
                            (user["id"], book, limit)).fetchall()
                    else:
                        rows = c.execute(
                            "SELECT w.* FROM wordbook b JOIN words w ON w.id=b.word_id "
                            "WHERE b.user_id=? ORDER BY b.created_at DESC LIMIT ?",
                            (user["id"], limit)).fetchall()
                else:   # new
                    if book:
                        rows = c.execute(
                            "SELECT w.* FROM words w WHERE w.book=? AND w.id NOT IN "
                            "(SELECT word_id FROM progress WHERE user_id=?) ORDER BY w.id LIMIT ?",
                            (book, user["id"], limit)).fetchall()
                    else:
                        rows = c.execute(
                            "SELECT w.* FROM words w WHERE w.id NOT IN "
                            "(SELECT word_id FROM progress WHERE user_id=?) ORDER BY w.id LIMIT ?",
                            (user["id"], limit)).fetchall()
            return self.ok({"ok": True, "mode": mode, "book": book,
                            "words": [word_summary(r) for r in rows]})

        if path == "/api/wordbook":
            if not user:
                return self.err(401, "请先登录")
            with DB_LOCK, db() as c:
                rows = c.execute(
                    "SELECT w.*, b.created_at AS added_at FROM wordbook b "
                    "JOIN words w ON w.id=b.word_id WHERE b.user_id=? ORDER BY b.created_at DESC",
                    (user["id"],)).fetchall()
            return self.ok({"ok": True, "words": [word_summary(r) for r in rows]})

        if path == "/api/progress":
            if not user:
                return self.err(401, "请先登录")
            with DB_LOCK, db() as c:
                rows = c.execute("SELECT * FROM progress WHERE user_id=?", (user["id"],)).fetchall()
            prog = {str(r["word_id"]): {"status": r["status"], "review_count": r["review_count"],
                                        "correct_count": r["correct_count"],
                                        "due_at": r["due_at"], "updated_at": r["updated_at"]}
                    for r in rows}
            return self.ok({"ok": True, "progress": prog})

        if path == "/api/stats":
            if not user:
                return self.err(401, "请先登录")
            book = (qs.get("book", [""])[0] or "").strip()
            with DB_LOCK, db() as c:
                st = user_stats(user["id"], c, book)
                trend = []
                for i in range(6, -1, -1):
                    day = day_str(time.time() - i * DAY)
                    n = scalar(c, "SELECT count FROM study_log WHERE user_id=? AND day=?",
                               (user["id"], day))
                    trend.append({"day": day, "count": n})
                st["trend"] = trend
                # 按词库分组统计（不受当前筛选影响，始终展示全部分组）
                st["by_book"] = stats_by_book(user["id"], c)
                st["books"] = list_books(c)
                st["current_book"] = book
            return self.ok({"ok": True, "stats": st})

        if path == "/api/heatmap":
            if not user:
                return self.err(401, "请先登录")
            days = min(int(qs.get("days", ["60"])[0] or 60), 365)
            with DB_LOCK, db() as c:
                rows = c.execute("SELECT day, count FROM study_log WHERE user_id=? "
                                 "ORDER BY day DESC LIMIT ?", (user["id"], days)).fetchall()
            return self.ok({"ok": True, "items": [{"day": r["day"], "count": r["count"]} for r in rows]})

        if path == "/api/admin/users":
            if not user or not user.get("is_admin"):
                return self.err(403, "需要管理员权限")
            with DB_LOCK, db() as c:
                rows = c.execute("SELECT * FROM users ORDER BY id").fetchall()
                out = []
                for u in rows:
                    st = user_stats(u["id"], c)
                    last = c.execute("SELECT MAX(updated_at) FROM progress WHERE user_id=?",
                                     (u["id"],)).fetchone()[0]
                    out.append({"id": u["id"], "username": u["username"], "is_admin": u["is_admin"],
                                "created_at": u["created_at"], "stats": st,
                                "last_active_txt": time.strftime("%Y-%m-%d %H:%M", time.localtime(last))
                                if last else "从未学习"})
                total_words = c.execute("SELECT COUNT(*) FROM words").fetchone()[0]
            return self.ok({"ok": True, "users": out, "total_users": len(out),
                            "word_total": total_words})

        # 管理端：待处理的密码重置申请（管理员代发通道下验证码在这里查看）
        if path == "/api/admin/reset_requests":
            if not user or not user.get("is_admin"):
                return self.err(403, "需要管理员权限")
            now = int(time.time())
            with DB_LOCK, db() as c:
                rows = c.execute(
                    "SELECT r.id, r.channel, r.target, r.code, r.created_at, r.expires_at, "
                    "u.username FROM reset_codes r JOIN users u ON u.id=r.user_id "
                    "WHERE r.used=0 AND r.expires_at>? ORDER BY r.id DESC LIMIT 50",
                    (now,)).fetchall()
            items = []
            for r in rows:
                d = dict(r)
                if sec_module:
                    d["target"] = sec_module.mask_value(r["target"])
                items.append(d)
            return self.ok({"ok": True, "items": items,
                            "channel": sec_module.delivery_channel() if sec_module else "admin"})

        if path == "/api/admin/user_detail":
            if not user or not user.get("is_admin"):
                return self.err(403, "需要管理员权限")
            uid = int(qs.get("user_id", ["0"])[0] or 0)
            with DB_LOCK, db() as c:
                u = c.execute("SELECT * FROM users WHERE id=?", (uid,)).fetchone()
                if not u:
                    return self.err(404, "用户不存在")
                rows = c.execute(
                    "SELECT p.*, w.word, w.meaning, w.pos FROM progress p "
                    "JOIN words w ON w.id=p.word_id WHERE p.user_id=? ORDER BY p.updated_at DESC",
                    (uid,)).fetchall()
                st = user_stats(uid, c)
                book = c.execute("SELECT COUNT(*) FROM wordbook WHERE user_id=?", (uid,)).fetchone()[0]
            details = [{"word": r["word"], "meaning": r["meaning"], "pos": r["pos"],
                        "status": r["status"], "review_count": r["review_count"],
                        "updated_at": time.strftime("%Y-%m-%d %H:%M", time.localtime(r["updated_at"]))}
                       for r in rows]
            return self.ok({"ok": True, "user": dict(u), "stats": st,
                            "wordbook": book, "details": details})

        # 管理端：清除登录失败计数（用户被误锁时管理员手动放行）
        if path == "/api/admin/reset_login_fails":
            if not user or not user.get("is_admin"):
                return self.err(403, "需要管理员权限")
            if sec_module is None:
                return self.err(503, "限流模块不可用")
            ip = (data.get("ip") or "").strip()
            uname = (data.get("username") or "").strip()
            n = sec_module.clear_all_fails(ip or None, uname or None)
            return self.ok({"ok": True, "cleared": n,
                            "detail": "已清除 %d 条登录失败计数" % n})

        return self.err(404, "接口不存在")

    # ---------- POST 接口 ----------
    def api_post(self, path):
        data = self.read_json()

        if path == "/api/register":
            username = (data.get("username") or "").strip()
            password = data.get("password") or ""
            if len(username) < 2 or len(username) > 30:
                return self.err(400, "用户名长度需为2-30个字符")
            if not valid_username(username):
                return self.err(400, "用户名只能包含文字、数字、下划线、连字符和点")
            if len(password) < 6:
                return self.err(400, "密码至少6位")
            salt, ph = hash_password(password)
            try:
                with DB_LOCK, db() as c:
                    c.execute("INSERT INTO users(username,salt,pwd_hash,is_admin,daily_goal,created_at)"
                              " VALUES(?,?,?,0,20,?)", (username, salt, ph, int(time.time())))
                    uid = c.execute("SELECT last_insert_rowid()").fetchone()[0]
            except sqlite3.IntegrityError:
                return self.err(409, "用户名已存在")
            token = create_session(uid)
            cookie = "cet6_token=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%d" % (token, 30 * 86400)
            return self.ok({"ok": True, "user": {"id": uid, "username": username, "is_admin": 0}},
                            cookie=cookie)

        if path == "/api/login":
            username = (data.get("username") or "").strip()
            password = data.get("password") or ""
            ip = self.client_ip()

            # --- 登录限流：连续 5 次密码错误后，必须先过图形验证码 ---
            if sec_module is not None:
                blocked = sec_module.ip_blocked(ip)
                if blocked:
                    return self.err(429, "尝试次数过多，请 %d 分钟后再试" % max(1, blocked // 60),
                                    extra={"need_captcha": True, "blocked": True})
                if sec_module.need_captcha(ip, username):
                    cid = data.get("captcha_id") or ""
                    code = data.get("captcha_code") or ""
                    if not sec_module.check_captcha(cid, code):
                        return self.err(428, "请先输入图形验证码",
                                        extra={"need_captcha": True})
            with DB_LOCK, db() as c:
                row = c.execute("SELECT * FROM users WHERE username=?", (username,)).fetchone()
            if not row or not verify_password(password, row["salt"], row["pwd_hash"]):
                extra = {}
                if sec_module is not None:
                    n = sec_module.note_fail(ip, username)
                    left = sec_module.failures_left(ip, username)
                    extra = {"need_captcha": left <= 0,
                             "fail_count": n,
                             "left": left}
                msg = "用户名或密码错误"
                if extra.get("need_captcha"):
                    msg = "密码错误已达 %d 次，请输入图形验证码后继续" % sec_module.LOGIN_FAIL_MAX
                return self.err(401, msg, extra=extra)
            if sec_module is not None:
                sec_module.clear_fail(ip, username)
            token = create_session(row["id"])
            cookie = "cet6_token=%s; Path=/; HttpOnly; SameSite=Lax; Max-Age=%d" % (token, 30 * 86400)
            return self.ok({"ok": True, "user": {"id": row["id"], "username": row["username"],
                                                 "is_admin": row["is_admin"]}}, cookie=cookie)

        # ---------- 忘记密码：申请重置验证码 ----------
        if path == "/api/password/reset/request":
            username = (data.get("username") or "").strip()
            channel = (data.get("channel") or "").strip().lower()
            if not username:
                return self.err(400, "请填写用户名")
            if channel not in ("email", "phone"):
                return self.err(400, "请选择找回渠道")
            if sec_module is None:
                return self.err(503, "密码重置服务不可用")
            with DB_LOCK, db() as c:
                row = c.execute("SELECT id, username, email, phone FROM users WHERE username=?",
                                (username,)).fetchone()
                if not row:
                    # 不暴露「用户名是否存在」
                    return self.ok({"ok": True, "sent": True,
                                    "detail": "如果该账号已绑定安全邮箱或手机，验证码已发出"})
                target = (row["email"] if channel == "email" else row["phone"]) or ""
                if not target:
                    return self.err(400, "该账号尚未绑定%s，请先登录后在「账号设置」里绑定，"
                                        "或联系管理员协助" % ("安全邮箱" if channel == "email" else "手机号"))
                # 同账号每小时最多申请 5 次
                since = int(time.time()) - 3600
                cnt = scalar(c, "SELECT COUNT(*) FROM reset_codes WHERE user_id=? AND created_at>?",
                             (row["id"], since))
                if cnt >= sec_module.RESET_MAX_PER_HOUR:
                    return self.err(429, "申请过于频繁，请一小时后再试")
                code = sec_module.make_code()
                now = int(time.time())
                c.execute("INSERT INTO reset_codes(user_id,channel,target,code,created_at,"
                          "expires_at,used,attempts) VALUES(?,?,?,?,?,?,0,0)",
                          (row["id"], channel, target, code, now, now + sec_module.RESET_TTL))
            ok, how, detail = sec_module.deliver_code(channel, target, code, username)
            return self.ok({"ok": True, "sent": True, "how": how, "detail": detail,
                            "channel": channel})

        # ---------- 忘记密码：校验验证码 ----------
        if path == "/api/password/reset/verify":
            username = (data.get("username") or "").strip()
            channel = (data.get("channel") or "").strip().lower()
            code = (data.get("code") or "").strip()
            if not username or not code:
                return self.err(400, "请填写用户名和验证码")
            with DB_LOCK, db() as c:
                row = c.execute("SELECT id FROM users WHERE username=?", (username,)).fetchone()
                if not row:
                    return self.err(400, "验证码不正确")
                rec = c.execute("SELECT * FROM reset_codes WHERE user_id=? AND channel=? "
                                "AND used=0 ORDER BY id DESC LIMIT 1",
                                (row["id"], channel)).fetchone()
                if not rec or rec["expires_at"] < int(time.time()):
                    return self.err(400, "验证码已过期，请重新获取")
                if rec["attempts"] >= sec_module.RESET_MAX_ATTEMPTS:
                    return self.err(429, "验证码错误次数过多，请重新获取")
                c.execute("UPDATE reset_codes SET attempts=attempts+1 WHERE id=?", (rec["id"],))
                if not secrets.compare_digest(str(rec["code"]), code):
                    return self.err(400, "验证码不正确")
            return self.ok({"ok": True, "verified": True})

        # ---------- 忘记密码：设置新密码 ----------
        if path == "/api/password/reset/confirm":
            username = (data.get("username") or "").strip()
            channel = (data.get("channel") or "").strip().lower()
            code = (data.get("code") or "").strip()
            newp = data.get("new_password") or ""
            if not username or not code:
                return self.err(400, "请填写用户名和验证码")
            if len(newp) < 6:
                return self.err(400, "新密码至少6位")
            with DB_LOCK, db() as c:
                row = c.execute("SELECT id FROM users WHERE username=?", (username,)).fetchone()
                if not row:
                    return self.err(400, "验证码不正确")
                rec = c.execute("SELECT * FROM reset_codes WHERE user_id=? AND channel=? "
                                "AND used=0 ORDER BY id DESC LIMIT 1",
                                (row["id"], channel)).fetchone()
                if not rec or rec["expires_at"] < int(time.time()):
                    return self.err(400, "验证码已过期，请重新获取")
                if rec["attempts"] >= sec_module.RESET_MAX_ATTEMPTS:
                    return self.err(429, "验证码错误次数过多，请重新获取")
                c.execute("UPDATE reset_codes SET attempts=attempts+1 WHERE id=?", (rec["id"],))
                if not secrets.compare_digest(str(rec["code"]), code):
                    return self.err(400, "验证码不正确")
                salt, ph = hash_password(newp)
                c.execute("UPDATE users SET salt=?, pwd_hash=? WHERE id=?", (salt, ph, row["id"]))
                c.execute("UPDATE reset_codes SET used=1 WHERE id=?", (rec["id"],))
                # 改密后强制所有会话失效
                c.execute("DELETE FROM sessions WHERE user_id=?", (row["id"],))
            return self.ok({"ok": True, "reset": True, "detail": "密码已重置，请用新密码登录"})

        if path == "/api/logout":
            cookies = parse_cookie(self.headers.get("Cookie"))
            token = cookies.get("cet6_token")
            if token:
                with DB_LOCK, db() as c:
                    c.execute("DELETE FROM sessions WHERE token=?", (token,))
            cookie = "cet6_token=; Path=/; HttpOnly; SameSite=Lax; Max-Age=0"
            return self.ok({"ok": True}, cookie=cookie)

        user = self.current_user()

        # ---------- 账号设置：绑定/更新找回渠道 ----------
        if path == "/api/profile/contact":
            if not user:
                return self.err(401, "请先登录")
            channel = (data.get("channel") or "").strip().lower()
            value = (data.get("value") or "").strip()
            cur = data.get("current_password") or ""
            if channel not in ("email", "phone"):
                return self.err(400, "渠道只能是邮箱或手机号")
            if not value:
                return self.err(400, "请填写内容")
            if channel == "email" and not EMAIL_RE.match(value):
                return self.err(400, "邮箱格式不正确")
            if channel == "phone" and not PHONE_RE.match(value):
                return self.err(400, "手机号格式不正确（11 位中国大陆号码）")
            with DB_LOCK, db() as c:
                row = c.execute("SELECT salt, pwd_hash FROM users WHERE id=?",
                                (user["id"],)).fetchone()
                if not row or not verify_password(cur, row["salt"], row["pwd_hash"]):
                    return self.err(401, "当前密码不正确")
                # 同一渠道不能被两个账号占用
                other = c.execute("SELECT username FROM users WHERE %s=? AND id<>?" % channel,
                                  (value, user["id"])).fetchone()
                if other:
                    return self.err(409, "该%s已被其他账号使用" % ("邮箱" if channel == "email" else "手机号"))
                c.execute("UPDATE users SET %s=? WHERE id=?" % channel, (value, user["id"]))
            return self.ok({"ok": True, "detail": ("安全邮箱" if channel == "email" else "手机号") + "已保存"})

        # ---------- 账号设置：修改密码 ----------
        if path == "/api/profile/password":
            if not user:
                return self.err(401, "请先登录")
            cur = data.get("current_password") or ""
            newp = data.get("new_password") or ""
            if len(newp) < 6:
                return self.err(400, "新密码至少6位")
            with DB_LOCK, db() as c:
                row = c.execute("SELECT salt, pwd_hash FROM users WHERE id=?",
                                (user["id"],)).fetchone()
                if not row or not verify_password(cur, row["salt"], row["pwd_hash"]):
                    return self.err(401, "当前密码不正确")
                salt, ph = hash_password(newp)
                c.execute("UPDATE users SET salt=?, pwd_hash=? WHERE id=?",
                          (salt, ph, user["id"]))
                # 除当前会话外，其它会话全部失效
                cookies = parse_cookie(self.headers.get("Cookie"))
                keep = cookies.get("cet6_token")
                c.execute("DELETE FROM sessions WHERE user_id=? AND token<>?", (user["id"], keep or ""))
            return self.ok({"ok": True, "detail": "密码已修改"})

        # ---------- 学习计时上报 ----------
        if path == "/api/study/heartbeat":
            if not user:
                return self.err(401, "请先登录")
            try:
                secs = int(data.get("seconds") or 0)
            except (TypeError, ValueError):
                secs = 0
            # 单次上报最多计 120 秒，防止客户端伪造时长
            secs = max(0, min(secs, 120))
            if secs <= 0:
                return self.ok({"ok": True, "added": 0})
            day = day_str()
            with DB_LOCK, db() as c:
                c.execute("INSERT INTO study_time(user_id, day, seconds) VALUES(?,?,?) "
                          "ON CONFLICT(user_id, day) DO UPDATE SET seconds=seconds+excluded.seconds",
                          (user["id"], day, secs))
                today = scalar(c, "SELECT seconds FROM study_time WHERE user_id=? AND day=?",
                               (user["id"], day))
                total = scalar(c, "SELECT SUM(seconds) FROM study_time WHERE user_id=?",
                               (user["id"],)) or 0
            return self.ok({"ok": True, "added": secs, "today_seconds": int(today or 0),
                            "total_seconds": int(total or 0)})

        if path == "/api/progress":
            if not user:
                return self.err(401, "请先登录")
            try:
                wid = int(data.get("word_id"))
                status = int(data.get("status"))
            except (TypeError, ValueError):
                return self.err(400, "参数错误")
            if status not in (0, 1, 2):
                return self.err(400, "状态值非法")
            now = int(time.time())
            with DB_LOCK, db() as c:
                old = c.execute("SELECT * FROM progress WHERE user_id=? AND word_id=?",
                                (user["id"], wid)).fetchone()
                due, interval, ease, correct = srs_update(old, status)
                reps = (old["review_count"] if old else 0) + 1
                c.execute("""INSERT INTO progress(user_id,word_id,status,review_count,correct_count,
                             due_at,interval_days,ease,updated_at)
                             VALUES(?,?,?,?,?,?,?,?,?)
                             ON CONFLICT(user_id,word_id) DO UPDATE SET
                               status=excluded.status, review_count=excluded.review_count,
                               correct_count=excluded.correct_count, due_at=excluded.due_at,
                               interval_days=excluded.interval_days, ease=excluded.ease,
                               updated_at=excluded.updated_at""",
                          (user["id"], wid, status, reps, correct, due, interval, ease, now))
                c.execute("INSERT INTO study_log(user_id,day,count) VALUES(?,?,1) "
                          "ON CONFLICT(user_id,day) DO UPDATE SET count=count+1",
                          (user["id"], day_str(now)))
            return self.ok({"ok": True, "due_at": due, "interval": interval})

        if path == "/api/wordbook/add":
            if not user:
                return self.err(401, "请先登录")
            try:
                wid = int(data.get("word_id"))
            except (TypeError, ValueError):
                return self.err(400, "参数错误")
            with DB_LOCK, db() as c:
                if not c.execute("SELECT 1 FROM words WHERE id=?", (wid,)).fetchone():
                    return self.err(404, "单词不存在")
                c.execute("INSERT OR IGNORE INTO wordbook(user_id,word_id,note,created_at) "
                          "VALUES(?,?,'',?)", (user["id"], wid, int(time.time())))
            return self.ok({"ok": True})

        if path == "/api/wordbook/remove":
            if not user:
                return self.err(401, "请先登录")
            try:
                wid = int(data.get("word_id"))
            except (TypeError, ValueError):
                return self.err(400, "参数错误")
            with DB_LOCK, db() as c:
                c.execute("DELETE FROM wordbook WHERE user_id=? AND word_id=?", (user["id"], wid))
            return self.ok({"ok": True})

        if path == "/api/settings":
            if not user:
                return self.err(401, "请先登录")
            try:
                goal = int(data.get("daily_goal"))
            except (TypeError, ValueError):
                return self.err(400, "参数错误")
            goal = max(5, min(200, goal))
            with DB_LOCK, db() as c:
                c.execute("UPDATE users SET daily_goal=? WHERE id=?", (goal, user["id"]))
            return self.ok({"ok": True, "daily_goal": goal})

        if path == "/api/reset_progress":
            if not user:
                return self.err(401, "请先登录")
            with DB_LOCK, db() as c:
                c.execute("DELETE FROM progress WHERE user_id=?", (user["id"],))
                c.execute("DELETE FROM study_log WHERE user_id=?", (user["id"],))
            return self.ok({"ok": True})

        return self.err(404, "接口不存在")


def main():
    init_db()
    port = int(sys.argv[1]) if len(sys.argv) > 1 else int(os.environ.get("CET6_PORT", "8001"))
    host = os.environ.get("CET6_HOST", "0.0.0.0")
    srv = ThreadingHTTPServer((host, port), Handler)
    srv.daemon_threads = True
    with DB_LOCK, db() as c:
        n = c.execute("SELECT COUNT(*) FROM words").fetchone()[0]
    print("跟着辉哥学外语已启动: http://%s:%d" % (host, port))
    print("词库条目: %d | 数据库: %s" % (n, DB_PATH))
    print("管理员账号: %s (密码来自环境变量 CET6_ADMIN_PASS)" % ADMIN_USER)
    try:
        srv.serve_forever()
    except KeyboardInterrupt:
        print("\n已停止")
        srv.shutdown()


if __name__ == "__main__":
    main()
