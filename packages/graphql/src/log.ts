import { isSecretKey } from '@spur/domain';

/** The structured logger shape the API passes in (adapters' Logger is compatible). */
export interface BaseLogger {
  info(message: string, data?: Record<string, unknown>): void;
  warn(message: string, data?: Record<string, unknown>): void;
  error(message: string, data?: Record<string, unknown>): void;
}

/** `ctx.log`: a structured logger carrying `tenantId` and `operationName` (REQ-CON-008). */
export type ContextLogger = BaseLogger;

/** Field names that would carry request content; dropped from every log line. */
const CONTENT_KEYS = new Set([
  'variables',
  'payload',
  'body',
  'content',
  'query',
  'headers',
  'authorization',
  'cookie',
  'secret',
  'credentials',
]);

/** True when a log field must never be written: content, credentials or a secret-named key. */
export function isForbiddenLogKey(key: string): boolean {
  return CONTENT_KEYS.has(key.toLowerCase()) || isSecretKey(key);
}

/** Copy of log data without forbidden keys, at any depth. */
export function sanitizeLogData(value: unknown): unknown {
  if (Array.isArray(value)) return value.map(sanitizeLogData);
  if (typeof value === 'object' && value !== null) {
    return Object.fromEntries(
      Object.entries(value)
        .filter(([key]) => !isForbiddenLogKey(key))
        .map(([key, item]) => [key, sanitizeLogData(item)]),
    );
  }
  return value;
}

/**
 * A logger for one operation: every line carries `tenantId` and `operationName`, and data is
 * sanitized first, so variables, payloads, tokens and secrets never reach the log.
 */
export function createContextLogger(
  base: BaseLogger,
  fields: { tenantId: string | null; operationName: string | null },
): ContextLogger {
  const at =
    (level: keyof BaseLogger) =>
    (message: string, data: Record<string, unknown> = {}): void => {
      base[level](message, {
        ...(sanitizeLogData(data) as Record<string, unknown>),
        tenantId: fields.tenantId,
        operationName: fields.operationName,
      });
    };
  return { info: at('info'), warn: at('warn'), error: at('error') };
}

/** Discards every line (unit tests, contexts built without a logger). */
export const silentLogger: BaseLogger = { info() {}, warn() {}, error() {} };
