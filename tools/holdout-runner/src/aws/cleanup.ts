import { apiKeyIdOf } from '@spur/db';
import { z } from 'zod';
import { API_KEYS, BIND, CLEANUP_CHANNELS, REVOKE_KEY } from '../documents.ts';
import { type ApiClient, refuseErrors, userErrors } from '../local/api.ts';
import { RUNNER_KEY_NAME } from './tenant.ts';

// Closing a scenario tenant down on `--target aws` (WP-608f deliverable 5, CR-065 section 4):
// every channel inactive, so staging's worker stops polling for it, then, after the twin
// clean-up, every API key revoked, role keys first and the admin key last. Each call is tried
// twice; what remains is returned as counts and kinds, never ids or keys (Q-883).

/** The two halves of a tenant's clean-up, around the twin clean-up. */
export interface TenantCloser {
  /** Deactivates every channel; returns what remained. */
  channels(): Promise<string[]>;
  /** Revokes every API key, the admin key last; returns what remained. */
  keys(): Promise<string[]>;
}

const channelsSchema = z.object({
  channels: z.array(z.looseObject({ id: z.string(), code: z.string(), active: z.boolean() })),
});
const keysSchema = z.object({
  apiKeys: z.array(z.object({ id: z.string(), name: z.string(), revokedAt: z.string().nullish() })),
});
const upsertSchema = z.object({ upsertChannel: z.object({ errors: userErrors }) });
const revokeSchema = z.object({ revokeApiKey: z.object({ errors: userErrors }) });

/** Runs `work`, and once more when it fails; false when both attempts fail. */
async function twice(work: () => Promise<unknown>): Promise<boolean> {
  for (let attempt = 0; attempt < 2; attempt++) {
    try {
      await work();
      return true;
    } catch {
      // Tried again once (Q-883).
    }
  }
  return false;
}

const count = (n: number, one: string, many: string, what: string) =>
  `${n} ${n === 1 ? one : many} ${what}`;

/** The closer of the tenant `adminKey` belongs to, through `api` (that key's client). */
export function tenantCloser(api: ApiClient, adminKey: string): TenantCloser {
  return {
    async channels() {
      let rows: z.infer<typeof channelsSchema>['channels'] = [];
      const read = await twice(async () => {
        rows = (await api.request(CLEANUP_CHANNELS, {}, channelsSchema)).channels;
      });
      if (!read) return ['channels possibly still active'];
      let left = 0;
      for (const { active, ...row } of rows) {
        if (!active) continue;
        const done = await twice(async () => {
          const { upsertChannel } = await api.request(
            BIND,
            { input: { ...row, active: false } },
            upsertSchema,
          );
          refuseErrors('upsertChannel', upsertChannel.errors);
        });
        if (!done) left++;
      }
      return left === 0 ? [] : [count(left, 'channel', 'channels', 'still active')];
    },
    async keys() {
      let keys: z.infer<typeof keysSchema>['apiKeys'] = [];
      const read = await twice(async () => {
        keys = (await api.request(API_KEYS, {}, keysSchema)).apiKeys;
      });
      if (!read) return ['API keys possibly not revoked'];
      const adminId = apiKeyIdOf(adminKey);
      const isAdmin = (k: { id: string; name: string }) =>
        adminId === null ? k.name === RUNNER_KEY_NAME : k.id === adminId;
      const open = keys.filter((k) => k.revokedAt == null);
      // The admin key last: it is the key every other call here is made with.
      const ordered = [...open.filter((k) => !isAdmin(k)), ...open.filter(isAdmin)];
      let roles = 0;
      let admin = false;
      for (const key of ordered) {
        const done = await twice(async () => {
          const { revokeApiKey } = await api.request(REVOKE_KEY, { id: key.id }, revokeSchema);
          refuseErrors('revokeApiKey', revokeApiKey.errors);
        });
        if (done) continue;
        if (isAdmin(key)) admin = true;
        else roles++;
      }
      return [
        ...(roles === 0 ? [] : [count(roles, 'role key', 'role keys', 'not revoked')]),
        ...(admin ? ['admin key not revoked'] : []),
      ];
    },
  };
}
