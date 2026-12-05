#!/usr/bin/env node
// 验证 design.md §20.1：BeeGFS 上 node:sqlite 的写延迟、kill -9 后恢复、EXCLUSIVE 锁语义。
// 用法：node sqlite-fs-check.mjs <网络盘目录> [本地盘目录]
// 只做小规模 IO（每个目录几百个事务），可在登录节点运行。退出码：0 全部通过，1 有检查失败，2 参数错误。
import { DatabaseSync } from "node:sqlite";
import { spawn, execFileSync } from "node:child_process";
import { mkdirSync, rmSync, existsSync, statSync } from "node:fs";
import { join } from "node:path";
import os from "node:os";

const t0 = Date.now();
const hhmmss = () => new Date().toTimeString().slice(0, 8);
const log = (phase, msg) => console.log(`${hhmmss()} [${phase}] ${msg}`);
const dur = (ms) => (ms < 1000 ? `${ms.toFixed(0)}ms` : ms < 60000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.floor(ms / 60000)}m${String(Math.round((ms % 60000) / 1000)).padStart(2, "0")}s`);
const results = []; // { check, dir, ok, detail }
const record = (check, dir, ok, detail) => { results.push({ check, dir, ok, detail }); log(check, `${ok ? "PASS" : "FAIL"} ${dir} ${detail}`); };

// ---------------------------------------------------------------- 子进程模式
if (process.argv[2] === "--child-writer") {
  // 持续写事务，直到被 kill -9
  const db = new DatabaseSync(process.argv[3]);
  db.exec("PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL;");
  const ins = db.prepare("INSERT INTO events(owner, payload) VALUES (?, ?)");
  const upd = db.prepare("UPDATE jobs SET n = n + 1 WHERE id = 1");
  for (let i = 0; ; i++) {
    db.exec("BEGIN IMMEDIATE");
    for (let k = 0; k < 20; k++) ins.run("o", "x".repeat(200));
    upd.run();
    db.exec("COMMIT");
    if (i === 0) process.stdout.write("ready\n");
  }
}
if (process.argv[2] === "--child-holder") {
  // 以 EXCLUSIVE 模式写一次后保持连接，供另一进程测试是否被挡住
  const db = new DatabaseSync(process.argv[3]);
  db.exec("PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE;");
  db.exec("INSERT INTO events(owner, payload) VALUES ('holder', 'x')");
  process.stdout.write("holding\n");
  setInterval(() => {}, 1000);
}
if (process.argv[2]?.startsWith("--child")) await new Promise(() => {}); // 子进程只做上面的事，永不进入主流程

// ---------------------------------------------------------------- 主流程
const dirs = process.argv.slice(2).filter((a) => !a.startsWith("--"));
if (dirs.length === 0) { console.error("用法：node sqlite-fs-check.mjs <网络盘目录> [本地盘目录]"); process.exit(2); }

function fsType(dir) {
  try { return execFileSync("stat", ["-f", "-c", "%T", dir], { encoding: "utf8" }).trim(); } catch { return "unknown"; }
}
function schema(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS events(id INTEGER PRIMARY KEY, owner TEXT, payload TEXT);
           CREATE TABLE IF NOT EXISTS jobs(id INTEGER PRIMARY KEY, n INTEGER);
           INSERT OR IGNORE INTO jobs(id, n) VALUES (1, 0);`);
}
const pct = (arr, p) => { const s = [...arr].sort((a, b) => a - b); return s[Math.min(s.length - 1, Math.floor(p * s.length))]; };

function latency(dir, mode) {
  const file = join(dir, `lat-${mode}.db`);
  rmSync(file, { force: true }); rmSync(file + "-journal", { force: true }); rmSync(file + "-wal", { force: true }); rmSync(file + "-shm", { force: true });
  const db = new DatabaseSync(file);
  if (mode === "delete-excl") db.exec("PRAGMA journal_mode=DELETE; PRAGMA locking_mode=EXCLUSIVE; PRAGMA synchronous=FULL;");
  else db.exec("PRAGMA journal_mode=WAL; PRAGMA synchronous=NORMAL;");
  schema(db);
  const ins = db.prepare("INSERT INTO events(owner, payload) VALUES (?, ?)");
  const upd = db.prepare("UPDATE jobs SET n = n + 1 WHERE id = 1");
  const N = 200, lat = [];
  for (let i = 0; i < N; i++) {
    const s = performance.now();
    db.exec("BEGIN IMMEDIATE"); ins.run("o", "x".repeat(300)); upd.run(); db.exec("COMMIT");
    lat.push(performance.now() - s);
  }
  db.close();
  return { p50: pct(lat, 0.5), p95: pct(lat, 0.95), max: Math.max(...lat), tps: N / (lat.reduce((a, b) => a + b, 0) / 1000) };
}

async function crash(dir) {
  const file = join(dir, "crash.db");
  for (const f of [file, file + "-journal"]) rmSync(f, { force: true });
  { const db = new DatabaseSync(file); db.exec("PRAGMA journal_mode=DELETE;"); schema(db); db.close(); }
  const rounds = 5, out = [];
  for (let r = 1; r <= rounds; r++) {
    const child = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", process.argv[1], "--child-writer", file], { stdio: ["ignore", "pipe", "inherit"] });
    await new Promise((res, rej) => { child.stdout.once("data", res); child.once("exit", (c) => rej(new Error(`writer exited early code=${c}`))); });
    await new Promise((r2) => setTimeout(r2, 300 + Math.random() * 700));
    child.kill("SIGKILL");
    await new Promise((res) => child.once("exit", res));
    const hot = existsSync(file + "-journal");
    const db = new DatabaseSync(file);
    const ic = db.prepare("PRAGMA integrity_check").get();
    const { c } = db.prepare("SELECT count(*) AS c FROM events").get();
    const { n } = db.prepare("SELECT n FROM jobs WHERE id = 1").get();
    db.close();
    // 每个事务写 20 条 events 并把 n 加 1，所以恢复后必须满足 c == 20 * n（事务原子性）
    const ok = ic.integrity_check === "ok" && c === 20 * n;
    out.push(ok);
    log("crash", `round ${r}/${rounds} hot-journal=${hot ? "yes" : "no"} integrity=${ic.integrity_check} events=${c} txns=${n} ${ok ? "consistent" : "INCONSISTENT"}`);
  }
  return out.every(Boolean);
}

async function exclusive(dir) {
  const file = join(dir, "excl.db");
  for (const f of [file, file + "-journal"]) rmSync(f, { force: true });
  { const db = new DatabaseSync(file); db.exec("PRAGMA journal_mode=DELETE;"); schema(db); db.close(); }
  const holder = spawn(process.execPath, ["--disable-warning=ExperimentalWarning", process.argv[1], "--child-holder", file], { stdio: ["ignore", "pipe", "inherit"] });
  await new Promise((res) => holder.stdout.once("data", res));
  let blocked = false, detail = "";
  try {
    const db = new DatabaseSync(file, { timeout: 500 });
    db.prepare("SELECT count(*) FROM events").get();
    db.close();
    detail = "second reader was NOT blocked";
  } catch (e) { blocked = /locked|busy/i.test(String(e.message)); detail = `second reader: ${String(e.message).slice(0, 60)}`; }
  holder.kill("SIGKILL"); await new Promise((res) => holder.once("exit", res));
  // 持有者死亡后锁应自动释放
  let released = false;
  try { const db = new DatabaseSync(file, { timeout: 2000 }); db.prepare("SELECT count(*) FROM events").get(); db.close(); released = true; } catch (e) { detail += `; after kill: ${e.message}`; }
  return { ok: blocked && released, detail: `${detail}; released-after-kill=${released}` };
}

console.log(`=== sqlite-fs-check start ${new Date().toLocaleString("sv-SE")} ${Intl.DateTimeFormat().resolvedOptions().timeZone} | host=${os.hostname()} node=${process.version} ===`);
for (const d of dirs) console.log(`         dir=${d} fs=${existsSync(d) ? fsType(d) : "(will create)"}`);

let exit = 0;
try {
  for (const base of dirs) {
    const dir = join(base, `sqlite-check-${process.pid}`);
    mkdirSync(dir, { recursive: true });
    const fs = fsType(dir);
    log("setup", `${dir} fs=${fs}`);
    const modes = /beegfs|nfs|lustre|cifs|smb/i.test(fs) ? ["delete-excl"] : ["delete-excl", "wal"];
    for (const m of modes) {
      const s = Date.now();
      const r = latency(dir, m);
      record("latency", `${fs}/${m}`, r.p95 < 200, `p50=${r.p50.toFixed(1)}ms p95=${r.p95.toFixed(1)}ms max=${r.max.toFixed(1)}ms ~${r.tps.toFixed(0)} txn/s (${dur(Date.now() - s)})`);
    }
    let s = Date.now();
    record("crash", fs, await crash(dir), `5 rounds kill -9 during writes (${dur(Date.now() - s)})`);
    s = Date.now();
    const ex = await exclusive(dir);
    record("exclusive", fs, ex.ok, `${ex.detail} (${dur(Date.now() - s)})`);
    rmSync(dir, { recursive: true, force: true });
  }
} catch (e) {
  console.log(`${hhmmss()} [error] ${e.message}`);
  console.log(e.stack);
  exit = 1;
}

console.log("\n检查结果");
for (const r of results) console.log(`  ${r.ok ? "PASS" : "FAIL"}  ${r.check.padEnd(9)} ${r.dir.padEnd(22)} ${r.detail}`);
const failed = results.filter((r) => !r.ok);
if (failed.length) exit = 1;
console.log(`=== sqlite-fs-check ${exit === 0 ? "SUCCEEDED" : "FAILED"} | ${results.length - failed.length}/${results.length} passed | total ${dur(Date.now() - t0)} ===`);
process.exit(exit);
