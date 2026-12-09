// vendored from always-on 687e1b0b9980 (packages/relay-protocol/src/naming.ts); edit in the SDK, then re-sync.
// 不要在这里修改：先改 always-on SDK，再运行它的 scripts/vendor-into-engine.mjs，引擎提交 vendor/ 的更新（见 vendor/always-on/README.md）。
/**
 * Framework naming and product defaults in one place (provisional: rename here, and in the package names listed in design/cloud-agent-framework.md §4.1).
 *
 * Pairing links: every reader accepts all of PAIR_SCHEMES. New links are written with EMIT_PAIR_SCHEME, which stays the
 * legacy `aodesk` until every installed client understands `alwayson://`; then flip it here and re-sync the engine's vendored copy (docs/vendoring.md).
 */

/** Framework name (npm scope `@always-on/*`, engine pi-always-on). */
export const FRAMEWORK_NAME = 'always-on';

/** The framework's own pairing scheme: `alwayson://pair?…`. */
export const PAIR_SCHEME = 'alwayson';

/** Earlier scheme(s), still accepted everywhere. */
export const LEGACY_PAIR_SCHEMES: readonly string[] = ['aodesk'];

/** Schemes a pairing link may use (without the colon). */
export const PAIR_SCHEMES: readonly string[] = [PAIR_SCHEME, ...LEGACY_PAIR_SCHEMES];

/**
 * Scheme written into new pairing links. Kept at the legacy `aodesk` for now: installed apps only parse that one.
 * Products may pass their own scheme to `inviteUri`, as long as their readers accept it.
 */
export const EMIT_PAIR_SCHEME = 'aodesk';

/**
 * Default parent folder of workspace folders on exec nodes (`<home>/<name>/<title>`); the engine's config
 * `hub.workspaceDirName` overrides it. Keeps the historical `ao-desk` so existing installs keep their folders.
 */
export const DEFAULT_WORKSPACE_DIR_NAME = 'ao-desk';
