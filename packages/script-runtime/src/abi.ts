// The bundle ABI between the compiler (WP-201) and the sandbox (WP-202, WP-203). The README
// describes it in prose; these constants are the single source of the names.

/**
 * The compiled script is a classic script (not a module) that declares one top-level `var` of
 * this name. Its value is the mapping module's export object; `.default` is what the mapping's
 * `export default` gave, normally the `defineMapping` result.
 */
export const SCRIPT_EXPORTS_GLOBAL = '__spurMapping';

/**
 * Before evaluating the script, the host sets this global to the `@spur/mapping-sdk` binding:
 * an object with the SDK's runtime exports (`defineMapping`). The script reads it once, at
 * evaluation time, wherever the mapping or a lib module imports `@spur/mapping-sdk`.
 */
export const SDK_BINDING_GLOBAL = '__spurSdk';

/**
 * The file name the host gives the script when it evaluates it. `mapStackTrace` maps the stack
 * frames that carry this name and leaves the others alone.
 */
export const SCRIPT_FILENAME = 'mapping.js';

/** The only bare specifier a mapping may import besides `@lib/*` (REQ-SCR-001). */
export const SDK_SPECIFIER = '@spur/mapping-sdk';

/** Prefix of the tenant's shared modules, supplied by the caller (REQ-SCR-001, Q-226). */
export const LIB_PREFIX = '@lib/';

/**
 * The `@spur/mapping-sdk` package version scripts are compiled against. A unit test keeps it equal
 * to packages/mapping-sdk/package.json.
 */
export const SDK_VERSION = '0.0.0';

/** REQ-SEC-007: script compile rejects any file over 1 MB (UTF-8 bytes). */
export const MAX_SOURCE_BYTES = 1_048_576;
