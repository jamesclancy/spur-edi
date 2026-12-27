/**
 * SPEC-Q-420: the runner deletes its queues with unsigned SQS calls, so they may go only to a
 * local ElasticMQ: http(s) on a loopback address, `localhost` (or a `.localhost` name) or a
 * single-label compose service name such as `elasticmq`. Anything else, `amazonaws.com` above
 * all, is refused before any call is made.
 */
export function isLocalEndpoint(value: string): boolean {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return false;
  if (url.username !== '' || url.password !== '') return false;
  const host = url.hostname.toLowerCase().replace(/\.$/, '');
  if (host === 'amazonaws.com' || host.endsWith('.amazonaws.com')) return false;
  if (host === '[::1]') return true;
  if (/^127(\.\d{1,3}){3}$/.test(host)) return true;
  if (host === 'localhost' || host.endsWith('.localhost')) return true;
  // A compose service name: one DNS label, not a number (an IPv4 address in another form).
  return /^[a-z][a-z0-9-]{0,62}$/.test(host);
}
