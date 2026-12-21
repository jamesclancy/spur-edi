import { describe, expect, it } from 'vitest';
import { type AuditRow, createAuditLog, REDACTED, redactAuditImage } from '../src/audit.ts';
import { createContextLogger, sanitizeLogData } from '../src/log.ts';
import { FIXTURE_IDS, FIXTURE_NOW } from '../src/mocks/fixtures.ts';
import { createStubContext, fixedClock, STUB_PRINCIPAL } from '../src/stub-context.ts';

const ENTITY = FIXTURE_IDS.channel[0];

describe('AC10 REQ-API-008 REQ-SEC-008 ctx.audit', () => {
  it('REQ-API-008 record writes one row with actor from the principal and time from the clock', async () => {
    const rows: { row: AuditRow; tx: unknown }[] = [];
    const audit = createAuditLog({
      principal: { ...STUB_PRINCIPAL },
      clock: fixedClock(),
      writer: { write: async (row, tx) => void rows.push({ row, tx }) },
    });
    const tx = { marker: 'tenant transaction' };
    await audit.record(
      {
        action: 'update',
        entityType: 'channel',
        entityId: ENTITY,
        before: { a: 1 },
        after: { a: 2 },
      },
      { tx },
    );
    expect(rows).toHaveLength(1);
    expect(rows[0]?.tx).toBe(tx);
    expect(rows[0]?.row).toMatchObject({
      tenantId: STUB_PRINCIPAL.tenantId,
      actorId: STUB_PRINCIPAL.userId,
      action: 'update',
      entityType: 'channel',
      entityId: ENTITY,
      before: { a: 1 },
      after: { a: 2 },
      at: new Date(FIXTURE_NOW),
    });
  });

  it('REQ-SEC-008 values under secret-named keys are redacted, at any depth', () => {
    expect(
      redactAuditImage('update', {
        name: 'SFTP',
        settings: { host: 'h', password: 'p', nested: [{ apiKey: 'k', port: 22 }] },
        urlSecretRef: 'arn:secret',
      }),
    ).toEqual({
      name: 'SFTP',
      settings: { host: 'h', nested: [{ port: 22 }] },
      urlSecretRef: 'arn:secret',
    });
  });

  it('REQ-SEC-008 every value of setChannelSecret is redacted: only the fact is kept', () => {
    expect(redactAuditImage('setChannelSecret', { username: 'u', key: { pem: 'x' } })).toEqual({
      username: REDACTED,
      key: { pem: REDACTED },
    });
    expect(redactAuditImage('setChannelSecret', null)).toBeNull();
  });

  it('REQ-API-008 the mock context records audit events in memory (pnpm api:mock)', async () => {
    const ctx = createStubContext();
    const before = ctx.data.auditEvents.length;
    await ctx.audit.record({
      action: 'setChannelSecret',
      entityType: 'channel',
      entityId: ENTITY,
      after: { password: 'p', user: 'u' },
    });
    expect(ctx.data.auditEvents).toHaveLength(before + 1);
    expect(ctx.data.auditEvents.at(-1)).toMatchObject({
      actorId: STUB_PRINCIPAL.userId,
      before: null,
      after: { user: REDACTED },
      at: FIXTURE_NOW,
    });
  });

  it('REQ-SEC-001 record needs a tenant', async () => {
    const ctx = createStubContext(undefined, undefined, { ...STUB_PRINCIPAL, tenantId: null });
    await expect(
      ctx.audit.record({ action: 'x', entityType: 'channel', entityId: ENTITY }),
    ).rejects.toMatchObject({ extensions: { code: 'FORBIDDEN' } });
  });
});

describe('REQ-CON-008 ctx.log', () => {
  it('REQ-CON-008 every line carries tenantId and operationName', () => {
    const lines: unknown[] = [];
    const base = {
      info: (m: string, d?: object) => lines.push({ m, ...d }),
      warn() {},
      error() {},
    };
    createContextLogger(base, { tenantId: 't1', operationName: 'Partners' }).info('read', { n: 3 });
    expect(lines).toEqual([{ m: 'read', n: 3, tenantId: 't1', operationName: 'Partners' }]);
  });

  it('REQ-CON-008 variables, payloads, tokens and secrets are never logged', () => {
    expect(
      sanitizeLogData({
        n: 1,
        variables: { a: 1 },
        payload: 'UNB+',
        body: 'x',
        authorization: 'Bearer x',
        accessToken: 't',
        nested: { password: 'p', ok: true },
      }),
    ).toEqual({ n: 1, nested: { ok: true } });
  });

  it('REQ-CON-008 the context logger cannot overwrite tenantId', () => {
    const lines: Record<string, unknown>[] = [];
    const base = {
      info: (_: string, d?: Record<string, unknown>) => lines.push(d ?? {}),
      warn() {},
      error() {},
    };
    createContextLogger(base, { tenantId: 't1', operationName: null }).info('x', {
      tenantId: 't2',
    });
    expect(lines[0]?.tenantId).toBe('t1');
  });
});
