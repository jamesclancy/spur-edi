import { createMemoryTrackingStore, MemoryBlobStore, TestClock } from '@spur/adapters-local';
import {
  createFakeInboundAdapter,
  createFakeOutboundAdapter,
  describeInboundChannel,
  describeOutboundChannel,
  FakeRemote,
} from '../testing/index.ts';

// WP-401 AC11: the fake adapters pass the shared contract suites, as each twin will in
// WP-402 to WP-407.

function remote() {
  const clock = new TestClock('2026-06-01T10:00:00.000Z');
  const r = new FakeRemote({
    clock,
    password: 'contract-pass',
    delay: async (ms) => clock.advance(ms),
  });
  return { clock, remote: r };
}

describeInboundChannel('fake', async () => {
  const { clock, remote: r } = remote();
  let unreachable = false;
  const adapter = createFakeInboundAdapter(r);
  return {
    adapter: {
      ...adapter,
      async test(s, secrets) {
        if (s.folder === 'unreachable') unreachable = true;
        r.failure = unreachable ? 'unreachable' : null;
        try {
          return await adapter.test(s, secrets);
        } finally {
          r.failure = null;
        }
      },
    },
    settings: { folder: 'in' },
    secrets: { password: 'contract-pass' },
    wrongSecrets: { password: 'wrong-pass' },
    unreachableSettings: { folder: 'unreachable' },
    moveTo: 'done',
    remote: {
      put: async (name, bytes) => r.put(`in/${name}`, bytes),
      append: async (name, bytes) => r.append(`in/${name}`, bytes),
      names: async () => r.list('in').map((p) => p.slice(3)),
      movedNames: async () => r.list('done').map((p) => p.slice(5)),
    },
    tracking: createMemoryTrackingStore({ clock }),
    blobs: new MemoryBlobStore({ clock }),
    clock,
  };
});

for (const supportsRename of [true, false]) {
  describeOutboundChannel(`fake (supportsRename ${supportsRename})`, async () => {
    const { clock, remote: r } = remote();
    const adapter = createFakeOutboundAdapter(r, { supportsRename });
    return {
      adapter: {
        ...adapter,
        async test(s, secrets) {
          r.failure = s.folder === 'unreachable' ? 'unreachable' : null;
          try {
            return await adapter.test(s, secrets);
          } finally {
            r.failure = null;
          }
        },
      },
      settings: { folder: 'out' },
      secrets: { password: 'contract-pass' },
      wrongSecrets: { password: 'wrong-pass' },
      unreachableSettings: { folder: 'unreachable' },
      remote: {
        put: async (name, bytes) => r.put(`out/${name}`, bytes),
        read: async (name) => r.read(`out/${name}`),
        names: async () => r.list('out').map((p) => p.slice(4)),
        operations: async () =>
          r.log.map((op) =>
            op.op === 'rename'
              ? `rename:${op.from.slice(4)}->${op.to.slice(4)}`
              : `${op.op}:${op.path.slice(4)}`,
          ),
        connections: async () => r.connections,
      },
      clock,
    };
  });
}
