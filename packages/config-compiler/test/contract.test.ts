import { describeConfigSnapshots } from '@spur/ports/contract';
import { BlobConfigSnapshots } from '../src/snapshots.ts';
import { memoryPorts } from './helpers.ts';

// WP-012 AC10: the composed ConfigSnapshots passes the WP-003 suite on memory adapters.
describeConfigSnapshots('BlobConfigSnapshots on memory blob and tracking stores', async () => {
  const { blobs, tracking } = memoryPorts();
  return { snapshots: new BlobConfigSnapshots({ blobs, tracking }) };
});
