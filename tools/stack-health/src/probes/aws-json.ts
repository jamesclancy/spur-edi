import type { Clock } from '../clock.ts';
import type { StackConfig } from '../config.ts';
import { signRequest } from '../sigv4.ts';
import { fetchJson } from './http.ts';

export interface AwsJsonCall {
  endpoint: string;
  service: string;
  /** For example `DynamoDB_20120810.ListTables` or `AmazonSQS.ListQueues`. */
  target: string;
  body: unknown;
  aws: StackConfig['aws'];
  signal: AbortSignal;
  now: Clock;
}

/** A signed AWS JSON 1.0 protocol call over plain fetch. */
export function awsJson(call: AwsJsonCall): Promise<unknown> {
  const url = new URL('/', call.endpoint);
  const body = JSON.stringify(call.body);
  const headers = signRequest({
    method: 'POST',
    url,
    headers: {
      'content-type': 'application/x-amz-json-1.0',
      'x-amz-target': call.target,
    },
    body,
    credentials: { ...call.aws, service: call.service },
    now: call.now(),
  });
  // fetch sets Host itself; sending it again is not allowed.
  const { host: _host, ...sendHeaders } = headers;
  return fetchJson(url, { method: 'POST', headers: sendHeaders, body, signal: call.signal });
}
