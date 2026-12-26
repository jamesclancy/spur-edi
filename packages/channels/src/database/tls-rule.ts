import type { z } from 'zod';
import { type DatabaseAdapterOptions, requiresTls } from './connect.ts';

/**
 * The save-time half of REQ-SEC-004 for `database`: where TLS is required (runtime `aws`),
 * `tls: false` is a field error on `tls`. The connect-time check in `openSession` stays the
 * control for settings saved elsewhere. The schema stays the strict object the registry needs.
 */
export function withTlsRule<T extends z.ZodType<{ tls: boolean }>>(
  schema: T,
  options: DatabaseAdapterOptions,
): T {
  if (!requiresTls(options)) return schema;
  return schema.superRefine((settings, ctx) => {
    if (!settings.tls) {
      ctx.addIssue({ code: 'custom', path: ['tls'], message: 'TLS is required in this runtime' });
    }
  }) as T;
}
