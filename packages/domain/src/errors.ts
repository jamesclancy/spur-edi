export type ErrorSeverity = 'error' | 'warning';

export interface ErrorCatalogueEntry {
  /** Default severity; a policy may downgrade an individual occurrence (for example REQ-ENV-004 warn). */
  readonly severity: ErrorSeverity;
  /**
   * True when an automatic retry of the same work may succeed without any change
   * (transient faults). Operators can retry any error after fixing its cause.
   */
  readonly retryable: boolean;
  /** Help text shown in the UI next to the error. */
  readonly help: string;
}

/** Error catalogue: every code in the section 8 list (REQ-ENG-007, Q-008). */
export const ERROR_CATALOGUE = {
  PARSE_SYNTAX: {
    severity: 'error',
    retryable: false,
    help: 'The file could not be tokenized: check separators, character set and truncation.',
  },
  PARSE_STRUCTURE: {
    severity: 'error',
    retryable: false,
    help: 'Segments or records do not follow the grammar structure: check order, repeats and mandatory groups.',
  },
  FIELD_INVALID: {
    severity: 'error',
    retryable: false,
    help: 'A field value breaks its grammar rule (length, format or code list).',
  },
  ENVELOPE_INVALID: {
    severity: 'error',
    retryable: false,
    help: 'The interchange envelope is malformed or its trailer counts and control numbers do not match.',
  },
  PARTNER_UNKNOWN: {
    severity: 'error',
    retryable: false,
    help: 'No partner has the envelope sender or receiver identifier. Add the identifier, then retry.',
  },
  NO_TRANSLATION: {
    severity: 'error',
    retryable: false,
    help: 'No active translation rule matches this editype, message type and partners.',
  },
  AMBIGUOUS_TRANSLATION: {
    severity: 'error',
    retryable: false,
    help: 'Two translation rules match with the same score and priority. Change a priority or a partner filter.',
  },
  MAPPING_ERROR: {
    severity: 'error',
    retryable: false,
    help: 'The mapping script threw an unexpected error. Open the trace and fix the script.',
  },
  MAPPING_TIMEOUT: {
    severity: 'error',
    retryable: false,
    help: 'The mapping script ran past its time limit.',
  },
  MAPPING_MEMORY: {
    severity: 'error',
    retryable: false,
    help: 'The mapping script exceeded its memory limit.',
  },
  MAPPING_LIMIT: {
    severity: 'error',
    retryable: false,
    help: 'The mapping script went past a per-document limit (output documents, chain depth, state writes or side-effect items). The message names the limit.',
  },
  MAPPING_FAILED: {
    severity: 'error',
    retryable: false,
    help: "The mapping script rejected the document with ctx.fail; the details carry the tenant's own code.",
  },
  SERIALIZE_INVALID: {
    severity: 'error',
    retryable: false,
    help: 'The output tree does not fit the target grammar and could not be serialized.',
  },
  NO_OUTBOUND_LEG: {
    severity: 'error',
    retryable: false,
    help: 'No outbound leg of the route matches this partner, editype, message type and test flag.',
  },
  CHANNEL_AUTH: {
    severity: 'error',
    retryable: false,
    help: 'The channel rejected its credentials. Update the secret in the secret store, then retry.',
  },
  CHANNEL_UNREACHABLE: {
    severity: 'error',
    retryable: true,
    help: 'The channel endpoint could not be reached. Delivery is retried on the backoff schedule.',
  },
  CHANNEL_REJECTED: {
    severity: 'error',
    retryable: false,
    help: 'The remote endpoint refused the file. Check its response in the event details.',
  },
  DUPLICATE_FILE: {
    severity: 'warning',
    retryable: false,
    help: "A file with the same content and name was already received within the channel's duplicate window.",
  },
  DUPLICATE_CONTROL_NUMBER: {
    severity: 'error',
    retryable: false,
    help: 'The partner reused an interchange or group control number that was already received.',
  },
  FILE_TOO_LARGE: {
    severity: 'error',
    retryable: false,
    help: 'The file is larger than the configured size cap.',
  },
  ACK_REJECTED: {
    severity: 'error',
    retryable: false,
    help: 'The partner acknowledgement rejected this interchange or some of its documents.',
  },
  ACK_OVERDUE: {
    severity: 'warning',
    retryable: false,
    help: "No acknowledgement arrived within the partner's acknowledgement SLA.",
  },
  FIELD_MISSING: {
    severity: 'error',
    retryable: false,
    help: 'A mapping required a field that the input document does not contain.',
  },
  CONFIG_INVALID: {
    severity: 'error',
    retryable: false,
    help: 'A configuration value failed validation. Fix the named fields and save again.',
  },
  GRAMMAR_INVALID: {
    severity: 'error',
    retryable: false,
    help: 'A grammar document failed validation against the grammar schema.',
  },
  ILLEGAL_TRANSITION: {
    severity: 'error',
    retryable: false,
    help: 'An artifact was asked to move between two statuses the state machine does not allow.',
  },
  NOT_FOUND: {
    severity: 'error',
    retryable: false,
    help: 'The requested item does not exist or is not visible to this tenant.',
  },
  CONFLICT: {
    severity: 'error',
    retryable: true,
    help: 'The item was changed by someone else. Reload and try again.',
  },
  INTERNAL: {
    severity: 'error',
    retryable: true,
    help: 'An unexpected internal error occurred. Retry; if it persists, report the trace id.',
  },
  // Q-272, Q-304: a re-run met an object of its own with other bytes; retrying meets it again.
  PAYLOAD_MISMATCH: {
    severity: 'error',
    retryable: false,
    help: 'A re-run of this stage produced other bytes than the object an earlier run stored, for example after a crash of a mapping that reads its own state, or after a configuration change. Reprocess the file.',
  },
  // CR-027: mapping test bench usage warnings (section 14); they never fail a test run.
  USAGE_REQUIRED_NOT_SET: {
    severity: 'warning',
    retryable: false,
    help: 'The mapping never sets an output field the grammar marks as required usage.',
  },
  USAGE_NOT_USED_READ: {
    severity: 'warning',
    retryable: false,
    help: 'The mapping reads an input field the grammar marks as not used.',
  },
} as const satisfies Record<string, ErrorCatalogueEntry>;

export type ErrorCode = keyof typeof ERROR_CATALOGUE;

export const ERROR_CODES = Object.keys(ERROR_CATALOGUE) as ErrorCode[];

export function isErrorCode(value: unknown): value is ErrorCode {
  return typeof value === 'string' && Object.hasOwn(ERROR_CATALOGUE, value);
}

/**
 * Safe, structured details. Never put payload content or secrets here: details
 * are logged, stored on artifacts and returned through the API.
 */
export type ErrorDetails = Readonly<Record<string, unknown>>;

export interface SpurErrorOptions {
  details?: ErrorDetails;
  cause?: unknown;
  /** Overrides the catalogue default for this occurrence. */
  severity?: ErrorSeverity;
}

/** The shape a SpurError takes on the wire and in logs. */
export interface SerializedSpurError {
  code: ErrorCode;
  message: string;
  details?: ErrorDetails;
}

export interface DebugSerializedSpurError extends SerializedSpurError {
  stack?: string;
  cause?: unknown;
}

export type SerializationMode = 'production' | 'development';

/** Typed error with a catalogue code and a safe message (REQ-CON-004). */
export class SpurError extends Error {
  override readonly name = 'SpurError';
  readonly code: ErrorCode;
  readonly details: ErrorDetails | undefined;
  readonly severity: ErrorSeverity;

  constructor(code: ErrorCode, message: string, options: SpurErrorOptions = {}) {
    super(message, options.cause === undefined ? undefined : { cause: options.cause });
    if (!isErrorCode(code)) {
      // Unreachable from typed code; guards plain JavaScript callers.
      throw new TypeError(`Unknown error code: ${String(code)}`);
    }
    this.code = code;
    this.details = options.details;
    this.severity = options.severity ?? ERROR_CATALOGUE[code].severity;
  }

  get retryable(): boolean {
    return ERROR_CATALOGUE[this.code].retryable;
  }

  get help(): string {
    return ERROR_CATALOGUE[this.code].help;
  }

  /** Production-safe form: code, message and details only. */
  toJSON(): SerializedSpurError {
    return serializeSpurError(this, 'production');
  }
}

export function isSpurError(value: unknown): value is SpurError {
  return value instanceof SpurError;
}

/**
 * Serializes a SpurError. Production mode never includes the stack or cause;
 * development mode adds them for local debugging.
 */
export function serializeSpurError(error: SpurError, mode: 'production'): SerializedSpurError;
export function serializeSpurError(
  error: SpurError,
  mode: SerializationMode,
): DebugSerializedSpurError;
export function serializeSpurError(
  error: SpurError,
  mode: SerializationMode,
): DebugSerializedSpurError {
  const base: SerializedSpurError = { code: error.code, message: error.message };
  if (error.details !== undefined) base.details = error.details;
  if (mode === 'production') return base;
  const debug: DebugSerializedSpurError = { ...base };
  if (error.stack !== undefined) debug.stack = error.stack;
  if (error.cause !== undefined) {
    debug.cause = isSpurError(error.cause)
      ? serializeSpurError(error.cause, mode)
      : error.cause instanceof Error
        ? { name: error.cause.name, message: error.cause.message }
        : error.cause;
  }
  return debug;
}
