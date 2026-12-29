import { builder } from '../builder.ts';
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

export const schema = builder.toSchema({ sortSchema: false });
