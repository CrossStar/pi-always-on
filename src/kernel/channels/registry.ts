// 渠道注册表：config.json 的 hub.channels 下每个键是一个渠道（console 以外都是可选的远程渠道）。
// daemon 只认这张表，不直接知道飞书；加一个新渠道（Zulip、Matrix……）= 在这里登记一个工厂，再写它的 Channel 实现。
// 渠道自己的名字（Channel.name，也是这里的键）会出现在消息的来源（payload.via）、审批的回答来源等处，hub 不按名字分支。

import { join } from 'node:path';
import type { Channel } from '../hub/interfaces.ts';
import { feishuChannelFromConfig } from './feishu/channel.ts';

/** 渠道工厂需要的 daemon 环境（不依赖 hub 本身：hub 在渠道之后才构造，持久状态经 kv 取值函数延迟访问）。 */
export interface ChannelEnv {
  home: string;
  log: (line: string) => void;
  /** 这个渠道的键值存储（按渠道名分区，放在 hub 数据库里；daemon 重启后旧卡片的按钮仍可用）。 */
  kv: (channel: string) => { get(key: string): string | undefined; set(key: string, value: string | undefined): void; entries(prefix: string): [string, string][] };
  /** 命令速查表 PDF 的路径（有的渠道支持发送它）。 */
  cheatsheet?: string;
  /** 本地语音识别（飞书语音默认在本机识别）。 */
  localAsr?: (raw: unknown) => { localAsr: (pcm: Buffer) => Promise<string>; localAsrReady: () => boolean; asrInstallHint: string };
}

export type ChannelFactory = (raw: Record<string, unknown>, env: ChannelEnv) => Channel;

/** 已知的可选渠道。键与 config.json 的 hub.channels.<键> 相同。 */
export const CHANNEL_FACTORIES: Readonly<Record<string, ChannelFactory>> = {
  feishu: (raw, env) =>
    feishuChannelFromConfig(raw, {
      log: env.log,
      // 收到的图片、文件：存在 hub 数据目录下（只保存，不执行）
      mediaDir: join(env.home, 'inbox-media'),
      ...(env.localAsr === undefined ? {} : env.localAsr(raw['asrCommand'])),
      ...(env.cheatsheet === undefined ? {} : { cheatsheet: env.cheatsheet }),
      store: env.kv('feishu'),
    }),
};

/**
 * 按配置构造远程渠道（console 由 daemon 自己处理）。认不出的键、配置有误的渠道只记一行日志并跳过，不影响 daemon 启动。
 */
export function channelsFromConfig(config: Record<string, unknown>, env: ChannelEnv, factories: Readonly<Record<string, ChannelFactory>> = CHANNEL_FACTORIES): Channel[] {
  const out: Channel[] = [];
  for (const [name, raw] of Object.entries(config)) {
    if (name === 'console' || raw === undefined || raw === null || raw === false) continue;
    const factory = factories[name];
    if (factory === undefined) {
      env.log(`[hub] unknown channel "${name}" in hub.channels (known: ${Object.keys(factories).join(', ') || 'none'}); skipped`);
      continue;
    }
    if (typeof raw !== 'object') {
      env.log(`[hub] ${name} channel disabled: hub.channels.${name} must be an object`);
      continue;
    }
    try {
      out.push(factory(raw as Record<string, unknown>, env));
    } catch (error) {
      env.log(`[hub] ${name} channel disabled: ${error instanceof Error ? error.message : String(error)}`);
    }
  }
  return out;
}
