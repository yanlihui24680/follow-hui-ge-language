# -*- coding: utf-8 -*-
"""端到端测试 v2 —— 覆盖新版全部接口"""
import json, urllib.request, urllib.error, http.cookiejar, time, os, sys
RUN = str(int(time.time()))[-6:]

BASE = "http://127.0.0.1:8765"
PASSED = []
FAILED = []


def check(cond, msg):
    (PASSED if cond else FAILED).append(msg)
    print(("  ✅ " if cond else "  ❌ ") + msg)


def opener():
    cj = http.cookiejar.CookieJar()
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))


def call(op, path, data=None, method=None):
    body = json.dumps(data).encode() if data is not None else None
    req = urllib.request.Request(BASE + path, data=body, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with op.open(req, timeout=15) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, json.load(e)


def main():
    print("=== 1. 管理员登录 ===")
    adm = opener()
    s, d = call(adm, "/api/login", {"username": "admin", "password": "Cet6@Admin2026"})
    check(s == 200 and d["user"]["is_admin"] == 1, "管理员登录成功")

    print("=== 2. 注册两个用户 ===")
    ua, ub = opener(), opener()
    s, d = call(ua, "/api/register", {"username": "v2userA" + RUN, "password": "pass123456"})
    check(s == 200, "用户A注册成功")
    s, d = call(ub, "/api/register", {"username": "v2userB" + RUN, "password": "pass123456"})
    check(s == 200, "用户B注册成功")

    print("=== 3. 词库规模与分页 ===")
    s, d = call(ua, "/api/health")
    check(s == 200 and d["words"] > 3000, "词库总量 %d 条" % d["words"])
    s, d = call(ua, "/api/words?limit=20")
    check(s == 200 and len(d["words"]) == 20 and d["total"] > 3000, "分页取词正常 (total=%d)" % d["total"])

    print("=== 4. 单词详情（含例句/音标）===")
    wid = d["words"][0]["id"]
    s, d = call(ua, "/api/word?id=%d" % wid)
    w = d.get("word", {})
    check(s == 200 and w.get("word"), "详情返回: %s" % w.get("word"))
    check(bool(w.get("us") or w.get("uk")), "含音标: %s / %s" % (w.get("us"), w.get("uk")))
    check(bool(w.get("meaning")), "含中文释义")
    sent = w.get("sentences") or []
    check(len(sent) > 0, "含例句 %d 条" % len(sent))
    if sent:
        check(bool(sent[0]["en"]), "例句为英文")
        check(bool(sent[0].get("cn")), "例句含中文翻译")

    print("=== 5. 生词查询（英文/中文双向）===")
    s, d = call(ua, "/api/search?q=abandon")
    check(s == 200 and len(d["results"]) > 0, "英文检索 'abandon' 命中 %d 条" % len(d["results"]))
    s, d = call(ua, "/api/search?q=" + urllib.parse.quote("放弃"))
    check(s == 200 and len(d["results"]) > 0, "中文检索 '放弃' 命中 %d 条" % len(d["results"]))
    s, d = call(ua, "/api/search?q=zzzznotaword")
    check(len(d["results"]) == 0, "无匹配时返回空")

    print("=== 6. 生词本增删 ===")
    wid = call(ua, "/api/words?limit=1")[1]["words"][0]["id"]
    s, d = call(ua, "/api/wordbook/add", {"word_id": wid})
    check(s == 200, "加入生词本")
    s, d = call(ua, "/api/wordbook")
    check(len(d["words"]) == 1 and d["words"][0]["id"] == wid, "生词本读取到 1 条")
    s, d = call(ub, "/api/wordbook")
    check(len(d["words"]) == 0, "用户B生词本独立为空")
    s, d = call(ua, "/api/wordbook/remove", {"word_id": wid})
    s, d = call(ua, "/api/wordbook")
    check(len(d["words"]) == 0, "移出生词本成功")

    print("=== 7. 学习队列（四种模式）===")
    for mode in ["new", "review", "weak", "book"]:
        s, d = call(ua, "/api/queue?mode=%s&limit=10" % mode)
        check(s == 200 and isinstance(d["words"], list), "队列 mode=%s 返回 %d 条" % (mode, len(d["words"])))

    print("=== 8. 进度记录 + SRS 调度 ===")
    ids = [w["id"] for w in call(ua, "/api/words?limit=3")[1]["words"]]
    s, d = call(ua, "/api/progress", {"word_id": ids[0], "status": 2})
    check(s == 200 and d.get("interval") == 1, "首次标记认识 → 间隔 1 天")
    s, d = call(ua, "/api/progress", {"word_id": ids[0], "status": 2})
    check(d.get("interval") == 2, "第二次认识 → 间隔 2 天")
    s, d = call(ua, "/api/progress", {"word_id": ids[1], "status": 0})
    check(d.get("interval") == 0, "未掌握 → 当日重现")
    s, d = call(ua, "/api/progress", {"word_id": ids[2], "status": 1})
    check(d.get("interval") == 1, "模糊 → 1 天后复习")
    s, d = call(ua, "/api/progress")
    check(len(d["progress"]) == 3, "进度表读回 3 条")

    print("=== 9. 统计与打卡 ===")
    s, d = call(ua, "/api/stats")
    st = d["stats"]
    check(st["learned"] == 3, "已学习 = %d" % st["learned"])
    check(st["mastered"] == 1 and st["familiar"] == 1, "已认识 %d / 模糊 %d" % (st["mastered"], st["familiar"]))
    check(st["today"] == 4, "今日学习计数 = %d（4 次标记）" % st["today"])
    check(st["streak"] == 1, "连续打卡 = %d 天" % st["streak"])
    check(len(st["trend"]) == 7, "近 7 日趋势数据 %d 点" % len(st["trend"]))
    s, d = call(ua, "/api/heatmap?days=60")
    check(s == 200 and len(d["items"]) >= 1, "热力图数据 %d 天" % len(d["items"]))

    print("=== 10. 每日目标设置 ===")
    s, d = call(ua, "/api/settings", {"daily_goal": 30})
    check(s == 200 and d["daily_goal"] == 30, "目标设为 30")
    s, d = call(ua, "/api/stats")
    check(d["stats"]["goal"] == 30, "统计中目标已更新")

    print("=== 11. 权限隔离 ===")
    s, d = call(ua, "/api/admin/users")
    check(s == 403, "普通用户访问管理接口被拒(403)")
    s, d = call(ua, "/api/admin/user_detail?user_id=1")
    check(s == 403, "普通用户访问详情被拒(403)")

    print("=== 12. 管理员查看进度 ===")
    s, d = call(adm, "/api/admin/users")
    users = d["users"]
    check(s == 200 and len(users) >= 3, "管理员看到 %d 个用户" % len(users))
    ua_row = [u for u in users if u["username"] == "v2userA" + RUN][0]
    check(ua_row["stats"]["learned"] == 3, "用户A已学数被正确统计 = %d" % ua_row["stats"]["learned"])
    check(ua_row["stats"]["due"] >= 0, "待复习数 %d" % ua_row["stats"]["due"])
    s, d = call(adm, "/api/admin/user_detail?user_id=%d" % ua_row["id"])
    check(s == 200 and len(d["details"]) == 3, "详情返回 %d 条学习记录" % len(d["details"]))

    print("=== 13. 未登录访问受保护接口 ===")
    anon = opener()
    for p in ["/api/queue?mode=new", "/api/progress", "/api/stats", "/api/wordbook"]:
        s, d = call(anon, p)
        check(s == 401, "%s 未登录返回 401" % p)

    print("=== 14. 错误密码 ===")
    s, d = call(opener(), "/api/login", {"username": "v2userA" + RUN, "password": "wrongpass"})
    check(s == 401, "错误密码返回 401")

    print("\n通过 %d 项，失败 %d 项" % (len(PASSED), len(FAILED)))
    if FAILED:
        print("失败项：")
        for f in FAILED:
            print("  -", f)
        return 1
    print("全部测试通过 ✅")
    return 0


if __name__ == "__main__":
    import urllib.parse
    sys.exit(main())
