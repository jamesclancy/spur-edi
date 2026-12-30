// The Visual tab's parse worker (WP-835, Q-970): the TypeScript compiler loads here, in a chunk of
// its own, only when the mapping studio's Visual tab first opens.
import '../../lib/mappings/worker-jitless';
import { parseMapping } from '@spur/mapping-graph/parse';
import { handleParse } from '../../lib/mappings/parse-handler';

self.onmessage = (event: MessageEvent<unknown>) => {
  self.postMessage(handleParse(event.data, parseMapping));
};
