# -*- coding: utf-8 -*-
"""端到端测试：注册/登录/进度/统计/管理员"""
import json
import time
import urllib.request
import urllib.error
import http.cookiejar
import os

BASE = os.environ.get("CET6_BASE", "http://127.0.0.1:8765")
# 每次运行用唯一用户名，避免与历史测试账号冲突
SUF = str(int(time.time()))[-6:]
UA_NAME = "testuserA" + SUF
UB_NAME = "testuserB" + SUF

def make_opener():
    cj = http.cookiejar.CookieJar()
    return urllib.request.build_opener(urllib.request.HTTPCookieProcessor(cj))

def call(opener, path, data=None, method=None):
    body = json.dumps(data).encode() if data is not None else None
    req = urllib.request.Request(BASE + path, data=body, method=method,
                                 headers={"Content-Type": "application/json"})
    try:
        with opener.open(req, timeout=10) as r:
            return r.status, json.load(r)
    except urllib.error.HTTPError as e:
        return e.code, json.load(e)

def main():
    ok = lambda c, m: print(("  ✅ " if c else "  ❌ ") + m)

    print("=== 1. 管理员登录 ===")
    adm = make_opener()
    s, d = call(adm, "/api/login", {"username": "admin", "password": os.environ.get("CET6_ADMIN_PW", "Cet6@Admin2026")})
    ok(s == 200 and d.get("ok") and d["user"]["is_admin"] == 1, "管理员登录成功")

    print("=== 2. 用户A注册 ===")
    ua = make_opener()
    s, d = call(ua, "/api/register", {"username": UA_NAME, "password": "pass123456"})
    ok(s == 200 and d.get("ok"), "用户A注册成功")

    print("=== 3. 重复用户名被拒 ===")
    s, d = call(make_opener(), "/api/register", {"username": UA_NAME, "password": "pass123456"})
    ok(s == 409, "重复用户名返回409")

    print("=== 4. 用户B注册 ===")
    ub = make_opener()
    s, d = call(ub, "/api/register", {"username": UB_NAME, "password": "pass123456"})
    ok(s == 200, "用户B注册成功")

    print("=== 5. 词库接口 ===")
    s, d = call(ua, "/api/words?limit=200")
    n = len(d.get("words", []))
    ok(s == 200 and n > 100, "词库返回 %d 条" % n)
    # 多词库：取词须带 book 参数，id 为该库内真实 id
    s, d = call(ua, "/api/words?book=cet6&limit=5")
    cet6_words = d.get("words", [])
    ok(s == 200 and len(cet6_words) > 0, "cet6 库取词 %d 条" % len(cet6_words))
    s, d = call(ua, "/api/words?book=gmat&limit=5")
    gmat_words = d.get("words", [])
    ok(s == 200 and len(gmat_words) > 0, "gmat 库取词 %d 条" % len(gmat_words))
    ids_cet6 = {w["id"] for w in cet6_words}
    ids_gmat = {w["id"] for w in gmat_words}
    ok(not (ids_cet6 & ids_gmat), "不同库 word_id 互不重叠")

    print("=== 6. 用户A记录3条进度 ===")
    picks = [(w["id"], st) for w, st in zip(cet6_words, [2, 1, 2])][:3]
    for wid, st in picks:
        call(ua, "/api/progress", {"word_id": str(wid), "status": st})
    s, d = call(ua, "/api/progress")
    p = d["progress"]
    ok(len(p) == 3 and p[str(picks[0][0])]["status"] == 2,
       "进度写入并读回: %s" % list(p.keys()))

    print("=== 7. 用户B进度应为空（数据隔离）===")
    s, d = call(ub, "/api/progress")
    ok(len(d["progress"]) == 0, "用户B进度独立为空")

    print("=== 8. 用户A统计 ===")
    s, d = call(ua, "/api/stats")
    st = d["stats"]
    ok(st["learned"] == 3 and st["mastered"] == 2 and st["familiar"] == 1,
       "统计正确: 已学%d 认识%d 模糊%d" % (st["learned"], st["mastered"], st["familiar"]))

    print("=== 9. 普通用户访问管理接口被拒 ===")
    s, d = call(ua, "/api/admin/users")
    ok(s == 403, "普通用户被拒绝(403)")

    print("=== 10. 管理员查看所有用户 ===")
    s, d = call(adm, "/api/admin/users")
    users = d["users"]
    ok(s == 200 and len(users) >= 3, "管理员看到 %d 个用户" % len(users))
    for u in users:
        print("      - id=%s %s admin=%s 已学=%s 认识=%s" %
              (u["id"], u["username"], u["is_admin"], u["stats"]["learned"], u["stats"]["mastered"]))

    print("=== 11. 管理员查看用户A详情 ===")
    aid = [u["id"] for u in users if u["username"] == UA_NAME][0]
    s, d = call(adm, "/api/admin/user_detail?user_id=%d" % aid)
    ok(s == 200 and len(d["details"]) == 3, "详情返回 %d 条记录" % len(d.get("details", [])))

    print("=== 12. 错误密码登录被拒 ===")
    s, d = call(make_opener(), "/api/login", {"username": UA_NAME, "password": "wrongpass"})
    ok(s == 401, "错误密码返回401")

    print("\n全部测试完成")

if __name__ == "__main__":
    main()
