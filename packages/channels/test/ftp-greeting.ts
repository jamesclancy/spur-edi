import { connect } from 'node:net';

/** Opens one connection; true when the server greets with 220, false on any other outcome. */
function greets(host: string, port: number): Promise<boolean> {
  return new Promise((resolve) => {
    const socket = connect(port, host);
    socket.setTimeout(2_000);
    socket.once('data', (data) => {
      resolve(data.toString().startsWith('220'));
      socket.destroy();
    });
    socket.once('error', () => resolve(false));
    socket.once('timeout', () => socket.destroy());
    // The container's port proxy accepts and closes before pure-ftpd listens. Without this the
    // promise never settles, nothing keeps Node alive, and the test run exits 0 with no tests.
    socket.once('close', () => resolve(false));
  });
}

/** Waits until the control port answers with a 220 greeting. */
export async function waitForGreeting(host: string, port: number, retryMs = 500): Promise<void> {
  for (let attempt = 0; attempt < 120; attempt++) {
    if (await greets(host, port)) return;
    await new Promise((r) => setTimeout(r, retryMs));
  }
  throw new Error('pure-ftpd did not greet');
}
