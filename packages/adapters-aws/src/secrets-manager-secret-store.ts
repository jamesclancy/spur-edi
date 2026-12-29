import {
  CreateSecretCommand,
  DeleteSecretCommand,
  GetSecretValueCommand,
  PutSecretValueCommand,
  type SecretsManagerClient,
} from '@aws-sdk/client-secrets-manager';
import { errorSummary, type Logger, silentLogger } from '@spur/adapters-local';
import { SpurError } from '@spur/domain';
import type { SecretStore } from '@spur/ports';
import { z } from 'zod';
import { awsErrorInfo, classifyAwsError } from './aws-errors.ts';

/** The ref namespaces this store serves; the API names channel secrets `channel/<tenant>/<id>`. */
const CHANNEL_REF_PREFIX = 'channel/';
/** Q-806: alert webhook URLs, `alert/<tenant>/<id>`, under their own secret name prefix. */
const ALERT_REF_PREFIX = 'alert/';
/** CR-092: event webhook URLs and signing secrets, `webhook/<tenant>/<id>`. */
const WEBHOOK_REF_PREFIX = 'webhook/';

/**
 * CR-088 open point 1: the shortest recovery window Secrets Manager allows. Deletion is never
 * forced, so a secret deleted by mistake can be restored for this many days.
 */
export const SECRET_RECOVERY_WINDOW_DAYS = 7;

/**
 * True for the answer to a request on a secret that is scheduled for deletion. Secrets Manager
 * gives no own error name for it, only `InvalidRequestException` with this message; the message
 * is matched here and never logged or copied into an error.
 */
function isMarkedForDeletion(error: unknown): boolean {
  if (awsErrorInfo(error).name !== 'InvalidRequestException') return false;
  const message = (error as { message?: unknown }).message;
  return typeof message === 'string' && /marked (for )?delet/i.test(message);
}

/** Lower-case words joined by single `-` or `/`, as the local secret stores accept. */
const refSchema = z
  .string()
  .max(200)
  .regex(/^[a-z0-9]+(?:[-/][a-z0-9]+)*$/);
const valueSchema = z.record(z.string(), z.string());

const secretPrefix = z
  .string()
  .regex(/^[A-Za-z0-9/_+=.@-]+\/$/, 'Ends with / and uses secret name characters');

const optionsSchema = z.object({
  /** Secret name prefix for channel secrets, for example `spur/test/channels/` (WP-601b). */
  prefix: secretPrefix,
  /**
   * Secret name prefix for alert webhook URLs, for example `spur/test/alerts/` (Q-806). Without
   * it `alert/` refs are refused like any other ref outside the prefix.
   */
  alertPrefix: secretPrefix.optional(),
  /** Secret name prefix for `webhook/` refs, for example `spur/test/webhooks/` (CR-092). */
  webhookPrefix: secretPrefix.optional(),
  /** KMS key id, ARN or alias the store encrypts new secrets with. */
  kmsKeyId: z.string().min(1),
});

export interface SecretsManagerSecretStoreOptions extends z.infer<typeof optionsSchema> {
  client: SecretsManagerClient;
  logger?: Logger;
}

/**
 * SecretStore on AWS Secrets Manager (REQ-SEC-003, REQ-DB-006). A ref `channel/<rest>` is the
 * secret `<prefix><rest>`, a ref `alert/<rest>` the secret `<alertPrefix><rest>`; a value is one JSON object of strings. Errors and logs name the ref,
 * never a value.
 */
export class SecretsManagerSecretStore implements SecretStore {
  readonly #client: SecretsManagerClient;
  readonly #prefix: string;
  readonly #alertPrefix: string | undefined;
  readonly #webhookPrefix: string | undefined;
  readonly #kmsKeyId: string;
  readonly #logger: Logger;

  constructor(options: SecretsManagerSecretStoreOptions) {
    const parsed = optionsSchema.safeParse(options);
    if (!parsed.success) {
      throw new SpurError('CONFIG_INVALID', 'Invalid Secrets Manager store options', {
        details: { paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    this.#client = options.client;
    this.#prefix = parsed.data.prefix;
    this.#alertPrefix = parsed.data.alertPrefix;
    this.#webhookPrefix = parsed.data.webhookPrefix;
    this.#kmsKeyId = parsed.data.kmsKeyId;
    this.#logger = options.logger ?? silentLogger;
  }

  /** The secret name of a ref; CONFIG_INVALID for a malformed ref or one outside the prefix. */
  // SPEC-Q-715: `channel/` refs map into the channel prefix, Q-806 `alert/` refs into the
  // alert prefix and CR-092 `webhook/` refs into the webhook prefix; any other ref is outside.
  secretName(ref: string): string {
    const parsed = refSchema.safeParse(ref);
    if (!parsed.success) throw new SpurError('CONFIG_INVALID', 'Invalid secret ref');
    if (ref.startsWith(CHANNEL_REF_PREFIX)) {
      return `${this.#prefix}${ref.slice(CHANNEL_REF_PREFIX.length)}`;
    }
    if (ref.startsWith(ALERT_REF_PREFIX) && this.#alertPrefix !== undefined) {
      return `${this.#alertPrefix}${ref.slice(ALERT_REF_PREFIX.length)}`;
    }
    if (ref.startsWith(WEBHOOK_REF_PREFIX) && this.#webhookPrefix !== undefined) {
      return `${this.#webhookPrefix}${ref.slice(WEBHOOK_REF_PREFIX.length)}`;
    }
    throw new SpurError('CONFIG_INVALID', 'Secret ref is outside the configured prefix', {
      details: { ref },
    });
  }

  async get(ref: string): Promise<Record<string, string>> {
    const SecretId = this.secretName(ref);
    let text: string | undefined;
    try {
      text = (await this.#client.send(new GetSecretValueCommand({ SecretId }))).SecretString;
    } catch (error) {
      // CR-088: a secret scheduled for deletion is unreadable at once, as if it were gone.
      if (awsErrorInfo(error).name === 'ResourceNotFoundException' || isMarkedForDeletion(error)) {
        this.#logger.warn('secret.unknown_ref', { ref });
        throw new SpurError('NOT_FOUND', 'Unknown secret ref', { details: { ref } });
      }
      throw this.#failure('get', ref, error);
    }
    const value = parseStored(text);
    if (value === undefined) {
      this.#logger.error('secret.malformed', { ref });
      throw new SpurError('CONFIG_INVALID', 'Stored secret is not a JSON object of strings', {
        details: { ref },
      });
    }
    this.#logger.info('secret.read', { ref });
    return value;
  }

  async put(ref: string, value: Record<string, string>): Promise<string> {
    const SecretId = this.secretName(ref);
    const parsed = valueSchema.safeParse(value);
    if (!parsed.success) {
      this.#logger.warn('secret.invalid_value', { ref });
      throw new SpurError('CONFIG_INVALID', 'Secret value must be a record of strings', {
        details: { ref, paths: parsed.error.issues.map((i) => i.path.join('.')) },
      });
    }
    const SecretString = JSON.stringify(parsed.data);
    try {
      await this.#putValue(SecretId, SecretString);
    } catch (error) {
      throw this.#failure('put', ref, error);
    }
    this.#logger.info('secret.written', { ref });
    return ref;
  }

  /**
   * CR-088: schedules the secret for deletion with the shortest recovery window, never with
   * force delete. An unknown ref, or one already scheduled for deletion, is a no-op.
   */
  async delete(ref: string): Promise<void> {
    const SecretId = this.secretName(ref);
    try {
      await this.#client.send(
        new DeleteSecretCommand({ SecretId, RecoveryWindowInDays: SECRET_RECOVERY_WINDOW_DAYS }),
      );
    } catch (error) {
      if (awsErrorInfo(error).name === 'ResourceNotFoundException' || isMarkedForDeletion(error)) {
        this.#logger.info('secret.delete_unknown', { ref });
        return;
      }
      throw this.#failure('delete', ref, error);
    }
    this.#logger.info('secret.deleted', { ref });
  }

  /** Writes a new version; creates the secret, encrypted with the configured key, if absent. */
  async #putValue(SecretId: string, SecretString: string): Promise<void> {
    try {
      await this.#client.send(new PutSecretValueCommand({ SecretId, SecretString }));
      return;
    } catch (error) {
      if (awsErrorInfo(error).name !== 'ResourceNotFoundException') throw error;
    }
    try {
      await this.#client.send(
        new CreateSecretCommand({ Name: SecretId, SecretString, KmsKeyId: this.#kmsKeyId }),
      );
    } catch (error) {
      // Another writer created it in between: write the value as a new version.
      if (awsErrorInfo(error).name !== 'ResourceExistsException') throw error;
      await this.#client.send(new PutSecretValueCommand({ SecretId, SecretString }));
    }
  }

  #failure(operation: string, ref: string, error: unknown): SpurError {
    const mapped = classifyAwsError('Secrets Manager', operation, error, { ref });
    this.#logger.error('secret.failed', { ref, operation, error: errorSummary(mapped) });
    return mapped;
  }
}

function parseStored(text: string | undefined): Record<string, string> | undefined {
  if (text === undefined) return undefined;
  try {
    const parsed = valueSchema.safeParse(JSON.parse(text));
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}
