import { SpurError } from '@spur/domain';
import { z } from 'zod';
import { LIB_PREFIX } from './abi.ts';

/** REQ-CON-003: the compiler's input, parsed at the boundary. */
export const compileInputSchema = z.strictObject({
  entry: z.strictObject({
    path: z.string().min(1),
    source: z.string(),
  }),
  libModules: z
    .record(
      z.string().refine((key) => key.startsWith(LIB_PREFIX) && key.length > LIB_PREFIX.length, {
        message: `must be a specifier of the form ${LIB_PREFIX}<name>`,
      }),
      z.string(),
    )
    .optional(),
});

export type CompileInput = z.infer<typeof compileInputSchema>;

/** Parses the input or throws SpurError CONFIG_INVALID naming each bad field (REQ-CON-004). */
export function parseCompileInput(input: unknown): CompileInput {
  const parsed = compileInputSchema.safeParse(input);
  if (parsed.success) return parsed.data;
  const issues = parsed.error.issues.map((issue) => ({
    path: issue.path.map(String).join('.'),
    message: issue.message,
  }));
  const summary = issues.map((i) => `${i.path || '(input)'}: ${i.message}`).join('; ');
  throw new SpurError('CONFIG_INVALID', `Invalid mapping compile input: ${summary}`, {
    details: { issues },
  });
}
