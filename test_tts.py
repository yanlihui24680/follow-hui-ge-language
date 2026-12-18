# -*- coding: utf-8 -*-
"""服务端 TTS 接口专项回归测试。

覆盖：
  1. 基本合成（单词 / 例句 / 标点 / 弯引号）
  2. 美音 / 英音音色区分
  3. 语速参数（慢速 < 正常 的时长关系）
  4. 异常输入（缺参数 / 非法 accent / 非法 rate / 超长文本）
  5. **并发一致性**：N 个并发不同文本，必须返回 N 段互不相同的音频
     （这是最关键的一条：worker 若被并发写 stdin，会导致请求与响应串包，
       表现为不同文本返回同一段音频，用户听到的是别的例句）

用法：python test_tts.py [base_url]
      base_url 默认 http://127.0.0.1:8765
"""
import sys
import hashlib
import time
import threading
import urllib.request
import urllib.parse
import urllib.error

BASE = (sys.argv[1] if len(sys.argv) > 1 else "http://127.0.0.1:8765").rstrip("/")

PASS = 0
FAIL = 0


def check(name, cond, detail=""):
    global PASS, FAIL
    if cond:
        PASS += 1
        print("  ✅ %s" % name)
    else:
        FAIL += 1
        print("  ❌ %s  %s" % (name, detail))


def tts(text, accent="us", rate=None, timeout=60):
    """请求 TTS，返回 (状态码, 音频字节)"""
    q = {"text": text, "accent": accent}
    if rate is not None:
        q["rate"] = str(rate)
    url = BASE + "/api/tts?" + urllib.parse.urlencode(q)
    try:
        r = urllib.request.urlopen(url, timeout=timeout)
        return r.status, r.read()
    except urllib.error.HTTPError as e:
        return e.code, e.read()
    except Exception as e:
        return 0, str(e).encode()


def main():
    print("=== 1. 基本合成 ===")
    st, data = tts("abandon")
    check("单词合成", st == 200 and len(data) > 1000 and data[:2] == b"\xff\xf3" or
          (st == 200 and len(data) > 1000 and b"ID3" in data[:4]), "st=%s len=%s" % (st, len(data)))

    st, data = tts("He had influential friends.")
    check("整句合成", st == 200 and len(data) > 5000, "st=%s len=%s" % (st, len(data)))

    st, data = tts("You don't happen to recall his name, do you?")
    check("含弯引号/标点的例句", st == 200 and len(data) > 5000, "st=%s len=%s" % (st, len(data)))

    print("=== 2. 音色与语速 ===")
    st1, d1 = tts("hello", "us")
    st2, d2 = tts("hello", "uk")
    check("美音/英音返回不同音频", st1 == 200 and st2 == 200 and d1 != d2,
          "us=%s uk=%s" % (len(d1), len(d2)))

    st_slow, d_slow = tts("the quick brown fox jumps over the lazy dog", "us", rate=0.5)
    st_norm, d_norm = tts("the quick brown fox jumps over the lazy dog", "us", rate=1.0)
    check("慢速语速生效（字节数与正常不同）",
          st_slow == 200 and st_norm == 200 and d_slow != d_norm,
          "slow=%s norm=%s" % (len(d_slow), len(d_norm)))

    print("=== 3. 异常输入 ===")
    st, _ = tts("")
    check("空文本返回 400", st == 400, "st=%s" % st)

    url = BASE + "/api/tts?accent=us"
    try:
        r = urllib.request.urlopen(url, timeout=30)
        st = r.status
    except urllib.error.HTTPError as e:
        st = e.code
    except Exception:
        st = 0
    check("缺 text 参数返回 400", st == 400, "st=%s" % st)

    st, data = tts("hello", "xx")
    check("非法 accent 回退为默认（不报错）", st == 200 and len(data) > 1000, "st=%s" % st)

    st, data = tts("hello", "us", rate="abc")
    check("非法 rate 不报错", st == 200 and len(data) > 1000, "st=%s" % st)

    st, data = tts("word " * 100)
    check("超长文本被截断且仍可合成", st == 200 and len(data) > 1000, "st=%s" % st)

    print("=== 4. 并发一致性（关键回归）===")
    n = 6
    results = [None] * n
    threads = []

    def worker(i):
        st, data = tts("concurrency probe sentence number %d" % i, "us")
        results[i] = (st, data)

    t0 = time.time()
    for i in range(n):
        th = threading.Thread(target=worker, args=(i,))
        th.start()
        threads.append(th)
    for th in threads:
        th.join(timeout=90)
    elapsed = time.time() - t0

    oks = [r for r in results if r and r[0] == 200]
    check("全部并发请求成功", len(oks) == n, "%d/%d" % (len(oks), n))

    hashes = set()
    for st, data in oks:
        hashes.add(hashlib.md5(data).hexdigest())
    check("并发返回的音频互不相同（无串包）", len(hashes) == len(oks),
          "唯一=%d 请求=%d" % (len(hashes), len(oks)))

    # 串行再取一次，验证内容稳定（缓存命中应返回同一份）
    st_a, data_a = tts("concurrency probe sentence number 0", "us")
    st_b, data_b = tts("concurrency probe sentence number 0", "us")
    check("同一文本两次请求结果一致（缓存稳定）",
          st_a == 200 and st_b == 200 and data_a == data_b,
          "%s vs %s" % (len(data_a), len(data_b)))

    print("   并发耗时 %.1fs" % elapsed)

    print()
    print("通过 %d 项，失败 %d 项" % (PASS, FAIL))
    if FAIL:
        print("存在失败项 ❌")
        sys.exit(1)
    print("全部测试通过 ✅")


if __name__ == "__main__":
    main()
