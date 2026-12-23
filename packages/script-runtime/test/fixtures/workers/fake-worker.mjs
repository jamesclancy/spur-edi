// A stand-in for src/sandbox/worker.ts that misbehaves on purpose (WP-529 review). The prelude
// option selects a start-up failure; a marker in the bundle's compiledJs selects a run failure.
import { execFileSync } from 'node:child_process';
import { parentPort, receiveMessageOnPort, workerData } from 'node:worker_threads';

const mode = workerData.prelude;
if (mode === 'start-throws') throw new Error('fake start failure');
if (mode === 'start-exits') process.exit(3);
if (mode === 'start-wrong') parentPort.postMessage({ type: 'done', id: 1, report: {} });
else parentPort.postMessage({ type: 'ready' });

const signal = new Int32Array(workerData.signal);
const OK = JSON.stringify({ outcome: { kind: 'ok' }, outputs: [], emitted: [], chained: [] });

function hop(id, fn, args) {
  Atomics.store(signal, 0, 0);
  parentPort.postMessage({ type: 'call', id, fn, args });
  Atomics.wait(signal, 0, 0);
  return receiveMessageOnPort(workerData.replies)?.message;
}

parentPort.on('message', (run) => {
  const js = run.compiledJs;
  const done = { type: 'done', id: run.id, report: { json: OK } };
  if (js === 'EXIT_DURING_READ') {
    // An async host read is in flight when the thread dies.
    parentPort.postMessage({ type: 'call', id: run.id, fn: 'stateGet', args: ['ns', 'k'] });
    setTimeout(() => process.exit(5), 20);
  } else if (js === 'EXIT') {
    process.exit(4);
  } else if (js === 'THROW') {
    throw new Error('fake crash');
  } else if (js === 'MALFORMED') {
    parentPort.postMessage({ type: 'call', id: run.id, fn: 'deleteEverything', args: [] });
  } else if (js === 'WRONG_ID') {
    parentPort.postMessage({ ...done, id: run.id + 1 });
  } else if (js === 'STUCK') {
    // Breaks the protocol, then sits in a native call that terminate() cannot cut short, so the
    // thread exits only after the host has moved on to its next run.
    parentPort.postMessage({ type: 'call', id: run.id, fn: 'deleteEverything', args: [] });
    execFileSync(process.execPath, ['-e', 'setTimeout(() => {}, 400)']);
  } else if (js === 'SLOW') {
    setTimeout(() => parentPort.postMessage(done), 1500);
  } else if (js === 'EMPTY') {
    parentPort.postMessage({ ...done, report: {} });
  } else if (js === 'DUPLICATE') {
    parentPort.postMessage(done);
    setTimeout(() => parentPort.postMessage(done), 10);
  } else {
    hop(run.id, 'startMapping', []);
    parentPort.postMessage(done);
  }
});
