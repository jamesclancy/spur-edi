import type { FunctionEntry } from '../functions/bundle.ts';
import { LARGE_TASK_ENTRY } from '../functions/task-image.ts';
import { ANALYTICS_FUNCTION_ENTRY } from './analytics-stack.ts';
import { API_FUNCTION_ENTRIES, apiEntryFor } from './api-stack.ts';
import { PRE_TOKEN_FUNCTION_ENTRY } from './auth-stack.ts';
import { RECEIVE_EVENT_ENTRY } from './inbound-stack.ts';
import { MIGRATE_FUNCTION_ENTRY } from './migrate-stack.ts';
import { FUNCTION_ENTRIES } from './workers-stack.ts';

/**
 * Every entry the app bundles, by name: the Lambda functions (the API's in both `apiEntryFor`
 * forms) and the `large` task image (WP-608k deliverable 1). The esbuild guard bundles each of
 * them, and a synth test fails if a function or task uses an entry missing here.
 */
export const BUNDLED_ENTRIES: Readonly<Record<string, FunctionEntry>> = {
  api: apiEntryFor('prod'),
  'api (holdout runner)': apiEntryFor('staging'),
  'inbound-http': API_FUNCTION_ENTRIES.inboundHttp,
  import: API_FUNCTION_ENTRIES.import,
  'provider-reconcile': API_FUNCTION_ENTRIES.providerReconcile,
  'poll-channel': FUNCTION_ENTRIES.pollChannel,
  process: FUNCTION_ENTRIES.process,
  flush: FUNCTION_ENTRIES.flush,
  deliver: FUNCTION_ENTRIES.deliver,
  housekeeping: FUNCTION_ENTRIES.housekeeping,
  indexer: FUNCTION_ENTRIES.indexer,
  'channel-test': FUNCTION_ENTRIES.channelTest,
  'job-webhook': FUNCTION_ENTRIES.webhook,
  'job-ingest': RECEIVE_EVENT_ENTRY,
  migrate: MIGRATE_FUNCTION_ENTRY,
  analytics: ANALYTICS_FUNCTION_ENTRY,
  'pre-token-generation': PRE_TOKEN_FUNCTION_ENTRY,
  large: LARGE_TASK_ENTRY,
};
