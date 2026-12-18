#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
跟着辉哥学外语 · 多词库管理器
把 KyleBing/english-vocabulary 的多个考纲词库导入 SQLite，支持按词库切换学习与分类统计。

数据源: https://github.com/KyleBing/english-vocabulary  (BSD-3-Clause)
  仓库:   https://github.com/KyleBing/english-vocabulary/tree/master/full_line_jsonl
  主词库: full_line_jsonl/full/正序/<词库>.jsonl     字段含音标(美/英)、中英释义、例句、同近义、同根词形
  补充:   full_line_jsonl/sentence/正序/<词库>.jsonl  短语搭配

  下载:   bash deploy/fetch_books.sh   (raw 与 jsDelivr 双源回退 + 分块断点续传 + 大小校验)

数据库结构（多词库版）:
  books   词库元数据：id(标识) / name(显示名) / group_name(分组) / order_no(排序) / count(词数)
  words   增加 book 列，唯一约束由 (word) 改为 (word, book)
          → 同一单词可同时存在于多个词库，各库学习进度互不干扰

用法:
  python3 import_words.py --list                    # 列出全部可用词库及本地状态
  python3 import_words.py --books cet4 cet6 ielts    # 导入指定词库
  python3 import_words.py --all                     # 导入全部已下载词库
  python3 import_words.py --books cet6 --db xxx.db   # 指定数据库
"""
import os
import sys
import json
import sqlite3
import argparse

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
DATA_DIR = os.path.join(BASE_DIR, "data")
DEFAULT_DB = os.path.join(DATA_DIR, "cet6.db")

# ---------------- 词库清单 ----------------
# id: 库标识（写入 words.book，也是前端切换的 key）
# name: 显示名
# file: full_line_jsonl/full/正序/ 下的文件名（不含 .jsonl）
# group: 分组，用于前端归类
# order: 显示顺序
# expect: 源文件预期字节数（用于下载完整性校验）
BOOKS = [
    {"id": "cet4",   "name": "大学英语四级", "file": "四级",     "group": "国内考纲", "order": 10, "expect": 18535901},
    {"id": "cet6",   "name": "大学英语六级", "file": "六级",     "group": "国内考纲", "order": 20, "expect": 11992242},
    {"id": "kaoyan", "name": "考研词汇",     "file": "考研",     "group": "国内考纲", "order": 30, "expect": 17738752},
    {"id": "tem4",   "name": "英语专业四级", "file": "专四",     "group": "国内考纲", "order": 40, "expect": 7400942},
    {"id": "tem8",   "name": "英语专业八级", "file": "专八",     "group": "国内考纲", "order": 50, "expect": 20051705},
    {"id": "gaokao", "name": "高考词汇",     "file": "高中",     "group": "国内考纲", "order": 60, "expect": 12022822},
    {"id": "ielts",  "name": "雅思词汇",     "file": "雅思",     "group": "留学考试", "order": 70, "expect": 11715194},
    {"id": "toefl",  "name": "托福词汇",     "file": "托福",     "group": "留学考试", "order": 80, "expect": 22126188},
    {"id": "gre",    "name": "GRE 词汇",     "file": "GRE",      "group": "留学考试", "order": 90, "expect": 17306830},
    {"id": "sat",    "name": "SAT 词汇",     "file": "SAT",      "group": "留学考试", "order": 100, "expect": 12805225},
    {"id": "gmat",   "name": "GMAT 词汇",    "file": "GMAT",     "group": "留学考试", "order": 110, "expect": 10288864},
    {"id": "biz",    "name": "商务英语",     "file": "商务英语", "group": "专项用途", "order": 120, "expect": 10574009},
    {"id": "zhongx", "name": "初中词汇",     "file": "初中",     "group": "专项用途", "order": 130, "expect": 7017435},
    {"id": "rjgaoz", "name": "人教高中",     "file": "人教高中", "group": "专项用途", "order": 140, "expect": 5861953},
    {"id": "bsgaoz", "name": "北师高中",     "file": "北师高中", "group": "专项用途", "order": 150, "expect": 5409693},
    {"id": "wycz",   "name": "外研社初中",   "file": "外研社初中", "group": "专项用途", "order": 160, "expect": 4075997},
]

BOOK_BY_ID = {b["id"]: b for b in BOOKS}


def full_path(book_id):
    """本地 full 词库文件路径"""
    return os.path.join(DATA_DIR, "books", "%s_full.jsonl" % book_id)


def sentence_path(book_id):
    """本地 sentence 短语文件路径（可选）"""
    return os.path.join(DATA_DIR, "books", "%s_sentence.jsonl" % book_id)


def parse_full(path):
    """解析 full 格式，返回 {word_lower: entry}"""
    out = {}
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                o = json.loads(line)
            except json.JSONDecodeError:
                continue
            head = (o.get("headWord") or "").strip()
            if not head:
                continue
            wc = o.get("content", {}).get("word", {}).get("content", {}) or {}

            # 释义：中文 + 英文
            pos_list, cn_list, en_def = [], [], ""
            for t in wc.get("trans", []) or []:
                p = (t.get("pos") or "").strip()
                cn = (t.get("tranCn") or "").strip()
                en = (t.get("tranOther") or "").strip()
                if isinstance(en, list):          # 少数条目为多段数组
                    en = " ".join(str(x) for x in en)
                en = str(en)
                if cn:
                    pos_list.append(p)
                    cn_list.append(cn)
                if en and not en_def:
                    en_def = en
            meaning = "；".join(
                ("%s. %s" % (p, c) if p else c) for p, c in zip(pos_list, cn_list)
            )

            # 例句（保留中文翻译，去掉行首省略号，限制长度）
            sentences = []
            s_obj = wc.get("sentence") or {}
            for s in s_obj.get("sentences", []) or []:
                en = (s.get("sContent") or "").strip()
                cn = (s.get("sCn") or "").strip()
                if not en:
                    continue
                if len(en) > 400:
                    continue
                sentences.append({"en": en, "cn": cn})
            sentences = sentences[:6]

            # 同近义词
            synos = []
            for g in (wc.get("syno") or {}).get("synos", []) or []:
                p = (g.get("pos") or "").strip()
                t = (g.get("tran") or "").strip()
                hs = [h.get("w", "") for h in (g.get("hwds") or []) if h.get("w")]
                if t:
                    synos.append({"pos": p, "tran": t, "words": hs[:6]})

            # 同根词形变化
            rels = []
            for g in (wc.get("relWord") or {}).get("rels", []) or []:
                p = (g.get("pos") or "").strip()
                for w in (g.get("words") or [])[:4]:
                    hwd = (w.get("hwd") or "").strip()
                    tran = (w.get("tran") or "").strip()
                    if hwd:
                        rels.append({"pos": p, "word": hwd, "tran": tran})

            detail = {"sentences": sentences, "synos": synos[:4], "rels": rels[:6]}

            out[head.lower()] = {
                "word": head,
                "us": (wc.get("usphone") or "").strip(),
                "uk": (wc.get("ukphone") or "").strip(),
                "pos": ";".join(x for x in pos_list if x)[:40],
                "meaning": meaning[:600],
                "en_def": en_def[:800],
                "star": int(wc.get("star") or 0),
                "detail": detail,
            }
    return out


def parse_sentence_phrases(path):
    """从 sentence 格式提取短语搭配 {word_lower: [{p, t}]}"""
    out = {}
    if not path or not os.path.isfile(path):
        return out
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            try:
                o = json.loads(line)
            except json.JSONDecodeError:
                continue
            w = (o.get("word") or "").strip().lower()
            ph = o.get("phrases") or []
            if w and ph:
                out[w] = [{"p": p.get("phrase", ""), "t": p.get("translation", "")} for p in ph[:12]]
    return out


def load_curated():
    """读取人工精校词条（words_data.py），用于人工例句优先展示"""
    try:
        sys.path.insert(0, BASE_DIR)
        from words_data import WORDS
        return {w[0].lower(): {"phonetic": w[1], "pos": w[2], "meaning": w[3],
                               "example": w[4], "example_cn": w[5]} for w in WORDS}
    except Exception as e:
        print("  (未找到 words_data.py: %s)" % e)
        return {}


def ensure_schema(conn):
    """建立/升级多词库表结构。

    升级要点：words 表原本是 word UNIQUE，单词库下唯一；
    多词库需要 (word, book) 联合唯一，因此要重建表。
    重建时保留原 id —— progress / wordbook 通过 word_id 关联 words.id，
    id 不变则历史学习进度天然不丢。
    """
    c = conn.cursor()
    c.execute("""CREATE TABLE IF NOT EXISTS books (
        id TEXT PRIMARY KEY,
        name TEXT NOT NULL,
        group_name TEXT DEFAULT '',
        order_no INTEGER DEFAULT 0,
        count INTEGER DEFAULT 0
    )""")
    cols = [r[1] for r in c.execute("PRAGMA table_info(words)")]
    if not cols:
        c.execute("""CREATE TABLE words (
            id INTEGER PRIMARY KEY AUTOINCREMENT,
            word TEXT NOT NULL,
            book TEXT NOT NULL DEFAULT 'cet6',
            us TEXT, uk TEXT, pos TEXT,
            meaning TEXT, en_def TEXT, star INTEGER DEFAULT 0,
            detail TEXT,
            UNIQUE(word, book)
        )""")
    else:
        has_book = "book" in cols
        has_new_uniq = False
        for idx in c.execute("PRAGMA index_list(words)"):
            info = list(c.execute("PRAGMA index_info(%s)" % idx[1]))
            names = [i[2] for i in info]
            if idx[2] == 1 and names == ["word", "book"]:
                has_new_uniq = True
                break
        if not (has_book and has_new_uniq):
            print("  [迁移] words 表升级为多词库结构（保留原 id）")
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
                    (id, word, book, us, uk, pos, meaning, en_def, star, detail)
                    SELECT id, word, COALESCE(book,'cet6'), us, uk, pos, meaning, en_def, star, detail
                    FROM words_old""")
            else:
                c.execute("""INSERT INTO words
                    (id, word, book, us, uk, pos, meaning, en_def, star, detail)
                    SELECT id, word, 'cet6', us, uk, pos, meaning, en_def, star, detail
                    FROM words_old""")
            c.execute("DROP TABLE words_old")
    c.execute("CREATE INDEX IF NOT EXISTS idx_words_word ON words(word)")
    c.execute("CREATE INDEX IF NOT EXISTS idx_words_book ON words(book)")
    # 补齐 books 元数据：库中已有词条但元数据缺失的（例如从旧单库迁移来的 cet6）
    for r in c.execute("SELECT book, COUNT(*) AS n FROM words GROUP BY book").fetchall():
        if not c.execute("SELECT 1 FROM books WHERE id=?", (r["book"],)).fetchone():
            b = BOOK_BY_ID.get(r["book"])
            c.execute("INSERT OR REPLACE INTO books(id,name,group_name,order_no,count) "
                      "VALUES(?,?,?,?,?)",
                      (r["book"], b["name"] if b else r["book"],
                       b["group"] if b else "", b["order"] if b else 999, r["n"]))
            print("  [补录] 词库元数据: %s (%d 词)" % (r["book"], r["n"]))
    conn.commit()


def import_book(conn, book_id, curated=None, replace=True):
    """导入单个词库到 words 表。返回入库词数。

    id 保留策略（关键）：
      progress / wordbook 通过 word_id 关联 words.id。
      若重新导入时重新分配 id，用户已有的学习进度会全部变成孤儿记录。
      因此导入前先取出该库旧词条的 word->id 映射，
      新数据按 word 复用原 id；库中新出现的词才分配新 id。
    """
    src = full_path(book_id)
    if not os.path.isfile(src):
        print("❌ [%s] 缺少词库文件: %s" % (book_id, src))
        return 0
    b = BOOK_BY_ID[book_id]
    entries = parse_full(src)
    if not entries:
        print("❌ [%s] 解析结果为空: %s" % (book_id, src))
        return 0
    phrases = parse_sentence_phrases(sentence_path(book_id))
    curated = curated or {}

    c = conn.cursor()

    # 1) 记录该库旧数据的 word(lower) -> id 映射，用于复用 id 保住学习进度
    old_ids = {}
    if replace:
        for r in c.execute("SELECT id, word FROM words WHERE book=?", (book_id,)).fetchall():
            old_ids[r["word"].strip().lower()] = r["id"]
        # 仅删除该库旧数据，不影响其他词库
        c.execute("DELETE FROM words WHERE book=?", (book_id,))

    rows = []
    hit_curated = 0
    for key, e in entries.items():
        detail = e["detail"]
        ph = phrases.get(key)
        if ph:
            detail["phrases"] = ph
        cur = curated.get(key)
        if cur:
            hit_curated += 1
            if cur.get("example"):
                detail["sentences"].insert(0, {"en": cur["example"], "cn": cur["example_cn"]})
            if not e["us"] and cur.get("phonetic"):
                e["us"] = cur["phonetic"].strip("/")
        rows.append((e["word"], book_id, e["us"], e["uk"], e["pos"], e["meaning"], e["en_def"],
                     e["star"], json.dumps(detail, ensure_ascii=False)))

    if replace and old_ids:
        # 2) 带 id 写回：复用旧 id，新词留空由 SQLite 自增
        kept = 0
        rows_with_id = []
        used = set()
        for row in rows:
            oid = old_ids.get(row[0].strip().lower())
            if oid is not None and oid not in used:
                used.add(oid)
                kept += 1
                rows_with_id.append((oid,) + row)
            else:
                rows_with_id.append((None,) + row)
        c.executemany(
            "INSERT OR REPLACE INTO words(id,word,book,us,uk,pos,meaning,en_def,star,detail) "
            "VALUES(?,?,?,?,?,?,?,?,?,?)", rows_with_id)
        print("  · 复用原 id %d 个（学习进度得以保留）" % kept)
    else:
        c.executemany(
            "INSERT OR REPLACE INTO words(word,book,us,uk,pos,meaning,en_def,star,detail) "
            "VALUES(?,?,?,?,?,?,?,?,?)", rows)
    conn.commit()

    n = c.execute("SELECT COUNT(*) FROM words WHERE book=?", (book_id,)).fetchone()[0]
    with_sent = c.execute(
        "SELECT COUNT(*) FROM words WHERE book=? AND detail NOT LIKE '%\"sentences\": []%' "
        "AND detail LIKE '%\"sentences\"%'", (book_id,)).fetchone()[0]
    c.execute("INSERT OR REPLACE INTO books(id,name,group_name,order_no,count) VALUES(?,?,?,?,?)",
              (book_id, b["name"], b["group"], b["order"], n))
    conn.commit()
    print("  ✅ [%s] %s: 入库 %d 词 | 含例句 %d 词 | 短语 %d 词 | 命中人工精校 %d 词"
          % (book_id, b["name"], n, with_sent, len(phrases), hit_curated))
    return n


def list_books():
    print("=== 可用词库清单（%d 个）===" % len(BOOKS))
    print("  %-9s %-14s %-10s %12s %s" % ("ID", "名称", "分组", "源文件大小", "本地状态"))
    for b in BOOKS:
        p = full_path(b["id"])
        if os.path.isfile(p):
            sz = os.path.getsize(p)
            state = "已下载 %.1fMB" % (sz / 1048576)
            if sz < b["expect"]:
                state += " (不完整)"
        else:
            state = "未下载"
        print("  %-9s %-14s %-10s %9d B  %s"
              % (b["id"], b["name"], b["group"], b["expect"], state))


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--books", nargs="*", default=None, help="要导入的词库 id（留空则用 --all）")
    ap.add_argument("--all", action="store_true", help="导入全部已下载词库")
    ap.add_argument("--list", action="store_true", help="列出词库清单")
    ap.add_argument("--db", default=DEFAULT_DB)
    args = ap.parse_args()

    if args.list:
        list_books()
        return 0

    if args.all:
        targets = [b["id"] for b in BOOKS if os.path.isfile(full_path(b["id"]))]
    elif args.books:
        targets = args.books
    else:
        targets = ["cet6"]

    os.makedirs(os.path.dirname(os.path.abspath(args.db)), exist_ok=True)
    conn = sqlite3.connect(args.db)
    conn.row_factory = sqlite3.Row
    ensure_schema(conn)
    curated = load_curated()

    print("==> 导入词库: %s" % ", ".join(targets))
    total = 0
    for bid in targets:
        if bid not in BOOK_BY_ID:
            print("❌ 未知词库 id: %s" % bid)
            continue
        total += import_book(conn, bid, curated)

    grand = conn.execute("SELECT COUNT(*) FROM words").fetchone()[0]
    nb = conn.execute("SELECT COUNT(*) FROM books").fetchone()[0]
    print("==> 完成: 本次导入 %d 词 | 库内合计 %d 词 | 词库数 %d" % (total, grand, nb))
    conn.close()
    return 0


if __name__ == "__main__":
    sys.exit(main())
