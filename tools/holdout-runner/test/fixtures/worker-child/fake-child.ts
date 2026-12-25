// A stand-in for src/local/worker-child.ts: speaks its IPC protocol without a stack. The tenant id
// argument picks the behaviour: `fail`, `hang` (never ready), `stubborn` (ignores stop) or normal.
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
  // WP-314n: the MDN modes, from the environment and then from `mdn` messages.
  let mdn: unknown = JSON.parse(process.env.SPUR_HOLDOUT_AS2_MDN ?? '{}');
  process.on('message', (m: { op: string; id?: number; modes?: unknown }) => {
    if (m.op === 'mdn') {
      mdn = m.modes;
      send({ op: 'mdn-set', id: m.id });
    }
    if (m.op === 'artifacts' && tenant === 'mdn') {
      send({ op: 'artifacts', id: m.id, artifacts: [{ id: 'a1', mdn }] });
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
  });
  if (tenant === 'stubborn') setInterval(() => {}, 1000);
  send({ op: 'ready' });
}
