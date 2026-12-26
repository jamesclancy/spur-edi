# partner-simulator image for the local stack (WP-408, Q-013). Build context: the repository root.
# DEVELOPMENT ONLY. The base image is pinned by version and digest (section 5); Dependabot bumps it.
FROM node:24.24.0-alpine3.25@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

WORKDIR /spur
# pnpm comes from the root package.json `packageManager` field through corepack.
RUN corepack enable
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY tools/partner-simulator/package.json tools/partner-simulator/
# Production dependencies of this package only, from the committed lockfile. Install scripts are
# skipped: the one dependency that has one (ssh2) only builds optional native speed-ups.
RUN pnpm install --frozen-lockfile --prod --ignore-scripts --config.update-notifier=false \
  --filter @spur/partner-simulator \
  && rm -rf /root/.cache /root/.local/share/pnpm
COPY tools/partner-simulator/src tools/partner-simulator/src
COPY tools/partner-simulator/personas tools/partner-simulator/personas

WORKDIR /spur/tools/partner-simulator
ENV NODE_ENV=production
# Runs as root: rootless Podman maps it to the host user, who owns the bind-mounted AS2 stub folder.
# Development only.
EXPOSE 4980
CMD ["node", "src/cli/spur-sim.ts", "serve"]
