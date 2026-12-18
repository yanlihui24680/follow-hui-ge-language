# -*- coding: utf-8 -*-
"""
新增功能专项测试（后端端到端，零依赖，用标准库 urllib）。

覆盖：
1. 每日励志语：可取、中英双语、同一天一致
2. 图形验证码：可生成、id 唯一、校验一次即作废
3. 登录限流：连续 5 次密码错误后强制验证码；正确验证码 + 正确密码可登录；成功后计数清零
4. 忘记密码：未绑定渠道 → 提示；绑定邮箱 → 发码（管理员代发通道）；
   验证码错误 → 拒绝；验证码正确 → 可重置密码；新密码可登录；旧会话失效
5. 学习计时：心跳上报累加、profile 可读今日/累计
6. 管理员接口：普通用户访问 /api/admin/reset_requests 被拒 403

运行：
    python3 test_newfeat.py
"""
import json
import os
import sys
import tempfile
import threading
import time
import urllib.error
import urllib.request

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, BASE_DIR)

# 用临时库，绝不碰正式数据
TMP_DB = os.path.join(tempfile.gettempdir(), "cet6_test_newfeat.db")
for suffix in ("", "-wal", "-shm"):
    try:
        os.remove(TMP_DB + suffix)
    except OSError:
        pass
os.environ["CET6_DB"] = TMP_DB
os.environ["CET6_HOST"] = "127.0.0.1"
os.environ["CET6_PORT"] = "0"

import server  # noqa: E402

PASS = 0
FAIL = 0
FAILURES = []


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print("  ✅", name)
    else:
        FAIL += 1
        FAILURES.append(name + ((" → " + str(detail)) if detail else ""))
        print("  ❌", name, detail)


def post(path, payload, cookie=None):
    req = urllib.request.Request(
        BASE + path, data=json.dumps(payload).encode("utf-8"),
        headers={"Content-Type": "application/json"}, method="POST")
    if cookie:
        req.add_header("Cookie", cookie)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read().decode("utf-8")), r.headers.get("Set-Cookie")
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8")
        try:
            return e.code, json.loads(body), e.headers.get("Set-Cookie")
        except Exception:
            return e.code, {"ok": False, "error": body[:200]}, None


def get(path, cookie=None):
    req = urllib.request.Request(BASE + path)
    if cookie:
        req.add_header("Cookie", cookie)
    try:
        with urllib.request.urlopen(req, timeout=15) as r:
            return r.status, json.loads(r.read().decode("utf-8"))
    except urllib.error.HTTPError as e:
        body = e.read().decode("utf-8")
        try:
            return e.code, json.loads(body)
        except Exception:
            return e.code, {"ok": False, "error": body[:200]}


BASE = ""


def main():
    global BASE
    server.init_db()
    srv = server.ThreadingHTTPServer(("127.0.0.1", 0), server.Handler)
    srv.daemon_threads = True
    port = srv.server_address[1]
    BASE = "http://127.0.0.1:%d" % port
    t = threading.Thread(target=srv.serve_forever, daemon=True)
    t.start()
    time.sleep(0.5)
    print("测试服务已启动：", BASE)

    try:
        run_tests()
    finally:
        srv.shutdown()
        for suffix in ("", "-wal", "-shm"):
            try:
                os.remove(TMP_DB + suffix)
            except OSError:
                pass


def run_tests():
    # ---------------- 1. 每日励志语 ----------------
    print("\n【1】每日励志语")
    st, d = get("/api/daily_quote")
    check("接口可用", st == 200 and d.get("ok") is True, d)
    q = d.get("quote", {})
    check("含中文句子", bool(q.get("zh")), q)
    check("含英文句子", bool(q.get("en")), q)
    check("带日期", bool(q.get("day")), q)
    st2, d2 = get("/api/daily_quote")
    check("同一天两次取到同一句", d2["quote"]["zh"] == q["zh"])
    check("未登录也能取（登录页要用）", st == 200)

    # ---------------- 2. 图形验证码 ----------------
    print("\n【2】图形验证码")
    st, d = get("/api/captcha")
    check("接口可用", st == 200 and d.get("ok") is True, d)
    check("返回 captcha_id", bool(d.get("captcha_id")))
    check("返回 SVG", "<svg" in (d.get("svg") or ""))
    cid = d["captcha_id"]
    code = server.sec_module._CAPTCHAS[cid][0]
    check("验证码为 4 位字符", len(code) == 4, code)
    check("校验通过", server.sec_module.check_captcha(cid, code) is True)
    check("同一 id 不能重放", server.sec_module.check_captcha(cid, code) is False)
    st, d = get("/api/captcha")
    check("每次生成不同 id", d["captcha_id"] != cid)

    # ---------------- 3. 登录限流 ----------------
    print("\n【3】登录限流与验证码闸门")
    uname = "t" + str(int(time.time()))[-6:]
    pwd = "Test123456!"
    st, d, _ = post("/api/register", {"username": uname, "password": pwd})
    check("注册成功", d.get("ok") is True, d)

    for i in range(1, 6):
        st, d, _ = post("/api/login", {"username": uname, "password": "wrong-" + str(i)})
        if i < 5:
            check("第 %d 次失败仍不要求验证码" % i, d.get("need_captcha") is not True, d)
        else:
            check("第 5 次失败后触发验证码", d.get("need_captcha") is True, d)
            check("提示语提到图形验证码", "图形验证码" in (d.get("error") or ""), d.get("error"))

    # 已经有失败计数：此时即使密码正确，没有验证码也进不去
    st, d, _ = post("/api/login", {"username": uname, "password": pwd})
    check("无验证码时正确密码也被拦", st == 428 and d.get("need_captcha") is True, (st, d))

    # 带上验证码（但密码是错的）→ 验证码被消耗
    st, d = get("/api/captcha")
    cid = d["captcha_id"]
    code = server.sec_module._CAPTCHAS[cid][0]
    st, d, _ = post("/api/login", {"username": uname, "password": "still-wrong",
                                   "captcha_id": cid, "captcha_code": code})
    check("验证码正确但密码错 → 仍 401", st == 401, (st, d))

    # 再来一次：验证码已作废，必须换新的
    st, d, _ = post("/api/login", {"username": uname, "password": pwd,
                                   "captcha_id": cid, "captcha_code": code})
    check("旧验证码不可复用", st == 428, (st, d))

    # 正确验证码 + 正确密码 → 登录成功
    st, d = get("/api/captcha")
    cid = d["captcha_id"]
    code = server.sec_module._CAPTCHAS[cid][0]
    st, d, sc = post("/api/login", {"username": uname, "password": pwd,
                                    "captcha_id": cid, "captcha_code": code})
    check("正确验证码 + 正确密码 → 登录成功", st == 200 and d.get("ok") is True, (st, d))
    cookie = (sc or "").split(";")[0]
    check("下发会话 Cookie", cookie.startswith("cet6_token="), cookie[:30])

    # 登录成功后计数清零
    check("成功后失败计数清零", server.sec_module.fail_count("127.0.0.1", uname) == 0)

    # ---------------- 4. 忘记密码 ----------------
    print("\n【4】忘记密码")
    st, d, _ = post("/api/password/reset/request", {"username": uname, "channel": "email"})
    check("未绑定渠道时明确提示", st == 400 and "尚未绑定" in (d.get("error") or ""), (st, d))

    # 绑定邮箱（需要当前密码）
    st, d, _ = post("/api/profile/contact",
                    {"channel": "email", "value": "tester@example.com",
                     "current_password": "wrong"}, cookie=cookie)
    check("绑定时校验当前密码", st == 401, (st, d))
    st, d, _ = post("/api/profile/contact",
                    {"channel": "email", "value": "not-an-email",
                     "current_password": pwd}, cookie=cookie)
    check("邮箱格式校验", st == 400, (st, d))
    st, d, _ = post("/api/profile/contact",
                    {"channel": "phone", "value": "12345",
                     "current_password": pwd}, cookie=cookie)
    check("手机号格式校验", st == 400, (st, d))
    st, d, _ = post("/api/profile/contact",
                    {"channel": "email", "value": "tester@example.com",
                     "current_password": pwd}, cookie=cookie)
    check("绑定邮箱成功", st == 200 and d.get("ok") is True, (st, d))

    # 申请验证码
    st, d, _ = post("/api/password/reset/request", {"username": uname, "channel": "email"})
    check("申请验证码成功", st == 200 and d.get("ok") is True, (st, d))
    check("给出投递方式", d.get("how") in ("email", "sms", "admin"), d.get("how"))

    # 从库里取出验证码（管理员代发通道下代码留在库中）
    with server.DB_LOCK, server.db() as c:
        row = c.execute("SELECT code, expires_at, target FROM reset_codes "
                        "WHERE user_id=(SELECT id FROM users WHERE username=?) "
                        "ORDER BY id DESC LIMIT 1", (uname,)).fetchone()
    check("验证码已入库", row is not None)
    rcode = row["code"]
    check("验证码为 6 位数字", len(rcode) == 6 and rcode.isdigit(), rcode)
    check("绑定目标正确", row["target"] == "tester@example.com", row["target"])

    # 错误验证码
    st, d, _ = post("/api/password/reset/verify",
                    {"username": uname, "channel": "email", "code": "000000"})
    check("错误验证码被拒", st == 400, (st, d))
    # 正确验证码
    st, d, _ = post("/api/password/reset/verify",
                    {"username": uname, "channel": "email", "code": rcode})
    check("正确验证码通过", st == 200 and d.get("verified") is True, (st, d))

    # 设置新密码
    st, d, _ = post("/api/password/reset/confirm",
                    {"username": uname, "channel": "email", "code": rcode,
                     "new_password": "Newpwd2026!"})
    check("重置密码成功", st == 200 and d.get("reset") is True, (st, d))

    # 旧密码失效
    st, d, _ = post("/api/login", {"username": uname, "password": pwd})
    check("旧密码已失效", st == 401, (st, d))
    # 新密码可登录
    st, d, sc2 = post("/api/login", {"username": uname, "password": "Newpwd2026!"})
    check("新密码可登录", st == 200 and d.get("ok") is True, (st, d))
    cookie2 = (sc2 or "").split(";")[0]

    # 重置后旧会话失效
    st, d = get("/api/me", cookie=cookie)
    check("重置密码后旧会话失效", st == 401 or not (d.get("user") or {}).get("id"), (st, d))

    # 验证码不可重复使用
    st, d, _ = post("/api/password/reset/confirm",
                    {"username": uname, "channel": "email", "code": rcode,
                     "new_password": "Another2026!"})
    check("验证码不可重复使用", st == 400, (st, d))

    # ---------------- 5. 学习计时 ----------------
    print("\n【5】学习计时")
    st, d = get("/api/study/time", cookie=cookie2)
    check("计时接口可用", st == 200 and d.get("ok") is True, (st, d))
    t0 = d.get("today_seconds", 0)
    st, d, _ = post("/api/study/heartbeat", {"seconds": 45}, cookie=cookie2)
    check("心跳上报成功", st == 200 and d.get("added") == 45, (st, d))
    check("今日时长已累加", d.get("today_seconds", 0) == t0 + 45, d)
    st, d, _ = post("/api/study/heartbeat", {"seconds": 99999}, cookie=cookie2)
    check("单次上报上限 120 秒", d.get("added") == 120, d)
    st, d, _ = post("/api/study/heartbeat", {"seconds": -5}, cookie=cookie2)
    check("负数被忽略", d.get("added") == 0, d)
    st, d = get("/api/profile", cookie=cookie2)
    check("profile 可读学习时长", d.get("profile", {}).get("today_seconds", 0) >= 45, d)
    check("profile 显示已绑定邮箱", d.get("profile", {}).get("has_email") is True, d)
    check("profile 邮箱脱敏", "@example.com" in (d.get("profile", {}).get("email_masked") or ""),
          d.get("profile", {}).get("email_masked"))
    st, d = get("/api/study/time")
    check("未登录取计时被拒", st == 401, (st, d))

    # ---------------- 6. 管理端接口 ----------------
    print("\n【6】管理端：密码重置申请列表")
    st, d = get("/api/admin/reset_requests", cookie=cookie2)
    check("普通用户访问被拒 403", st == 403, (st, d))

    # 重新申请一条未使用的验证码，供管理员查看
    st, d, _ = post("/api/password/reset/request", {"username": uname, "channel": "email"})
    check("再次申请验证码成功", st == 200 and d.get("ok") is True, (st, d))

    # 管理员登录
    admin_pwd = os.environ.get("CET6_ADMIN_PASS", "Cet6@Admin2026")
    st, d, sc3 = post("/api/login", {"username": server.ADMIN_USER, "password": admin_pwd})
    if st != 200:
        # 临时库里管理员密码就是默认值；若被改过则跳过管理员用例
        print("  ⚠️ 管理员登录失败，跳过管理员用例")
    else:
        cookie3 = (sc3 or "").split(";")[0]
        st, d = get("/api/admin/reset_requests", cookie=cookie3)
        check("管理员可查看重置申请", st == 200 and d.get("ok") is True, (st, d))
        check("申请列表含目标账号", any(i.get("username") == uname for i in d.get("items", [])),
              d.get("items"))
        check("列表中标明投递通道", d.get("channel") in ("email", "sms", "admin"), d.get("channel"))

    # ---------------- 7. 清理 ----------------
    print("\n【7】清理")
    with server.DB_LOCK, server.db() as c:
        uid = c.execute("SELECT id FROM users WHERE username=?", (uname,)).fetchone()[0]
        for t in ("sessions", "wordbook", "study_log", "progress", "study_time", "reset_codes"):
            c.execute("DELETE FROM %s WHERE user_id=?" % t, (uid,))
        c.execute("DELETE FROM users WHERE id=?", (uid,))
        c.commit()
    check("测试账号已清理", server.scalar(server.db(), "SELECT COUNT(*) FROM users WHERE username=?",
                                          (uname,)) == 0)


if __name__ == "__main__":
    main()
    print("\n" + "=" * 56)
    print("通过 %d / 失败 %d" % (PASS, FAIL))
    if FAILURES:
        print("失败项：")
        for f in FAILURES:
            print("  -", f)
    sys.exit(1 if FAIL else 0)
