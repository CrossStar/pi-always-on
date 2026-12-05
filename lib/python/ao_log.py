"""ao_log: zero-dependency structured run logging (format ``ao.log.v1``).

Writes two files into the run directory:

* ``run.log``      human log (also tee'd to stderr in real time)
* ``events.jsonl`` one JSON event per line (machine readable)

Run directory: ``$PI_AO_RUN_DIR`` when set, otherwise ``./logs/<name>-<YYYYmmdd-HHMMSS>/``.

Usage::

    from ao_log import Run

    with Run("train", params={"lr": 3e-5}) as run:
        run.source("trainer", "logs/trainer.log")
        with run.phase("train"):
            for i in run.progress(range(n), total=n):
                ...
                run.metric(step=i, loss=0.5)
        run.log("message", level="warn", key="value")
        run.result("succeeded", summary="acc=0.81", acc=0.81)

Only the Python standard library is required (Python >= 3.8).  When ``tqdm`` is
importable and stderr is a TTY, it is used to draw the terminal progress bar.

Environment variables:

* ``PI_AO_RUN_DIR``  run directory (written by the pi-always-on runner)
* ``PI_AO_RUN_ID``   recorded in the ``run.start`` event when set
* ``NO_COLOR``       disable ANSI colors (colors are only used on a TTY anyway)
* ``AO_LOG_DEBUG``   show debug-level lines on the terminal (always kept in files)
* ``AO_LOG_PLAIN``   do not use tqdm / carriage-return progress on the terminal
"""

from __future__ import annotations

import datetime as _dt
import json
import math
import os
import socket
import subprocess
import sys
import threading
import time
import traceback
from contextlib import contextmanager
from pathlib import Path
from typing import Any, Dict, Iterable, Iterator, List, Optional, Sequence, TypeVar

__all__ = ["Run", "format_duration", "SCHEMA_VERSION"]

SCHEMA_VERSION = 1
LEVELS = ("debug", "info", "warn", "error")
RESULT_STATUSES = ("succeeded", "failed")
PROGRESS_EVENT_INTERVAL = 5.0  # seconds between progress events in events.jsonl
PROGRESS_DISPLAY_INTERVAL = 0.2  # seconds between terminal progress redraws

T = TypeVar("T")

try:  # optional nicer progress bar
    if os.environ.get("AO_LOG_PLAIN"):
        raise ImportError
    from tqdm import tqdm as _tqdm  # type: ignore
except Exception:  # pragma: no cover - depends on environment
    _tqdm = None


# --------------------------------------------------------------------------- formatting


def format_duration(seconds: float) -> str:
    """45s, 1m23s, 2h05m (same rules as ao_log.sh)."""
    s = int(round(max(0.0, float(seconds))))
    if s < 60:
        return "%ds" % s
    if s < 3600:
        return "%dm%02ds" % (s // 60, s % 60)
    return "%dh%02dm" % (s // 3600, (s % 3600) // 60)


def _fmt_value(v: Any) -> str:
    if isinstance(v, bool):
        return "true" if v else "false"
    if v is None:
        return "null"
    if isinstance(v, float):
        if math.isnan(v):
            return "nan"
        if math.isinf(v):
            return "inf" if v > 0 else "-inf"
        return format(v, ".6g")
    if isinstance(v, (list, tuple, set)):
        return ",".join(_fmt_value(x) for x in v)
    s = str(v)
    if s == "" or any(c.isspace() for c in s):
        return json.dumps(s, ensure_ascii=False)
    return s


def _fmt_kv(d: Dict[str, Any], prefix: str = "") -> List[str]:
    out: List[str] = []
    for k, v in d.items():
        key = prefix + str(k)
        if isinstance(v, dict):
            out.extend(_fmt_kv(v, key + "."))
        else:
            out.append("%s=%s" % (key, _fmt_value(v)))
    return out


def _jsonable(o: Any) -> Any:
    """Convert to strictly valid JSON values (non-finite floats become strings)."""
    if o is None or isinstance(o, (bool, int, str)):
        return o
    if isinstance(o, float):
        if math.isnan(o):
            return "NaN"
        if math.isinf(o):
            return "Infinity" if o > 0 else "-Infinity"
        return o
    if isinstance(o, dict):
        return {str(k): _jsonable(v) for k, v in o.items()}
    if isinstance(o, (list, tuple, set, frozenset)):
        return [_jsonable(x) for x in o]
    if isinstance(o, Path):
        return str(o)
    item = getattr(o, "item", None)  # numpy / torch scalars
    if callable(item):
        try:
            return _jsonable(item())
        except Exception:
            pass
    return str(o)


def _now() -> _dt.datetime:
    return _dt.datetime.now().astimezone()


def _iso(t: _dt.datetime) -> str:
    return t.isoformat(timespec="milliseconds")


def _tz(t: _dt.datetime) -> str:
    z = t.strftime("%z")  # +0800
    return z[:3] + ":" + z[3:] if len(z) == 5 else z


def _git_info(cwd: str) -> Dict[str, Any]:
    info: Dict[str, Any] = {}
    try:
        commit = subprocess.run(
            ["git", "rev-parse", "HEAD"], cwd=cwd, stdout=subprocess.PIPE,
            stderr=subprocess.DEVNULL, timeout=5, check=True,
        ).stdout.decode().strip()
        if commit:
            info["git_commit"] = commit
            status = subprocess.run(
                ["git", "status", "--porcelain", "--untracked-files=no"], cwd=cwd,
                stdout=subprocess.PIPE, stderr=subprocess.DEVNULL, timeout=10, check=True,
            ).stdout.decode()
            info["git_dirty"] = bool(status.strip())
    except Exception:
        pass
    return info


# --------------------------------------------------------------------------- colors

_RESET = "\033[0m"
_COLORS = {"dim": "\033[2m", "bold": "\033[1m", "red": "\033[31m", "green": "\033[32m",
           "yellow": "\033[33m", "cyan": "\033[36m"}


def _use_color(stream: Any) -> bool:
    if os.environ.get("NO_COLOR"):
        return False
    try:
        return bool(stream.isatty())
    except Exception:
        return False


# --------------------------------------------------------------------------- progress


class _Progress:
    """One progress tracker: rate-limited events + terminal display."""

    def __init__(self, run: "Run", total: Optional[int], desc: Optional[str]) -> None:
        self.run = run
        self.total = total
        self.desc = desc
        self.done = 0
        self.t0 = time.monotonic()
        self.last_event = self.t0
        self.last_event_done = -1
        self.last_draw = 0.0
        self.bar: Any = None

    def _stats(self) -> Dict[str, Any]:
        el = max(time.monotonic() - self.t0, 1e-9)
        rate = self.done / el
        eta: Optional[float] = None
        if self.total is not None and rate > 0:
            eta = round(max(self.total - self.done, 0) / rate, 1)
        data: Dict[str, Any] = {"done": self.done, "total": self.total,
                                "rate": round(rate, 3), "eta": eta}
        if self.desc:
            data["desc"] = self.desc
        return data

    def human(self, data: Dict[str, Any]) -> str:
        parts = []
        if self.desc:
            parts.append(self.desc)
        if self.total:
            parts.append("%d/%d %d%%" % (self.done, self.total, 100 * self.done // self.total))
        else:
            parts.append("%d/%s" % (self.done, "?" if self.total is None else self.total))
        parts.append("%.2f/s" % data["rate"])
        parts.append("elapsed " + format_duration(time.monotonic() - self.t0))
        if data["eta"] is not None:
            parts.append("eta " + format_duration(data["eta"]))
        return "progress " + " ".join(parts)

    def update(self, done: int, total: Optional[int] = None) -> None:
        if total is not None:
            self.total = total
        self.done = done
        now = time.monotonic()
        complete = self.total is not None and self.done >= self.total
        self._draw(now, complete)
        if complete or now - self.last_event >= PROGRESS_EVENT_INTERVAL:
            self.flush()

    def flush(self) -> None:
        if self.last_event_done == self.done:
            return
        self.last_event = time.monotonic()
        self.last_event_done = self.done
        data = self._stats()
        self.run._emit("progress", data=data, human=self.human(data), file_only=self._tty())

    def _tty(self) -> bool:
        return self.run._term_progress

    def _draw(self, now: float, force: bool) -> None:
        if not self._tty():
            return
        if _tqdm is not None:
            with self.run._lock:
                if self.bar is None:
                    self.bar = _tqdm(total=self.total, desc=self.desc or self.run._cur_phase_label(),
                                     file=sys.stderr, leave=False, dynamic_ncols=True)
                    self.run._bar = self.bar
                if self.total is not None and self.bar.total != self.total:
                    self.bar.total = self.total
                self.bar.n = self.done
                self.bar.refresh()
            return
        if force:  # completion: close() prints the final line
            return
        if now - self.last_draw < PROGRESS_DISPLAY_INTERVAL:
            return
        self.last_draw = now
        line = "%s [%s] %s" % (_now().strftime("%H:%M:%S"), self.run._cur_phase_label(),
                               self.human(self._stats()))
        with self.run._lock:
            self.run._term_write("\r\033[K" + line[:200], newline=False)
            self.run._cr_active = True

    def close(self) -> None:
        if self.run._ended:
            return
        self.flush()
        with self.run._lock:
            if self.bar is not None:
                try:
                    self.bar.close()
                except Exception:
                    pass
                if self.run._bar is self.bar:
                    self.run._bar = None
                self.bar = None
            if self.run._cr_active:
                self.run._term_write("\r\033[K", newline=False)
                self.run._cr_active = False
        # completion line for the terminal (the file already got it in flush)
        data = self._stats()
        if self._tty():
            self.run._human(self.human(data), term_only=True)


# --------------------------------------------------------------------------- run


class Run:
    """One logged run.  Use as a context manager, or call start()/end()."""

    def __init__(self, name: str, params: Optional[Dict[str, Any]] = None,
                 run_dir: Optional[str] = None, stream: Any = None) -> None:
        self.name = str(name)
        self.params: Dict[str, Any] = dict(params or {})
        self._run_dir_arg = run_dir
        self._stream = stream if stream is not None else sys.stderr
        self._color = _use_color(self._stream)
        self._term_progress = (not os.environ.get("AO_LOG_PLAIN")) and self._stream_isatty()
        self._show_debug = bool(os.environ.get("AO_LOG_DEBUG"))
        self._lock = threading.RLock()
        self._seq = 0
        self._t0 = 0.0
        self._started = False
        self._ended = False
        self._phases: List[Dict[str, Any]] = []
        self._result: Optional[Dict[str, Any]] = None
        self._last_date: Optional[str] = None
        self._cr_active = False
        self._bar: Any = None
        self._log_f: Any = None
        self._ev_f: Any = None
        self.dir: Path = Path(".")

    # ---------------------------------------------------------------- lifecycle

    def __enter__(self) -> "Run":
        return self.start()

    def __exit__(self, exc_type: Any, exc: Any, tb: Any) -> bool:
        if exc_type is None:
            self.end()
        elif issubclass(exc_type, SystemExit) and exc is not None and exc.code in (0, None):
            self.end()
        else:
            if issubclass(exc_type, SystemExit):
                reason = "exit code %s" % (exc.code if exc is not None else "?")
                self._fail(reason, None)
            else:
                reason = "".join(traceback.format_exception_only(exc_type, exc)).strip()
                reason = reason.splitlines()[-1] if reason else exc_type.__name__
                tb_text = "".join(traceback.format_exception(exc_type, exc, tb)).rstrip()
                self._fail(reason, tb_text)
        return False  # never swallow exceptions

    def start(self) -> "Run":
        if self._started:
            return self
        self._started = True
        start = _now()
        self._t0 = time.monotonic()
        self.dir = self._make_dir(start)
        # newline="\n": keep LF on Windows too (text mode would write CRLF; readers expect LF)
        self._log_f = open(self.dir / "run.log", "a", encoding="utf-8", buffering=1, newline="\n")
        self._ev_f = open(self.dir / "events.jsonl", "a", encoding="utf-8", buffering=1, newline="\n")
        self._last_date = start.strftime("%Y-%m-%d")
        cwd = os.getcwd()
        data: Dict[str, Any] = {
            "name": self.name, "params": self.params, "argv": list(sys.argv), "cwd": cwd,
            "host": socket.gethostname(), "pid": os.getpid(), "run_dir": str(self.dir),
            "lang": "python",
        }
        if os.environ.get("PI_AO_RUN_ID"):
            data["run_id"] = os.environ["PI_AO_RUN_ID"]
        data.update(_git_info(cwd))
        head = "=== %s start %s %s" % (self.name, start.strftime("%Y-%m-%d %H:%M:%S"), _tz(start))
        kv = _fmt_kv(self.params)
        if kv:
            head += " | " + " ".join(kv)
        head += " ==="
        self._raw_line(head, color="bold")
        self._emit("run.start", msg="%s start" % self.name, data=data, human=None)
        ctx = []
        if "git_commit" in data:
            ctx.append("commit=%s%s" % (data["git_commit"][:12], "+dirty" if data.get("git_dirty") else ""))
        ctx.append("host=%s" % data["host"])
        ctx.append("dir=%s" % self.dir)
        self._human(" ".join(ctx))
        return self

    def end(self, status: Optional[str] = None, summary: Optional[str] = None) -> None:
        """Finish the run.  Status defaults to the explicit result, else succeeded."""
        if not self._started or self._ended:
            return
        while self._phases:
            self._end_phase(failed=False)
        if status is not None or self._result is None:
            self.result(status or "succeeded", summary=summary)
        res = self._result or {"status": "succeeded", "summary": ""}
        self._finish(res["status"], res.get("summary") or "")

    def _fail(self, reason: str, tb_text: Optional[str]) -> None:
        if not self._started or self._ended:
            return
        while self._phases:
            self._end_phase(failed=True)
        data: Dict[str, Any] = {"reason": reason}
        if tb_text:
            data["traceback"] = tb_text
        human = "ERROR " + reason
        if tb_text:
            human += "\n" + tb_text
        self._emit("log", level="error", msg=reason, data=data, human=human)
        if self._result is None or self._result.get("status") != "failed":
            self.result("failed", summary=reason)
        res = self._result or {"summary": reason}
        self._finish("failed", res.get("summary") or reason)

    def _finish(self, status: str, summary: str) -> None:
        dur = time.monotonic() - self._t0
        self._emit("run.end", level="info" if status == "succeeded" else "error",
                   msg="%s %s" % (self.name, status.upper()),
                   data={"status": status, "duration": round(dur, 3)}, human=None)
        word = "SUCCEEDED" if status == "succeeded" else "FAILED"
        line = "=== %s %s | %s | total %s ===" % (self.name, word, summary or status,
                                                 format_duration(dur))
        self._raw_line(line, color="green" if status == "succeeded" else "red")
        self._ended = True
        for f in (self._log_f, self._ev_f):
            try:
                f.close()
            except Exception:
                pass

    def _make_dir(self, start: _dt.datetime) -> Path:
        explicit = self._run_dir_arg or os.environ.get("PI_AO_RUN_DIR")
        if explicit:
            p = Path(explicit)
            p.mkdir(parents=True, exist_ok=True)
            return p.resolve()
        base = Path("logs")
        base.mkdir(parents=True, exist_ok=True)
        stem = "%s-%s" % (self.name.replace("/", "_"), start.strftime("%Y%m%d-%H%M%S"))
        for i in range(1, 1000):
            p = base / (stem if i == 1 else "%s-%d" % (stem, i))
            try:
                p.mkdir()
                return p.resolve()
            except FileExistsError:
                continue
        raise RuntimeError("ao_log: cannot create run directory under %s" % base)

    # ---------------------------------------------------------------- public API

    @contextmanager
    def phase(self, name: str) -> Iterator["Run"]:
        """Context manager for a timed phase; phases may nest (innermost is current)."""
        self._require()
        self._phases.append({"name": str(name), "t0": time.monotonic()})
        self._emit("phase.start", msg="start", human="start")
        ok = False
        try:
            yield self
            ok = True
        finally:
            if self._phases and not self._ended:
                self._end_phase(failed=not ok)

    def _end_phase(self, failed: bool) -> None:
        ph = self._phases[-1]
        dur = time.monotonic() - ph["t0"]
        data: Dict[str, Any] = {"duration": round(dur, 3)}
        if failed:
            data["status"] = "failed"
        word = "failed" if failed else "done"
        self._emit("phase.end", level="error" if failed else "info",
                   msg="%s %s" % (ph["name"], word), data=data,
                   human="%s (%s)" % (word, format_duration(dur)))
        self._phases.pop()

    def log(self, msg: str, level: str = "info", **fields: Any) -> None:
        self._require()
        if level == "warning":
            level = "warn"
        if level not in LEVELS:
            raise ValueError("ao_log: level must be one of %s" % (LEVELS,))
        human = str(msg)
        kv = _fmt_kv(fields)
        if kv:
            human += " " + " ".join(kv)
        if level != "info":
            human = {"debug": "debug", "warn": "WARN", "error": "ERROR"}[level] + " " + human
        self._emit("log", level=level, msg=str(msg), data=fields or None, human=human,
                   term=level != "debug" or self._show_debug)

    def debug(self, msg: str, **fields: Any) -> None:
        self.log(msg, "debug", **fields)

    def info(self, msg: str, **fields: Any) -> None:
        self.log(msg, "info", **fields)

    def warn(self, msg: str, **fields: Any) -> None:
        self.log(msg, "warn", **fields)

    def error(self, msg: str, **fields: Any) -> None:
        self.log(msg, "error", **fields)

    def metric(self, step: Optional[Any] = None, **values: Any) -> None:
        self._require()
        data: Dict[str, Any] = {}
        if step is not None:
            data["step"] = step
        data.update(values)
        self._emit("metric", data=data, human="metric " + " ".join(_fmt_kv(data)))

    def source(self, name: str, path: str) -> None:
        """Declare a child-process log file to be followed by the daemon."""
        self._require()
        self._emit("source", msg="source %s" % name, data={"name": str(name), "path": str(path)},
                   human="source %s → %s" % (name, path))

    def result(self, status: str, summary: Optional[str] = None,
               outputs: Optional[Sequence[str]] = None, **extra: Any) -> None:
        """Self-reported result (evidence B).  The last call wins."""
        self._require()
        if status not in RESULT_STATUSES:
            raise ValueError("ao_log: result status must be succeeded or failed")
        data: Dict[str, Any] = {"status": status, "summary": summary or ""}
        if outputs:
            data["outputs"] = [str(o) for o in outputs]
        data.update(extra)
        self._result = data
        human = "result %s" % status
        if summary:
            human += " | " + summary
        kv = _fmt_kv(extra)
        if outputs:
            kv.append("outputs=" + ",".join(str(o) for o in outputs))
        if kv:
            human += " | " + " ".join(kv)
        self._emit("result", level="info" if status == "succeeded" else "error",
                   msg=summary or status, data=data, human=human)

    def progress(self, iterable: Iterable[T], total: Optional[int] = None,
                 desc: Optional[str] = None) -> Iterator[T]:
        """Wrap an iterable; progress events are rate-limited to one per 5 s + completion."""
        self._require()
        if total is None:
            try:
                total = len(iterable)  # type: ignore[arg-type]
            except Exception:
                total = None
        tr = _Progress(self, total, desc)
        done = 0
        try:
            for item in iterable:
                yield item
                done += 1
                tr.update(done)
        finally:
            tr.close()

    def progress_update(self, done: int, total: Optional[int] = None,
                        desc: Optional[str] = None) -> None:
        """Manual progress reporting (same rate limiting as progress())."""
        self._require()
        tr = getattr(self, "_manual_progress", None)
        if tr is None or done < tr.done or (total is not None and tr.total != total):
            if tr is not None:
                tr.close()
            tr = _Progress(self, total, desc)
            self._manual_progress = tr
        tr.update(done, total)
        if tr.total is not None and done >= tr.total:
            tr.close()
            self._manual_progress = None

    def path(self, *parts: str) -> Path:
        """Path inside the run directory."""
        return self.dir.joinpath(*parts)

    # ---------------------------------------------------------------- internals

    def _require(self) -> None:
        if not self._started:
            raise RuntimeError("ao_log: Run not started (use `with Run(...)` or run.start())")
        if self._ended:
            raise RuntimeError("ao_log: Run already ended")

    def _stream_isatty(self) -> bool:
        try:
            return bool(self._stream.isatty())
        except Exception:
            return False

    def _cur_phase_label(self) -> str:
        return self._phases[-1]["name"] if self._phases else self.name

    def _emit(self, type_: str, level: str = "info", msg: Optional[str] = None,
              data: Optional[Dict[str, Any]] = None, human: Optional[str] = None,
              term: bool = True, file_only: bool = False) -> None:
        with self._lock:
            if not self._started or self._ended:
                return
            self._seq += 1
            t = _now()
            ev: Dict[str, Any] = {
                "v": SCHEMA_VERSION, "seq": self._seq, "ts": _iso(t),
                "elapsed": round(time.monotonic() - self._t0, 3), "type": type_,
            }
            if self._phases:
                ev["phase"] = self._phases[-1]["name"]
            ev["level"] = level
            if msg:
                ev["msg"] = msg
            if data:
                ev["data"] = _jsonable(data)
            self._ev_f.write(json.dumps(ev, ensure_ascii=False, allow_nan=False, separators=(",", ":")) + "\n")
            self._ev_f.flush()
            if human is not None:
                color = {"warn": "yellow", "error": "red", "debug": "dim"}.get(level)
                self._human(human, t=t, color=color, term=term and not file_only)

    def _human(self, text: str, t: Optional[_dt.datetime] = None, color: Optional[str] = None,
               term: bool = True, term_only: bool = False) -> None:
        with self._lock:
            t = t or _now()
            date = t.strftime("%Y-%m-%d")
            if date != self._last_date and not term_only:
                self._last_date = date
                self._raw_line("--- %s %s ---" % (date, _tz(t)), color="dim")
            lines = str(text).split("\n")
            first = "%s [%s] %s" % (t.strftime("%H:%M:%S"), self._cur_phase_label(), lines[0])
            out = [first] + ["    " + ln for ln in lines[1:]]
            for ln in out:
                if not term_only:
                    self._log_f.write(ln + "\n")
                if term or term_only:
                    self._term_line(ln, color)
            if not term_only:
                self._log_f.flush()

    def _raw_line(self, line: str, color: Optional[str] = None) -> None:
        with self._lock:
            self._log_f.write(line + "\n")
            self._log_f.flush()
            self._term_line(line, color)

    def _term_line(self, line: str, color: Optional[str]) -> None:
        if self._color and color:
            line = _COLORS[color] + line + _RESET
        if self._bar is not None and _tqdm is not None:
            try:
                _tqdm.write(line, file=self._stream)
                return
            except Exception:
                pass
        if self._cr_active:
            self._term_write("\r\033[K", newline=False)
            self._cr_active = False
        self._term_write(line)

    def _term_write(self, s: str, newline: bool = True) -> None:
        try:
            self._stream.write(s + ("\n" if newline else ""))
            self._stream.flush()
        except Exception:
            pass
