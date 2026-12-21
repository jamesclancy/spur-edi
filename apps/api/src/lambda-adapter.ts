/** The parts of an API Gateway HTTP API (payload format 2.0) event the adapter reads. */
export interface HttpApiEventV2 {
  rawPath: string;
  rawQueryString?: string;
  headers?: Record<string, string | undefined>;
  cookies?: string[];
  body?: string;
  isBase64Encoded?: boolean;
  requestContext: { domainName?: string; http: { method: string } };
}

export interface HttpApiResultV2 {
  statusCode: number;
  headers: Record<string, string>;
  cookies?: string[];
  body: string;
  isBase64Encoded: boolean;
}

type FetchHandler = (request: Request) => Response | Promise<Response>;

/** Builds the Fetch `Request` an HTTP API v2 event describes. */
export function toRequest(event: HttpApiEventV2): Request {
  const query = event.rawQueryString ? `?${event.rawQueryString}` : '';
  const host = event.requestContext.domainName ?? 'localhost';
  const headers = new Headers();
  for (const [name, value] of Object.entries(event.headers ?? {})) {
    if (value !== undefined) headers.set(name, value);
  }
  if (event.cookies?.length) headers.set('cookie', event.cookies.join('; '));
  const method = event.requestContext.http.method.toUpperCase();
  const hasBody = event.body !== undefined && method !== 'GET' && method !== 'HEAD';
  return new Request(`https://${host}${event.rawPath}${query}`, {
    method,
    headers,
    ...(hasBody
      ? { body: event.isBase64Encoded ? Buffer.from(event.body ?? '', 'base64') : event.body }
      : {}),
  });
}

/** Converts a Fetch `Response` to the HTTP API v2 result shape (text bodies only). */
export async function toResult(response: Response): Promise<HttpApiResultV2> {
  const headers: Record<string, string> = {};
  response.headers.forEach((value, name) => {
    if (name !== 'set-cookie') headers[name] = value;
  });
  const cookies = response.headers.getSetCookie();
  return {
    statusCode: response.status,
    headers,
    ...(cookies.length > 0 ? { cookies } : {}),
    body: await response.text(),
    isBase64Encoded: false,
  };
}

/** A Lambda handler around a Fetch handler such as the Yoga instance (REQ-ARC-005). */
export function lambdaHandler(handler: FetchHandler) {
  return async (event: HttpApiEventV2): Promise<HttpApiResultV2> =>
    toResult(await handler(toRequest(event)));
}
