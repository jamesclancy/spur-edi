// The Ajv setup of the grammar validator (REQ-GRM-001). scripts/generate-validator.ts compiles
// schema/grammar.v1.json with these options ahead of time, so the browser never runs Ajv's
// `new Function` code generation (Q-481). Change them only together with a regeneration.

/** Ajv options the precompiled validator is generated with. */
export const AJV_OPTIONS = {
  allErrors: true,
  strict: true,
  strictTypes: false,
  strictRequired: false,
} as const;

/** The `uri` format: an absolute URI per RFC 3986, a scheme, a colon, then no whitespace. */
export const URI_PATTERN = /^[A-Za-z][A-Za-z0-9+.-]*:\S+$/;
