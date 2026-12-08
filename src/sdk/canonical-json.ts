// 规范 JSON 与 schema 哈希：来自 always-on SDK 的 @always-on/protocol（vendor/always-on/protocol/src/canonical-json.ts）。
// 单独再导出：内核只要这两个函数，不必加载整份协议定义（内核不依赖具体方法清单）。
export * from '../../vendor/always-on/protocol/src/canonical-json.ts';
