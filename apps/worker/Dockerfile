# The `large` Fargate task image (CR-044, WP-709b). Build context: the esbuild bundle of
# src/task/large.ts that infra/cdk makes (`taskImageDir`), the same bundle layout a Lambda function
# gets: dist/index.js, the QuickJS sandbox worker and its WebAssembly package, package.json.
# The base image is pinned by version and digest (section 5), as the partner simulator's.
# The CDK app builds it for linux/arm64 (Graviton Fargate).
FROM node:24.24.0-alpine3.25@sha256:deb5d6677935319519001805859a80efb24b45a7e9e291f574809f3b938eba6f

WORKDIR /task
COPY package.json ./
COPY dist ./dist
COPY node_modules ./node_modules
ENV NODE_ENV=production
USER node
# The task definition wraps this in `timeout` so the task stops inside its job's lease, and runs an
# init process as PID 1 so the SIGTERM reaches node (#386 review). The entry exits 0 (done),
# 1 (failed, the queued sweep retries) or 2 (invalid SPUR_JOB or environment).
CMD ["node", "dist/index.js"]
