import type { ChaosAws } from '@spur/adapters-aws/chaos';
import { describe, expect, it } from 'vitest';
import { type LoadCliIo, main } from '../src/cli.ts';
import type { LoadTarget } from '../src/targets/types.ts';

// WP-608b AC5: `spur-load chaos` against a fake AWS helper, fetch and channel target. A dry run
// prints the exact calls and makes none; a throttle always restores the configured concurrency.

/** A fake `ChaosAws` that records each call; `concurrency` is the function's current value. */
function fakeAws(concurrency: number | undefined, fail?: 'put') {
  const calls: string[] = [];
  const aws: ChaosAws = {
    async getReservedConcurrency(name) {
      calls.push(`get ${name}`);
      return concurrency;
    },
    async putReservedConcurrency(name, value) {
      calls.push(`put ${name} ${value}`);
      if (fail === 'put' && value === 0) throw new Error('throttled');
    },
    async deleteReservedConcurrency(name) {
      calls.push(`delete ${name}`);
    },
    async startMessageMove(source, destination) {
      calls.push(`move ${source} ${destination}`);
      return 'task-1';
    },
  };
  return { aws, calls };
}

function cliIo(over: Partial<LoadCliIo> = {}) {
  const out: string[] = [];
  const err: string[] = [];
  const touched: string[] = [];
  const io: LoadCliIo = {
    env: {},
    out: (t) => out.push(t),
    err: (t) => err.push(t),
    now: () => 0,
    wallClock: () => new Date('2026-12-26T00:00:00.000Z'),
    sleep: async () => undefined,
    sleepFor: async () => undefined,
    openChaosAws: () => {
      touched.push('aws');
      return fakeAws(10).aws;
    },
    fetch: (async () => {
      touched.push('fetch');
      return new Response('{}');
    }) as typeof fetch,
    openTarget: async () => {
      touched.push('target');
      throw new Error('no target in a dry run');
    },
    onInterrupt: () => () => undefined,
    ...over,
  };
  return { io, out, err, touched };
}

const lines = (out: string[]) => out.join('').trimEnd().split('\n').slice(1);

describe('spur-load chaos --dry-run (WP-608b AC5, Q-705)', () => {
  it('AC5 Q-705 throttle --dry-run prints the function and values of each call and makes none', async () => {
    const { io, out, touched } = cliIo();
    const argv = ['chaos', 'throttle', '--env', 'staging', '--function', 'job-deliver'];
    expect(await main([...argv, '--seconds', '120', '--dry-run'], io)).toBe(0);
    expect(lines(out)).toEqual([
      'lambda GetFunctionConcurrency FunctionName=spur-staging-job-deliver',
      'lambda PutFunctionConcurrency FunctionName=spur-staging-job-deliver ReservedConcurrentExecutions=0',
      'wait 120 s',
      'lambda PutFunctionConcurrency FunctionName=spur-staging-job-deliver ReservedConcurrentExecutions=<value read>' +
        ' (DeleteFunctionConcurrency FunctionName=spur-staging-job-deliver when none was set)',
    ]);
    expect(touched).toEqual([]);
  });

  it('AC5 Q-705 redrive --dry-run prints the DLQ and source queue ARNs and makes no call', async () => {
    const { io, out, touched } = cliIo();
    const argv = ['chaos', 'redrive', '--env', 'test', '--queue', 'process'];
    expect(
      await main([...argv, '--region', 'eu-west-1', '--account', '123456789012', '--dry-run'], io),
    ).toBe(0);
    expect(lines(out)).toEqual([
      'sqs StartMessageMoveTask SourceArn=arn:aws:sqs:eu-west-1:123456789012:spur-test-process-dlq' +
        ' DestinationArn=arn:aws:sqs:eu-west-1:123456789012:spur-test-process',
    ]);
    expect(touched).toEqual([]);
  });

  it('AC5 Q-705 slow-partner and duplicate-file --dry-run print the request and the two sends and make none', async () => {
    const slow = cliIo();
    const sim = ['--sim-url', 'http://sim.example:8080', '--seed', 's1', '--dry-run'];
    expect(await main(['chaos', 'slow-partner', '--env', 'staging', ...sim], slow.io)).toBe(0);
    expect(lines(slow.out)).toEqual([
      'POST http://sim.example:8080/runs {"personas":["chaos"],"seed":"s1"}',
    ]);
    const dup = cliIo();
    const http = ['--channel', 'http', '--url', 'https://in.example/inbound/t/c', '--api-key', 'k'];
    expect(
      await main(['chaos', 'duplicate-file', '--env', 'staging', ...http, '--dry-run'], dup.io),
    ).toBe(0);
    const sends = lines(dup.out);
    expect(sends).toHaveLength(2);
    expect(sends[0]).toMatch(
      /^send http LOADP0000-0000000-\d{9}\.edi \(\d+ bytes, sha256 [0-9a-f]{64}\), copy 1 of 2$/,
    );
    expect(sends[1]).toBe(sends[0]?.replace('copy 1 of 2', 'copy 2 of 2'));
    expect([...slow.touched, ...dup.touched]).toEqual([]);
  });

  it('AC5 Q-690 a lever without --dry-run needs --confirm, and production or unknown levers are refused', async () => {
    for (const argv of [
      ['chaos', 'throttle', '--env', 'staging', '--function', 'job-process'],
      ['chaos', 'throttle', '--env', 'prod', '--function', 'job-process', '--confirm'],
      ['chaos', 'throttle', '--env', 'staging', '--function', 'api', '--confirm'],
      ['chaos', 'explode', '--env', 'staging', '--confirm'],
    ]) {
      const { io, err, touched } = cliIo();
      expect(await main(argv, io)).toBe(2);
      expect(err.join('')).toContain('spur-load chaos throttle');
      expect(touched).toEqual([]);
    }
  });
});

describe('spur-load chaos throttle restores the configured concurrency (WP-608b AC5, Q-705)', () => {
  const throttle = ['chaos', 'throttle', '--env', 'staging', '--function', 'job-deliver'];

  it('AC5 Q-705 sets 0 for the duration, then puts back the value it read', async () => {
    const { aws, calls } = fakeAws(10);
    const waits: number[] = [];
    const { io } = cliIo({
      openChaosAws: () => aws,
      sleepFor: async (ms) => {
        waits.push(ms);
      },
    });
    expect(await main([...throttle, '--seconds', '60', '--confirm'], io)).toBe(0);
    expect(calls).toEqual([
      'get spur-staging-job-deliver',
      'put spur-staging-job-deliver 0',
      'put spur-staging-job-deliver 10',
    ]);
    expect(waits).toEqual([60_000]);
  });

  it('AC5 Q-705 an interrupt during the wait cancels it and still restores', async () => {
    const { aws, calls } = fakeAws(10);
    let interrupt: () => void = () => {};
    let disposed = false;
    let waitSignal: AbortSignal | undefined;
    const { io } = cliIo({
      openChaosAws: () => aws,
      // The wait ends only when its signal aborts.
      sleepFor: (_ms, signal) => {
        waitSignal = signal;
        return new Promise((resolve) => signal.addEventListener('abort', () => resolve()));
      },
      onInterrupt: (handler) => {
        interrupt = handler;
        return () => {
          disposed = true;
        };
      },
    });
    const running = main([...throttle, '--confirm'], io);
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect(calls).toEqual(['get spur-staging-job-deliver', 'put spur-staging-job-deliver 0']);
    interrupt();
    expect(await running).toBe(0);
    expect(calls.at(-1)).toBe('put spur-staging-job-deliver 10');
    expect(waitSignal?.aborted).toBe(true);
    expect(disposed).toBe(true);
  });

  it('AC5 Q-705 the real wait is cancelled by an interrupt: the command ends at once', async () => {
    const { aws } = fakeAws(10);
    let interrupt: () => void = () => {};
    const { io } = cliIo({
      openChaosAws: () => aws,
      sleepFor: undefined,
      onInterrupt: (handler) => {
        interrupt = handler;
        return () => undefined;
      },
    });
    const started = Date.now();
    const running = main([...throttle, '--seconds', '3600', '--confirm'], io);
    await new Promise((resolve) => setTimeout(resolve, 10));
    interrupt();
    expect(await running).toBe(0);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it('AC5 Q-705 the interrupt handler stays installed until the restore has finished', async () => {
    const { aws, calls } = fakeAws(10);
    let interrupt: () => void = () => {};
    let disposed = false;
    let finishRestore: () => void = () => {};
    const put = aws.putReservedConcurrency.bind(aws);
    aws.putReservedConcurrency = async (name, value) => {
      await put(name, value);
      if (value !== 0) await new Promise<void>((resolve) => (finishRestore = resolve));
    };
    const { io, out } = cliIo({
      openChaosAws: () => aws,
      sleepFor: (_ms, signal) =>
        new Promise((resolve) => signal.addEventListener('abort', () => resolve())),
      onInterrupt: (handler) => {
        interrupt = handler;
        return () => {
          disposed = true;
        };
      },
    });
    const running = main([...throttle, '--confirm'], io);
    await new Promise((resolve) => setTimeout(resolve, 10));
    interrupt();
    await new Promise((resolve) => setTimeout(resolve, 10));
    // The restore is under way: a second Ctrl-C is heard and reported, not left to end the process.
    expect(calls.at(-1)).toBe('put spur-staging-job-deliver 10');
    expect(disposed).toBe(false);
    interrupt();
    expect(out.join('')).toContain('restoring its reserved concurrency, please wait');
    finishRestore();
    expect(await running).toBe(0);
    expect(disposed).toBe(true);
  });

  it('AC5 Q-705 a failed restore prints the exact command to restore by hand', async () => {
    const { aws } = fakeAws(10);
    aws.putReservedConcurrency = async (_name, value) => {
      if (value !== 0) throw new Error('restore refused');
    };
    const { io, out } = cliIo({ openChaosAws: () => aws });
    await expect(main([...throttle, '--confirm'], io)).rejects.toThrow('restore refused');
    expect(out.join('')).toContain(
      'aws lambda put-function-concurrency --function-name spur-staging-job-deliver --reserved-concurrent-executions 10',
    );
    const none = fakeAws(undefined);
    none.aws.deleteReservedConcurrency = async () => {
      throw new Error('restore refused');
    };
    const second = cliIo({ openChaosAws: () => none.aws });
    await expect(main([...throttle, '--confirm'], second.io)).rejects.toThrow('restore refused');
    expect(second.out.join('')).toContain(
      'aws lambda delete-function-concurrency --function-name spur-staging-job-deliver',
    );
  });

  it('AC5 Q-705 a function without reserved concurrency gets none back, also when setting 0 fails', async () => {
    const { aws, calls } = fakeAws(undefined, 'put');
    const { io } = cliIo({ openChaosAws: () => aws });
    const job = ['chaos', 'throttle', '--env', 'test', '--function', 'job-process', '--confirm'];
    await expect(main(job, io)).rejects.toThrow('throttled');
    expect(calls).toEqual([
      'get spur-test-job-process',
      'put spur-test-job-process 0',
      'delete spur-test-job-process',
    ]);
  });

  it('AC5 Q-705 a function already at 0 is refused: its configured value is unknown', async () => {
    const { aws, calls } = fakeAws(0);
    const { io, err } = cliIo({ openChaosAws: () => aws });
    expect(await main([...throttle, '--confirm'], io)).toBe(2);
    expect(err.join('')).toContain('already has reserved concurrency 0');
    expect(calls).toEqual(['get spur-staging-job-deliver']);
  });
});

describe('spur-load chaos refuses a mismatched environment (WP-608b AC5, Q-690)', () => {
  it('AC5 Q-690 every lever refuses SPUR_ENV naming production or another environment', async () => {
    const levers = [
      ['throttle', '--function', 'job-deliver'],
      ['redrive', '--queue', 'process', '--region', 'eu-west-1', '--account', '123456789012'],
      ['slow-partner', '--sim-url', 'http://sim.example:8080'],
      ['duplicate-file', '--channel', 'http', '--url', 'https://in.example/inbound/t/c'],
    ];
    for (const SPUR_ENV of ['prod', 'test']) {
      for (const [lever, ...rest] of levers) {
        const { io, err, touched } = cliIo({ env: { SPUR_ENV } });
        const argv = ['chaos', lever as string, '--env', 'staging', ...rest, '--confirm'];
        expect(await main(argv, io), `${lever} ${SPUR_ENV}`).toBe(2);
        expect(err.join('')).toContain('Refused: --env staging');
        expect(touched).toEqual([]);
      }
    }
  });

  it('AC5 Q-690 duplicate-file on s3 needs a spur-<env>- bucket and refuses production', async () => {
    const s3 = ['chaos', 'duplicate-file', '--env', 'staging', '--channel', 's3', '--confirm'];
    for (const bucket of [
      'spur-prod-payloads',
      'spur-test-payloads',
      'partner-bucket',
      undefined,
    ]) {
      const env = bucket === undefined ? {} : { SPUR_LOAD_S3_BUCKET: bucket };
      const { io, err, touched } = cliIo({ env });
      expect(await main(s3, io), String(bucket)).toBe(2);
      expect(err.join('')).toContain('Refused');
      expect(touched).toEqual([]);
    }
    // Resource variables of the API's environment are checked too (WP-608's guard).
    const { io } = cliIo({ env: { SPUR_S3_BUCKET: 'spur-prod-payloads' } });
    expect(
      await main([...s3.slice(0, 6), 'http', '--url', 'https://in.example/x', '--confirm'], io),
    ).toBe(2);
    const ok = cliIo({ env: { SPUR_LOAD_S3_BUCKET: 'spur-staging-inbox' } });
    expect(await main([...s3.slice(0, -1), '--dry-run'], ok.io)).toBe(0);
  });
});

describe('spur-load chaos levers with --confirm (WP-608b deliverable 2)', () => {
  it('Q-705 redrive starts one message move; slow-partner posts the chaos persona run', async () => {
    const { aws, calls } = fakeAws(10);
    const posts: { url: string; body: string }[] = [];
    const { io } = cliIo({
      openChaosAws: () => aws,
      fetch: (async (url: string, init: RequestInit) => {
        posts.push({ url, body: String(init.body) });
        return new Response('{}', { status: 200 });
      }) as unknown as typeof fetch,
    });
    const redrive = ['--queue', 'deliver', '--region', 'eu-west-1', '--account', '123456789012'];
    expect(await main(['chaos', 'redrive', '--env', 'staging', ...redrive, '--confirm'], io)).toBe(
      0,
    );
    expect(calls).toEqual([
      'move arn:aws:sqs:eu-west-1:123456789012:spur-staging-deliver-dlq arn:aws:sqs:eu-west-1:123456789012:spur-staging-deliver',
    ]);
    const sim = ['--sim-url', 'http://sim.example:8080', '--confirm'];
    expect(await main(['chaos', 'slow-partner', '--env', 'staging', ...sim], io)).toBe(0);
    expect(posts).toEqual([
      { url: 'http://sim.example:8080/runs', body: '{"personas":["chaos"],"seed":"chaos"}' },
    ]);
  });

  it('NFR-09 duplicate-file sends the same bytes under the same name twice, then closes the target', async () => {
    const sent: { name: string; bytes: Buffer }[] = [];
    let closed = false;
    const target: LoadTarget = {
      send: async (name, bytes) => {
        sent.push({ name, bytes });
      },
      close: async () => {
        closed = true;
      },
    };
    const { io } = cliIo({ openTarget: async () => target });
    const http = ['--channel', 'http', '--url', 'https://in.example/inbound/t/c', '--confirm'];
    expect(await main(['chaos', 'duplicate-file', '--env', 'test', ...http], io)).toBe(0);
    expect(sent).toHaveLength(2);
    expect(sent[1]?.name).toBe(sent[0]?.name);
    expect(sent[1]?.bytes.equals(sent[0]?.bytes ?? Buffer.alloc(0))).toBe(true);
    expect(closed).toBe(true);
  });
});
