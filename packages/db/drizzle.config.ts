import { defineConfig } from 'drizzle-kit';

// `pnpm --filter @spur/db generate` writes forward-only SQL into migrations/ (REQ-DB-007).
// Hand-written SQL (RLS, roles, grants) is added with `drizzle-kit generate --custom`.
export default defineConfig({
  dialect: 'postgresql',
  schema: './schema/index.ts',
  out: './migrations',
});
