# Channels

A channel is a place files come from or go to: a partner's SFTP folder, an HTTPS endpoint, a
mailbox, an S3 bucket. Each channel has a code and a name, a direction (inbound or outbound), a
type, settings, secrets, and for inbound polling a schedule and a time zone. An outbound channel
can also have a filename template, and any channel can keep archive copies.

This page explains what all channel types have in common. Each type then has its own section,
which says when to use it, how its settings fit together, which secrets an Admin sets, which
local twin stands in for it during development, and what differs when Spur runs in AWS. Field by
field detail is not repeated here: each section links to the generated
[settings reference](../reference/index.md), which is built from the same schemas as the console
forms.

| Type | Section |
| --- | --- |
| `s3` | [S3 buckets](s3.md#s3) |
| `localdir` | [Local folders](localdir.md#localdir) |
| `sftp` | [SFTP, Spur connects](sftp.md#sftp) |
| `sftp-server` | [SFTP, the partner connects](sftp.md#sftp-server) |
| `ftp` | [FTP](ftp.md#ftp) |
| `ftps` | [FTPS](ftp.md#ftps) |
| `http-in` | [HTTP, the partner posts](http.md#http-in) |
| `http-out` | [HTTP, Spur posts](http.md#http-out) |
| `smtp` | [Mail out](mail.md#smtp) |
| `imap` | [IMAP mailboxes](mail.md#imap) |
| `pop3` | [POP3 mailboxes](mail.md#pop3) |
| `ses-in` | [Mail to a tenant address](mail.md#ses-in) |
| `as2` | [AS2](as2.md#as2) |
| `database` | [Databases](database.md#database) |

## Inbound and outbound, push and pull {#directions}

An inbound channel brings files into Spur. It gets them in one of two ways:

- Polled: Spur checks the source on the channel's schedule (a cron expression, read in the
  channel's time zone), lists what is there and downloads what is new. `sftp`, `ftp`, `ftps`,
  `imap`, `pop3`, `ses-in`, `database`, `s3` and `localdir` are polled.
- Pushed: the partner sends the file and Spur stores it when it arrives. Nothing is polled.
  `http-in` and `as2` are pushed. Under runtime `aws`, objects that land in a channel's inbox
  prefix of the deployment bucket are received by an S3 event as soon as they are written.

A schedule has five fields: minute, hour, day of month, month and day of week. `*/5 * * * *` polls
every five minutes. Spur refuses a schedule it cannot run when you save the channel or import a
bundle. Local runtimes also take a seconds field before the other five. Under runtime `aws` there is
no seconds field, and a schedule may restrict the day of month or the day of week, not both.

An outbound channel sends the files a route produces. Types that can write under a temporary name
first (`sftp`, `ftp`, `ftps`, `s3`, `localdir`) upload to `.<name>.spur-tmp` and rename the file
when it is complete, so a partner never reads half a file. The others send each file in one step.
Each reference page says which of these a direction does, for example
[sftp outbound](../reference/channels/sftp.md#sftp-out).

## Polling and the "still being written" rule {#polling}

One poll lists the source, filters the names, skips files that may still be written, downloads
and stores each remaining file, and only then runs the post-action. The remote file is never
touched before the store has committed, so a failed poll can always be repeated.

1. List: only the configured folder, prefix or mailbox; subfolders are not read.
2. Filter: `include` takes a glob (`*`, `?`, `[abc]`, `[!abc]`) or a regular expression, matched
   against the whole file name and case sensitive. Without it every file is picked up.
3. Skip files still being written. A file seen for the first time is picked up only when it is
   at least `minAgeSeconds` old (default 60). A file that was already listed by the previous poll
   is picked up when its size and modification time have not changed since. Temporary upload
   names (`.<name>.spur-tmp`) are never picked up.
4. Store: each file becomes a file artifact. The poll downloads at most `maxConcurrency` files at
   the same time (default 4) and at most `maxFilesPerPoll` files in all (default 100); the rest
   wait for the next poll.
5. Post-action: `delete` the file, `move` it to the `moveTo` folder, or `leave` it and remember
   it. A remembered file is not picked up again while its size and modification time stay the
   same. Mail and database types have their own post-actions, described in their sections.

The fields are on every polled type's reference page, for example
[sftp inbound](../reference/channels/sftp.md#sftp-in).

## Duplicates {#duplicates}

A file with the same channel, the same name and the same SHA-256 as a file received within the
duplicate window is a duplicate. The window is `duplicateWindowDays`, 30 days by default and at
most 365. What happens next is the channel's `duplicatePolicy`:

| Policy | What happens |
| --- | --- |
| `error` (default) | The file is stored and fails with `DUPLICATE_FILE`, so someone looks at it. |
| `skip` | The file is stored and discarded with a `DUPLICATE_FILE` note, and goes no further. |
| `allow` | The file is processed like any other. |

The same rule applies to pushed types: `http-in` has the two fields too.

## Secrets {#secrets}

Passwords, private keys, API keys, tokens and client secrets are secret fields. They are kept in
the secret store, apart from the settings, and are write-only: neither the console nor the API
ever shows a stored value, and the API only says whether a secret is set. Settings cannot hold
them; a settings key that looks like a secret is refused.

Only an Admin sets channel secrets (the `setChannelSecret` mutation, or the secret fields of the
channel form). A Developer can create and edit the channel and test it, but not set its secrets.
Setting a secret is audited without its value. Each type section lists its secret fields, and
each reference page has a secret field table, for example
[the sftp secrets](../reference/channels/sftp.md#sftp-secrets).

## Test connection {#test-connection}

A Developer or Admin can test a saved channel from the console or with the `testChannel`
mutation. The test connects, signs in, and lists the source or sends a probe. The answer has
four fields:

| Field | Meaning |
| --- | --- |
| `ok` | Whether the test passed. |
| `latencyMs` | How long the test took, in milliseconds. |
| `errorCode` | The error code when it failed, from the [error catalogue](../reference/errors.md). |
| `message` | A safe message, with no host address and no secret. |

The test gives up after 15 seconds with `CHANNEL_UNREACHABLE`. The usual codes are:

- `CHANNEL_AUTH`: the credentials were refused, an SFTP host key matches no pinned fingerprint, or
  a certificate fails validation or matches no pin.
- `CHANNEL_UNREACHABLE`: the name does not resolve, the connection or TLS handshake fails, the
  test times out, or the destination is not allowed.
- `CONFIG_INVALID`: the settings are not valid for this runtime, for example an `http://` URL
  under runtime `aws`.

The destination check runs before Spur connects. Every refused destination gets the same code,
`CHANNEL_UNREACHABLE`, and the same message, "The remote host is not an allowed destination", so
the test cannot be used to tell internal hosts apart. See [allowed destinations](#destinations).

## Outbound file names {#filename-templates}

An outbound file gets its name in this order:

1. If the channel's settings name a filename hook (`filenameHook`), the hook script names the
   file. It is told the name the template would give, if there is a template.
2. Else, if the channel has a filename template, the template names the file.
3. Else a file that a passthrough route forwards unchanged keeps the name it arrived with, and
   any other file is named by its artifact id.

Dates and times in a name come from the moment the file artifact was created, in the channel's
time zone, and counters are allocated once per file. A retry therefore gives the same name, and
a resend uses the time of the first file. A template is checked when the channel is saved; a
value that is missing or not allowed in a file name when the file is sent fails the delivery with
`CONFIG_INVALID`. Names may not contain `/`, `\`, `:`, `*`, `?`, `"`, `<`, `>`, `|` or control
characters, and have at most 255 characters.

### Tokens {#filename-tokens}

| Token | Value |
| --- | --- |
| `{partner}` | Code of the partner the file is sent to. |
| `{messageType}` | Message type of the file, such as `ORDERS` or `850`. |
| `{controlRef}` | Interchange control reference of the file. |
| `{businessRef}` | Business reference, such as an order or invoice number. |
| `{artifactId}` | Id of the file artifact. |
| `{date}` | The date as `YYYYMMDD`. |
| `{date:FORMAT}` | The date in `FORMAT`, built from `YYYY`, `YY`, `MM`, `DD` and the separators `-`, `_`, `.`. |
| `{time}` | The time as `HHmmss`. |
| `{time:FORMAT}` | The time in `FORMAT`, built from `HH`, `mm`, `ss`, `SSS` and the separators `-`, `_`, `.`. |
| `{counter:key}` | The next number of the tenant counter `key` (letters, digits, `.`, `_`, `-`; at most 100). |

Hours run from 00 to 23. Placeholder names are case sensitive. Each `{counter:key}` in a template
draws its own number. Only an Admin can reset a counter.

### Example values {#filename-example-values}

The examples below are rendered with these values:

| Value | Example |
| --- | --- |
| partner | `ACME` |
| messageType | `ORDERS` |
| controlRef | `000000123` |
| businessRef | `PO-4711` |
| artifactId | `0f8e4c1a-5b2d-5c3e-9a7f-1d2e3f4a5b6c` |
| created | `2026-03-14T23:26:53.589Z` |
| timezone | `Europe/Berlin` |
| counter | `42` |

The file was created at 23:26 UTC, which is already 15 March in Berlin, so the dates below show
the 15th. The counter's next number is 42; a second counter in the same template gets 43.

### Examples {#filename-examples}

| Template | Name |
| --- | --- |
| `{partner}_{messageType}_{controlRef}.edi` | `ACME_ORDERS_000000123.edi` |
| `{messageType}_{date}_{time}.edi` | `ORDERS_20260315_002653.edi` |
| `{date:YYYY-MM-DD}_{time:HH.mm.ss.SSS}.xml` | `2026-03-15_00.26.53.589.xml` |
| `{businessRef}-{date:YYMMDD}.csv` | `PO-4711-260315.csv` |
| `INV{counter:invoice-file}.edi` | `INV42.edi` |
| `{counter:seq}_{counter:seq}.edi` | `42_43.edi` |
| `{artifactId}.json` | `0f8e4c1a-5b2d-5c3e-9a7f-1d2e3f4a5b6c.json` |

### Refused templates {#filename-refused}

These templates are refused with `CONFIG_INVALID` when the channel is saved:

| Template | Why |
| --- | --- |
| `{Partner}.edi` | Placeholder names are case sensitive; `Partner` is unknown. |
| `{counter}.edi` | A counter needs a key. |
| `{date:YYYY/MM/DD}.edi` | `/` is not a date format character, and not allowed in a name. |
| `orders:{partner}.edi` | `:` is not allowed in a name. |
| `{partner.edi` | The `{` is never closed. |

The `smtp` subject line takes the same tokens except `{counter}`.

## One poller per channel, and limits {#pollers-and-limits}

Only one poll of a channel runs at a time. A poll takes a lease on the channel in the database
(5 minutes, renewed while the poll runs); a poll that finds the lease taken is skipped, and the
next scheduled poll tries again. A poll that loses its lease stops picking up files.

Per channel, `maxConcurrency` caps simultaneous downloads in one poll and `maxFilesPerPoll` caps
the files of one poll. Outbound types have their own limits, such as the retries and timeouts of
[http-out](../reference/channels/http-out.md#http-out-out-maxRetries) and the connection and
operation timeouts of [sftp](../reference/channels/sftp.md#sftp-out-operationTimeoutMs).

## Channel health and last success {#channel-health}

Every poll that runs records the channel's health: consecutive failures, the time of the last success and
of the last failure, and the last error code. The dashboard shows each channel's last success,
and "Never" for a channel that has not had one. A successful poll sets the failure count back to
zero.

Each failed poll also counts in the `ChannelPollFailures` metric. In AWS, three failed polls
within the alarm window raise the channel-health alarm. The metric has no channel dimension, so
the failures can come from different channels; the dashboard shows which channel is failing.

## Archive copies {#archive}

A channel with archive on copies every file it receives or sends to the archive prefix:
`t/<tenant>/archive/<channel>/<year>/<month>/<name>`. Received files are copied when they are
stored and sent files before they are sent. The same name with the same bytes is kept once; a
same name with other bytes is kept beside it with the artifact id added. The archive has its own
retention, set by the operator for the environment.

## Allowed destinations and egress addresses {#destinations}

The settings of `sftp`, `ftp`, `ftps`, `http-out`, `smtp`, `imap`, `pop3` and `database` name a
host, and that host must never be a destination inside the deployment. Under runtime `aws` a
channel connects only to public addresses. These ranges are refused:

| Range | Examples |
| --- | --- |
| Loopback | `127.0.0.0/8`, `::1/128` |
| Private use | `10.0.0.0/8`, `172.16.0.0/12`, `192.168.0.0/16` |
| Unique local | `fc00::/7` |
| Link local, including cloud metadata | `169.254.0.0/16`, `fe80::/10` |
| Carrier-grade NAT (shared address space) | `100.64.0.0/10` |
| Multicast | `224.0.0.0/4`, `ff00::/8` |
| Unspecified and "this network" | `0.0.0.0/8`, `::/128` |
| Other special-purpose ranges of RFC 6890 | documentation, benchmarking, reserved, broadcast, IETF protocol assignments, Teredo, 6to4, ORCHID and discard-only ranges |
| Forms that embed or reach another address | IPv4-mapped `::ffff:0:0/96`, IPv4-compatible `::/96`, IPv4-translated, local-use NAT64 `64:ff9b:1::/48`, site-local `fec0::/10` |

An address under the IPv4/IPv6 translation prefix `64:ff9b::/96` is judged by the IPv4 address it
holds. The documentation addresses used in the examples of this guide are refused too, so copy
the shape of an example, not its address.

The check is made at connect time, on the address the connection actually uses after the name is
resolved, for every connection a channel makes: polls, deliveries, OAuth2 token requests, FTP
data connections and connection tests. Checking only when settings are saved would not be enough,
because a name can resolve to another address later. A literal IP address that the policy refuses
is also refused when the settings are saved. A refused connection fails with
`CHANNEL_UNREACHABLE` and the message "The remote host is not an allowed destination", the same
for every refused address. Two more rules close other ways in: an FTP data connection always goes
to the address of the control connection, whatever address the server's passive answer names,
and `http-out` does not follow redirects.

Runtime `local` and `memory` do not apply the check, so channels can reach the local twins on
`localhost` and on private container networks. An operator can allow extra networks for one
environment, for partners on a private link, with `SPUR_CHANNEL_ALLOWED_NETWORKS` (a
comma-separated list of CIDRs); these pass even though they are special-purpose.

Partners often allow-list the addresses Spur connects from. The Channels screen of the console
lists these fixed egress addresses under "Egress IP addresses", for example `203.0.113.10` and
`203.0.113.11`; in AWS they are the NAT gateways' Elastic IPs, which the operator sets with
`SPUR_EGRESS_ADDRESSES`. Partners who connect to Spur over SFTP or AS2 connect to the Transfer
Family endpoint, which has Elastic IPs of its own.

## Runtimes and local twins {#runtimes}

Every channel type except `sftp-server` and `ses-in` has a local twin, so a whole flow runs
offline under runtime `local`: the local worker registers those types, the Compose stack in
`docker/compose.yaml` starts an S3-compatible server, an SFTP server, an FTP server, Mailpit and
GreenMail, and the partner simulator (`pnpm sim`) plays the trading partners. The twins listen on `localhost` only and use the committed `dev-only` credentials. Each
type section names its twin and what changes under runtime `aws`. The local worker does not
register [`sftp-server`](sftp.md#sftp-server) or [`ses-in`](mail.md#ses-in); their sections say
what to use instead.
