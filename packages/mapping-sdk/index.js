// Placeholder runtime. Mappings import `@spur/mapping-sdk` for types; the sandbox (WP-203)
// provides the real module. Executing this one anywhere else is an internal error.

const message =
  '@spur/mapping-sdk runs only inside the mapping sandbox; it was executed outside it.';

/** Throws a SpurError-shaped INTERNAL error (packages/domain/errors.ts). */
function outsideSandbox() {
  const error = new Error(message);
  error.name = 'SpurError';
  Object.defineProperty(error, 'code', { value: 'INTERNAL', enumerable: true });
  throw error;
}

export function defineMapping() {
  outsideSandbox();
}

export function defineHook() {
  outsideSandbox();
}
