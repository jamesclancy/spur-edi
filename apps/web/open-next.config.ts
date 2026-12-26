// The OpenNext AWS build of the console (WP-603, Q-695): `pnpm --filter @spur/web build:aws`
// writes `.open-next/` (server function, assets, cache), which the in-repo CDK construct
// `infra/cdk/src/constructs/next-site.ts` deploys as CloudFront, S3 and Lambda.
import { resolve } from 'node:path';
import type { OpenNextConfig } from '@opennextjs/aws/types/open-next.js';

/** The empty stand-in package OpenNext installs into the image function instead of sharp. */
const NO_IMAGE_DEPS = `file:${resolve('scripts/opennext-no-image-deps')}`;

const config = {
  default: {
    // One regional Lambda behind CloudFront, invoked through its function URL (ADR-009).
    override: { wrapper: 'aws-lambda', converter: 'aws-apigw-v2' },
  },
  // The console has no next/image (sharp is removed from the tree in pnpm-workspace.yaml, and
  // next.config.ts sets `images.unoptimized`), so the image function is never deployed. OpenNext
  // still installs packages into it; its default, sharp, needs the network and ships an
  // LGPL-3.0-or-later libvips binary. An empty local package installs offline instead.
  imageOptimization: { install: { packages: [NO_IMAGE_DEPS], additionalArgs: '--offline' } },
  // Every console page is dynamic (session, nonce CSP), so there is no ISR cache to revalidate
  // and no tag cache table to deploy.
  dangerous: { disableIncrementalCache: true, disableTagCache: true },
  // Codegen writes the persisted documents and form schemas `next build` reads (turbo.json).
  buildCommand: 'pnpm run codegen && pnpm run build',
} satisfies OpenNextConfig;

export default config;
