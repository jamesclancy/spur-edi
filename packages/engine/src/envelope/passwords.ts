import { type CompleteEnvelopeSettings, isSpurError, SpurError } from '@spur/domain';
import type { EdifactInterchangeHeader } from '@spur/edi-core';
import type { SecretStore } from '@spur/ports';

/** Field of a SecretStore entry that holds a password. SPEC-Q-274: point 4. */
const PASSWORD_FIELD = 'password';

type EdifactSettings = Extract<CompleteEnvelopeSettings, { editype: 'edifact' }>;
export type EdifactPasswords = NonNullable<EdifactInterchangeHeader['passwords']>;

/**
 * Resolves the password references of envelope profiles (Q-199), each at most once. The values stay
 * in memory for one job and are never logged. Errors name the setting only.
 */
export class PasswordCache {
  readonly #secrets: Pick<SecretStore, 'get'>;
  readonly #passwords = new Map<string, Promise<string>>();

  constructor(secrets: Pick<SecretStore, 'get'>) {
    this.#secrets = secrets;
  }

  /** The passwords an EDIFACT profile names. */
  async edifact({ recipientReferenceRef, groups }: EdifactSettings): Promise<EdifactPasswords> {
    const passwords: EdifactPasswords = {};
    if (recipientReferenceRef !== undefined) {
      passwords.recipient = await this.get(recipientReferenceRef, 'recipientReferenceRef');
    }
    if (groups?.applicationPasswordRef !== undefined) {
      const setting = 'groups.applicationPasswordRef';
      passwords.application = await this.get(groups.applicationPasswordRef, setting);
    }
    return passwords;
  }

  async get(ref: string, setting: string): Promise<string> {
    let password = this.#passwords.get(ref);
    if (password === undefined) {
      password = this.#secrets.get(ref).then((secret) => secret[PASSWORD_FIELD] ?? '');
      this.#passwords.set(ref, password);
    }
    let value = '';
    try {
      value = await password;
    } catch (cause) {
      if (!isSpurError(cause) || cause.code !== 'NOT_FOUND') throw cause;
    }
    if (value !== '') return value;
    throw new SpurError(
      'CONFIG_INVALID',
      'A password reference of the envelope profile has no value',
      {
        details: { setting, field: PASSWORD_FIELD },
      },
    );
  }
}
