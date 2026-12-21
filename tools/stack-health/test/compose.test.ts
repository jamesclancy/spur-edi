// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are Compose ${VAR:-default} syntax, not templates
import { execFileSync } from 'node:child_process';
import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import {
  credentialProblems,
  hostPortBindings,
  imageProblems,
  parseComposeDocument,
  parseImageRef,
  portProblems,
} from '../src/compose-rules.ts';
import { parseEnvFile, STACK_SERVICES } from '../src/config.ts';

const repoRoot = join(import.meta.dirname, '../../..');
const dockerDir = join(repoRoot, 'docker');
const read = (name: string): string => readFileSync(join(dockerDir, name), 'utf8');
const compose = parseComposeDocument(parse(read('compose.yaml')));
const envExample = parseEnvFile(read('.env.example'));
const readme = read('README.md');

const listFiles = (dir: string): string[] =>
  readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    return statSync(path).isDirectory() ? listFiles(path) : [path];
  });

const doc = (services: Record<string, unknown>) => parseComposeDocument({ services });

describe('docker/compose.yaml', () => {
  it('G0 defines every service in the WP-002 table, each with a healthcheck', () => {
    const services = compose.services;
    for (const name of STACK_SERVICES) {
      expect(services[name], name).toBeDefined();
      expect(services[name]?.healthcheck, `${name} healthcheck`).toBeDefined();
    }
  });

  it('AC2 section 5 pinned image tags: every image has an explicit version tag', () => {
    expect(imageProblems(compose)).toEqual([]);
  });

  it('AC2 rejects latest, a missing tag, and a moving tag without a digest', () => {
    const problems = imageProblems(
      doc({
        a: { image: 'postgres:latest' },
        b: { image: 'ghcr.io/navikt/mock-oauth2-server' },
        c: { image: 'atmoz/sftp:alpine' },
        d: { image: 'localhost:5000/thing' },
        e: { image: 'x/y:1.0@sha256:abc' },
        f: { build: '.' },
        ok1: { image: `atmoz/sftp:alpine@sha256:${'a'.repeat(64)}` },
        ok2: { image: 'registry:5000/x/y:1.2.3' },
      }),
    );
    expect(problems).toEqual([
      'a: image postgres:latest uses a latest tag',
      'b: image ghcr.io/navikt/mock-oauth2-server has no tag',
      'c: image atmoz/sftp:alpine tag is not a version and has no digest',
      'd: image localhost:5000/thing has no tag',
      'e: image x/y:1.0@sha256:abc has a malformed digest',
      'f: no image',
    ]);
    expect(parseImageRef('registry:5000/x/y:1.2.3')).toEqual({
      name: 'registry:5000/x/y',
      tag: '1.2.3',
    });
  });

  it('AC3 ports documented: every host port is on 127.0.0.1 and matches README and .env.example', () => {
    expect(portProblems(compose, envExample, readme)).toEqual([]);
    expect(hostPortBindings(compose).length).toBeGreaterThanOrEqual(12);
  });

  it('AC3 fails on a public bind, a literal port, a wrong default, or an undocumented variable', () => {
    const problems = portProblems(
      doc({
        a: { image: 'a:1', ports: ['0.0.0.0:${SPUR_A_PORT:-1}:1', '5432:5432'] },
        b: {
          image: 'b:1',
          ports: ['127.0.0.1:${SPUR_B_PORT:-2}:2', '127.0.0.1:${SPUR_C_PORT:-3}:3'],
        },
        c: {
          image: 'c:1',
          ports: [{ host_ip: '127.0.0.1', published: '${SPUR_D_PORT:-4}', target: 4 }],
        },
        d: { image: 'd:1', ports: ['127.0.0.1:${SPUR_E_PORT:-5}:5', '127.0.0.1:${OTHER:-6}:6', 7] },
      }),
      {
        SPUR_A_PORT: '1',
        SPUR_B_PORT: '20',
        SPUR_D_PORT: '4',
        SPUR_E_PORT: '5',
        SPUR_UNUSED_PORT: '9',
      },
      '| a | 1 (`SPUR_A_PORT`) |\n| b | 20 (`SPUR_B_PORT`) |\n| d | 44 (`SPUR_D_PORT`) |',
    );
    expect(problems).toEqual([
      'a port 0.0.0.0:${SPUR_A_PORT:-1}:1: not bound to 127.0.0.1',
      'a port 5432:5432: not bound to 127.0.0.1',
      'a port 5432:5432: host port is not set from a SPUR_*_PORT variable',
      'b port 127.0.0.1:${SPUR_B_PORT:-2}:2: default 2 differs from .env.example 20',
      'b port 127.0.0.1:${SPUR_C_PORT:-3}:3: SPUR_C_PORT missing from docker/.env.example',
      'c port {"host_ip":"127.0.0.1","published":"${SPUR_D_PORT:-4}","target":4}: docker/README.md row for SPUR_D_PORT does not show 4',
      'd port 127.0.0.1:${SPUR_E_PORT:-5}:5: SPUR_E_PORT missing from docker/README.md',
      'd port 127.0.0.1:${OTHER:-6}:6: OTHER is not named SPUR_*PORT*',
      'd port 127.0.0.1:${OTHER:-6}:6: OTHER missing from docker/.env.example',
      'd port 7: not bound to 127.0.0.1',
      'd port 7: host port is not set from a SPUR_*_PORT variable',
      'docker/.env.example: SPUR_UNUSED_PORT is not a host port in docker/compose.yaml',
    ]);
  });
});

describe('docker/ credentials', () => {
  it('AC8 every credential under docker/ is marked development-only', () => {
    const files = listFiles(dockerDir).map((path) => ({
      path: relative(repoRoot, path),
      content: readFileSync(path, 'utf8'),
    }));
    expect(files.length).toBeGreaterThan(5);
    expect(credentialProblems(files)).toEqual([]);
  });

  it('AC8 flags an unmarked credential and a private key outside a dev-only path', () => {
    const problems = credentialProblems([
      {
        path: 'docker/.env',
        content: 'DB_PASSWORD=hunter2\nAPI_TOKEN: "abc"\nOK_SECRET=dev-only-x\nREF_PASSWORD="$OK"',
      },
      { path: 'docker/keys/id', content: '-----BEGIN OPENSSH PRIVATE KEY-----\n' },
      { path: 'docker/dev-only-keys/id', content: '-----BEGIN OPENSSH PRIVATE KEY-----\n' },
    ]);
    expect(problems).toEqual([
      'docker/.env:1: DB_PASSWORD is not marked dev-only',
      'docker/.env:2: API_TOKEN is not marked dev-only',
      'docker/keys/id: private key outside a dev-only path',
    ]);
  });

  it('AC8 docker/.env is ignored by git', () => {
    expect(() =>
      execFileSync('git', ['check-ignore', '-q', 'docker/.env'], { cwd: repoRoot }),
    ).not.toThrow();
    expect(() =>
      execFileSync('git', ['check-ignore', '-q', 'docker/.env.example'], { cwd: repoRoot }),
    ).toThrow();
  });
});
