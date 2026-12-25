import { buildDestinationPolicy, type DestinationPolicy } from './policy.ts';

/** The runtimes of REQ-ARC-002, as `SPUR_RUNTIME` names them. */
export type DestinationRuntime = 'aws' | 'local' | 'memory';

/**
 * The destination policy of a runtime (REQ-SEC-012, CR-038 section 3): enforced under `aws`,
 * where the product runs as a shared service, and off under `local` and `memory`, so the
 * loopback twins work. `allowedNetworks` is the operator's one list per environment (CR-038 open
 * point 2). The API and the workers both build their policy here, so the rule lives in one place.
 * A malformed network is CONFIG_INVALID, without its value.
 */
export function destinationPolicyFor(
  runtime: DestinationRuntime,
  allowedNetworks: readonly string[],
): DestinationPolicy {
  return buildDestinationPolicy({
    enforce: runtime === 'aws',
    allowedNetworks: [...allowedNetworks],
  });
}
