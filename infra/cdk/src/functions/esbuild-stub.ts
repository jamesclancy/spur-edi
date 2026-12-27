/**
 * Stands in for `esbuild` in the bundles of the functions that do not compile mappings (Q-927,
 * WP-608k deliverable 3). `@spur/script-runtime` imports esbuild for `compileMapping`, and nearly
 * every entry reaches it through the package's index; only `compiles` entries ship the real
 * esbuild with its arm64 binary. Here every export throws, so the handlers load as before and an
 * unforeseen compile fails with this message instead of esbuild's "cannot be bundled" error.
 * P7: a `@spur/script-runtime` subpath export for the compiler removes the need for this module.
 */

/** The error every export throws. */
export const ESBUILD_STUB_MESSAGE =
  'The mapping compiler is not shipped with this function: esbuild is bundled only into the ' +
  "functions whose entry has `compiles: true` (infra/cdk, WP-608k). Set it on this function's " +
  'entry if it compiles mapping scripts.';

function notShipped(): never {
  throw new Error(ESBUILD_STUB_MESSAGE);
}

export const build = notShipped;
export const buildSync = notShipped;
export const context = notShipped;
export const transform = notShipped;
export const transformSync = notShipped;
export const formatMessages = notShipped;
export const formatMessagesSync = notShipped;
export const analyzeMetafile = notShipped;
export const analyzeMetafileSync = notShipped;
export const initialize = notShipped;
export const stop = notShipped;
export default {
  build,
  buildSync,
  context,
  transform,
  transformSync,
  formatMessages,
  formatMessagesSync,
  analyzeMetafile,
  analyzeMetafileSync,
  initialize,
  stop,
};
