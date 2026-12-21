import {
  apiKey,
  appUser,
  membership,
  partner,
  partnerGroup,
  partnerGroupMember,
  partnerIdentifier,
  tenant,
} from '../schema/index.ts';
import { generateApiKey, hashApiKey } from './api-key.ts';
import type { Database } from './client.ts';
import { insertValidated } from './jsonb.ts';
import { SEED_TENANTS, SEED_USERS, tenantSeed } from './seed-data.ts';
import { withTenant } from './tenant.ts';

/**
 * Idempotent development seed (Q-005). Run it as spur_owner on a migrated database: users
 * first (app_user is global), then each tenant's rows inside `withTenant`, so row-level security
 * checks every row. Rows that exist already are left alone, so a second run changes nothing.
 */
export async function seed(db: Database): Promise<void> {
  await db.insert(appUser).values(SEED_USERS).onConflictDoNothing();
  for (const slug of SEED_TENANTS) {
    const rows = tenantSeed(slug);
    await withTenant(db, rows.tenant.id, async (tx) => {
      await insertValidated(tx, tenant, rows.tenant).onConflictDoNothing();
      await tx.insert(membership).values(rows.memberships).onConflictDoNothing();
      await insertValidated(tx, partner, rows.partners).onConflictDoNothing();
      await tx.insert(partnerIdentifier).values(rows.identifiers).onConflictDoNothing();
      await tx.insert(partnerGroup).values(rows.group).onConflictDoNothing();
      await tx.insert(partnerGroupMember).values(rows.groupMembers).onConflictDoNothing();
      // The raw key is random and discarded: the seed stores only its salted hash.
      await tx
        .insert(apiKey)
        .values({ ...rows.apiKey, keyHash: hashApiKey(generateApiKey()) })
        .onConflictDoNothing();
    });
  }
}
