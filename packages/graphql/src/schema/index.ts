import { builder } from '../builder.ts';
import { guardMcpPayloadFields } from '../mcp-payload.ts';
// One module per area; each registers its types, queries and mutations on the builder.
// Import order sets the order of types in the emitted SDL.
import './common.ts';
import './admin.ts';
import './invitations.ts';
import './partners.ts';
import './channels.ts';
import './routes.ts';
import './rules.ts';
import './grammars.ts';
import './mappings.ts';
import './code-lists.ts';
import './counters.ts';
import './runs.ts';
import './stats.ts';
import './uploads.ts';
import './alerts.ts';
import './webhooks.ts';

// CR-094: every payload field of REQ-MCP-004 is guarded on MCP requests (REQ-MCP-010).
export const schema = guardMcpPayloadFields(builder.toSchema({ sortSchema: false }));
