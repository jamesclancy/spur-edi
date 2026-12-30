import { idSchema } from '@spur/domain';
import { and, asc, eq, ilike, inArray, isNotNull, max, or, type SQL, sql } from 'drizzle-orm';
import { grammar } from '../../schema/index.ts';
import { insertValidated, updateValidated } from '../jsonb.ts';
import type { TenantTx } from '../tenant.ts';

// Grammars repository (WP-503, REQ-GRM-001, REQ-GRM-002). Every call runs in a `withTenant`
// transaction: row-level security shows the tenant's grammars and the shared packs
// (`tenant_id` null) and lets the tenant write only its own rows (REQ-SEC-001).

/** `archivedAt` (CR-087) is null or absent when the grammar is not archived. */
export type GrammarRow = Omit<typeof grammar.$inferSelect, 'archivedAt'> & {
  archivedAt?: Date | null;
};

export interface GrammarFilter {
  editype?: string;
  /** Case-insensitive part of the message type or the body's `title`. */
  search?: string;
}

/** The fields a draft save writes; identity and status are fixed when the row is created. */
export interface GrammarDraftWrite {
  /** A draft is renumbered when a later version appeared (Q-245). */
  version: number;
  extendsId: string | null;
  body: Record<string, unknown>;
  checksum: string;
}

export interface GrammarsRepository {
  /** The tenant's grammars and the shared packs, by editype, message type and version. */
  list(tx: TenantTx, filter: GrammarFilter): Promise<GrammarRow[]>;
  /** Visible rows by id; ids that are not UUIDs match nothing. */
  getMany(tx: TenantTx, ids: readonly string[]): Promise<GrammarRow[]>;
  /** The highest version of a message type over the tenant's rows and the shared packs; 0 if none. */
  maxVersion(tx: TenantTx, editype: string, messageType: string): Promise<number>;
  /** The tenant's draft of a message type, or null. */
  draftOf(tx: TenantTx, editype: string, messageType: string): Promise<GrammarRow | null>;
  insert(tx: TenantTx, row: typeof grammar.$inferInsert): Promise<void>;
  /** Rewrites a tenant draft; false when the row is not a draft of the tenant (immutability). */
  updateDraft(tx: TenantTx, id: string, write: GrammarDraftWrite): Promise<boolean>;
  /** Draft to published; false when the row is not a draft of the tenant. */
  publish(tx: TenantTx, id: string): Promise<boolean>;
}

/** `%` and `_` match themselves in a search term. */
export const likePattern = (term: string) => `%${term.replace(/[\\%_]/g, (c) => `\\${c}`)}%`;

const validIds = (ids: readonly string[]) => ids.filter((id) => idSchema.safeParse(id).success);

export function createGrammarsRepository(): GrammarsRepository {
  return {
    async list(tx, filter) {
      const search = filter.search?.trim();
      return tx
        .select()
        .from(grammar)
        .where(
          and(
            filter.editype === undefined ? undefined : eq(grammar.editype, filter.editype),
            search
              ? or(
                  ilike(grammar.messageType, likePattern(search)),
                  ilike(sql`${grammar.body}->>'title'`, likePattern(search)),
                )
              : undefined,
          ),
        )
        .orderBy(asc(grammar.editype), asc(grammar.messageType), asc(grammar.version));
    },
    async getMany(tx, ids) {
      const valid = validIds(ids);
      if (valid.length === 0) return [];
      return tx.select().from(grammar).where(inArray(grammar.id, valid));
    },
    async maxVersion(tx, editype, messageType) {
      const [row] = await tx
        .select({ v: max(grammar.version) })
        .from(grammar)
        .where(and(eq(grammar.editype, editype), eq(grammar.messageType, messageType)));
      return row?.v ?? 0;
    },
    async draftOf(tx, editype, messageType) {
      const [row] = await tx
        .select()
        .from(grammar)
        .where(
          and(
            isNotNull(grammar.tenantId),
            eq(grammar.editype, editype),
            eq(grammar.messageType, messageType),
            eq(grammar.status, 'draft'),
          ),
        );
      return row ?? null;
    },
    async insert(tx, row) {
      await insertValidated(tx, grammar, row);
    },
    async updateDraft(tx, id, write) {
      const rows = await updateValidated(
        tx,
        grammar,
        write,
        and(eq(grammar.id, id), isNotNull(grammar.tenantId), eq(grammar.status, 'draft')) as SQL,
      ).returning({ id: grammar.id });
      return rows.length === 1;
    },
    async publish(tx, id) {
      const rows = await tx
        .update(grammar)
        .set({ status: 'published' })
        .where(and(eq(grammar.id, id), isNotNull(grammar.tenantId), eq(grammar.status, 'draft')))
        .returning({ id: grammar.id });
      return rows.length === 1;
    },
  };
}
