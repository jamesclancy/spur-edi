import type { LoadTarget } from './types.ts';

/** The http-in twin: one POST per file; any 2xx is a success. */
export function httpTarget(
  url: string,
  options: { apiKey?: string; contentType?: string; fetch?: typeof fetch } = {},
): LoadTarget {
  const doFetch = options.fetch ?? fetch;
  return {
    async send(name, bytes) {
      const target = new URL(url);
      target.searchParams.set('filename', name);
      const response = await doFetch(target, {
        method: 'POST',
        headers: {
          'content-type': options.contentType ?? 'application/edifact',
          'idempotency-key': name,
          ...(options.apiKey ? { 'x-spur-api-key': options.apiKey } : {}),
        },
        // A plain Uint8Array: the DOM body type (from the API's types) refuses a Buffer.
        body: new Uint8Array(bytes),
      });
      await response.arrayBuffer().catch(() => undefined);
      if (response.status < 200 || response.status > 299) {
        throw new Error(`http-in answered ${response.status}`);
      }
    },
    close: async () => undefined,
  };
}
