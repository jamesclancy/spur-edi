# 11. Channels

Channels are adapters behind two interfaces, inbound and outbound, each with a Zod settings schema, secrets from the SecretStore, and a connection test. Every channel type has a local digital twin so the full flow runs offline.

```ts
export interface InboundChannelAdapter<S> {
  type: string; settings: ZodType<S>;
  poll?(ctx: ChannelCtx, s: S, secrets: Secrets): AsyncIterable<IncomingFile>;   // pull channels
  afterStore?(file: IncomingFile, s: S, secrets: Secrets): Promise<void>;          // delete, move, mark seen
  test(s: S, secrets: Secrets): Promise<ChannelTestResult>;
}
export interface OutboundChannelAdapter<S> {
  type: string; settings: ZodType<S>;
  send(ctx: ChannelCtx, file: OutgoingFile, s: S, secrets: Secrets): Promise<SendReceipt>;
  test(s: S, secrets: Secrets): Promise<ChannelTestResult>;
}
export interface IncomingFile { remoteId: string; name: string; size?: number; modifiedAt?: Date; open(): Promise<Readable>; meta?: Record<string, string> }
```

## Channel types

| Type | Direction | Mode | AWS implementation | Local twin |
| --- | --- | --- | --- | --- |
| `s3` | in, out | Push via S3 events; put | S3 bucket prefix | Local S3-compatible server (polling if it lacks bucket events) |
| `localdir` | in, out | Folder watch; write | Not deployed (dev only) | Local folder |
| `sftp` | in, out | Poll a partner server; upload | ssh2-sftp-client in VPC Lambda, egress via NAT EIP | atmoz/sftp |
| `sftp-server` | in | Partner pushes to us | Transfer Family SFTP server landing in the tenant inbox prefix | atmoz/sftp with shared volume watch |
| `ftp`, `ftps` | in, out | Poll; upload. Explicit and implicit TLS, passive mode | basic-ftp | pure-ftpd |
| `http-in` | in | Partner POSTs to us | API Gateway route `POST /inbound/{tenant}/{channel}` to `inbound-http` Lambda | API server route |
| `http-out` | out | POST or PUT to a partner URL | undici with retries | partner-simulator HTTP endpoint |
| `smtp` | out | Payload as attachment | SES, or SMTP relay via nodemailer | Mailpit |
| `imap`, `pop3` | in | Read attachments from a mailbox | imapflow, POP3 client | GreenMail |
| `ses-in` | in | Mail to a tenant address | SES receipt rule to S3 inbox | GreenMail plus folder |
| `as2` | in, out | AS2 with MDN | Transfer Family AS2 server, agreements and connectors | Folder stub; optional OpenAS2 container for integration tests |
| `database` (v1.1) | in, out | Read rows as a JSON document; write rows | pg, mysql2, mssql drivers | Postgres container |

## Requirements

- REQ-CH-001 Outbound filename templates support `{partner}`, `{messageType}`, `{controlRef}`, `{businessRef}`, `{artifactId}`, `{date:YYYYMMDD}`, `{time:HHmmss}`, `{counter:key}`, or a hook script. Upload to a temporary name, then rename, where the protocol allows. Without a template, a file that a passthrough route forwards as one file keeps its original name, and any other file is named by its artifact id. Dates and times in a name come from the time the file artifact was created, so a retry gives the same name (Q-267).
- REQ-CH-002 Inbound polling: list, filter by glob or regex, skip files still being written (size unchanged across two listings or older than a minimum age), download, store, then run the post-action (delete, move, or leave and remember). The remote file is never touched before the store commits.
- REQ-CH-003 Duplicates: a file with the same channel, name and SHA-256 seen within the window (default 30 days) follows the channel policy: skip, error `DUPLICATE_FILE`, or allow.
- REQ-CH-004 Secrets live only in the SecretStore. The UI treats secret fields as write-only, and the API never returns them.
- REQ-CH-005 `testChannel` connects, authenticates and lists or sends a probe, and returns latency and a typed error. `testChannel` applies REQ-SEC-012 before it connects, and a refused destination is reported with the same code and message for every refused address, so the answer does not tell internal hosts apart.
- REQ-CH-006 SFTP pins the server host key; FTPS validates certificates with optional pinning. Unknown keys fail with `CHANNEL_AUTH`.
- REQ-CH-007 One poller per channel at a time, enforced by a lease in the database. Per-channel concurrency and rate limits are configurable.
- REQ-CH-008 `http-in` stores the body before replying `202 Accepted` with the artifact id. It supports API key, HMAC signature and mTLS on a custom domain, and honours an `Idempotency-Key` header.
- REQ-CH-009 `http-out` supports basic, bearer and OAuth2 client-credentials auth, configurable success codes and timeout. The response body MAY be stored as an inbound artifact, for synchronous acknowledgements. Under runtime `aws`, `url` and `authUrl` must be `https`. `http-out` does not follow redirects.
- REQ-CH-010 AS2 uses Transfer Family profiles, agreements and connectors referenced by id in channel settings. MDN results arrive through EventBridge and are recorded on the outbound artifact.
- REQ-CH-011 Three consecutive poll failures raise a channel-health alert. The dashboard shows each channel’s last success.
- REQ-CH-012 Optional archive copies every file of a channel to the archive prefix with its own retention.
- REQ-CH-013 Channel hosts: the settings of `sftp`, `ftp`, `ftps`, `http-out`, `smtp`, `imap` and `pop3` name a host, never a destination inside the deployment. REQ-SEC-012 is enforced at connect time, not only when settings are saved.
