// 网关协议 v1（TypeBox schema、schemaHash、导出的 JSON schema 文档）：来自 always-on SDK 的 @always-on/protocol，
// 固定副本在 vendor/always-on/protocol/。引擎代码只经这里使用它；改协议先改 SDK 再同步（vendor/always-on/README.md）。
// 用相对路径再导出：tsc、tsx、esbuild 与 pi 直接加载 TypeScript 源码时解析方式相同。
export * from '../../vendor/always-on/protocol/src/index.ts';
