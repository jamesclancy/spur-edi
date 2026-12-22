// biome-ignore-all lint/suspicious/noTemplateCurlyInString: the strings are Compose ${VAR:-default} syntax, not templates
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { DEV_ONLY_SFTP_HOST_KEYS } from '../src/env.ts';
import { hostKeyFingerprint } from '../src/sftp.ts';

const repo = join(import.meta.dirname, '../../..');
const read = (path: string): string => readFileSync(join(repo, path), 'utf8');

interface Service {
  image?: string;
  build?: { context?: string; dockerfile?: string };
  depends_on?: Record<string, { condition?: string }>;
  environment?: Record<string, string>;
  ports?: string[];
  healthcheck?: { test?: string[] };
  volumes?: string[];
}

const compose = parse(read('docker/compose.yaml')) as { services: Record<string, Service> };
const service = compose.services['partner-simulator'] as Service;
const dockerfile = read('tools/partner-simulator/Dockerfile');

describe('partner-simulator in docker/compose.yaml (AC7, Q-013)', () => {
  it('AC7 is built from tools/partner-simulator on a base image pinned by version and digest', () => {
    expect(service.build).toEqual({
      context: '..',
      dockerfile: 'tools/partner-simulator/Dockerfile',
    });
    // A local image name with a version tag, which the stack-health image rule accepts.
    expect(service.image).toMatch(/^spur-local\/partner-simulator:\d+\.\d+\.\d+$/);
    const from = dockerfile.split('\n').filter((l) => l.startsWith('FROM '));
    expect(from).toHaveLength(1);
    expect(from[0]).toMatch(/^FROM node:24\.\d+\.\d+-alpine\d+\.\d+@sha256:[0-9a-f]{64}$/);
    // Node 24 is the project runtime (.node-version).
    expect(read('.node-version').trim()).toBe('24');
  });

  it('AC7 has a health check, documented ports on 127.0.0.1 and depends on the SFTP twin', () => {
    expect(service.healthcheck?.test?.join(' ')).toContain('http://127.0.0.1:4980/health');
    expect(service.ports).toEqual(['127.0.0.1:${SPUR_PARTNER_SIMULATOR_PORT:-4980}:4980']);
    expect(service.depends_on).toEqual({ sftp: { condition: 'service_healthy' } });
    expect(read('docker/.env.example')).toMatch(/^SPUR_PARTNER_SIMULATOR_PORT=4980$/m);
    expect(read('docker/README.md')).toMatch(
      /\| `partner-simulator` \| 4980 \(`SPUR_PARTNER_SIMULATOR_PORT`\)/,
    );
    expect(service.environment?.SPUR_SIM_LISTEN_PORT).toBe('4980');
    expect(service.volumes).toEqual(['${SPUR_AS2_STUB_DIR:-./as2-stub}:/data/as2-stub']);
  });

  it('AC7 pins the dev-only SFTP host keys the twin installs', () => {
    const pins = (service.environment?.SPUR_SIM_SFTP_HOST_KEYS ?? '').split(',');
    const keys = ['ssh_host_ed25519_key.pub', 'ssh_host_rsa_key.pub'].map((name) => {
      const blob = read(`docker/sftp/dev-only-host-keys/${name}`).split(' ')[1] ?? '';
      return hostKeyFingerprint(Buffer.from(blob, 'base64'));
    });
    expect(pins).toEqual(keys);
    expect(pins).toEqual([...DEV_ONLY_SFTP_HOST_KEYS]);
  });

  it('AC7 copies only what the service needs into the image', () => {
    const ignore = read('tools/partner-simulator/Dockerfile.dockerignore');
    expect(ignore.split('\n')[1]).toBe('*');
    expect(ignore).toContain('**/node_modules');
    expect(dockerfile).toContain('pnpm install --frozen-lockfile --prod --ignore-scripts');
    expect(dockerfile).toMatch(/^CMD \["node", "src\/cli\/spur-sim.ts", "serve"\]$/m);
  });

  it('`pnpm sim` and `pnpm load` are root scripts', () => {
    const scripts = (JSON.parse(read('package.json')) as { scripts: Record<string, string> })
      .scripts;
    expect(scripts.sim).toBe('node tools/partner-simulator/src/cli/spur-sim.ts run');
    expect(scripts.load).toBe('node tools/load-generator/src/cli/spur-load.ts');
  });
});
