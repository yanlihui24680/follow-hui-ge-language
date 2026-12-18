# -*- coding: utf-8 -*-
"""TTS 合成子进程（供 tts_module.py 调用）。

从 stdin 逐行读取 JSON 请求 {"text": "...", "voice": "en-US-AriaNeural"}，
用 edge-tts 合成 MP3，把 base64 编码的结果以一行 JSON 写回 stdout。

单独成进程的原因：edge-tts 基于 asyncio，与后端同步多线程模型混用容易出竞态。
"""
import asyncio
import base64
import json
import sys
import tempfile
import os


async def synth_one(text, voice, out_path, rate=None, timeout=35):
    import edge_tts
    kwargs = {}
    if rate:
        kwargs["rate"] = rate
    communicate = edge_tts.Communicate(text, voice, **kwargs)
    # 超时保护：edge-tts 走公网，网络异常时可能长时间挂起
    await asyncio.wait_for(communicate.save(out_path), timeout=timeout)


def main():
    # 屏蔽 edge-tts 在部分场景下的告警输出，保持 stdout 纯净
    for line in sys.stdin:
        line = line.strip()
        if not line:
            continue
        try:
            req = json.loads(line)
            text = req.get("text", "")
            voice = req.get("voice", "en-US-AriaNeural")
            rate = req.get("rate") or None
            if not text:
                out = {"ok": False, "error": "empty text"}
                sys.stdout.write(json.dumps(out) + "\n")
                sys.stdout.flush()
                continue
            fd, path = tempfile.mkstemp(suffix=".mp3")
            os.close(fd)
            try:
                asyncio.run(synth_one(text, voice, path, rate))
                with open(path, "rb") as f:
                    data = f.read()
                if not data:
                    out = {"ok": False, "error": "empty audio"}
                else:
                    out = {"ok": True, "b64": base64.b64encode(data).decode("ascii")}
            finally:
                try:
                    os.unlink(path)
                except Exception:
                    pass
        except Exception as ex:
            out = {"ok": False, "error": str(ex)}
        sys.stdout.write(json.dumps(out) + "\n")
        sys.stdout.flush()


if __name__ == "__main__":
    main()
