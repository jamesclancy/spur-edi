import { describe, expect, it } from 'vitest';
import {
  conditionExpression,
  Placeholders,
  placeholderInput,
  unwrapNumber,
  updateExpression,
} from '../src/expressions.ts';

describe('REQ-ARC-003 DynamoDB expressions from structured conditions and updates', () => {
  it('REQ-ENG-003 builds the lease condition with shared name placeholders', () => {
    const p = new Placeholders();
    const expression = conditionExpression(
      {
        and: [
          { exists: 'PK' },
          { attr: 'stage', op: '=', value: 'received' },
          {
            or: [
              { attr: 'status', op: '=', value: 'queued' },
              { attr: 'leaseUntil', op: '<', value: '2026' },
            ],
          },
          { notExists: 'ttl' },
        ],
      },
      p,
    );
    expect(expression).toBe(
      '(attribute_exists(#n0)) AND (#n1 = :v0) AND ((#n2 = :v1) OR (#n3 < :v2)) AND (attribute_not_exists(#n4))',
    );
    expect(p.names).toEqual({
      '#n0': 'PK',
      '#n1': 'stage',
      '#n2': 'status',
      '#n3': 'leaseUntil',
      '#n4': 'ttl',
    });
    expect(p.values).toEqual({ ':v0': 'received', ':v1': 'queued', ':v2': '2026' });
  });

  it('REQ-CNT-001 builds SET, ADD and REMOVE clauses and skips key attributes', () => {
    const p = new Placeholders();
    expect(
      updateExpression(
        { set: { PK: 'x', status: 'ok' }, add: { value: 1n }, remove: ['leaseUntil'] },
        p,
      ),
    ).toBe('SET #n0 = :v0 ADD #n1 :v1 REMOVE #n2');
    expect(placeholderInput(p)).toEqual({
      ExpressionAttributeNames: { '#n0': 'status', '#n1': 'value', '#n2': 'leaseUntil' },
      ExpressionAttributeValues: { ':v0': 'ok', ':v1': 1n },
    });
    expect(updateExpression({}, new Placeholders())).toBeUndefined();
    expect(placeholderInput(new Placeholders())).toEqual({});
  });

  it('REQ-CNT-001 numbers stay exact: large integers come back as bigint', () => {
    expect(unwrapNumber('42')).toBe(42);
    expect(unwrapNumber('-7')).toBe(-7);
    expect(unwrapNumber('1.5')).toBe(1.5);
    expect(unwrapNumber('12345678901234567890')).toBe(12345678901234567890n);
  });
});
