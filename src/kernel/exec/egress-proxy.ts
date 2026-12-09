// 沙箱的包镜像出口（docs/feishu.md §6.6，E4）：开发成员的命令仍在 --unshare-net 的沙箱里（没有网络），只多一条受限的出口：
//   沙箱外：每条命令一个小的 HTTP 代理，监听一个 unix socket（放在只有本用户能进的临时目录里）；
//           只放行 CONNECT（https）与 GET / HEAD（http）到白名单里的主机、80 / 443 端口，其余一律 403；每个请求都记下来（进审计）。
//   沙箱里：socket、转发脚本与 node 程序只读挂进 /run/ao-egress/；转发脚本监听 127.0.0.1:3128（沙箱自己的回环），
//           把连接转到 socket，然后才运行成员的命令（作为子进程，退出码原样带回）；HTTP(S)_PROXY 指向它。
// 不新增依赖：node:net / node:http。白名单按主机名精确匹配（或 *.后缀）；IP 地址不在名单里就拒绝。

import { request as httpRequest, createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { connect, type Socket } from 'node:net';

/** 默认白名单：PyPI、清华与阿里云镜像、npm 与 npmmirror。 */
export const DEFAULT_ALLOW_HOSTS: readonly string[] = ['pypi.org', 'files.pythonhosted.org', 'pypi.tuna.tsinghua.edu.cn', 'mirrors.aliyun.com', 'registry.npmjs.org', 'registry.npmmirror.com'];
/** 默认允许的端口。 */
export const DEFAULT_ALLOW_PORTS: readonly number[] = [443, 80];
/** 沙箱里转发脚本监听的端口（沙箱有自己的网络命名空间，不会与本机冲突）。 */
export const EGRESS_PORT = 3128;
/** 沙箱里挂载出口文件的目录。 */
export const EGRESS_DIR = '/run/ao-egress';

export interface EgressRecord {
  at: number;
  method: string;
  host: string;
  port: number;
  allowed: boolean;
  /** 拒绝原因或上游错误。 */
  note?: string;
}

export interface EgressOptions {
  allowHosts?: readonly string[];
  /** 允许的端口（默认 443、80；测试注入本机端口）。 */
  allowPorts?: readonly number[];
  onRequest?: (r: EgressRecord) => void;
  /** 连上游的超时（默认 15 秒）。 */
  connectTimeoutMs?: number;
}

/** 主机名在不在白名单里：精确匹配，或名单项写成 *.example.com 时匹配它的子域名。 */
export function hostAllowed(host: string, list: readonly string[]): boolean {
  const h = host.toLowerCase().replace(/\.$/, '');
  if (h === '') return false;
  return list.some((raw) => {
    const e = raw.toLowerCase().trim().replace(/\.$/, '');
    if (e === '*') return true; // 单独授权了“全部”：任意主机（仍只开允许的端口）
    if (e.startsWith('*.')) return h.endsWith(e.slice(1)) && h.length > e.length - 1;
    return h === e;
  });
}

/** CONNECT 的目标 host:port（[v6]:port 也认）。 */
function parseAuthority(s: string): { host: string; port: number } | undefined {
  const m = /^\[([^\]]+)\]:(\d+)$/.exec(s) ?? /^([^:]+):(\d+)$/.exec(s);
  if (m === null) return undefined;
  const port = Number(m[2]);
  return port > 0 && port < 65536 ? { host: m[1]!, port } : undefined;
}

export class EgressProxy {
  readonly #server: Server;
  readonly #allowHosts: readonly string[];
  readonly #allowPorts: readonly number[];
  readonly #onRequest: (r: EgressRecord) => void;
  readonly #timeout: number;
  readonly #sockets = new Set<Socket>();

  constructor(o: EgressOptions = {}) {
    this.#allowHosts = o.allowHosts ?? DEFAULT_ALLOW_HOSTS;
    this.#allowPorts = o.allowPorts ?? DEFAULT_ALLOW_PORTS;
    this.#onRequest = o.onRequest ?? (() => undefined);
    this.#timeout = o.connectTimeoutMs ?? 15_000;
    this.#server = createServer((req, res) => this.#http(req, res));
    this.#server.on('connect', (req: IncomingMessage, sock: Socket, head: Buffer) => this.#connect(req, sock, head));
    this.#server.on('connection', (s: Socket) => {
      this.#sockets.add(s);
      s.on('close', () => this.#sockets.delete(s));
    });
    this.#server.on('clientError', (_e, s: Socket) => s.destroy());
  }

  /** 是否放行（主机在白名单、端口允许）；不放行时给出原因。 */
  check(host: string, port: number): string | undefined {
    if (!hostAllowed(host, this.#allowHosts)) return `${host} 不在白名单里（hub.sandbox.allowHosts）`;
    if (!this.#allowPorts.includes(port)) return `端口 ${port} 不允许（只允许 ${this.#allowPorts.join('、')}）`;
    return undefined;
  }

  #log(method: string, host: string, port: number, note?: string): void {
    try {
      this.#onRequest({ at: Date.now(), method, host, port, allowed: note === undefined, ...(note === undefined ? {} : { note }) });
    } catch {
      // 记录失败不影响代理
    }
  }

  #connect(req: IncomingMessage, client: Socket, head: Buffer): void {
    const t = parseAuthority(req.url ?? '');
    const deny = t === undefined ? 'CONNECT 目标格式不对' : this.check(t.host, t.port);
    this.#log('CONNECT', t?.host ?? String(req.url ?? ''), t?.port ?? 0, deny);
    client.on('error', () => undefined);
    if (deny !== undefined || t === undefined) {
      client.end(`HTTP/1.1 403 Forbidden\r\nContent-Type: text/plain; charset=utf-8\r\nConnection: close\r\n\r\npi-always-on sandbox: ${deny ?? 'denied'}\n`);
      return;
    }
    const up = connect({ host: t.host, port: t.port });
    up.setTimeout(this.#timeout, () => up.destroy(new Error('connect timeout')));
    up.once('connect', () => {
      up.setTimeout(0);
      client.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length > 0) up.write(head);
      up.pipe(client);
      client.pipe(up);
    });
    up.on('error', (e) => {
      if (!client.writableEnded && up.connecting) client.end(`HTTP/1.1 502 Bad Gateway\r\nConnection: close\r\n\r\n${e.message}\n`);
      else client.destroy();
    });
    client.on('close', () => up.destroy());
  }

  #http(req: IncomingMessage, res: ServerResponse): void {
    let url: URL | undefined;
    try {
      url = new URL(req.url ?? '');
    } catch {
      url = undefined;
    }
    const method = req.method ?? 'GET';
    const port = url === undefined ? 0 : url.port === '' ? 80 : Number(url.port);
    const host = url?.hostname.replace(/^\[|\]$/g, '') ?? '';
    const deny =
      url === undefined || url.protocol !== 'http:' ? '只接受代理形式的 http:// 请求' : method !== 'GET' && method !== 'HEAD' ? `方法 ${method} 不允许（只允许 GET、HEAD）` : this.check(host, port);
    this.#log(method, host || String(req.url ?? ''), port, deny);
    if (deny !== undefined || url === undefined) {
      res.writeHead(403, { 'content-type': 'text/plain; charset=utf-8', connection: 'close' });
      res.end(`pi-always-on sandbox: ${deny ?? 'denied'}\n`);
      return;
    }
    const headers = { ...req.headers };
    for (const k of Object.keys(headers)) if (k.startsWith('proxy-')) delete headers[k];
    const up = httpRequest({ host, port, method, path: `${url.pathname}${url.search}`, headers, timeout: this.#timeout }, (r) => {
      res.writeHead(r.statusCode ?? 502, r.headers);
      r.pipe(res);
    });
    up.on('timeout', () => up.destroy(new Error('timeout')));
    up.on('error', (e) => {
      if (!res.headersSent) res.writeHead(502, { 'content-type': 'text/plain; charset=utf-8' });
      res.end(`${e.message}\n`);
    });
    req.pipe(up);
  }

  /** 在 unix socket（或 TCP 端口，测试用）上监听。unix socket 的绑定在调用时同步完成。 */
  listen(path: string | number): Promise<void> {
    return new Promise((resolve, reject) => {
      this.#server.once('error', reject);
      const done = (): void => {
        this.#server.off('error', reject);
        resolve();
      };
      if (typeof path === 'number') this.#server.listen(path, '127.0.0.1', done);
      else this.#server.listen(path, done);
    });
  }

  address(): ReturnType<Server['address']> {
    return this.#server.address();
  }

  close(): Promise<void> {
    for (const s of this.#sockets) s.destroy();
    return new Promise((r) => this.#server.close(() => r()));
  }
}

/**
 * 沙箱里的转发脚本：node fwd.mjs <socket> <端口> -- <程序> [参数…]
 * 先在 127.0.0.1:<端口> 上监听（转到 socket），再运行程序；程序结束后以同样的退出码退出。
 */
export const FORWARDER_SCRIPT = `import net from 'node:net';
import { spawn } from 'node:child_process';
const [sock, port, sep, cmd, ...args] = process.argv.slice(2);
if (sep !== '--' || cmd === undefined) { process.stderr.write('usage: fwd.mjs <socket> <port> -- <cmd> [args]\\n'); process.exit(2); }
const server = net.createServer((c) => {
  const u = net.connect(sock);
  c.on('error', () => u.destroy());
  u.on('error', () => c.destroy());
  c.pipe(u); u.pipe(c);
});
server.on('error', (e) => { process.stderr.write('egress forwarder: ' + e.message + '\\n'); run(); });
server.listen(Number(port), '127.0.0.1', run);
let started = false;
function run() {
  if (started) return; started = true;
  const child = spawn(cmd, args, { stdio: 'inherit' });
  for (const s of ['SIGTERM', 'SIGINT', 'SIGHUP']) process.on(s, () => child.kill(s));
  child.on('error', (e) => { process.stderr.write(String(e.message) + '\\n'); process.exit(127); });
  child.on('exit', (code, signal) => {
    server.close();
    const n = { SIGKILL: 9, SIGTERM: 15, SIGINT: 2, SIGHUP: 1 }[signal] ?? 1;
    process.exit(code ?? 128 + n);
  });
}
`;

/** 沙箱里命令的代理环境变量（pip、uv、npm、curl、git 都认）。 */
export function egressEnv(extra: Record<string, string> = {}): Record<string, string> {
  const url = `http://127.0.0.1:${EGRESS_PORT}`;
  return {
    HTTP_PROXY: url,
    HTTPS_PROXY: url,
    http_proxy: url,
    https_proxy: url,
    NO_PROXY: 'localhost,127.0.0.1',
    no_proxy: 'localhost,127.0.0.1',
    npm_config_proxy: url,
    npm_config_https_proxy: url,
    ...extra,
  };
}
