import { SpurError } from '@spur/domain';
import { z } from 'zod';
import { emailVerifiedClaim, leavesHttps } from './token-oidc.ts';

/** What the identity provider's userinfo endpoint says about the bearer (CR-039). */
export interface Userinfo {
  subject: string;
  email?: string;
  /** Absent when the provider sends no `email_verified`; the API then stores no email. */
  emailVerified?: boolean;
  name?: string;
}

export interface UserinfoClient {
  /**
   * Calls the userinfo endpoint with the caller's access token. Rejects with SpurError INTERNAL
   * (`details.reason`) on any failure, and when the answer's `sub` is not `subject`.
   */
  fetchUserinfo(accessToken: string, subject: string): Promise<Userinfo>;
}

export const oidcUserinfoConfigSchema = z
  .object({
    /** Issuer URL, as for the verifier; its discovery document names `userinfo_endpoint`. */
    issuer: z.url(),
    /** Userinfo URL; default from the issuer's OpenID discovery document. */
    userinfoUri: z.url().optional(),
    /** Per-call limit, discovery included. */
    timeoutMs: z.int().positive().max(30_000).default(3000),
    /** Largest answer read; a userinfo answer is a few hundred bytes. */
    maxBytes: z.int().positive().max(1_048_576).default(65_536),
  })
  .refine((c) => c.userinfoUri === undefined || !leavesHttps(c.issuer, c.userinfoUri), {
    path: ['userinfoUri'],
    message: 'Must be https when the issuer is',
  });
export type OidcUserinfoConfig = z.input<typeof oidcUserinfoConfigSchema>;

const userinfoSchema = z.object({
  sub: z.string().min(1),
  email: z.string().optional(),
  email_verified: emailVerifiedClaim,
  name: z.string().optional(),
});

const discoverySchema = z.object({ userinfo_endpoint: z.url() });

/** Failure reasons only: never the body, the email or the token (REQ-CON-008). */
type Reason = 'discovery' | 'status' | 'timeout' | 'too_large' | 'json' | 'schema' | 'subject';

class UserinfoFailure extends Error {
  readonly reason: Reason;
  constructor(reason: Reason) {
    super(reason);
    this.reason = reason;
  }
}

const failed = (reason: Reason, cause?: unknown) =>
  new SpurError('INTERNAL', 'The identity provider userinfo could not be read', {
    details: { reason },
    ...(cause === undefined ? {} : { cause }),
  });

/** Reads at most `max` bytes of the body; more is a failure. */
async function readCapped(response: Response, max: number): Promise<string> {
  const declared = Number(response.headers.get('content-length') ?? Number.NaN);
  if (Number.isFinite(declared) && declared > max) {
    await response.body?.cancel();
    throw new UserinfoFailure('too_large');
  }
  if (response.body === null) return '';
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    total += value.byteLength;
    if (total > max) {
      await reader.cancel();
      throw new UserinfoFailure('too_large');
    }
    chunks.push(value);
  }
  return Buffer.concat(chunks).toString('utf8');
}

async function getJson(url: string, init: RequestInit, max: number): Promise<unknown> {
  const response = await fetch(url, { ...init, redirect: 'error' });
  if (!response.ok) {
    await response.body?.cancel();
    throw new UserinfoFailure('status');
  }
  const text = await readCapped(response, max);
  try {
    return JSON.parse(text) as unknown;
  } catch {
    throw new UserinfoFailure('json');
  }
}

const isTimeout = (error: unknown) =>
  error instanceof Error && (error.name === 'TimeoutError' || error.name === 'AbortError');

/**
 * Generic OIDC userinfo client (ADR-010, CR-039 section 3). The same code serves the local
 * mock-oauth2-server and Cognito. No AWS SDK.
 */
export class OidcUserinfoClient implements UserinfoClient {
  readonly #config: z.infer<typeof oidcUserinfoConfigSchema>;
  #endpoint: Promise<string> | undefined;

  constructor(options: OidcUserinfoConfig) {
    const parsed = oidcUserinfoConfigSchema.safeParse(options);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', 'Invalid OIDC userinfo config', {
        details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    this.#config = parsed.data;
    if (parsed.data.userinfoUri !== undefined) {
      this.#endpoint = Promise.resolve(parsed.data.userinfoUri);
    }
  }

  async fetchUserinfo(accessToken: string, subject: string): Promise<Userinfo> {
    const signal = AbortSignal.timeout(this.#config.timeoutMs);
    let body: unknown;
    try {
      const endpoint = await this.#endpointOf(signal);
      body = await getJson(
        endpoint,
        {
          headers: { authorization: `Bearer ${accessToken}`, accept: 'application/json' },
          signal,
        },
        this.#config.maxBytes,
      );
    } catch (error) {
      if (error instanceof SpurError) throw error;
      if (error instanceof UserinfoFailure) throw failed(error.reason);
      if (isTimeout(error)) throw failed('timeout');
      throw failed('status', error);
    }
    const parsed = userinfoSchema.safeParse(body);
    if (!parsed.success) throw failed('schema');
    const { sub, email, email_verified: emailVerified, name } = parsed.data;
    // REQ-SEC-001: an answer about anyone else is never taken.
    if (sub !== subject) throw failed('subject');
    return {
      subject: sub,
      ...(email === undefined ? {} : { email }),
      ...(emailVerified === undefined ? {} : { emailVerified }),
      ...(name === undefined ? {} : { name }),
    };
  }

  #endpointOf(signal: AbortSignal): Promise<string> {
    this.#endpoint ??= this.#discover(signal).catch((error: unknown) => {
      this.#endpoint = undefined;
      if (isTimeout(error)) throw failed('timeout');
      throw failed('discovery', error);
    });
    return this.#endpoint;
  }

  async #discover(signal: AbortSignal): Promise<string> {
    const base = this.#config.issuer.replace(/\/$/, '');
    const document = await getJson(
      `${base}/.well-known/openid-configuration`,
      { signal },
      this.#config.maxBytes,
    );
    const parsed = discoverySchema.safeParse(document);
    if (!parsed.success) throw new UserinfoFailure('discovery');
    // REQ-SEC-004: the bearer token never goes to an http endpoint of an https issuer.
    if (leavesHttps(this.#config.issuer, parsed.data.userinfo_endpoint)) {
      throw new UserinfoFailure('discovery');
    }
    return parsed.data.userinfo_endpoint;
  }
}
