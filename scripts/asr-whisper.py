#!/usr/bin/env python3
"""本地语音识别（飞书语音识别限流时兜底）：标准输入是 16k 单声道 16 位 PCM，标准输出是识别出的文字。

用法（hub.channels.feishu.asrCommand）：["<venv>/bin/python", "<本文件>"]
环境变量：AO_ASR_MODEL（默认 small）、AO_ASR_MODELS（模型缓存目录，默认 ~/.pi/always-on/asr/models）、AO_ASR_LANG（默认 zh）。
日志只写标准错误（时间、阶段、耗时），不混进识别结果。
"""
import os
import sys
import time

import numpy as np
from faster_whisper import WhisperModel


def log(stage: str, msg: str) -> None:
    print(f"{time.strftime('%H:%M:%S')} [{stage}] {msg}", file=sys.stderr, flush=True)


def main() -> int:
    t0 = time.time()
    pcm = sys.stdin.buffer.read()
    if len(pcm) < 3200:
        log("asr", "FAILED: audio shorter than 0.1s")
        return 2
    audio = np.frombuffer(pcm, np.int16).astype(np.float32) / 32768.0
    name = os.environ.get("AO_ASR_MODEL", "small")
    root = os.path.expanduser(os.environ.get("AO_ASR_MODELS", "~/.pi/always-on/asr/models"))
    log("load", f"model={name} audio={len(audio) / 16000:.1f}s")
    t = time.time()
    model = WhisperModel(name, device="cpu", compute_type="int8", download_root=root)
    log("load", f"done {time.time() - t:.1f}s")
    t = time.time()
    # initial_prompt 引导输出简体中文和标点
    segments, _ = model.transcribe(audio, language=os.environ.get("AO_ASR_LANG", "zh"), vad_filter=True, initial_prompt="以下是普通话的句子，使用简体中文和标点。")
    text = "".join(s.text for s in segments).strip()
    log("asr", f"done {time.time() - t:.1f}s chars={len(text)}")
    print(text)
    log("asr", f"SUCCEEDED total {time.time() - t0:.1f}s")
    return 0


if __name__ == "__main__":
    try:
        sys.exit(main())
    except Exception as e:  # noqa: BLE001
        log("asr", f"FAILED: {e}")
        sys.exit(1)
