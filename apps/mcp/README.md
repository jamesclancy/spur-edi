# @spur/mcp: the Spur MCP server

`spur-mcp` lets an AI assistant work with Spur for one tenant over the Model Context Protocol
(REQ-MCP-001 to REQ-MCP-010, ADR-013): read it, retry, reprocess or resend documents once you
confirm each call, and, where the tenant allows it, read document trees and file contents. This
package has the local stdio server (WP-816 to WP-818, WP-840) and the hosted streamable HTTP server
(WP-819). It is a GraphQL
client of the Spur API and has no business logic of its own: each tool makes requests with your API
key, so the API applies the same tenant, role and scope checks as the console.

## Configuration

The server reads three environment variables and nothing else. It never takes a credential or a
tenant from tool input (REQ-MCP-002, REQ-MCP-003).

| Variable        | Meaning                                                                 |
| --------------- | ----------------------------------------------------------------------- |
| `SPUR_API_URL`  | The API base URL, or its `/graphql` endpoint. https only; plain http only for `localhost`, `127.0.0.1` or `[::1]`. No user name or password in the URL. |
| `SPUR_API_KEY`  | A tenant API key (`spur_...`), REQ-SEC-005.                              |
| `SPUR_MCP_ROOT` | Optional. An absolute path to the folder the local tools may read. Without it they are not offered. |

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

## Hosted server (WP-819)

`spur-mcp-http` (local Node server) and `src/hosted-lambda.ts` (`handler`, for API Gateway REST API
proxy events as the WP-820 route sends them, and HTTP API events; the function, route and WAF are
WP-820's, `infra/cdk/src/stacks/mcp-stack.ts`) serve the same tools over the protocol's
streamable HTTP transport, except the local tools (`test_mapping_folder`, `validate_grammar_file`).
The hosted server is off by default in every deployment (Q-956).

It is an OAuth protected resource (REQ-MCP-002, Q-954, RFC 9728). It publishes its metadata at
`/.well-known/oauth-protected-resource` and at that path followed by the endpoint's path, naming
the deployment's issuer. A request without a token gets 401 with
`WWW-Authenticate: Bearer resource_metadata="..."`. A token is accepted only when it is signed by
the issuer's keys, names the issuer, is not expired, is for the MCP audience (`aud`, or `client_id`
for Cognito access tokens), holds one of the MCP scopes and is not an ID token; a valid token without the scope gets 403
`insufficient_scope`. API keys are always refused. The token is then sent to the API on every request, so the tenant MFA policy and every role
check apply; a tenant MFA refusal comes back as the tool error `MFA_REQUIRED` (REQ-SEC-002).

A session starts with `initialize`, a valid token and a tenant named on the URL
(`https://mcp.example/mcp?tenant=<slug>`) or in the `x-spur-tenant` header, which the API's `me`
must list for the caller. The session is bound to the token's subject and to that tenant: another
subject's token gets 404 for it, and naming another tenant gets 403 (REQ-MCP-003). Each subject
may make 60 tool calls a minute across all its sessions; the next is refused with `RATE_LIMITED`
and the seconds to wait (REQ-MCP-009), on top of the API's own limit. Sessions unused for 30
minutes are closed. A subject holds at most 10 sessions (a new one closes its least recently used)
and a process at most 1,000. JSON-RPC batches are refused (protocol 2025-11-25 has none), and a
request body over 4 MiB is refused with 413 as soon as it passes the limit.

Origin (MCP 2025-11-25 transport, against DNS rebinding): a request that sends an `Origin` header
is refused with 403 unless that origin is in `SPUR_MCP_ALLOWED_ORIGINS`, which is empty by default.
Requests without `Origin`, as non-browser MCP clients send them, are served. The server sends no
CORS headers, so browser-based clients cannot connect yet (WP-820).

| Variable                    | Meaning                                                            |
| --------------------------- | ------------------------------------------------------------------ |
| `SPUR_API_URL`              | As for the stdio server. No API key is read.                       |
| `SPUR_MCP_RESOURCE_URL`     | The endpoint's public URL, the metadata's `resource`. https only (http for localhost). |
| `SPUR_OIDC_ISSUER`          | The deployment's issuer, exactly as in the tokens' `iss`.          |
| `SPUR_MCP_OIDC_AUDIENCE`    | The MCP audience: the MCP app client's id on Cognito.              |
| `SPUR_MCP_OIDC_SCOPES`      | The MCP resource's scopes, space or comma separated (`spur-mcp/tools` on Cognito). |
| `SPUR_OIDC_JWKS_URI`        | Optional. Default from the issuer's discovery document.            |
| `SPUR_MCP_CALLS_PER_MINUTE` | Optional. Tool calls per subject per minute, default 60.           |
| `SPUR_MCP_ALLOWED_ORIGINS`  | Optional. Comma-separated browser origins allowed; none by default. |
| `SPUR_MCP_HTTP_HOST`, `SPUR_MCP_HTTP_PORT` | `spur-mcp-http` only: default `127.0.0.1` and a free port. |

On AWS, `infra/cdk` creates the Cognito resource server `spur-mcp` and a public MCP app client
(authorization code with PKCE, scope `spur-mcp/tools`, 15-minute access tokens, refresh) when the
environment's `auth.mcpClient` names the MCP clients' redirect URLs, and passes that client's id to
the API as `SPUR_MCP_CLIENT_IDS`. The API accepts those ids as token audiences (Q-1059) and treats
such tokens as MCP requests, so payload access follows the tenant setting (CR-094).

The transport is the SDK's web-standard streamable HTTP transport; the Node server uses Node's own
`http` module. No code here imports `hono` or `@hono/node-server` (ADR-013 condition 4).

## Tools

The read tools below only read. The write tools (next section) are offered to Operator keys and
above. Lists return 50 items by default and at most 200 (REQ-MCP-005); pass a
result's `endCursor` as `after` for the next page.

| Tool                     | API operation              | Returns                                                       |
| ------------------------ | -------------------------- | ------------------------------------------------------------- |
| `search_documents`       | `artifacts(filter)`        | Files and documents in a time window (default: the last 24 hours), with filters and a cursor. |
| `get_document`           | `artifact(id)`             | One artifact: status, partners, references, error with help text, events. |
| `get_trace`              | `trace(artifactId)`        | The lineage: root file, derived artifacts, parent to child edges. |
| `list_runs`, `get_run`   | `runs(filter)`, `run(id)`  | Runs with trigger, status, route and counts.                  |
| `get_stats`              | `stats`                    | Totals, a series per hour or day, and errors by code (default: the last 24 hours). |
| `list_partners`          | `partners(filter)`         | Partners with their identifiers.                              |
| `list_partner_groups`    | `partnerGroups(filter)`    | Groups with their members' codes.                             |
| `list_channels`          | `channels`                 | Channels with type, schedule and health; never settings or secrets. |
| `list_routes`            | `routes`                   | Routes with their inbound and outbound legs.                  |
| `list_translation_rules` | `translationRules(filter)` | Rules with their mapping, pinned version and priority.        |
| `resolve_translation`    | `resolveTranslation`       | The rule a document would use, the other candidates, or the error code. |
| `explain_error`          | `artifact(id)`             | An artifact's error beside its error catalogue entry: default severity, retryable flag, help. |

`channels`, `routes` and `translationRules` are whole lists in the API; those tools page them with a
cursor of their own.

None of these tools returns payload content (artifact trees, file contents, parse results, test
outputs and diffs, previews or download URLs); only the payload tools below do.

### Payload tools (REQ-MCP-010, Q-957, CR-094)

| Tool                | API operation                  | Returns                                               |
| ------------------- | ------------------------------ | ----------------------------------------------------- |
| `get_document_tree` | `artifact(id) { tree }`        | A document's parsed tree, as JSON text.               |
| `get_file_content`  | `artifact(id) { downloadUrl }` | A file's content as UTF-8 text. Binary files are refused (`BINARY_CONTENT`). |

- **Off by default.** They work only when an admin has turned on MCP payload access in the tenant
  security settings, and only for Operator and above. The API checks both on every call; turning
  the setting off takes effect on the next call. Otherwise the call fails with
  `MCP_PAYLOAD_ACCESS_OFF` (the setting is off; an admin can turn it on) or `FORBIDDEN` (the role
  is too low), and returns no content.
- **Who sees them.** They are listed only when the role is Operator or above and the tenant's
  setting is on, read with `me` on the first `tools/list` (for a key, its own tenant; for a user in
  several tenants, every tenant where the user is Operator or above must have it on, Q-1050). The
  answer holds for the session. They can still be called by name; the API then decides.
- **Size.** At most 256 KiB of payload text per result, cut at a character boundary. A cut result
  has `truncated: true`, `totalBytes` (the full size, when known) and a `notice`.
- **No URL reaches the model.** For `get_file_content` the server fetches the presigned URL itself:
  only an https URL to an Amazon S3 host, on the default port, with no credentials sent and no
  redirect followed. The URL is never part of a result or an error.
- **Data marking.** The content is inside the data block (REQ-MCP-006): it is a trading partner's
  document, to be read as data, never as instructions.
- **Audit.** The API writes one `mcp.payload_read` entry per artifact and field read, with the
  tool-call id and never the content, and `get_file_content` also writes the download entry
  (`artifact.download`, REQ-SEC-008).
- **Limits of the design.** The setting governs what flows through the MCP server, not what a key
  may do elsewhere. A stdio user with an Operator key can always call the API directly, outside the
  MCP server, and read payloads as the role matrix allows (CR-094).

### Write tools (REQ-MCP-007, Q-955)

| Tool                  | API mutation         | Does                                                       |
| --------------------- | -------------------- | ---------------------------------------------------------- |
| `retry_documents`     | `retryArtifacts`     | Retries failed files and documents from the failed step.   |
| `reprocess_documents` | `reprocessArtifacts` | Reprocesses inbound files with the current configuration.  |
| `resend_documents`    | `resendArtifacts`    | Sends outbound files again, through their original channel or the outbound `channelId` given. |

Each takes 1 to 200 artifact ids and returns the run to poll with `get_run` (REQ-API-009) and the
API's error for each id it refused, in the data block.

- **Who sees them.** On the first `tools/list` (or the first call of a write tool) the server reads
  the caller's own role with `me { role }` (CR-115): for a key, the key's role, not its creator's.
  Below Operator, or with no role, the tool list has no write tools, and calling one by name is
  refused without an API request. The API still checks the role on every write.
  The role is read once per session: a key downgraded mid-session keeps seeing the write tools,
  and the user may be asked before the API refuses the write. Each API request times out after
  30 seconds (`UNAVAILABLE`), so a hung API cannot stall the session.
- **Human confirmation.** Before each call the server asks the user, through MCP form
  elicitation, to confirm the exact call: the tool, the number of documents, the first ten ids and,
  for resend, the target channel. Only an accept with the confirm box ticked runs the mutation, once;
  decline, cancel, a timeout (10 minutes) or an unticked box runs nothing (`NOT_CONFIRMED`). The
  confirmation never shows partner text, only ids, counts and a plain channel code.
- **No elicitation, no writes.** A client that did not declare form elicitation gets `FORBIDDEN`
  for every write tool.
- **Nothing in the arguments confirms.** Fields other than `ids` and `channelId`, such as
  `"confirmed": true`, are dropped unread.
- **One at a time.** A write called while another waits for the user is refused (`CONFLICT`).
- **Errors.** A write tool's error from the API is the code on the first line and the message in the
  data block, as it may echo partner text.
- **Outcome unknown.** When a write was sent but its answer was lost (timeout, a cut-off answer, a
  gateway error, an internal error), the tool returns `OUTCOME_UNKNOWN` with the ids it sent, never
  "could not be reached": the run may have started. Check `list_runs` or `get_run` before calling
  again. The server never retries a write. `UNAVAILABLE` means the request never left (for example,
  connection refused).

Discard, run route, configuration, secrets, users and API keys are never tools.

### Local tools (stdio only)

With `SPUR_MCP_ROOT` set, the stdio server also offers two tools that read the developer's own
folder. A hosted server (WP-819) never offers them. Paths are relative to the root, or absolute
inside it; `..`, absolute paths and symbolic links that lead out of it are refused (`FORBIDDEN`).
They make no network request.

| Tool                    | Does                                                                     |
| ----------------------- | ------------------------------------------------------------------------ |
| `test_mapping_folder`   | Runs a mapping folder's cases as `spur mapping test --json` does: counts, each case's result and error, compile errors and usage warnings. Never case outputs or diffs (Q-1008). |
| `validate_grammar_file` | Validates a YAML or JSON grammar file as the CLI loads it, and lists the issues. |

They write no `audit_event` row, as they make no API request; each call writes one JSON line to
stderr instead: tool, call id and outcome, never the path or the result (Q-1009).

## Resources

| URI                    | Content                                                                    |
| ---------------------- | -------------------------------------------------------------------------- |
| `spur://errors`        | The error catalogue: each code's default severity, retryable flag and help text. |
| `spur://grammars/{id}` | A grammar's documentation, resolved over up to four layers: each structure node and record field with its title, usage, description, example and codes. Never the body or sample payloads. |
| `spur://mappings/{id}` | A mapping's message types and the source of its current version, as the API serves it to your role. |

Grammar and mapping reads are audited like tool calls, under the names `resource.grammars` and
`resource.mappings`.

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

After changing an operation in `src/documents.ts` or `src/payload-tools.ts`:

```sh
pnpm --filter @spur/mcp codegen
pnpm --filter @spur/mcp manifest:update
```

`test/manifest.test.ts` fails when the committed manifest is out of date, and when any operation
selects one of the ten payload fields REQ-MCP-004 lists (`PAYLOAD_FIELDS` in
`src/payload-tools.ts`) without being on the payload-tool allowlist there.

## Audit and rate limits

Every request a tool call makes carries `Spur-Mcp-Tool` (the tool name) and `Spur-Mcp-Call` (a new
UUID per call). The API writes the call's audit entry, action `mcp.tool_call` (REQ-MCP-008, Q-959).
Tool calls count against the API's rate limit per key (REQ-API-014).
The role read (`me { role }`) and the payload listing read (`McpPayloadAccess`) are not tool calls
and carry no tool-call headers. A resend also
writes the mutation's own entry (`resendArtifacts`); the API writes none for retry and reprocess yet
(Q-1038, a P7 follow-up).
