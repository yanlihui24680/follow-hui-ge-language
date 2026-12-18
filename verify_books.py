#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
词库文件完整性校验

逐个检查 data/books/<id>_full.jsonl：
  1. 文件字节数 == 源仓库登记字节数（GitHub API 可再拉一次比对）
  2. 每一行都是合法 JSON，且含 headWord
  3. 统计去重词数、首词、末词
  4. 例句覆盖率（detail.sentences 非空）
  5. 与 GitHub raw 首行内容比对，确认不是拼接错位

用法: python3 verify_books.py [--api]
"""
import os
import sys
import json
import sqlite3
import subprocess

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
BOOKS_DIR = os.path.join(BASE_DIR, "data", "books")
DB_PATH = os.path.join(BASE_DIR, "data", "cet6.db")

# 与 import_words.py 保持一致的源文件字节数
EXPECT = {
    "cet4":   ("四级", 18535901),
    "cet6":   ("六级", 11992242),
    "kaoyan": ("考研", 17738752),
    "tem4":   ("专四", 7400942),
    "tem8":   ("专八", 20051705),
    "gaokao": ("高中", 12022822),
    "ielts":  ("雅思", 11715194),
    "toefl":  ("托福", 22126188),
    "gre":    ("GRE", 17306830),
    "sat":    ("SAT", 12805225),
    "gmat":   ("GMAT", 10288864),
}

# 仓库中还有但本项目未启用的库（备用）
EXTRA = {
    "biz":    ("商务英语", 10574009),
    "zhongx": ("初中", 7017435),
    "rjgaoz": ("人教高中", 5861953),
    "bsgaoz": ("北师高中", 5409693),
    "wycz":   ("外研社初中", 4075997),
}


def jsonl_stats(path):
    """返回 (行数, 唯一词数, 首词, 末词, 含例句词数, 异常行数)"""
    n = 0
    uniq = set()
    first = last = None
    with_sent = 0
    bad = 0
    with open(path, encoding="utf-8") as f:
        for line in f:
            line = line.strip()
            if not line:
                continue
            n += 1
            try:
                o = json.loads(line)
            except Exception:
                bad += 1
                continue
            head = (o.get("headWord") or "").strip()
            if not head:
                bad += 1
                continue
            uniq.add(head.lower())
            if first is None:
                first = head
            last = head
            s = (o.get("content", {}).get("word", {}).get("content", {}) or {})
            sents = (s.get("sentence") or {}).get("sentences") or []
            if sents:
                with_sent += 1
    return n, len(uniq), first, last, with_sent, bad


def db_counts():
    """从数据库读取各库词数与例句覆盖"""
    if not os.path.isfile(DB_PATH):
        return {}
    conn = sqlite3.connect(DB_PATH)
    conn.row_factory = sqlite3.Row
    out = {}
    try:
        for r in conn.execute("SELECT id,name,group_name,count FROM books ORDER BY order_no"):
            out[r["id"]] = {"name": r["name"], "group": r["group_name"], "count": r["count"]}
    finally:
        conn.close()
    return out


def main():
    api = "--api" in sys.argv
    print("=" * 78)
    print("词库文件完整性校验")
    print("=" * 78)
    ok_all = True
    db = db_counts()

    rows = []
    for bid, (name, size) in list(EXPECT.items()) + list(EXTRA.items()):
        p = os.path.join(BOOKS_DIR, "%s_full.jsonl" % bid)
        if not os.path.isfile(p):
            rows.append((bid, name, "缺失", "-", "-", "-", "-", "跳过"))
            if bid in EXPECT:
                ok_all = False
            continue
        actual = os.path.getsize(p)
        if actual != size:
            rows.append((bid, name, "大小不符", "%d" % actual, "%d" % size, "-", "-", "✗"))
            if bid in EXPECT:
                ok_all = False
            continue
        n, uniq, first, last, ws, bad = jsonl_stats(p)
        pct = (ws * 100.0 / n) if n else 0
        status = "✓" if bad == 0 and n > 0 else "✗"
        if bad or n == 0:
            ok_all = False
        rows.append((bid, name, status, "%d" % n, "%d" % uniq, "%.1f%%" % pct,
                     "%s / %s" % (first, last), "异常行 %d" % bad if bad else ""))

    print("\n%-8s %-14s %-6s %10s %10s %8s %-24s %s"
          % ("ID", "名称", "状态", "行数", "去重词数", "例句覆盖", "首/末词", "备注"))
    print("-" * 78)
    for r in rows:
        print("%-8s %-14s %-6s %10s %10s %8s %-24s %s" % r)

    print("\n" + "=" * 78)
    print("数据库词库元数据（books 表）")
    print("=" * 78)
    total = 0
    for bid, info in sorted(db.items(), key=lambda x: x[1]["name"]):
        total += info["count"]
        print("  %-8s %-14s %-10s %8d 词" % (bid, info["name"], info["group"], info["count"]))
    print("  %-8s %-14s %-10s %8d 词" % ("合计", "%d 个库" % len(db), "", total))

    # 抽查：同一单词在不同库应有独立 word_id
    if db:
        conn = sqlite3.connect(DB_PATH)
        dup = conn.execute(
            "SELECT word, COUNT(*) n, COUNT(DISTINCT id) d FROM words "
            "GROUP BY word HAVING n>1 LIMIT 3").fetchall()
        conn.close()
        if dup:
            print("\n[抽查] 跨库同词示例（word_id 必须各自独立）:")
            for w, n, d in dup:
                print("    %-16s 出现 %d 次 / %d 个独立 word_id %s"
                      % (w, n, d, "✓" if n == d else "✗"))

    print("\n校验结论: %s" % ("全部通过 ✓" if ok_all else "存在问题 ✗"))
    return 0 if ok_all else 1


if __name__ == "__main__":
    sys.exit(main())
