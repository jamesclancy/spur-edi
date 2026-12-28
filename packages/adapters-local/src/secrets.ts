import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { parseEnv } from 'node:util';
import { SpurError } from '@spur/domain';
import type { SecretStore } from '@spur/ports';
import { z } from 'zod';
import { type Logger, silentLogger } from './logger.ts';

/** Lower-case alphanumeric segments joined by single `-` or `/`, for example `channel/acme-ftp`. */
const refSchema = z
  .string()
  .max(200)
  .regex(/^[a-z0-9]+(?:[-/][a-z0-9]+)*$/, 'Secret refs are lower-case words joined by - or /');
const valueSchema = z.record(z.string(), z.string());

// Errors name the ref and the failing path only, never a value (REQ-DB-006).
function parseRef(ref: string): string {
  const parsed = refSchema.safeParse(ref);
  if (!parsed.success) throw new SpurError('CONFIG_INVALID', 'Invalid secret ref');
  return parsed.data;
}

function parseValue(ref: string, value: unknown): Record<string, string> {
  const parsed = valueSchema.safeParse(value);
  if (!parsed.success) {
    throw new SpurError('CONFIG_INVALID', 'Secret value must be a record of strings', {
      details: { ref, paths: parsed.error.issues.map((i) => i.path.join('.')) },
    });
  }
  return parsed.data;
}

function unknownRef(ref: string): SpurError {
  return new SpurError('NOT_FOUND', 'Unknown secret ref', { details: { ref } });
}

/** In-memory SecretStore for unit tests. */
export class MemorySecretStore implements SecretStore {
  readonly #values = new Map<string, Record<string, string>>();
  readonly #logger: Logger;

  constructor(options: { logger?: Logger } = {}) {
    this.#logger = options.logger ?? silentLogger;
  }

  async get(ref: string): Promise<Record<string, string>> {
    const value = this.#values.get(parseRef(ref));
    if (value === undefined) {
      this.#logger.warn('secret.unknown_ref', { ref });
      throw unknownRef(ref);
    }
    this.#logger.info('secret.read', { ref });
    return { ...value };
  }

  async put(ref: string, value: Record<string, string>): Promise<string> {
    const parsedRef = parseRef(ref);
    this.#values.set(parsedRef, { ...parseValue(parsedRef, value) });
    this.#logger.info('secret.written', { ref: parsedRef });
    return parsedRef;
  }

  /** CR-088: an unknown ref is a no-op. */
  async delete(ref: string): Promise<void> {
    const parsedRef = parseRef(ref);
    const existed = this.#values.delete(parsedRef);
    this.#logger.info(existed ? 'secret.deleted' : 'secret.delete_unknown', { ref: parsedRef });
  }
}

/** `channel/acme-ftp` becomes `SPUR_SECRET_CHANNEL__ACME_FTP`; the mapping is one-to-one. */
export function secretEnvName(ref: string): string {
  return `SPUR_SECRET_${parseRef(ref).replaceAll('/', '__').replaceAll('-', '_').toUpperCase()}`;
}

/**
 * SecretStore on a `.env.local` file (section 4 Secrets row). Each ref is one line
 * `SPUR_SECRET_<REF>='<json object>'`. Other lines are kept as they are.
 */
export class EnvFileSecretStore implements SecretStore {
  readonly path: string;
  readonly #logger: Logger;
  /** Puts run one at a time so concurrent read-modify-write cycles never lose a line. */
  #writes: Promise<unknown> = Promise.resolve();

  constructor(options: { path?: string; logger?: Logger } = {}) {
    this.path = resolve(options.path ?? '.env.local');
    this.#logger = options.logger ?? silentLogger;
  }

  async get(ref: string): Promise<Record<string, string>> {
    const name = secretEnvName(ref);
    const raw = parseEnv(await this.#read())[name];
    if (raw === undefined) {
      this.#logger.warn('secret.unknown_ref', { ref });
      throw unknownRef(ref);
    }
    let json: unknown;
    try {
      json = JSON.parse(raw);
    } catch {
      this.#logger.error('secret.malformed', { ref, variable: name });
      throw new SpurError('CONFIG_INVALID', 'Secret line is not a JSON object', {
        details: { ref, variable: name },
      });
    }
    this.#logger.info('secret.read', { ref });
    return parseValue(ref, json);
  }

  async put(ref: string, value: Record<string, string>): Promise<string> {
    const name = secretEnvName(ref);
    const parsed = parseValue(ref, value);
    const write = this.#writes.then(() => this.#write(ref, name, parsed));
    this.#writes = write.catch(() => undefined);
    return write;
  }

  /** CR-088: removes the ref's line; an unknown ref is a no-op and leaves the file as it is. */
  async delete(ref: string): Promise<void> {
    const name = secretEnvName(ref);
    const remove = this.#writes.then(() => this.#remove(ref, name));
    this.#writes = remove.catch(() => undefined);
    return remove;
  }

  async #write(ref: string, name: string, parsed: Record<string, string>): Promise<string> {
    // JSON escapes keep the value on one line; `'` becomes \u0027 so single quotes stay balanced.
    const line = `${name}='${JSON.stringify(parsed).replaceAll("'", '\\u0027')}'`;
    const lines = (await this.#read()).split('\n').filter((l) => !l.startsWith(`${name}=`));
    while (lines.length > 0 && lines.at(-1) === '') lines.pop();
    lines.push(line, '');
    await this.#replace(lines);
    this.#logger.info('secret.written', { ref });
    return parseRef(ref);
  }

  async #remove(ref: string, name: string): Promise<void> {
    const lines = (await this.#read()).split('\n');
    const kept = lines.filter((l) => !l.startsWith(`${name}=`));
    if (kept.length === lines.length) {
      this.#logger.info('secret.delete_unknown', { ref });
      return;
    }
    await this.#replace(kept);
    this.#logger.info('secret.deleted', { ref });
  }

  /** Writes the whole file through a temporary file and a rename, so readers never see half. */
  async #replace(lines: string[]): Promise<void> {
    await mkdir(dirname(this.path), { recursive: true });
    const temporary = `${this.path}.${process.pid}.${randomUUID()}.tmp`;
    await writeFile(temporary, lines.join('\n'), { mode: 0o600 });
    await rename(temporary, this.path);
  }

  async #read(): Promise<string> {
    try {
      return await readFile(this.path, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return '';
      throw error;
    }
  }
}
