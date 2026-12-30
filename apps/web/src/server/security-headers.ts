/**
 * Browser security headers for every console response (R-06, REQ-SEC-004). proxy.ts sets them;
 * the CSP carries a per-request nonce that Next.js reads from the request to sign its own scripts.
 */

/** 128 random bits, base64: a fresh script nonce for one request. */
export function newNonce(): string {
  return btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(16))));
}

/**
 * The browser never talks to the API or the identity provider directly, except by the sign-in
 * redirect, which is navigation; it connects to the console itself and to the payload store's
 * presigned URLs only. Inline style attributes stay allowed because React server rendering, Monaco
 * and React Flow emit them; inline scripts need the nonce.
 */
export function contentSecurityPolicy(
  nonce: string,
  storageOrigins: readonly string[],
  /**
   * Where a form may be redirected: the Cognito hosted domain for sign-out (WP-603b) and, on the
   * sign-in page, the issuer for the email step (WP-810).
   */
  signOutOrigins: readonly string[] = [],
): string {
  return [
    "default-src 'self'",
    // No 'unsafe-eval' (Q-481): the grammar validator ships precompiled and Zod runs jitless in
    // the browser (instrumentation-client.ts).
    `script-src 'self' 'nonce-${nonce}'`,
    "style-src 'self' 'unsafe-inline'",
    "img-src 'self' data: blob:",
    "font-src 'self' data:",
    ["connect-src 'self'", ...storageOrigins].join(' '),
    // Monaco's language workers are bundled chunks served from the console itself.
    "worker-src 'self' blob:",
    "object-src 'none'",
    "base-uri 'self'",
    ["form-action 'self'", ...signOutOrigins].join(' '),
    "frame-ancestors 'none'",
  ].join('; ');
}

export interface SecurityHeaderOptions {
  /** False for a localhost APP_URL, the same rule as the cookie `Secure` flag. */
  secure: boolean;
}

export function securityHeaders(csp: string, { secure }: SecurityHeaderOptions): Headers {
  const headers = new Headers({
    'content-security-policy': csp,
    'x-frame-options': 'DENY',
    'x-content-type-options': 'nosniff',
    'referrer-policy': 'strict-origin-when-cross-origin',
  });
  if (secure) headers.set('strict-transport-security', 'max-age=31536000; includeSubDomains');
  return headers;
}
