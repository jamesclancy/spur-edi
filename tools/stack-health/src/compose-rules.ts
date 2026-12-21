import { z } from 'zod';

/**
 * Rules for docker/compose.yaml and its companions (WP-002 AC2, AC3, AC8). The caller
 * parses the YAML; these functions take the parsed document so this package needs no
 * YAML parser at run time.
 */

const portEntrySchema = z.union([
  z.string(),
  z.number(),
  z.looseObject({
    host_ip: z.string().optional(),
    published: z.union([z.string(), z.number()]).optional(),
  }),
]);
const composeSchema = z.looseObject({
  services: z.record(
    z.string(),
    z.looseObject({
      image: z.string().optional(),
      ports: z.array(portEntrySchema).optional(),
    }),
  ),
});
export type ComposeFile = z.infer<typeof composeSchema>;

export function parseComposeDocument(doc: unknown): ComposeFile {
  return composeSchema.parse(doc);
}

export interface ImageRef {
  name: string;
  tag?: string;
  digest?: string;
}

export function parseImageRef(image: string): ImageRef {
  const at = image.indexOf('@');
  const digest = at >= 0 ? image.slice(at + 1) : undefined;
  const withoutDigest = at >= 0 ? image.slice(0, at) : image;
  const colon = withoutDigest.lastIndexOf(':');
  const slash = withoutDigest.lastIndexOf('/');
  const hasTag = colon > slash;
  return {
    name: hasTag ? withoutDigest.slice(0, colon) : withoutDigest,
    ...(hasTag ? { tag: withoutDigest.slice(colon + 1) } : {}),
    ...(digest ? { digest } : {}),
  };
}

/**
 * AC2: every image names an explicit version. `latest` and a missing tag fail. A tag
 * with no digit in it (for example `alpine`) is a moving channel, so it must also carry a
 * digest (`atmoz/sftp` publishes no version tags).
 */
export function imageProblems(compose: ComposeFile): string[] {
  const problems: string[] = [];
  for (const [service, def] of Object.entries(compose.services)) {
    if (!def.image) {
      problems.push(`${service}: no image`);
      continue;
    }
    const ref = parseImageRef(def.image);
    if (!ref.tag) problems.push(`${service}: image ${def.image} has no tag`);
    else if (/latest/i.test(ref.tag))
      problems.push(`${service}: image ${def.image} uses a latest tag`);
    // SPEC-Q-017: a tag without a version is accepted only when pinned by digest.
    else if (!/\d/.test(ref.tag) && !ref.digest) {
      problems.push(`${service}: image ${def.image} tag is not a version and has no digest`);
    }
    if (ref.digest && !/^sha256:[0-9a-f]{64}$/.test(ref.digest)) {
      problems.push(`${service}: image ${def.image} has a malformed digest`);
    }
  }
  return problems;
}

export interface PortVariable {
  name: string;
  default?: string;
}

export interface HostPortBinding {
  service: string;
  raw: string;
  hostIp?: string;
  /** The variables the host side is built from (two for a range). */
  variables: PortVariable[];
}

const VARIABLE = /\$\{([A-Z0-9_]+)(?::-([^}]*))?\}/g;

/** Splits `IP:HOST:CONTAINER` where HOST may contain `${VAR:-default}` with its own colons. */
function splitPortSpec(spec: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (const ch of spec) {
    if (ch === '{') depth += 1;
    if (ch === '}') depth -= 1;
    if (ch === ':' && depth === 0) {
      parts.push(current);
      current = '';
    } else current += ch;
  }
  parts.push(current);
  return parts;
}

export function hostPortBindings(compose: ComposeFile): HostPortBinding[] {
  const bindings: HostPortBinding[] = [];
  for (const [service, def] of Object.entries(compose.services)) {
    for (const entry of def.ports ?? []) {
      if (typeof entry === 'object') {
        const published = String(entry.published ?? '');
        bindings.push({
          service,
          raw: JSON.stringify(entry),
          ...(entry.host_ip ? { hostIp: entry.host_ip } : {}),
          variables: [...published.matchAll(VARIABLE)].map(([, name, def]) => ({
            name: name ?? '',
            ...(def === undefined ? {} : { default: def }),
          })),
        });
        continue;
      }
      const raw = String(entry);
      const parts = splitPortSpec(raw);
      const hostIp = parts.length === 3 ? parts[0] : undefined;
      const hostPart = parts.length >= 2 ? (parts[parts.length - 2] ?? '') : '';
      bindings.push({
        service,
        raw,
        ...(hostIp ? { hostIp } : {}),
        variables: [...hostPart.matchAll(VARIABLE)].map(([, name, def]) => ({
          name: name ?? '',
          ...(def === undefined ? {} : { default: def }),
        })),
      });
    }
  }
  return bindings;
}

const PORT_VARIABLE = /^SPUR_[A-Z0-9_]*PORT[A-Z0-9_]*$/;

/**
 * AC3: every host port is bound to 127.0.0.1, set by a variable whose compose default
 * equals its value in `.env.example`, and listed in the README next to that value; and
 * every port variable in `.env.example` is used.
 */
export function portProblems(
  compose: ComposeFile,
  envExample: Record<string, string>,
  readme: string,
): string[] {
  const problems: string[] = [];
  const used = new Set<string>();
  const readmeRows = readme.split('\n').filter((l) => l.trimStart().startsWith('|'));
  for (const binding of hostPortBindings(compose)) {
    const where = `${binding.service} port ${binding.raw}`;
    if (binding.hostIp !== '127.0.0.1') problems.push(`${where}: not bound to 127.0.0.1`);
    if (binding.variables.length === 0) {
      problems.push(`${where}: host port is not set from a SPUR_*_PORT variable`);
    }
    for (const variable of binding.variables) {
      used.add(variable.name);
      const documented = envExample[variable.name];
      if (!PORT_VARIABLE.test(variable.name)) {
        problems.push(`${where}: ${variable.name} is not named SPUR_*PORT*`);
      }
      if (documented === undefined) {
        problems.push(`${where}: ${variable.name} missing from docker/.env.example`);
        continue;
      }
      if (variable.default !== documented) {
        problems.push(
          `${where}: default ${variable.default ?? 'none'} differs from .env.example ${documented}`,
        );
      }
      const row = readmeRows.find((l) => l.includes(`\`${variable.name}\``));
      if (!row) problems.push(`${where}: ${variable.name} missing from docker/README.md`);
      else if (!new RegExp(`\\b${documented}\\b`).test(row)) {
        problems.push(
          `${where}: docker/README.md row for ${variable.name} does not show ${documented}`,
        );
      }
    }
  }
  for (const name of Object.keys(envExample)) {
    if (PORT_VARIABLE.test(name) && !used.has(name)) {
      problems.push(`docker/.env.example: ${name} is not a host port in docker/compose.yaml`);
    }
  }
  return problems;
}

export interface TextFile {
  path: string;
  content: string;
}

const CREDENTIAL =
  /\b([A-Z0-9_]*(?:PASSWORD|_PASS(?![A-Z])|SECRET|ACCESS_KEY(?:_ID)?|TOKEN)[A-Z0-9_]*)(?:=|: +|:-)("[^"]*"|'[^']*'|\S+)/g;
const DEV_ONLY = /dev-?only/i;
const BARE_REFERENCE = /^["']?\$\{?[A-Z0-9_]+\}?["']?$/;
const PRIVATE_KEY = /-----BEGIN [A-Z ]*PRIVATE KEY-----/;

/**
 * AC8: every credential value under docker/ is marked development-only (`dev-only` or
 * `devonly` in the value), or is a bare reference to a variable that is; private keys
 * live only under a `dev-only` path.
 */
export function credentialProblems(files: readonly TextFile[]): string[] {
  const problems: string[] = [];
  for (const file of files) {
    if (PRIVATE_KEY.test(file.content) && !DEV_ONLY.test(file.path)) {
      problems.push(`${file.path}: private key outside a dev-only path`);
    }
    file.content.split('\n').forEach((line, index) => {
      for (const match of line.matchAll(CREDENTIAL)) {
        const [, key, value = ''] = match;
        if (DEV_ONLY.test(value) || BARE_REFERENCE.test(value)) continue;
        problems.push(`${file.path}:${index + 1}: ${key} is not marked dev-only`);
      }
    });
  }
  return problems;
}
