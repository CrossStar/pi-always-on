// 本机 daemon 的启动、停止（cli.ts 与 ao setup feishu 共用）。

import { spawn } from 'node:child_process';
import { closeSync, mkdirSync, openSync } from 'node:fs';
import { join } from 'node:path';
import { connectLocal, socketAddress, type RpcPeer } from '../kernel/rpc/peer.ts';
import { findNode } from './node-path.ts';
import { runtimePaths } from './paths.ts';

export async function tryConnect(home: string, role: string): Promise<RpcPeer | undefined> {
  try {
    return await connectLocal(socketAddress(home, role));
  } catch {
    return undefined;
  }
}

export function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}

/** 确保 daemon 已运行（以分离进程启动），返回到指定角色的连接。 */
export async function ensureDaemon(home: string, role: string, timeoutMs = 15_000): Promise<RpcPeer> {
  const existing = await tryConnect(home, role);
  if (existing !== undefined) return existing;
  mkdirSync(join(home, 'logs'), { recursive: true, mode: 0o700 });
  const out = openSync(join(home, 'logs', 'daemon.log'), 'a', 0o600);
  const child = spawn(findNode(), ['--disable-warning=ExperimentalWarning', runtimePaths().cli, 'daemon', '--home', home], {
    detached: true,
    stdio: ['ignore', out, out],
    windowsHide: true,
    env: process.env,
  });
  child.unref();
  closeSync(out); // 子进程已持有自己的副本
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    await new Promise((r) => setTimeout(r, 200));
    const peer = await tryConnect(home, role);
    if (peer !== undefined) return peer;
  }
  throw new Error(`daemon did not start within ${timeoutMs}ms; see ${join(home, 'logs', 'daemon.log')}`);
}

/** 让 daemon 退出并等进程真正结束（锁随之释放）。返回停掉的 pid；没在运行时返回 undefined。 */
export async function stopDaemon(home: string, role: string, timeoutMs = 30_000): Promise<{ pid: number; stopped: boolean } | undefined> {
  const peer = await tryConnect(home, role);
  if (peer === undefined) return undefined;
  const { pid } = await peer.call<{ pid: number }>('daemon.info');
  await peer.call('daemon.shutdown').catch(() => undefined);
  peer.close();
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline && pidAlive(pid)) await new Promise((r) => setTimeout(r, 100));
  return { pid, stopped: !pidAlive(pid) };
}
