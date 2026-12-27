import { describe, expect, it } from 'vitest';
import { isPortBindError, randomPassiveBase, startOnPassiveRange } from './ftp-passive-ports.ts';

// WP-716 AC5 (backlog main CI 601a441): the FTP twin's passive range is not probed and then
// bound; a range another process took is seen as a bind error at start and another is tried.

const podman = new Error('rootlessport listen tcp 0.0.0.0:31002: bind: address already in use');
const docker = new Error(
  'driver failed programming external connectivity: Bind for 0.0.0.0:31002 failed: port is already allocated',
);

describe('FTP twin passive ports (WP-716)', () => {
  it('WP-716 AC5 podman and docker port bind errors are recognised; other failures are not', () => {
    expect(isPortBindError(podman)).toBe(true);
    expect(isPortBindError(docker)).toBe(true);
    expect(isPortBindError(new Error('image not found'))).toBe(false);
    expect(isPortBindError('address already in use')).toBe(false);
  });

  it('WP-716 AC5 a start that loses its range to a bind error is retried on another range', async () => {
    const bases = [31_000, 31_000, 45_000];
    const tried: number[] = [];
    const started = await startOnPassiveRange(
      10,
      async (base) => {
        tried.push(base);
        if (tried.length === 1) throw podman;
        return `twin@${base}`;
      },
      { pick: () => bases.shift() ?? 50_000 },
    );
    expect(tried).toEqual([31_000, 45_000]);
    expect(started).toBe('twin@45000');
  });

  it('WP-716 AC5 a failure that is not a bind error is not retried', async () => {
    let calls = 0;
    const failure = new Error('image not found');
    await expect(
      startOnPassiveRange(10, async () => {
        calls++;
        throw failure;
      }),
    ).rejects.toBe(failure);
    expect(calls).toBe(1);
  });

  it('WP-716 AC5 bind errors on every attempt end with the last one', async () => {
    let calls = 0;
    await expect(
      startOnPassiveRange(
        10,
        async () => {
          calls++;
          throw docker;
        },
        { attempts: 3 },
      ),
    ).rejects.toBe(docker);
    expect(calls).toBe(3);
  });

  it('WP-716 AC5 random ranges stay inside 20000 to 59999 and outside the reserved 42400 to 42999', () => {
    for (let i = 0; i < 2_000; i++) {
      const base = randomPassiveBase(10);
      expect(base).toBeGreaterThanOrEqual(20_000);
      expect(base + 9).toBeLessThanOrEqual(59_999);
      expect(base + 9 < 42_400 || base > 42_999).toBe(true);
    }
  });
});
