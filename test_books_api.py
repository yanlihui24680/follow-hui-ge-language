#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""
多词库全流程 API 回归测试

覆盖：注册登录 / 词库列表 / 各库取词 / 搜索 / 队列（new/review/weak）
      / 学习记录（答对答错）/ 生词本 / 统计（总量与按库明细）
      / 词库切换隔离性 / 语音合成接口

用法: python3 test_books_api.py [BASE_URL]
"""
import sys
import json
import time
import urllib.request
import urllib.error
import urllib.parse

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8779").rstrip("/")
TOKEN = ""
COOKIE = ""          # 会话 Cookie（cet6_token）
PASS = 0
FAIL = 0
FAILURES = []


def call(path, data=None, method=None, raw=False):
    global COOKIE
    url = BASE + path
    headers = {"Content-Type": "application/json"}
    if COOKIE:
        headers["Cookie"] = COOKIE
    body = None
    if data is not None:
        body = json.dumps(data).encode()
    req = urllib.request.Request(url, data=body, headers=headers,
                                 method=method or ("POST" if data is not None else "GET"))
    try:
        with urllib.request.urlopen(req, timeout=40) as r:
            c = r.read()
            sc = r.headers.get("Set-Cookie", "")
            if sc and "cet6_token=" in sc:
                COOKIE = sc.split(";")[0]
            if raw:
                return r.status, c, r.headers.get("Content-Type", "")
            try:
                return r.status, json.loads(c.decode("utf-8", "replace")), r.headers.get("Content-Type", "")
            except Exception:
                return r.status, c, r.headers.get("Content-Type", "")
    except urllib.error.HTTPError as e:
        c = e.read()
        try:
            return e.code, json.loads(c.decode("utf-8", "replace")), ""
        except Exception:
            return e.code, c, ""
    except Exception as e:
        return 0, {"error": str(e)}, ""


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print("  ✓ %s" % name)
    else:
        FAIL += 1
        FAILURES.append("%s | %s" % (name, detail))
        print("  ✗ %s  %s" % (name, detail))


def main():
    global COOKIE
    print("=" * 70)
    print("多词库全流程 API 回归测试  →  %s" % BASE)
    print("=" * 70)

    # ---------- 1. 注册 ----------
    uname = "bk%s" % str(int(time.time()))[-8:]
    st, r, _ = call("/api/register", {"username": uname, "password": "Test123456!"})
    check("注册新用户", st == 200 and r.get("ok"), "%s %s" % (st, r))
    st, r, _ = call("/api/login", {"username": uname, "password": "Test123456!"})
    check("登录", st == 200 and r.get("ok"), "%s %s" % (st, r))
    if not COOKIE:
        print("登录失败（未取得会话 Cookie），终止")
        return 1

    # ---------- 2. 词库清单 ----------
    st, r, _ = call("/api/health")
    books = r.get("books", [])
    check("健康检查返回词库列表", st == 200 and len(books) == 11,
          "实际 %d 个库" % len(books))
    ids = [b["id"] for b in books]
    check("词库 id 齐全", ids == ["cet4", "cet6", "kaoyan", "tem4", "tem8", "gaokao",
                                  "ielts", "toefl", "gre", "sat", "gmat"], str(ids))
    check("词库含名称/分组/词数",
          all(b.get("name") and b.get("group") and b.get("count", 0) > 0 for b in books))

    # ---------- 3. 每个库都能取词 ----------
    print("\n[逐库取词]")
    for b in books:
        bid = b["id"]
        st, r, _ = call("/api/words?book=%s&limit=10" % bid)
        ws = r.get("words", [])
        ok = st == 200 and r.get("total", 0) > 0 and len(ws) > 0
        # 校验返回的词确实属于该库
        st2, r2, _ = call("/api/word?id=%d" % (ws[0]["id"] if ws else 0))
        same = r2.get("word", {}).get("book") == bid if ws else False
        check("库 %-6s 取词 (%d 词)" % (bid, b["count"]),
              ok and same, "total=%s len=%s book匹配=%s" % (r.get("total"), len(ws), same))

    # ---------- 4. 搜索 ----------
    print("\n[搜索]")
    st, r, _ = call("/api/search?q=abandon")
    check("全局搜索有结果", st == 200 and len(r.get("results", [])) > 0)
    st, r, _ = call("/api/search?q=abandon&book=cet6")
    check("库内搜索有结果", st == 200 and len(r.get("results", [])) > 0)
    st, r, _ = call("/api/search?q=zzzznotaword")
    check("无匹配词返回空", st == 200 and len(r.get("results", [])) == 0)

    # ---------- 5. 队列 ----------
    print("\n[学习队列]")
    for bid in ("cet4", "cet6", "gmat"):
        st, r, _ = call("/api/queue?mode=new&book=%s&limit=5" % bid)
        ws = r.get("words", [])
        check("新词队列 %-6s" % bid, st == 200 and len(ws) > 0, "len=%d" % len(ws))
    st, r, _ = call("/api/queue?mode=new&limit=5")
    check("全部词库队列", st == 200 and len(r.get("words", [])) > 0)

    # ---------- 6. 学习记录 ----------
    print("\n[学习记录]")
    st, r, _ = call("/api/queue?mode=new&book=toefl&limit=3")
    ws = r.get("words", [])
    if ws:
        w0 = ws[0]["id"]
        st, r, _ = call("/api/progress", {"word_id": w0, "status": 2})
        check("提交学习记录(认识)", st == 200 and r.get("ok"), "%s %s" % (st, r))
        # 生词本
        st, r, _ = call("/api/wordbook/add", {"word_id": w0})
        check("加入生词本", st == 200 and r.get("ok"), "%s %s" % (st, r))
        st, r, _ = call("/api/wordbook")
        wbs = r.get("words", r.get("items", []))
        check("生词本列表非空", st == 200 and len(wbs) > 0, "len=%d" % len(wbs))
        st, r, _ = call("/api/wordbook/remove", {"word_id": w0})
        check("移出生词本", st == 200 and r.get("ok"), "%s %s" % (st, r))

    # ---------- 7. 统计 ----------
    print("\n[统计]")
    st, r, _ = call("/api/stats")
    stats = r.get("stats", {})
    check("统计接口返回", st == 200 and r.get("ok") and stats, "%s %s" % (st, r))
    bb = stats.get("by_book", [])
    check("统计含 by_book 明细", isinstance(bb, list) and len(bb) == 11,
          "by_book 长度 %s" % (len(bb) if isinstance(bb, list) else "无"))
    if isinstance(bb, list) and bb:
        b0 = bb[0]
        check("by_book 明细含完整字段",
              all(k in b0 for k in ("book", "name", "total", "learned", "mastered", "mastery_rate")),
              str(sorted(b0.keys())))
    check("by_book 覆盖全部 11 库",
          sorted(x["book"] for x in bb) == sorted(["cet4", "cet6", "kaoyan", "tem4", "tem8",
                                                   "gaokao", "ielts", "toefl", "gre", "sat", "gmat"]))
    st, r, _ = call("/api/stats?book=cet6")
    s6 = r.get("stats", {})
    check("按库统计生效", st == 200 and s6.get("total") == 3991, "total=%s" % s6.get("total"))
    check("统计带 current_book", s6.get("current_book") == "cet6", s6.get("current_book"))

    # ---------- 8. 词库隔离性 ----------
    print("\n[词库进度隔离性]")
    st, r, _ = call("/api/queue?mode=new&book=cet4&limit=1")
    w4 = r.get("words", [{}])[0].get("id")
    st, r, _ = call("/api/queue?mode=new&book=cet6&limit=1")
    w6 = r.get("words", [{}])[0].get("id")
    check("不同库取到不同 word_id", bool(w4) and bool(w6) and w4 != w6, "%s vs %s" % (w4, w6))
    if w4:
        call("/api/progress", {"word_id": w4, "status": 2})
        st, r, _ = call("/api/stats?book=cet4")
        st2, r2, _ = call("/api/stats?book=cet6")
        s4 = r.get("stats", {}); s6b = r2.get("stats", {})
        check("cet4 计数增加", s4.get("learned", 0) >= 1, "learned=%s" % s4.get("learned"))
        check("cet6 计数不受 cet4 影响", s6b.get("learned", 0) == 0,
              "cet4=%s cet6=%s" % (s4.get("learned"), s6b.get("learned")))
        bb4 = {x["book"]: x for x in s4.get("by_book", [])}
        check("by_book 中 cet4 已学、cet6 未学",
              bb4.get("cet4", {}).get("learned", 0) >= 1 and bb4.get("cet6", {}).get("learned", 0) == 0,
              "cet4=%s cet6=%s" % (bb4.get("cet4", {}).get("learned"), bb4.get("cet6", {}).get("learned")))

    # ---------- 9. 复习/薄弱队列 ----------
    print("\n[复习与薄弱队列]")
    st, r, _ = call("/api/queue?mode=review&limit=5")
    check("复习队列可访问", st == 200)
    st, r, _ = call("/api/queue?mode=weak&book=cet4&limit=5")
    check("薄弱队列可访问", st == 200)

    # ---------- 10. 语音合成 ----------
    print("\n[语音合成]")
    st, body, ct = call("/api/tts?text=hello&accent=us", raw=True)
    check("TTS 返回音频", st == 200 and len(body) > 1000 and "audio" in (ct or ""),
          "status=%s len=%s ct=%s" % (st, len(body) if isinstance(body, bytes) else "-", ct))
    st, body, ct = call("/api/tts?text=hello&accent=uk", raw=True)
    check("TTS 英音可用", st == 200 and len(body) > 1000)

    # ---------- 11. 未登录保护 ----------
    print("\n[鉴权]")
    save = COOKIE
    COOKIE = ""
    st, r, _ = call("/api/queue?mode=new")
    check("未登录访问队列被拒", st == 401, "status=%s" % st)
    COOKIE = save
    st, r, _ = call("/api/me")
    check("登录态可取用户信息", st == 200 and r.get("user", {}).get("username") == uname)

    print("\n" + "=" * 70)
    print("通过 %d / 失败 %d" % (PASS, FAIL))
    if FAILURES:
        print("\n失败明细:")
        for f in FAILURES:
            print("  - %s" % f)
    print("=" * 70)
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
