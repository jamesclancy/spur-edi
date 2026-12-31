// The UN/EDIFACT directory worker (WP-917): unzipping and parsing run here, off the main thread,
// in a chunk that loads only when the first directory is read. Nothing leaves the browser.
import '../../mappings/worker-jitless';
import { createDirectoryHandler } from './handler';

const handle = createDirectoryHandler();

self.onmessage = (event: MessageEvent<unknown>) => {
  void handle(event.data).then((response) => self.postMessage(response));
};
