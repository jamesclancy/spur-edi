import { describe, expect, it } from 'vitest';
import { indexDefinition, TRACKING_TABLE } from '../src/table.ts';

describe('section 7 tracking table definition', () => {
  it('section 7, CR-033 and CR-035 five sparse GSIs, TTL attribute ttl, NEW_AND_OLD_IMAGES streams, on-demand billing', () => {
    expect(TRACKING_TABLE).toMatchObject({
      partitionKey: 'PK',
      sortKey: 'SK',
      ttlAttribute: 'ttl',
      stream: 'NEW_AND_OLD_IMAGES',
      billingMode: 'PAY_PER_REQUEST',
      pointInTimeRecovery: true,
    });
    expect(TRACKING_TABLE.indexes).toEqual([
      { name: 'GSI1', partitionKey: 'GSI1PK', sortKey: 'GSI1SK', projection: 'ALL' },
      { name: 'GSI2', partitionKey: 'GSI2PK', sortKey: 'GSI2SK', projection: 'ALL' },
      { name: 'GSI3', partitionKey: 'GSI3PK', sortKey: 'GSI3SK', projection: 'ALL' },
      { name: 'GSI4', partitionKey: 'GSI4PK', sortKey: 'GSI4SK', projection: 'ALL' },
      { name: 'GSI5', partitionKey: 'GSI5PK', sortKey: 'GSI5SK', projection: 'ALL' },
    ]);
    expect(indexDefinition('GSI2').partitionKey).toBe('GSI2PK');
    expect(() => indexDefinition('GSI9' as 'GSI1')).toThrow(
      expect.objectContaining({ code: 'INTERNAL' }),
    );
  });
});
