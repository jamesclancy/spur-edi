// Entry point of the `poll-channel` Lambda (Q-691): the `ingest` queue consumer, in the channel
// subnets behind the fixed egress addresses. The same handler as `ingest.ts`; WP-602 wires it.
export { handler } from './ingest.ts';
