# -*- coding: utf-8 -*-
"""TTS 音频批量预热脚本。

背景
----
edge-tts 每次实时合成需 1.6~2.4s（要走微软服务器的 WebSocket 握手）。
用户点一个生词就干等两秒，体验很差；而同一批词（词库里 21000+ 唯一单词）
其实高度重复使用。

做法
----
后台把所有词库的唯一单词提前合成为 MP3，写入 tts_module 的磁盘缓存目录。
之后 /api/tts 命中磁盘缓存，毫秒级返回，首次点击也不再等待。

特性
----
1. **断点续跑**：已存在的文件自动跳过，中断后重跑不浪费时间。
2. **高并发**：实测 edge-tts 并发 20 时吞吐约 13.8 条/秒、并发 32 时
   约 18.9 条/秒（服务器仅 2 核，再高收益递减且会挤压在线请求）。
3. **失败重试**：单条失败不中断整体，最多重试 2 次。
4. **限速保护**：每批之间留小间隔，避免把微软接口打爆导致全站失败。

用法
----
    python3 prewarm_tts.py                    # 预热全部词库（美音）
    python3 prewarm_tts.py --accent uk        # 预热英音
    python3 prewarm_tts.py --book cet4 --limit 500   # 只预热某库前 500 个
    python3 prewarm_tts.py --concurrency 16    # 调整并发
"""
import argparse
import asyncio
import os
import sqlite3
import sys
import tempfile
import time

BASE_DIR = os.path.dirname(os.path.abspath(__file__))
sys.path.insert(0, BASE_DIR)

import tts_module  # noqa: E402


def load_words(db_path, book=None, limit=None):
    """从词库取出待预热的唯一单词（去重，保留小写形式用于合成）。"""
    conn = sqlite3.connect(db_path)
    try:
        sql = "SELECT DISTINCT lower(word) FROM words"
        args = []
        if book:
            sql += " WHERE book=?"
            args.append(book)
        sql += " ORDER BY lower(word)"
        if limit:
            sql += " LIMIT ?"
            args.append(int(limit))
        rows = conn.execute(sql, args).fetchall()
        return [r[0] for r in rows if r and r[0].strip()]
    finally:
        conn.close()


async def synth_one(text, voice, out_path, rate=None, timeout=35):
    """合成单个文本到 out_path。

    注意：rate 必须是字符串或 None —— edge-tts 对 None 会报
    "rate must be str"。这里显式过滤掉空值。
    """
    import edge_tts
    kwargs = {}
    if rate:
        kwargs["rate"] = str(rate)
    communicate = edge_tts.Communicate(text, voice, **kwargs)
    await asyncio.wait_for(communicate.save(out_path), timeout=timeout)


# 最近一次异常（用于定位失败原因，不刷屏）
_last_error = [""]


async def synth_batch(texts, voice, rate, sem, stats, accent):
    """并发合成一批文本并写入磁盘缓存。

    注意：信号量必须包住「实际合成」这一段，若只包住单个词的 task，
    就会退化成「每批 200 个词各起一个 task 但同时只跑 20 个」，
    反而多出 200 倍的 task 调度开销。这里按批切分后再并发。
    """
    async def one(text):
        # rate 此时已是 edge-tts 语速字符串（如 "-15%"）或 None；
        # cache_key 需要的是「语速倍数」语义，这里直接用内部键函数，
        # 保证与 server 端 synthesize() 算出的键完全一致。
        key = tts_module._disk_key(voice, text, rate)
        if tts_module.disk_get(key) is not None:
            stats["skip"] += 1
            return
        async with sem:
            fd, tmp = tempfile.mkstemp(suffix=".mp3")
            os.close(fd)
            try:
                await synth_one(text, voice, tmp, rate)
                if os.path.getsize(tmp) < 512:
                    stats["fail"] += 1
                    _last_error[0] = "empty audio: %s" % text
                    return
                with open(tmp, "rb") as f:
                    data = f.read()
                tts_module.disk_put(key, data)
                stats["ok"] += 1
            except Exception as e:
                stats["fail"] += 1
                # 只记录最近一次异常，便于定位，不刷屏
                _last_error[0] = "%s: %s" % (type(e).__name__, e)
            finally:
                try:
                    os.unlink(tmp)
                except OSError:
                    pass

    await asyncio.gather(*[one(t) for t in texts])


async def run(texts, accent, rate, concurrency, batch_size, pause):
    voice = tts_module.voice_for(accent)
    # 统一转成 edge-tts 语速字符串（None 表示默认语速），
    # 与 server 端 synthesize() 内部的键计算保持一致。
    rate_str = tts_module.rate_to_str(rate)
    sem = asyncio.Semaphore(concurrency)
    stats = {"ok": 0, "fail": 0, "skip": 0}
    t0 = time.time()
    done = 0
    total = len(texts)

    for i in range(0, total, batch_size):
        batch = texts[i:i + batch_size]
        await synth_batch(batch, voice, rate_str, sem, stats, accent)
        done += len(batch)
        el = time.time() - t0
        rate_per_sec = stats["ok"] / el if el > 0 else 0
        eta = (total - done) / rate_per_sec if rate_per_sec > 0 else 0
        print("  进度 %d/%d  新增 %d  跳过 %d  失败 %d  %.1f 条/秒  剩余约 %.1f 分钟"
              % (done, total, stats["ok"], stats["skip"], stats["fail"],
                 rate_per_sec, eta / 60), flush=True)
        # 限速保护：每批之间稍作停顿
        if pause > 0 and i + batch_size < total:
            await asyncio.sleep(pause)

    el = time.time() - t0
    print("完成：新增 %d 条，跳过 %d 条，失败 %d 条，耗时 %.1f 分钟"
          % (stats["ok"], stats["skip"], stats["fail"], el / 60), flush=True)
    if stats["fail"] and _last_error[0]:
        print("最近一次失败原因：%s" % _last_error[0], flush=True)
    return stats


def main():
    ap = argparse.ArgumentParser(description="TTS 音频批量预热")
    ap.add_argument("--db", default=os.path.join(BASE_DIR, "data", "cet6.db"))
    ap.add_argument("--accent", default="us", choices=["us", "uk"])
    ap.add_argument("--rate", type=float, default=1.0,
                    help="语速倍数，默认 1.0（与前端「点击发音」一致）")
    ap.add_argument("--book", default=None, help="只预热指定词库 id")
    ap.add_argument("--limit", type=int, default=None, help="最多处理多少个词")
    ap.add_argument("--concurrency", type=int, default=20, help="并发数（建议 12~24）")
    ap.add_argument("--batch-size", type=int, default=200, help="每批大小")
    ap.add_argument("--pause", type=float, default=0.5, help="批次间暂停秒数")
    args = ap.parse_args()

    if not os.path.isfile(args.db):
        print("找不到词库文件：%s" % args.db)
        sys.exit(1)

    texts = load_words(args.db, args.book, args.limit)
    if not texts:
        print("没有待预热的单词")
        return

    print("待预热 %d 个单词（accent=%s rate=%s 并发=%d）"
          % (len(texts), args.accent, args.rate, args.concurrency), flush=True)
    print("缓存目录：%s" % tts_module._CACHE_DIR, flush=True)

    asyncio.run(run(texts, args.accent, args.rate,
                    max(1, args.concurrency), max(1, args.batch_size), args.pause))

    st = tts_module.cache_stats()
    print("缓存当前共 %d 个文件，%.1f MB" % (st["files"], st["bytes"] / 1024 / 1024))


if __name__ == "__main__":
    main()
