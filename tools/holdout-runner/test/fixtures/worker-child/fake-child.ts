// A stand-in for src/local/worker-child.ts: speaks its IPC protocol without a stack. The tenant id
// argument picks the behaviour: `fail`, `hang` (never ready), `stubborn` (ignores stop) or normal.
// WP-314o: `clock` answers with the offset it holds in a log line, and `housekeeping` hands one
// delayed send to the runner first (tenant `holder`) or fails (tenant `broken`).
const tenant = process.argv[2] ?? '';
const send = (m: unknown) => process.send?.(m);
process.on('SIGINT', () => {});
process.stdout.write('not json\n');
process.stdout.write(
  `${JSON.stringify({ level: 'info', event: 'worker.started', tenantId: tenant })}\n`,
);
process.stderr.write(
  `${JSON.stringify({ level: 'warn', event: 'worker.env', tenantId: tenant, queue: process.env.SPUR_SQS_INGEST_URL })}\n`,
);
if (tenant === 'fail') {
  send({ op: 'failed', reason: 'SpurError' });
  setTimeout(() => process.exit(1), 10);
} else if (tenant === 'hang') {
  setInterval(() => {}, 1000);
} else {
  let offset = Number(process.env.SPUR_HOLDOUT_CLOCK_OFFSET_MS ?? 0);
  const log = (event: string, fields: Record<string, unknown>) =>
    process.stdout.write(
      `${JSON.stringify({ level: 'info', event, tenantId: tenant, ...fields })}\n`,
    );
  log('clock.offset', { offset });
  // WP-314n: the MDN modes, from the environment and then from `mdn` messages.
  let mdn: unknown = JSON.parse(process.env.SPUR_HOLDOUT_AS2_MDN ?? '{}');
  process.on(
    'message',
    (m: {
      op: string;
      id?: number;
      events?: boolean;
      channelIds?: string[];
      modes?: unknown;
      offsetMs?: number;
      ok?: boolean;
    }) => {
      if (m.op === 'mdn') {
        mdn = m.modes;
        send({ op: 'mdn-set', id: m.id });
      }
      if (m.op === 'clock') {
        offset = m.offsetMs ?? offset;
        log('clock.offset', { offset });
        send({ op: 'done', id: m.id });
      }
      if (m.op === 'held') {
        log('held', { ok: m.ok });
        // The hold carried the id of the housekeeping call it belongs to.
        send(m.ok ? { op: 'done', id: m.id } : { op: 'error', id: m.id, reason: 'Error' });
      }
      if (m.op === 'housekeeping') {
        if (tenant === 'broken') send({ op: 'error', id: m.id, reason: 'SpurError' });
        else if (tenant === 'holder')
          send({
            op: 'hold',
            id: m.id,
            queue: 'deliver',
            jobs: [{ stage: 'deliver' }],
            delaySeconds: 60,
          });
        else send({ op: 'done', id: m.id });
      }
      // WP-314h: runs and channel health; artifacts with events when asked for.
      if (m.op === 'runs') {
        if (tenant === 'broken') send({ op: 'error', id: m.id, reason: 'TypeError' });
        else send({ op: 'result', id: m.id, value: [{ trigger: 'manual', status: 'error' }] });
      }
      if (m.op === 'health') {
        const value = Object.fromEntries(
          (m.channelIds ?? []).map((c) => [c, { consecutiveFailures: 1 }]),
        );
        send({ op: 'result', id: m.id, value });
      }
      if (m.op === 'artifacts' && tenant === 'mdn') {
        send({ op: 'artifacts', id: m.id, artifacts: [{ id: 'a1', mdn }] });
      } else if (m.op === 'artifacts' && m.events === true) {
        send({ op: 'artifacts', id: m.id, artifacts: [{ id: 'a1', events: [] }] });
      } else if (m.op === 'artifacts') {
        if (tenant === 'broken') send({ op: 'error', id: m.id, reason: 'TypeError' });
        else
          send({
            op: 'artifacts',
            id: m.id,
            artifacts: [{ id: 'a1', tenantId: tenant, createdAt: new Date(0) }],
          });
      }
      if (m.op === 'stop' && tenant !== 'stubborn') process.exit(0);
    },
  );
  if (tenant === 'stubborn') setInterval(() => {}, 1000);
  send({ op: 'ready' });
}
