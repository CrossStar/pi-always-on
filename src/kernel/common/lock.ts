// 角色进程的单实例锁（design.md §3.3）。
// 不能依赖 flock/fcntl：moon 的 BeeGFS 关闭了全局文件锁，锁只在本节点生效。
// 做法：O_CREAT|O_EXCL 创建锁文件（BeeGFS 元数据服务器保证跨节点原子），定期更新 mtime 作为心跳。

import { closeSync, openSync, readFileSync, renameSync, statSync, unlinkSync, utimesSync, writeSync } from 'node:fs';
import { hostname } from 'node:os';
import { resolve } from 'node:path';
import { randomBytes } from 'node:crypto';
import { sleepSync } from './atomic-file.ts';

export interface LockOwner {
  host: string;
  pid: number;
  token: string;
  acquiredAt: string;
}

export interface LockOptions {
  /** 心跳间隔，默认 10 秒。 */
  heartbeatMs?: number;
  /** 异机持有者多久没心跳视为失效，默认 60 秒。 */
  staleMs?: number;
  host?: string;
  now?: () => number;
}

export class LockHeldError extends Error {
  readonly owner: LockOwner | undefined;
  constructor(path: string, owner: LockOwner | undefined) {
    super(
      owner === undefined
        ? `lock ${path} is held by an unknown owner`
        : `lock ${path} is held by pid ${owner.pid} on ${owner.host} (since ${owner.acquiredAt})`,
    );
    this.owner = owner;
  }
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 本进程当前持有的锁（路径 → token）：用于识别“记录里是本机本进程号、但其实是上一个同号进程留下的”旧锁。 */
const heldHere = new Map<string, string>();

function readOwner(path: string): LockOwner | undefined {
  try {
    const parsed = JSON.parse(readFileSync(path, 'utf8')) as Partial<LockOwner>;
    if (typeof parsed.host === 'string' && typeof parsed.pid === 'number' && typeof parsed.token === 'string') {
      return { host: parsed.host, pid: parsed.pid, token: parsed.token, acquiredAt: String(parsed.acquiredAt ?? '') };
    }
  } catch {
    // 锁文件正在写入或已损坏
  }
  return undefined;
}

export class InstanceLock {
  readonly path: string;
  readonly owner: LockOwner;
  #timer: NodeJS.Timeout | undefined;
  #released = false;

  private constructor(path: string, owner: LockOwner, heartbeatMs: number) {
    this.path = path;
    this.owner = owner;
    this.#timer = setInterval(() => this.#beat(), heartbeatMs);
    this.#timer.unref();
  }

  /** 获取锁；已被存活的持有者占用时抛 LockHeldError。 */
  static acquire(path: string, options: LockOptions = {}): InstanceLock {
    const host = options.host ?? hostname();
    const now = options.now ?? Date.now;
    const staleMs = options.staleMs ?? 60_000;
    const owner: LockOwner = { host, pid: process.pid, token: randomBytes(8).toString('hex'), acquiredAt: new Date(now()).toISOString() };
    for (let attempt = 0; attempt < 3; attempt += 1) {
      try {
        const fd = openSync(path, 'wx', 0o600);
        try {
          writeSync(fd, JSON.stringify(owner));
        } finally {
          closeSync(fd);
        }
        heldHere.set(resolve(path), owner.token);
        return new InstanceLock(path, owner, options.heartbeatMs ?? 10_000);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Windows：删除待完成（delete pending）的文件上 O_EXCL 创建会报 EPERM，等同于仍被占用，重试
        if (process.platform === 'win32' && code === 'EPERM') {
          sleepSync(50);
          continue;
        }
        if (code !== 'EEXIST') throw error;
      }
      const current = readOwner(path);
      let stale: boolean;
      if (current === undefined) {
        // 内容不完整：看 mtime 是否也已过期
        stale = isOlderThan(path, staleMs, now());
      } else if (current.host === host && current.pid === process.pid) {
        // 记录的是本进程号：容器里的 daemon 总是 pid 1，被强杀（OOM、docker rm -f）后重启会看到上一个 pid 1 留下的锁。
        // 本进程确实持有这把锁时才算占用，否则是旧锁
        stale = heldHere.get(resolve(path)) !== current.token;
      } else if (current.host === host) {
        stale = !pidAlive(current.pid);
      } else {
        stale = isOlderThan(path, staleMs, now());
      }
      if (!stale) throw new LockHeldError(path, current);
      // 先 rename 走旧锁再重试 O_EXCL，避免两个接管者互相覆盖
      try {
        renameSync(path, `${path}.stale-${process.pid}-${randomBytes(3).toString('hex')}`);
      } catch (error) {
        const code = (error as NodeJS.ErrnoException).code;
        // Windows 上目标正被另一进程打开（例如另一个接管者正在读）时 rename 会短暂失败：下一轮再试
        const transient = process.platform === 'win32' && (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES');
        if (code !== 'ENOENT' && !transient) throw error;
      }
    }
    throw new LockHeldError(path, readOwner(path));
  }

  #beat(): void {
    if (this.#released) return;
    const current = readOwner(this.path);
    if (current?.token !== this.owner.token) {
      // 锁已被接管：停止心跳，交由调用方决定是否退出
      this.#stop();
      return;
    }
    const t = new Date();
    try {
      utimesSync(this.path, t, t);
    } catch {
      // 下一次心跳再试
    }
  }

  /** 当前进程是否仍持有锁。 */
  held(): boolean {
    return !this.#released && readOwner(this.path)?.token === this.owner.token;
  }

  #stop(): void {
    if (this.#timer !== undefined) clearInterval(this.#timer);
    this.#timer = undefined;
  }

  release(): void {
    if (this.#released) return;
    this.#stop();
    this.#released = true;
    if (heldHere.get(resolve(this.path)) === this.owner.token) heldHere.delete(resolve(this.path));
    if (readOwner(this.path)?.token === this.owner.token) {
      try {
        unlinkSync(this.path);
      } catch {
        // 已被删除
      }
    }
  }
}

function isOlderThan(path: string, ms: number, now: number): boolean {
  try {
    return now - statSync(path).mtimeMs > ms;
  } catch {
    return true;
  }
}
