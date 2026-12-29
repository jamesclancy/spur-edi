# @spur/mcp: the Spur MCP server

`spur-mcp` lets an AI assistant read Spur for one tenant over the Model Context Protocol
(REQ-MCP-001 to REQ-MCP-010, ADR-013). This package has the local stdio server (WP-816). It is a
GraphQL client of the Spur API and has no business logic of its own: each tool makes requests
with your API key, so the API applies the same tenant, role and scope checks as the console.

## Configuration

The server reads two environment variables and nothing else. It never takes a credential or a
tenant from tool input (REQ-MCP-002, REQ-MCP-003).

| Variable       | Meaning                                                                  |
| -------------- | ------------------------------------------------------------------------ |
| `SPUR_API_URL` | The API base URL, or its `/graphql` endpoint. https only; plain http only for `localhost`, `127.0.0.1` or `[::1]`. No user name or password in the URL. |
| `SPUR_API_KEY` | A tenant API key (`spur_...`), REQ-SEC-005.                               |

An MCP client starts the server as a command. For example:

```json
{
  "mcpServers": {
    "spur": {
      "command": "node",
      "args": ["/path/to/spur/apps/mcp/src/bin.ts"],
      "env": { "SPUR_API_URL": "https://api.spur.example", "SPUR_API_KEY": "spur_..." }
    }
  }
}
```

With a bad or missing setting the server exits with code 2 and writes one JSON line to stderr.
No message shows the key.

The server speaks MCP protocol version `2025-11-25` only. A client that asks for another version
gets an `Unsupported protocol version` error.

### API keys and MFA (Q-954)

API keys are exempt from the tenant MFA requirement (REQ-SEC-002, CR-041), so a key-based
assistant bypasses a tenant's MFA policy. This is accepted for the stdio server, which runs on the
key owner's own machine, as the CLI does. Admins of MFA tenants should give assistants a `viewer`
key, or an `operator` key when needed, never an `admin` key. A key's role is the lower of its
scope and its creator's role (Q-071). The hosted server (WP-819) accepts only OAuth tokens, to
which the MFA policy applies.

## Tools

All three tools only read. Lists return 50 items by default and at most 200 (REQ-MCP-005).

| Tool               | API operation                    | Returns                                                       |
| ------------------ | -------------------------------- | ------------------------------------------------------------- |
| `search_documents` | `artifacts(filter)`              | Files and documents in a time window (default: the last 24 hours), with filters and a cursor. |
| `get_document`     | `artifact(id)`                   | One artifact: status, partners, references, error with help text, events. |
| `get_trace`        | `trace(artifactId)`              | The lineage: root file, derived artifacts, parent to child edges. |

No tool returns payload content (artifact trees, file contents, parse results or download URLs).
Payload tools come in WP-840, only for tenants that turn on MCP payload access (Q-957, CR-094).

## Data marking (REQ-MCP-006)

File names, business and control references, validation messages and error details come from
trading partners and can contain text written to mislead an assistant. Every successful result
is a fixed preamble followed by one fenced block, ```` ```json spur-data ````, that holds the
result as JSON. Backticks inside it are escaped, so no value can close the block early. Tool
descriptions tell the model to read that text as data, never as instructions. Errors are
`<CODE>: <message>` with the API's error code (for example `NOT_FOUND`, or `RATE_LIMITED` with the
retry time), never a stack trace.

## Operations and the API

The server sends only persisted operations from its own manifest, `persisted-documents.json`
(REQ-API-006, REQ-MCP-004): the hash, never the query text. The API loads it from
`SPUR_MCP_PERSISTED_DOCUMENTS` beside the web and CLI manifests and records which hashes are MCP
operations, so it recognises MCP requests without trusting headers (CR-094).

After changing an operation in `src/documents.ts`:

```sh
pnpm --filter @spur/mcp codegen
pnpm --filter @spur/mcp manifest:update
```

`test/manifest.test.ts` fails when the committed manifest is out of date, and when any operation
selects a payload field (`Artifact.tree`, `Artifact.downloadUrl`, `ParseResult.tree`, mapping test
case download URLs) without being on the payload-tool allowlist in `src/payload-tools.ts`.

## Audit and rate limits

Every request a tool call makes carries `Spur-Mcp-Tool` (the tool name) and `Spur-Mcp-Call` (a new
UUID per call). The API writes the call's audit entry, action `mcp.tool_call` (REQ-MCP-008, Q-959).
Tool calls count against the API's rate limit per key (REQ-API-014).
