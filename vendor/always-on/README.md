# vendor/always-on

本目录是 always-on SDK（私有仓库 CrossStar/always-on）中公开部分的固定副本：网关协议定义（`@always-on/protocol`）、
中继线上协议与命名（`@always-on/relay-protocol` 的 crypto / messages / connection / naming）。

**不要在这里修改。** 改协议：先改 SDK → 在 SDK 里运行 `node scripts/vendor-into-engine.mjs <引擎目录>` → 引擎提交 vendor/ 的更新。
`VERSION.json` 记录来源 commit 与每个文件的 sha256，`tests/vendor-sdk.test.ts` 检查没有本地改动。
引擎代码只经 `src/sdk/*.ts`（相对路径再导出）使用这些文件。
