"""core-docs 插件工具的公共部分：读 stdin 的 JSON、路径限制在工作区内、stdout 只输出 JSON。

约定（design/plugins.md C2）：
- 输入：stdin 一个 JSON 对象；输出：stdout 一个 JSON 对象（成功为结果本身，失败为 {"error": "..."} 且退出码 1）。
- 日志：只写 stderr，格式 `HH:MM:SS [阶段] 内容`。
- 工作目录与 AO_WORKSPACE：工作区文件夹；工具读写的路径都必须落在它里面（按真实路径核对，符号链接逃逸也拒绝）。
"""

from __future__ import annotations

import json
import os
import sys
import time
import traceback
from typing import Any, Callable

_T0 = time.time()


def log(stage: str, msg: str) -> None:
    """人读的日志行（stderr）。"""
    sys.stderr.write(f"{time.strftime('%H:%M:%S')} [{stage}] {msg}\n")
    sys.stderr.flush()


class ToolError(Exception):
    """参数或输入不对：信息原样回给调用方（模型据此改正）。"""


def workspace() -> str:
    ws = os.environ.get("AO_WORKSPACE") or os.getcwd()
    return os.path.realpath(ws)


def _inside(path: str, root: str) -> bool:
    return path == root or path.startswith(root.rstrip(os.sep) + os.sep)


def resolve_in(raw: Any, what: str = "path", must_exist: bool = True) -> str:
    """工作区内的路径（相对工作区，或工作区内的绝对路径）→ 真实绝对路径；越界抛 ToolError。"""
    if not isinstance(raw, str) or raw.strip() == "" or "\0" in raw:
        raise ToolError(f"{what} is required")
    root = workspace()
    p = raw.strip()
    full = p if os.path.isabs(p) else os.path.join(root, p)
    # 父目录按真实路径核对；目标本身（存在时）也核对，防止符号链接指出工作区
    real = os.path.realpath(full)
    if not _inside(real, root):
        raise ToolError(f"{what} {raw} is outside the workspace folder {root}")
    if must_exist and not os.path.exists(real):
        raise ToolError(f"{what} {raw} does not exist")
    return real


def rel(path: str) -> str:
    """相对工作区的路径（/ 分隔），用于输出。"""
    r = os.path.relpath(path, workspace())
    return r.replace(os.sep, "/")


OUTPUT_DIRS = ("输出", "outputs")


def output_in(raw: Any, what: str = "out") -> str:
    """填写结果的位置：只能在工作区的 输出/ 或 outputs/ 下（与引擎的 ws_write 一致）。"""
    path = resolve_in(raw, what, must_exist=False)
    parts = rel(path).split("/")
    if len(parts) < 2 or parts[0] not in OUTPUT_DIRS:
        raise ToolError(f"{what} must be under 输出/ or outputs/ of the workspace folder (e.g. 输出/{os.path.basename(path)})")
    return path


def free_target(path: str) -> str:
    """不覆盖已有文件：重名时加 “ (1)” “ (2)” …"""
    if not os.path.exists(path):
        return path
    stem, ext = os.path.splitext(path)
    for i in range(1, 1000):
        cand = f"{stem} ({i}){ext}"
        if not os.path.exists(cand):
            return cand
    raise ToolError(f"too many files named {os.path.basename(path)}")


def settings() -> dict[str, Any]:
    raw = os.environ.get("AO_SETTINGS")
    if not raw:
        return {}
    try:
        v = json.loads(raw)
        return v if isinstance(v, dict) else {}
    except ValueError:
        return {}


def soffice() -> str | None:
    """LibreOffice 的命令行（用来无界面重算）；没有安装时为 None。"""
    import shutil

    for name in (os.environ.get("AO_SOFFICE") or "", "soffice", "libreoffice"):
        if name and shutil.which(name):
            return shutil.which(name)
    for cand in (r"C:\Program Files\LibreOffice\program\soffice.exe", r"C:\Program Files (x86)\LibreOffice\program\soffice.exe", "/Applications/LibreOffice.app/Contents/MacOS/soffice"):
        if os.path.exists(cand):
            return cand
    return None


def recalc_copy(path: str, timeout: float = 180) -> str | None:
    """用 LibreOffice 无界面打开并另存一份（公式重算、结果写进缓存值），返回临时副本路径；没有 LibreOffice 返回 None。
    原文件不动（LibreOffice 另存可能改变样式细节）。"""
    import subprocess
    import tempfile

    exe = soffice()
    if exe is None:
        return None
    tmp = tempfile.mkdtemp(prefix="ao-recalc-")
    profile = tempfile.mkdtemp(prefix="ao-lo-profile-")
    cmd = [exe, f"-env:UserInstallation=file:///{profile.lstrip('/').replace(os.sep, '/')}", "--headless", "--norestore", "--convert-to", "xlsx", "--outdir", tmp, path]
    log("recalc", f"libreoffice headless recalculation of {os.path.basename(path)}")
    t0 = time.time()
    p = subprocess.run(cmd, capture_output=True, text=True, timeout=timeout)
    out = os.path.join(tmp, os.path.splitext(os.path.basename(path))[0] + ".xlsx")
    if p.returncode != 0 or not os.path.exists(out):
        raise ToolError(f"LibreOffice recalculation failed (exit {p.returncode}): {(p.stderr or p.stdout).strip()[:300]}")
    log("recalc", f"done ({time.time() - t0:.1f}s)")
    return out


def main(name: str, fn: Callable[[dict[str, Any]], Any]) -> None:
    """读 stdin → fn(input) → stdout JSON；异常转成 {"error"} 与退出码 1。"""
    log(name, f"=== {name} start | workspace={workspace()} | python {sys.version.split()[0]} ===")
    try:
        raw = sys.stdin.read()
        args = json.loads(raw) if raw.strip() else {}
        if not isinstance(args, dict):
            raise ToolError("input must be a JSON object")
        out = fn(args)
    except ToolError as e:
        log(name, f"FAILED: {e}")
        sys.stdout.write(json.dumps({"error": str(e)}, ensure_ascii=False))
        sys.stdout.flush()
        log(name, f"=== {name} FAILED | {time.time() - _T0:.1f}s ===")
        sys.exit(1)
    except Exception as e:  # noqa: BLE001 —— 意外错误：一行原因 + traceback 进 stderr
        log(name, f"FAILED: {type(e).__name__}: {e}")
        traceback.print_exc(file=sys.stderr)
        sys.stdout.write(json.dumps({"error": f"{type(e).__name__}: {e}"}, ensure_ascii=False))
        sys.stdout.flush()
        log(name, f"=== {name} FAILED | {time.time() - _T0:.1f}s ===")
        sys.exit(1)
    sys.stdout.write(json.dumps(out, ensure_ascii=False, default=str))
    sys.stdout.flush()
    log(name, f"=== {name} SUCCEEDED | {time.time() - _T0:.1f}s ===")
