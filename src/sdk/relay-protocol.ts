// 中继线上协议（端到端加密、消息、与中继的连接）与命名：来自 always-on SDK 的 @always-on/relay-protocol，
// 固定副本在 vendor/always-on/relay-protocol/。线上格式必须与中继和已安装的客户端逐字节兼容：改动先改 SDK 再同步。
export * from '../../vendor/always-on/relay-protocol/src/crypto.ts';
export * from '../../vendor/always-on/relay-protocol/src/messages.ts';
export * from '../../vendor/always-on/relay-protocol/src/connection.ts';
export * from '../../vendor/always-on/relay-protocol/src/naming.ts';
