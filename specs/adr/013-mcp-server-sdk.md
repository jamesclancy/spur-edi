# ADR-013: MCP server SDK

Status: Accepted (spec owner, 2026-12-28, Q-958)
Date: 2026-12-28
Deciders: spec owner
Spec refs: P8 backlog entry 8; REQ-MCP-001 to REQ-MCP-010 (section 13, added by the P8 plan); section 17 PR gate 5 (license allowlist) and 6 (osv-scanner); REQ-SEC-010; AGENTS.md "No new runtime dependency unless the work package or an ADR allows it"

## Context
- P8 adds an MCP server (`apps/mcp`) with a stdio transport and a hosted streamable HTTP transport
  (REQ-MCP-001). The protocol is JSON-RPC 2.0 with capability negotiation, tool and resource listing,
  elicitation (for the human confirmation of write tools, REQ-MCP-007) and, for HTTP, an authorization
  model based on OAuth protected resource metadata.
- The protocol and its authorization and transport specifications still change between versions; the
  server pins one protocol version (REQ-MCP-001).
- The official TypeScript SDK is `@modelcontextprotocol/sdk`. It is not in the lockfile today. Its
  licence has not been checked from the package's own published metadata; the P8 backlog says so.
- Allowed licences are MIT, MIT-0, Apache-2.0, BSD-2-Clause, BSD-3-Clause, ISC, 0BSD, CC0-1.0,
  Unlicense, MPL-2.0 (unmodified) and BlueOak-1.0.0 (section 17). The licence gate checks the whole
  transitive tree.

## Decision
Accepted on 2026-12-28 (Q-958): `apps/mcp` may depend on `@modelcontextprotocol/sdk`, pinned to an exact version that
implements the pinned protocol version, on these conditions, which WP-816 checks and reports in its PR:

1. the package and every new transitive package pass the licence gate, read from the installed
   packages' own metadata;
2. osv-scanner reports no high or critical finding;
3. only `apps/mcp` imports it; no other package or app does;
4. the hosted transport's HTTP server comes from the SDK or from Node's `http` module, adding no web
   framework beyond what the lockfile already holds.

If condition 1 or 2 fails, WP-816 stops and raises a question; the fallback is a small in-repo
implementation of the protocol subset Spur uses (initialise, tools, resources, elicitation, stdio and
streamable HTTP framing), which needs no dependency.

## Alternatives
- **In-repo protocol implementation from the start.** No dependency, but Spur then tracks every
  protocol revision itself and owns more security-relevant parsing code.
- **A third-party MCP framework.** More dependencies than the official SDK for no feature Spur needs.

## Consequences
- One new runtime dependency tree, limited to `apps/mcp`, kept current by Dependabot (REQ-SEC-010,
  CR-045).
- Protocol upgrades become dependency upgrades, reviewed against the pinned protocol version.

## Revisit when
- The licence or osv check fails, or the SDK drops the pinned protocol version.
- The protocol's authorization model changes in a way that affects REQ-MCP-002.
