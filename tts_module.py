# -*- coding: utf-8 -*-
"""服务端语音合成（TTS）模块。

背景
----
手机（尤其是 Android Chrome）自带的 speechSynthesis 引擎经常无声或干脆不存在，
而网页前端又无法直接调用第三方 TTS（跨域 + 密钥问题）。因此把合成能力放到服务器：
前端请求 /api/tts?text=...&accent=us|uk，服务器用 edge-tts 合成 MP3 后返回。

实现要点
--------
1. edge-tts 是 asyncio 库，但本项目后端是同步多线程 http.server，
   因此在独立的子进程里跑 asyncio，通过 stdin/stdout 传数据，避免污染主线程事件循环。
2. **每个子进程同一时刻只服务一个请求**：worker 通过空闲队列独占分配，
   绝不让两个线程同时写同一个 worker 的 stdin（那会导致请求与响应串包，
   表现为不同文本返回同一段音频）。这是本模块最关键的正确性约束。
3. 合成结果带内存 LRU 缓存，避免同一个例句重复合成（例句是有限集合，命中率很高）。
4. edge-tts 不可用时（未安装 / 网络不通），返回 None，由前端回落到浏览器自带语音。
"""
import json
import os
import queue
import hashlib
import subprocess
import sys
import tempfile
import threading
import time
from collections import OrderedDict

# 音色：美音 / 英音各一个 Neural 音色，音质自然、发音准确
VOICE_US = "en-US-AriaNeural"
VOICE_UK = "en-GB-SoniaNeural"

# 内存缓存：最多保留 400 条 MP3（每条约 20~40KB，总计约 10MB）
_CACHE = OrderedDict()
_CACHE_MAX = 400
_CACHE_LOCK = threading.Lock()

# ---- 磁盘缓存（持久化）----
# 内存缓存随进程重启清空，且容量只有 400 条；而全站有 21000+ 唯一单词，
# 反复点同一个词时内存早已淘汰，于是每次都要重新合成（1.6~2.4s）。
# 磁盘缓存让合成结果长期保留，重启也不丢，命中后毫秒级返回。
_CACHE_DIR = os.environ.get("CET6_TTS_CACHE_DIR") or os.path.join(
    os.path.dirname(os.path.abspath(__file__)), "data", "tts_cache")

# worker 池：服务器只有 2 核，3 个并发合成已接近上限
_MAX_WORKERS = 3
_IDLE_Q = queue.Queue()      # 空闲 worker（独占分配）
_POOL_LOCK = threading.Lock()
_WORKER_COUNT = 0            # 已创建的 worker 总数

# 单次合成超时（秒）：worker 内部也有超时保护，这里是兜底
_SYNTH_TIMEOUT = 40

# 子进程脚本路径（与本模块同目录）
_WORKER = os.path.join(os.path.dirname(os.path.abspath(__file__)), "tts_worker.py")


def _disk_key(voice, text, rate_str):
    """磁盘缓存键：音色 + 文本 + 语速，三者任一不同则音频不同。"""
    raw = "%s|%s|%s" % (voice, text, rate_str or "")
    return hashlib.sha1(raw.encode("utf-8")).hexdigest()


def _disk_path(key):
    # 三级目录打散，避免单个目录下堆积几十万个文件
    return os.path.join(_CACHE_DIR, key[0:2], key[2:4], key + ".mp3")


# 缓存统计的记忆化（避免每次请求都遍历 4 万+ 文件）
_STATS_CACHE = None
_STATS_AT = 0.0
_STATS_TTL = 60.0


def disk_get(key):
    """从磁盘缓存读取音频；未命中返回 None。"""
    try:
        with open(_disk_path(key), "rb") as f:
            data = f.read()
        return data if len(data) > 512 else None
    except OSError:
        return None


def disk_put(key, data):
    """写入磁盘缓存（先写临时文件再原子改名，避免并发读到半个文件）。"""
    path = _disk_path(key)
    folder = os.path.dirname(path)
    try:
        os.makedirs(folder, exist_ok=True)
        fd, tmp = tempfile.mkstemp(dir=folder, suffix=".tmp")
        try:
            with os.fdopen(fd, "wb") as f:
                f.write(data)
            os.replace(tmp, path)
            return True
        except Exception:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            return False
    except OSError:
        return False


def cache_stats():
    """缓存统计（供运维查看）。

    注意：缓存目录已有 4 万+ 文件，每次 os.walk + stat 都要 0.5s 以上，
    而 /api/tts/stats 是给运维看的监控接口，没必要每次都重算。
    这里做 60 秒记忆化：既省磁盘 IO，也不会让接口在低配机器上拖慢。
    """
    global _STATS_CACHE, _STATS_AT
    now = time.time()
    if _STATS_CACHE is not None and (now - _STATS_AT) < _STATS_TTL:
        return dict(_STATS_CACHE)
    n = 0
    size = 0
    for root, _dirs, files in os.walk(_CACHE_DIR):
        for fn in files:
            n += 1
            try:
                size += os.path.getsize(os.path.join(root, fn))
            except OSError:
                pass
    st = {"dir": _CACHE_DIR, "files": n, "bytes": size}
    _STATS_CACHE = st
    _STATS_AT = now
    return dict(st)


# ---- 供预热脚本复用的键计算（必须与 synthesize() 完全一致）----

def voice_for(accent):
    """accent -> edge-tts 音色名。"""
    return VOICE_UK if accent == "uk" else VOICE_US


def rate_to_str(rate):
    """语速倍数 -> edge-tts 语速字符串（None 表示默认语速）。"""
    if not rate:
        return None
    try:
        r = float(rate)
    except (TypeError, ValueError):
        return None
    if r <= 0.6:
        r = 0.6
    elif r >= 1.4:
        r = 1.4
    pct = int(round((r - 1.0) * 100))
    if not pct:
        return None
    return ("+%d%%" % pct) if pct > 0 else ("%d%%" % pct)


def cache_key(text, accent, rate):
    """给定文本/音色/语速，返回磁盘缓存键。"""
    return _disk_key(voice_for(accent), text, rate_to_str(rate))




def _cache_get(key):
    with _CACHE_LOCK:
        if key in _CACHE:
            _CACHE.move_to_end(key)
            return _CACHE[key]
    return None


def _cache_put(key, data):
    with _CACHE_LOCK:
        _CACHE[key] = data
        _CACHE.move_to_end(key)
        while len(_CACHE) > _CACHE_MAX:
            _CACHE.popitem(last=False)


def _spawn_worker():
    """新建一个合成子进程；失败返回 None。"""
    if not os.path.isfile(_WORKER):
        return None
    try:
        return subprocess.Popen(
            [sys.executable, _WORKER],
            stdin=subprocess.PIPE, stdout=subprocess.PIPE, stderr=subprocess.DEVNULL,
            bufsize=0,
        )
    except Exception:
        return None


def _acquire_worker(timeout=30):
    """取一个 worker（独占）。优先复用空闲的；池未满则立即新建。

    重要（历史缺陷修复）：
    原实现先在空闲队列上阻塞等待 timeout 秒，之后才考虑新建 worker。
    但队列里之所以没有空闲 worker，正是因为「池子小 + 都在忙」，
    于是**服务刚启动、队列为空时，第一个请求会白等满 30 秒**
    ——此时队列里根本不会有 worker 出现，等待毫无意义。
    现在改为：先非阻塞地看一眼有没有空闲的，没有就立刻新建；
    只有在池子已满（都是真忙）时才阻塞等待，形成正确的背压。
    """
    global _WORKER_COUNT
    # 1) 先非阻塞取一个空闲 worker（几乎总能在池未满时命中）
    try:
        proc = _IDLE_Q.get_nowait()
        if proc.poll() is None:
            return proc
        # 拿到的是死进程，丢弃并继续走新建流程
        _release_worker(proc, dead=True)
    except queue.Empty:
        pass

    # 2) 池子未满 → 立刻新建，不做任何等待
    with _POOL_LOCK:
        if _WORKER_COUNT < _MAX_WORKERS:
            _WORKER_COUNT += 1
            proc = _spawn_worker()
            if proc is None:
                _WORKER_COUNT = max(0, _WORKER_COUNT - 1)
                return None
            return proc

    # 3) 池子已满 → 阻塞等待一个空闲 worker 归还（真正的背压）
    try:
        proc = _IDLE_Q.get(timeout=timeout)
        if proc.poll() is None:
            return proc
        _release_worker(proc, dead=True)
    except queue.Empty:
        return None

    # 死进程，递归重取一次
    return _acquire_worker(timeout=timeout)


def _release_worker(proc, dead=False):
    """把 worker 放回空闲队列；dead=True 表示已损坏，直接丢弃。"""
    global _WORKER_COUNT
    if proc is None:
        return
    if dead:
        try:
            proc.kill()
        except Exception:
            pass
        with _POOL_LOCK:
            _WORKER_COUNT = max(0, _WORKER_COUNT - 1)
        return
    if proc.poll() is None:
        _IDLE_Q.put(proc)
    else:
        with _POOL_LOCK:
            _WORKER_COUNT = max(0, _WORKER_COUNT - 1)


def synthesize(text, accent="us", rate=None):
    """把文本合成为 MP3 字节；失败返回 None。

    accent: "us" 美音 / "uk" 英音
    rate: 语速，0.5~1.5 的倍数（1.0 为正常语速）
    """
    if not text:
        return None
    text = str(text).strip()
    if not text:
        return None
    # 限制长度，避免超长文本拖垮合成进程
    if len(text) > 300:
        text = text[:300]
    voice = VOICE_UK if accent == "uk" else VOICE_US

    # edge-tts 的语速用百分比字符串表达：+50% / -30%
    rate_str = rate_to_str(rate)

    key = (voice, text, rate_str or "")
    hit = _cache_get(key)
    if hit is not None:
        return hit

    # 磁盘缓存：命中则直接返回（毫秒级），这是本次提速的关键
    dkey = _disk_key(voice, text, rate_str)
    hit = disk_get(dkey)
    if hit is not None:
        _cache_put(key, hit)
        return hit

    payload = json.dumps({"text": text, "voice": voice, "rate": rate_str},
                         ensure_ascii=False).encode("utf-8")

    for attempt in (0, 1):
        proc = _acquire_worker()
        if proc is None:
            return None
        try:
            # 此 worker 全程独占，直到归还为止
            proc.stdin.write(payload + b"\n")
            proc.stdin.flush()
            # 子进程返回一行 JSON：{"ok":true,"b64":"..."} 或 {"ok":false,"error":"..."}
            line = proc.stdout.readline()
            if not line:
                # 子进程已退出，丢弃后重建再试一次
                _release_worker(proc, dead=True)
                continue
            obj = json.loads(line.decode("utf-8", "replace"))
            _release_worker(proc)
            if not obj.get("ok"):
                return None
            import base64
            data = base64.b64decode(obj["b64"])
            if not data:
                return None
            _cache_put(key, data)
            disk_put(dkey, data)
            return data
        except Exception:
            _release_worker(proc, dead=True)
            if attempt == 1:
                return None
    return None
