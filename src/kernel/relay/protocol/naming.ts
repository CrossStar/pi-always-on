// 从 ao-desk 仓库 main 分支复制（packages/relay-protocol/src/naming.ts，@always-on/relay-protocol），复制自 cb1102c（未改动）。
// 修改请先改那边再同步过来；切换新链接的 scheme（EMIT_PAIR_SCHEME）两边要一起改。

/**
 * Framework naming in one place (provisional: rename here, and in the package names listed in design/cloud-agent-framework.md §4.1).
 *
 * Pairing links: every reader accepts all of PAIR_SCHEMES. New links are written with EMIT_PAIR_SCHEME, which stays the
 * legacy `aodesk` until every installed client understands `alwayson://`; then flip it here (and in the engine's copy).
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
