#!/usr/bin/env node
// WP-820 deliverable 4: the deploy workflow's smoke test of the hosted MCP server, run after the
// new code is switched in. With `mcp.enabled` false in the environment's config it does nothing.
// No credential: it reads the public metadata and checks that a request without a token is refused.
import { EnvironmentConfigError, loadEnvironmentConfig } from '../src/config/index.ts';
import { smokeTestMcp } from '../src/mcp-smoke.ts';

const variable = (name: string): string | undefined => process.env[name] || undefined;

try {
  const config = loadEnvironmentConfig(variable('SPUR_ENV') ?? '(none)', {
    account: variable('SPUR_AWS_ACCOUNT_ID'),
    region: variable('SPUR_AWS_REGION'),
    availabilityZones: variable('SPUR_AWS_AZS')
      ?.split(',')
      .map((az) => az.trim()),
  });
  if (!config.mcp.enabled || config.mcp.domainName === undefined) {
    process.stdout.write(`hosted MCP server off in ${config.envName}; nothing to smoke-test\n`);
  } else {
    const problems = await smokeTestMcp(config.mcp.domainName, (url, init) => fetch(url, init));
    for (const problem of problems) process.stdout.write(`::error title=mcp smoke::${problem}\n`);
    if (problems.length > 0) process.exitCode = 1;
    else process.stdout.write(`hosted MCP server on ${config.mcp.domainName} passed\n`);
  }
} catch (error) {
  if (!(error instanceof EnvironmentConfigError)) throw error;
  process.stderr.write(`${error.message}\n`);
  process.exitCode = 1;
}
