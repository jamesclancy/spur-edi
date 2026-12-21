// The API Gateway HTTP API v2 entry point around the same Yoga instance (REQ-ARC-005).
// WP-602 wires it in CDK; the inbound-http Lambda for http-in is WP-602 as well.
import { lambdaHandler } from './lambda-adapter.ts';
import { buildApi } from './wiring.ts';

const api = buildApi(process.env);

export const handler = lambdaHandler((request) => api.yoga.fetch(request));
