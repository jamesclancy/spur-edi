import { z } from 'zod';
import type { StackConfig } from '../config.ts';
import type { Probe } from '../runner.ts';
import { fetchJson } from './http.ts';

const healthSchema = z.object({ status: z.string() });

/** `_cluster/health` reports yellow or green (a single node never gets green replicas). */
export function opensearchProbe(config: StackConfig): Probe {
  const url = `http://${config.host}:${config.ports.opensearch}/_cluster/health`;
  return {
    name: 'opensearch',
    async check(signal) {
      const { status } = healthSchema.parse(await fetchJson(url, { signal }));
      if (status !== 'green' && status !== 'yellow') {
        throw new Error(`cluster status is ${status}`);
      }
    },
  };
}
