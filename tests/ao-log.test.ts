// Tests for the ao.log.v1 libraries: lib/python/ao_log.py and lib/bash/ao_log.sh.
import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, existsSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { findModernBash, findPython } from "./fixtures/tools.ts";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const PY_LIB = join(ROOT, "lib", "python");
const SH_LIB = join(ROOT, "lib", "bash", "ao_log.sh");
const PYTHON = findPython();
const BASH = findModernBash();
const skipPython = PYTHON === undefined ? "no Python 3 interpreter (python3 / python / py -3) found" : false;
const skipBash =
  process.platform === "win32"
    ? "ao_log.sh needs a POSIX bash >= 4.2 (not supported on Windows)"
    : BASH === undefined
      ? "no bash >= 4.2 found (macOS: brew install bash)"
      : false;

interface AoEvent {
  v: number;
  seq: number;
  ts: string;
  elapsed: number;
  type: string;
  phase?: string;
  level: string;
  msg?: string;
  data?: Record<string, unknown>;
}

interface RunOutcome {
  code: number | null;
  stderr: string;
}

const TS_RE = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}[+-]\d{2}:\d{2}$/;
const START_RE = /^=== (\S+) start \d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2} [+-]\d{2}:\d{2}( \| .+)? ===$/;
const END_RE = /^=== (\S+) (SUCCEEDED|FAILED) \| (.+) \| total (\d+s|\d+m\d{2}s|\d+h\d{2}m) ===$/;
const BODY_RE = /^\d{2}:\d{2}:\d{2} \[[^\]]+\] .*$/;
const LEVELS = new Set(["debug", "info", "warn", "error"]);
const ALLOWED_KEYS = new Set(["v", "seq", "ts", "elapsed", "type", "phase", "level", "msg", "data"]);

function tempDir(): string {
  return mkdtempSync(join(tmpdir(), "ao-log-test-"));
}

function baseEnv(extra: Record<string, string>): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...process.env, NO_COLOR: "1", AO_LOG_PLAIN: "1" };
  delete env["PI_AO_RUN_DIR"];
  delete env["PI_AO_RUN_ID"];
  return { ...env, ...extra };
}

function runPython(cwd: string, code: string, env: Record<string, string>, args: string[] = []): RunOutcome {
  const script = join(cwd, "script.py");
  writeFileSync(script, `import sys\nsys.path.insert(0, ${JSON.stringify(PY_LIB)})\n${code}`);
  const [py = "python3", ...pre] = PYTHON ?? [];
  const r = spawnSync(py, [...pre, script, ...args], { cwd, env: baseEnv(env), encoding: "utf8", timeout: 60_000, windowsHide: true });
  return { code: r.status, stderr: r.stderr };
}

function runBash(cwd: string, code: string, env: Record<string, string>, args: string[] = []): RunOutcome {
  const script = join(cwd, "script.sh");
  writeFileSync(script, `set -euo pipefail\nsource ${JSON.stringify(SH_LIB)}\n${code}`);
  const r = spawnSync(BASH ?? "bash", [script, ...args], { cwd, env: baseEnv(env), encoding: "utf8", timeout: 60_000 });
  return { code: r.status, stderr: r.stderr };
}

function readEvents(dir: string): AoEvent[] {
  const text = readFileSync(join(dir, "events.jsonl"), "utf8");
  assert.ok(text.endsWith("\n"), "events.jsonl ends with a newline");
  return text
    .split("\n")
    .filter((l) => l.length > 0)
    .map((l) => JSON.parse(l) as AoEvent);
}

function readLog(dir: string): string[] {
  return readFileSync(join(dir, "run.log"), "utf8").split("\n").filter((l) => l.length > 0);
}

function checkEvents(events: AoEvent[]): void {
  assert.ok(events.length > 0);
  events.forEach((e, i) => {
    assert.equal(e.v, 1);
    assert.equal(e.seq, i + 1, "seq strictly increasing from 1");
    assert.match(e.ts, TS_RE);
    assert.equal(typeof e.elapsed, "number");
    assert.ok(e.elapsed >= 0);
    assert.equal(typeof e.type, "string");
    assert.ok(LEVELS.has(e.level), `level ${e.level}`);
    for (const k of Object.keys(e)) assert.ok(ALLOWED_KEYS.has(k), `unexpected key ${k}`);
    if (e.phase !== undefined) assert.equal(typeof e.phase, "string");
    if (e.data !== undefined) assert.equal(typeof e.data, "object");
  });
  for (let i = 1; i < events.length; i++) {
    const a = events[i - 1];
    const b = events[i];
    assert.ok(a !== undefined && b !== undefined);
    assert.ok(b.elapsed >= a.elapsed, "elapsed is monotonic");
  }
  const first = events[0];
  const last = events[events.length - 1];
  assert.equal(first?.type, "run.start");
  assert.equal(last?.type, "run.end");
}

function checkLog(lines: string[], name: string, status: "SUCCEEDED" | "FAILED"): void {
  const first = lines[0] ?? "";
  const last = lines[lines.length - 1] ?? "";
  const s = START_RE.exec(first);
  assert.ok(s, `start line: ${first}`);
  assert.equal(s[1], name);
  const e = END_RE.exec(last);
  assert.ok(e, `end line: ${last}`);
  assert.equal(e[1], name);
  assert.equal(e[2], status);
  for (const l of lines.slice(1, -1)) {
    assert.ok(BODY_RE.test(l) || l.startsWith("    ") || l.startsWith("--- "), `body line: ${l}`);
    assert.ok(!/\{['"]/.test(l) || l.startsWith("    "), `no raw dict in human line: ${l}`);
  }
}

function byType(events: AoEvent[], type: string): AoEvent[] {
  return events.filter((e) => e.type === type);
}

function one(events: AoEvent[], type: string): AoEvent {
  const found = byType(events, type);
  assert.equal(found.length, 1, `exactly one ${type}`);
  const e = found[0];
  assert.ok(e !== undefined);
  return e;
}

function keySignatures(events: AoEvent[]): Map<string, Set<string>> {
  const m = new Map<string, Set<string>>();
  for (const e of events) {
    const sig = Object.keys(e).sort().join(",");
    const set = m.get(e.type) ?? new Set<string>();
    set.add(sig);
    m.set(e.type, set);
  }
  return m;
}

const PY_OK = `
from ao_log import Run
n = 200
with Run("train", params={"lr": 3e-5, "model": "qwen 7b"}) as run:
    run.source("trainer", "logs/trainer.log")
    with run.phase("train"):
        for i in run.progress(range(n), total=n):
            if i % 50 == 0:
                run.metric(step=i, loss=0.5)
    run.log("note", level="warn", key="value")
    run.result("succeeded", summary="acc=0.81", acc=0.81)
`;

const PY_FAIL = `
from ao_log import Run
with Run("train") as run:
    with run.phase("load"):
        raise ValueError("boom here")
`;

const SH_OK = `
ao_start train lr=3e-5 "model=qwen 7b"
ao_source trainer logs/trainer.log
ao_phase train
for ((i = 0; i < 200; i++)); do
  if ((i % 50 == 0)); then ao_metric step=$i loss=0.5; fi
  ao_progress $((i + 1)) 200
done
ao_phase_end
ao_log note warn key=value
ao_result succeeded "acc=0.81" acc=0.81
ao_end
`;

describe("ao_log.py", { skip: skipPython }, () => {
  it("writes run.log and events.jsonl into PI_AO_RUN_DIR", () => {
    const cwd = tempDir();
    try {
      const runDir = join(cwd, "run");
      const r = runPython(cwd, PY_OK, { PI_AO_RUN_DIR: runDir, PI_AO_RUN_ID: "r_1" });
      assert.equal(r.code, 0, r.stderr);
      const lines = readLog(runDir);
      checkLog(lines, "train", "SUCCEEDED");
      assert.match(lines[0] ?? "", /\| lr=3e-05 model="qwen 7b" ===$/);
      assert.ok(lines.some((l) => /^\d{2}:\d{2}:\d{2} \[train\] start$/.test(l)));
      assert.ok(lines.some((l) => /^\d{2}:\d{2}:\d{2} \[train\] done \(\d+s\)$/.test(l)));
      assert.match(lines[lines.length - 1] ?? "", /\| acc=0\.81 \|/);
      // terminal (stderr) receives the same human lines
      assert.ok(r.stderr.includes(lines[0] ?? "<none>"));
      assert.ok(r.stderr.includes(lines[lines.length - 1] ?? "<none>"));

      const ev = readEvents(runDir);
      checkEvents(ev);
      for (const t of ["run.start", "phase.start", "phase.end", "metric", "source", "result", "run.end", "log", "progress"]) {
        assert.ok(byType(ev, t).length > 0, `has ${t}`);
      }
      const start = one(ev, "run.start");
      assert.equal(start.data?.["name"], "train");
      assert.deepEqual(start.data?.["params"], { lr: 3e-5, model: "qwen 7b" });
      assert.ok(Array.isArray(start.data?.["argv"]));
      assert.equal(start.data?.["run_id"], "r_1");
      assert.equal(typeof start.data?.["cwd"], "string");
      assert.equal(typeof start.data?.["host"], "string");
      const pe = one(ev, "phase.end");
      assert.equal(pe.phase, "train");
      assert.equal(typeof pe.data?.["duration"], "number");
      // rate limiting: 200 quick iterations -> only the completion event
      const prog = byType(ev, "progress");
      assert.equal(prog.length, 1);
      assert.equal(prog[0]?.data?.["done"], 200);
      assert.equal(prog[0]?.data?.["total"], 200);
      assert.equal(byType(ev, "metric").length, 4);
      assert.deepEqual(one(ev, "source").data, { name: "trainer", path: "logs/trainer.log" });
      const res = one(ev, "result");
      assert.equal(res.data?.["status"], "succeeded");
      assert.equal(res.data?.["summary"], "acc=0.81");
      assert.equal(res.data?.["acc"], 0.81);
      const end = one(ev, "run.end");
      assert.equal(end.data?.["status"], "succeeded");
      assert.equal(typeof end.data?.["duration"], "number");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("exception => FAILED, one-line reason + traceback, re-raised", () => {
    const cwd = tempDir();
    try {
      const runDir = join(cwd, "run");
      const r = runPython(cwd, PY_FAIL, { PI_AO_RUN_DIR: runDir });
      assert.notEqual(r.code, 0);
      assert.match(r.stderr, /ValueError: boom here/);
      const lines = readLog(runDir);
      checkLog(lines, "train", "FAILED");
      assert.match(lines[lines.length - 1] ?? "", /\| ValueError: boom here \|/);
      const errIdx = lines.findIndex((l) => /\[\S+\] ERROR ValueError: boom here$/.test(l));
      assert.ok(errIdx > 0, "one-line reason");
      assert.match(lines[errIdx + 1] ?? "", /^ {4}Traceback/);
      const ev = readEvents(runDir);
      checkEvents(ev);
      const pe = one(ev, "phase.end");
      assert.equal(pe.data?.["status"], "failed");
      const res = one(ev, "result");
      assert.equal(res.data?.["status"], "failed");
      assert.equal(res.level, "error");
      assert.equal(one(ev, "run.end").data?.["status"], "failed");
      const err = byType(ev, "log").find((e) => e.level === "error");
      assert.ok(typeof err?.data?.["traceback"] === "string");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("SystemExit(0) succeeds, explicit failed result => FAILED", () => {
    const cwd = tempDir();
    try {
      const d1 = join(cwd, "a");
      const r1 = runPython(cwd, `from ao_log import Run\nwith Run("x"):\n    sys.exit(0)\n`, { PI_AO_RUN_DIR: d1 });
      assert.equal(r1.code, 0, r1.stderr);
      checkLog(readLog(d1), "x", "SUCCEEDED");
      const d2 = join(cwd, "b");
      const r2 = runPython(
        cwd,
        `from ao_log import Run\nwith Run("x") as run:\n    run.result("failed", summary="acc below gate")\n`,
        { PI_AO_RUN_DIR: d2 },
      );
      assert.equal(r2.code, 0, r2.stderr);
      const lines = readLog(d2);
      checkLog(lines, "x", "FAILED");
      assert.match(lines[lines.length - 1] ?? "", /\| acc below gate \|/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("without PI_AO_RUN_DIR writes under ./logs/<name>-*/", () => {
    const cwd = tempDir();
    try {
      const r = runPython(cwd, `from ao_log import Run\nwith Run("solo") as run:\n    run.log("hi")\n`, {});
      assert.equal(r.code, 0, r.stderr);
      const dirs = readdirSync(join(cwd, "logs"));
      assert.equal(dirs.length, 1);
      assert.match(dirs[0] ?? "", /^solo-\d{8}-\d{6}$/);
      const d = join(cwd, "logs", dirs[0] ?? "");
      checkLog(readLog(d), "solo", "SUCCEEDED");
      checkEvents(readEvents(d));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("ao_log.sh", { skip: skipBash }, () => {
  it("writes run.log and events.jsonl into PI_AO_RUN_DIR", () => {
    const cwd = tempDir();
    try {
      const runDir = join(cwd, "run");
      const r = runBash(cwd, SH_OK, { PI_AO_RUN_DIR: runDir, PI_AO_RUN_ID: "r_1" });
      assert.equal(r.code, 0, r.stderr);
      const lines = readLog(runDir);
      checkLog(lines, "train", "SUCCEEDED");
      assert.match(lines[0] ?? "", /\| lr=3e-5 model="qwen 7b" ===$/);
      assert.ok(lines.some((l) => /^\d{2}:\d{2}:\d{2} \[train\] start$/.test(l)));
      assert.ok(lines.some((l) => /^\d{2}:\d{2}:\d{2} \[train\] done \(\d+s\)$/.test(l)));
      assert.ok(r.stderr.includes(lines[lines.length - 1] ?? "<none>"));

      const ev = readEvents(runDir);
      checkEvents(ev);
      for (const t of ["run.start", "phase.start", "phase.end", "metric", "source", "result", "run.end", "log", "progress"]) {
        assert.ok(byType(ev, t).length > 0, `has ${t}`);
      }
      const start = one(ev, "run.start");
      assert.equal(start.data?.["name"], "train");
      assert.deepEqual(start.data?.["params"], { lr: 3e-5, model: "qwen 7b" });
      assert.ok(Array.isArray(start.data?.["argv"]));
      assert.equal(start.data?.["run_id"], "r_1");
      const prog = byType(ev, "progress");
      assert.equal(prog.length, 1, "progress events are rate-limited");
      assert.equal(prog[0]?.data?.["done"], 200);
      assert.equal(typeof prog[0]?.data?.["rate"], "number");
      assert.deepEqual(byType(ev, "metric")[0]?.data, { step: 0, loss: 0.5 });
      assert.deepEqual(one(ev, "source").data, { name: "trainer", path: "logs/trainer.log" });
      const res = one(ev, "result");
      assert.deepEqual(res.data, { status: "succeeded", summary: "acc=0.81", acc: 0.81 });
      assert.equal(one(ev, "run.end").data?.["status"], "succeeded");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("unexpected exit 3 => result failed, run.end, exit code preserved", () => {
    const cwd = tempDir();
    try {
      const runDir = join(cwd, "run");
      const r = runBash(cwd, `trap 'echo previous-trap-ran >&2' EXIT\nao_start ev n=1\nao_phase work\nexit 3\n`, {
        PI_AO_RUN_DIR: runDir,
      });
      assert.equal(r.code, 3);
      assert.match(r.stderr, /previous-trap-ran/);
      const lines = readLog(runDir);
      checkLog(lines, "ev", "FAILED");
      assert.match(lines[lines.length - 1] ?? "", /\| exit code 3 \|/);
      const ev = readEvents(runDir);
      checkEvents(ev);
      assert.equal(one(ev, "phase.end").data?.["status"], "failed");
      assert.equal(one(ev, "result").data?.["status"], "failed");
      const end = one(ev, "run.end");
      assert.equal(end.data?.["status"], "failed");
      assert.equal(end.data?.["exit_code"], 3);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("set -e failure and SIGTERM are recorded with the real exit code", () => {
    const cwd = tempDir();
    try {
      const d1 = join(cwd, "a");
      const r1 = runBash(cwd, `ao_start ev\nfalse\nao_end\n`, { PI_AO_RUN_DIR: d1 });
      assert.equal(r1.code, 1);
      checkLog(readLog(d1), "ev", "FAILED");
      assert.equal(one(readEvents(d1), "run.end").data?.["exit_code"], 1);
      const d2 = join(cwd, "b");
      const r2 = runBash(cwd, `ao_start ev\nkill -TERM $$\nsleep 5\n`, { PI_AO_RUN_DIR: d2 });
      assert.equal(r2.code, 143);
      const ev = readEvents(d2);
      checkEvents(ev);
      assert.match(one(ev, "result").data?.["summary"] as string, /exit code 143 \(SIGTERM\)/);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("escapes quotes, backslashes, newlines and control characters", () => {
    const cwd = tempDir();
    try {
      const runDir = join(cwd, "run");
      const r = runBash(
        cwd,
        `ao_start esc\nao_log $'say "hi"\\nline2\\\\back\\ttab\\x01ctl' warn "path=C:\\\\x \\"q\\""\nao_end\n`,
        { PI_AO_RUN_DIR: runDir },
      );
      assert.equal(r.code, 0, r.stderr);
      const ev = readEvents(runDir);
      checkEvents(ev);
      const log = one(ev, "log");
      assert.equal(log.level, "warn");
      assert.equal(log.msg, 'say "hi"\nline2\\back\ttab\u0001ctl');
      assert.deepEqual(log.data, { path: 'C:\\x "q"' });
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("exit 0 without ao_end still ends the run as succeeded", () => {
    const cwd = tempDir();
    try {
      const runDir = join(cwd, "run");
      const r = runBash(cwd, `ao_start quick\nao_log hi\n`, { PI_AO_RUN_DIR: runDir });
      assert.equal(r.code, 0, r.stderr);
      checkLog(readLog(runDir), "quick", "SUCCEEDED");
      assert.equal(one(readEvents(runDir), "run.end").data?.["exit_code"], 0);
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });

  it("without PI_AO_RUN_DIR writes under ./logs/<name>-*/", () => {
    const cwd = tempDir();
    try {
      const r = runBash(cwd, `ao_start solo\nao_log hi\nao_end\n`, {});
      assert.equal(r.code, 0, r.stderr);
      assert.ok(existsSync(join(cwd, "logs")));
      const dirs = readdirSync(join(cwd, "logs"));
      assert.equal(dirs.length, 1);
      assert.match(dirs[0] ?? "", /^solo-\d{8}-\d{6}$/);
      const d = join(cwd, "logs", dirs[0] ?? "");
      checkLog(readLog(d), "solo", "SUCCEEDED");
      checkEvents(readEvents(d));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});

describe("Python/Bash consistency", { skip: skipPython || skipBash }, () => {
  it("same top-level keys per event type", () => {
    const cwd = tempDir();
    try {
      const pyDir = join(cwd, "py");
      const shDir = join(cwd, "sh");
      assert.equal(runPython(cwd, PY_OK, { PI_AO_RUN_DIR: pyDir }).code, 0);
      assert.equal(runBash(cwd, SH_OK, { PI_AO_RUN_DIR: shDir }).code, 0);
      const py = readEvents(pyDir);
      const sh = readEvents(shDir);
      assert.deepEqual(
        py.map((e) => e.type),
        sh.map((e) => e.type),
        "same event type sequence",
      );
      const pySig = keySignatures(py);
      const shSig = keySignatures(sh);
      assert.deepEqual([...pySig.keys()].sort(), [...shSig.keys()].sort());
      for (const [type, sigs] of pySig) {
        assert.deepEqual([...sigs].sort(), [...(shSig.get(type) ?? [])].sort(), `keys of ${type}`);
      }
      // the data keys of shared types match as well (run.end has an extra exit_code in Bash)
      for (const type of ["phase.end", "progress", "metric", "source", "result"]) {
        const a = one(py.filter((e) => e.type === type).slice(0, 1), type);
        const b = one(sh.filter((e) => e.type === type).slice(0, 1), type);
        assert.deepEqual(Object.keys(a.data ?? {}).sort(), Object.keys(b.data ?? {}).sort(), `data keys of ${type}`);
      }
      const pyStart = Object.keys(one(py, "run.start").data ?? {}).sort();
      const shStart = Object.keys(one(sh, "run.start").data ?? {}).sort();
      assert.deepEqual(pyStart, shStart, "run.start data keys");
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
});
