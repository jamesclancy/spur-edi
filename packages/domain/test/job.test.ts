import { describe, expect, it } from 'vitest';
import { isValidTraceparent, jobMessageSchema } from '../src/job.ts';

const valid = {
  tenantId: '0193f5c0-7d2a-7b3e-9c41-5a6b7c8d9e0f',
  artifactId: '0193f5c0-7d2a-7b3e-9c41-5a6b7c8d9e10',
  stage: 'received',
  attempt: 0,
  runId: '0193f5c0-7d2a-7b3e-9c41-5a6b7c8d9e11',
  traceparent: '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
};

const ok = (value: unknown) => jobMessageSchema.safeParse(value).success;

describe('job message schema', () => {
  it('REQ-ENG-002 accepts a valid message without chunk', () => {
    expect(jobMessageSchema.parse(valid)).toEqual(valid);
  });

  it('REQ-ENG-002 accepts a valid message with chunk', () => {
    const msg = {
      ...valid,
      stage: 'parsed',
      attempt: 2,
      chunk: { index: 1, offset: 0, length: 10 },
    };
    expect(jobMessageSchema.parse(msg)).toEqual(msg);
  });

  it.each(Object.keys(valid))('REQ-CON-003 rejects a message missing %s', (key) => {
    const { [key as keyof typeof valid]: _omit, ...rest } = valid;
    expect(ok(rest)).toBe(false);
  });

  it('REQ-CON-003 rejects an unknown key, also inside chunk', () => {
    expect(ok({ ...valid, extra: 1 })).toBe(false);
    expect(ok({ ...valid, chunk: { index: 0, offset: 0, length: 1, extra: 1 } })).toBe(false);
  });

  it('REQ-CON-003 rejects a non-UUID id', () => {
    expect(ok({ ...valid, tenantId: 'tenant-1' })).toBe(false);
    expect(ok({ ...valid, artifactId: '1234' })).toBe(false);
    expect(ok({ ...valid, runId: '' })).toBe(false);
  });

  it('REQ-CON-003 rejects a negative or fractional attempt and an unknown stage', () => {
    expect(ok({ ...valid, attempt: -1 })).toBe(false);
    expect(ok({ ...valid, attempt: 1.5 })).toBe(false);
    expect(ok({ ...valid, stage: 'archived' })).toBe(false);
  });

  it('REQ-CON-003 rejects a chunk with a negative offset or index, or an empty length', () => {
    expect(ok({ ...valid, chunk: { index: 0, offset: -1, length: 10 } })).toBe(false);
    expect(ok({ ...valid, chunk: { index: -1, offset: 0, length: 10 } })).toBe(false);
    expect(ok({ ...valid, chunk: { index: 0, offset: 0, length: 0 } })).toBe(false);
  });

  it.each([
    '',
    'garbage',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7',
    '00-4BF92F3577B34DA6A3CE929D0E0E4736-00f067aa0ba902b7-01',
    '00-00000000000000000000000000000000-00f067aa0ba902b7-01',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-0000000000000000-01',
    'ff-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01',
    '00-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-extra',
  ])('REQ-ENG-002 rejects malformed traceparent %j', (traceparent) => {
    expect(isValidTraceparent(traceparent)).toBe(false);
    expect(ok({ ...valid, traceparent })).toBe(false);
  });

  it('REQ-ENG-002 accepts a future traceparent version with extra fields', () => {
    expect(isValidTraceparent('01-4bf92f3577b34da6a3ce929d0e0e4736-00f067aa0ba902b7-01-abc')).toBe(
      true,
    );
  });
});
