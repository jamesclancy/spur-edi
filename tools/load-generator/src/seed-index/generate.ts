import { createHash } from 'node:crypto';
import type { Editype, ErrorCode, Status } from '@spur/domain';
import type { ArtifactIndexDoc } from '@spur/ports';
import { v5 as uuidv5 } from 'uuid';

/** UUIDv5 namespace of the seeder's synthetic ids; nothing else uses it. */
export const SEED_NAMESPACE = '5b3f6a1e-2c4d-4e8f-9a7b-1c2d3e4f5a6b';

export interface SeedPlan {
  seed: string;
  tenantIds: readonly string[];
  days: number;
  /** Documents in all, over every tenant and day. */
  docs: number;
  /** The window is the `days` before this instant. */
  end: Date;
}

/** `n` synthetic tenant ids, the same for the same seed. */
export function seedTenantIds(seed: string, n: number): string[] {
  return Array.from({ length: n }, (_, i) =>
    uuidv5(`spur-load/tenant/${seed}/${i}`, SEED_NAMESPACE),
  );
}

const MESSAGES: readonly [Editype, string][] = [
  ['edifact', 'ORDERS'],
  ['edifact', 'INVOIC'],
  ['edifact', 'DESADV'],
  ['edifact', 'ORDRSP'],
  ['x12', '850'],
  ['x12', '810'],
  ['x12', '856'],
];
const ERRORS: readonly ErrorCode[] = [
  'PARSE_SYNTAX',
  'PARTNER_UNKNOWN',
  'NO_TRANSLATION',
  'MAPPING_FAILED',
  'CHANNEL_UNREACHABLE',
  'DUPLICATE_FILE',
];
const PARTNERS = 50;
const DAY_MS = 86_400_000;

/** Sixteen uniform numbers in [0, 1) for document `i`: SHA-256, so any index can be made alone. */
function randoms(seed: string, i: number): number[] {
  const out: number[] = [];
  for (const part of ['a', 'b']) {
    const hash = createHash('sha256').update(`${seed}/${i}/${part}`).digest();
    for (let k = 0; k < 32; k += 4) out.push(hash.readUInt32BE(k) / 2 ** 32);
  }
  return out;
}

const pick = <T>(items: readonly T[], r: number): T => items[Math.floor(r * items.length)] as T;

/** Zipf-like tenant sizes: tenant k has weight 1 / (k + 1), so a few tenants hold most data. */
function tenantPicker(tenantIds: readonly string[]): (r: number) => string {
  const weights = tenantIds.map((_, k) => 1 / (k + 1));
  const total = weights.reduce((a, b) => a + b, 0);
  let sum = 0;
  const cumulative = weights.map((w) => (sum += w / total));
  return (r) => tenantIds[cumulative.findIndex((c) => r < c)] ?? (tenantIds.at(-1) as string);
}

/**
 * The synthetic `ArtifactIndexDoc`s of a plan, deterministic per seed (deliverable 2): tenants of
 * skewed size; creation times over every day of the window, most in working hours; files and
 * documents in both directions over seven message types and 50 partners per tenant; about 96%
 * `ok`, 2.5% `error` with a code, the rest discarded or queued; acknowledgement states on
 * outbound files. All values are synthetic.
 */
export function* seedDocs(plan: SeedPlan): Generator<ArtifactIndexDoc> {
  const tenantOf = tenantPicker(plan.tenantIds);
  const start = plan.end.getTime() - plan.days * DAY_MS;
  for (let i = 0; i < plan.docs; i += 1) {
    const r = randoms(plan.seed, i) as [number, ...number[]];
    const at = (k: number) => r[k] as number;
    const tenantId = tenantOf(r[0]);
    const day = Math.floor(at(1) * plan.days);
    const hour = at(2) < 0.7 ? 7 + Math.floor(at(3) * 11) : Math.floor(at(3) * 24);
    const created = start + day * DAY_MS + hour * 3_600_000 + Math.floor(at(4) * 3_600_000);
    const kind = at(5) < 0.3 ? 'file' : 'document';
    const direction = at(6) < 0.6 ? 'in' : 'out';
    const [editype, messageType] = pick(MESSAGES, at(7));
    const status: Status =
      at(8) < 0.96 ? 'ok' : at(8) < 0.985 ? 'error' : at(8) < 0.995 ? 'discarded' : 'queued';
    const partner = Math.floor(at(9) * PARTNERS);
    const partnerId = uuidv5(`${tenantId}/partner/${partner}`, SEED_NAMESPACE);
    const ref = Math.floor(at(10) * 10_000_000);
    const isOutFile = kind === 'file' && direction === 'out';
    const doc: ArtifactIndexDoc = {
      tenantId,
      id: uuidv5(`spur-load/doc/${plan.seed}/${i}`, SEED_NAMESPACE),
      kind,
      direction,
      stage:
        kind === 'document'
          ? 'translated'
          : direction === 'in'
            ? 'parsed'
            : status === 'ok'
              ? 'sent'
              : 'enveloped',
      status,
      editype,
      messageType,
      ...(direction === 'in' ? { fromPartnerId: partnerId } : { toPartnerId: partnerId }),
      ...(kind === 'document'
        ? { businessRef: `PO-${String(ref).padStart(7, '0')}`, controlRef: String(ref % 100_000) }
        : { filename: `P${String(partner).padStart(3, '0')}-${String(i).padStart(9, '0')}.edi` }),
      test: at(11) < 0.01,
      runId: uuidv5(`spur-load/run/${plan.seed}/${i}`, SEED_NAMESPACE),
      channelId: uuidv5(`${tenantId}/channel/${direction}/${partner % 4}`, SEED_NAMESPACE),
      parentIds: [],
      attempt: 0,
      ...(status === 'error'
        ? { error: { code: pick(ERRORS, at(12)), message: 'Synthetic error' } }
        : {}),
      ackState: !isOutFile
        ? 'none'
        : at(13) < 0.85
          ? 'accepted'
          : at(13) < 0.95
            ? 'expected'
            : 'overdue',
      version: 1,
      createdAt: new Date(created).toISOString(),
      updatedAt: new Date(created + Math.floor(at(14) * 30_000)).toISOString(),
    };
    yield doc;
  }
}
