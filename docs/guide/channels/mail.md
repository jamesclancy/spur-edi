# Mail

Some partners, often small ones, exchange EDI files as mail attachments. `smtp` sends each file as
an attachment; `imap` and `pop3` read attachments from a mailbox; `ses-in` reads mail sent to an
address of your own in AWS.

Every mail connection uses TLS 1.2 or later: `security: "tls"` connects with TLS from the start
(the default), and `security: "starttls"` upgrades the connection and fails if the server cannot.
Nothing is ever sent in clear text. The server certificate must chain to a trusted root, or to the
PEM CA certificate in `caCertificate` for a server with a private certificate authority.

On the inbound side each attachment becomes one file, named as the attachment is named; the
`include` filter applies to attachment names. A message without an attachment is skipped and
remembered. A message larger than `maxMessageBytes` (at most 50 MB) fails with
`CHANNEL_REJECTED`. The message's post-action runs only after every attachment of it is stored.
Mail is complete when it is delivered, so `minAgeSeconds` defaults to 0 for these types.

## smtp {#smtp}

Outbound, sent in one step. Use `smtp` to send each file to one or more addresses through an SMTP
relay: one mail per file, the file as its only attachment, with the attachment named by the
channel's [file name rules](index.md#filename-templates). Settings:
[outbound](../reference/channels/smtp.md#smtp-out),
[secrets](../reference/channels/smtp.md#smtp-secrets).

`from`, `to` (1 to 50 addresses) and `cc` set the envelope.
[`subject`](../reference/channels/smtp.md#smtp-out-subject) takes the same tokens as a filename
template except `{counter}`, and defaults to `{artifactId}`; `body` is a plain text body. The
default port is 465 for `tls` and 587 for `starttls`. The connection test connects, upgrades,
signs in and checks the relay without sending a mail.

```json smtp out
{
  "host": "smtp.mail.example",
  "security": "starttls",
  "from": "edi@spur.example",
  "to": ["orders@partner.example"],
  "subject": "{messageType} {businessRef}",
  "body": "EDI file attached."
}
```

### Secrets

An Admin sets `username` and `password` if the relay asks for authentication; both are optional.

### Local twin

The local twin is Mailpit, on `localhost` port 1025 with STARTTLS required. It accepts any user
name and password, and shows what it received at `http://localhost:8025`. Its certificate is signed
by the dev-only CA in `docker/mail-tls/dev-only-ca.pem`; put that in `caCertificate`.

### Under runtime aws

Use any relay that accepts TLS, for example the SMTP interface of Amazon SES with SMTP credentials
as the secrets. The connection leaves through the NAT gateways and `host` must resolve to a public
address.

## imap {#imap}

Inbound, polled. Use `imap` to read attachments from a mailbox that the partner sends to. Settings:
[inbound](../reference/channels/imap.md#imap-in),
[secrets](../reference/channels/imap.md#imap-secrets).

`mailbox` is the folder read (default `INBOX`). [`search`](../reference/channels/imap.md#imap-in-search)
lets the mail server pick messages by sender or subject text. The post-action is `delete`, `move`
(to the `moveTo` mailbox), `markSeen` (only unseen messages are then read), or `leave` (the
default), which remembers the message. The default port is 993 for `tls` and 143 for `starttls`.

```json imap in
{
  "host": "imap.mail.example",
  "mailbox": "INBOX",
  "search": { "from": "@partner.example" },
  "postAction": "move",
  "moveTo": "Processed"
}
```

### Secrets

An Admin sets `username` and `password`, the mailbox account.

### Local twin

The local twin is GreenMail, with IMAPS on `localhost` port 3993, the user `spur` and the password
`dev-only-greenmail`. Its certificate is signed by the dev-only CA in
`docker/mail-tls/dev-only-ca.pem`; put that in `caCertificate`.

### Under runtime aws

The connection leaves through the NAT gateways and `host` must resolve to a public address.

## pop3 {#pop3}

Inbound, polled. Use `pop3` for a mailbox that offers only POP3. Settings:
[inbound](../reference/channels/pop3.md#pop3-in),
[secrets](../reference/channels/pop3.md#pop3-secrets).

POP3 has no folders and no search: every message in the mailbox is read. The post-action is
`delete`, or `leave` (the default), which remembers the message. The default port is 995 for `tls`
and 110 for `starttls`.

```json pop3 in
{
  "host": "pop.mail.example",
  "postAction": "delete"
}
```

### Secrets

An Admin sets `username` and `password`, the mailbox account.

### Local twin

The local twin is GreenMail, with POP3S on `localhost` port 3995 and the same user, password and
CA as for `imap`.

### Under runtime aws

As for `imap`.

## ses-in {#ses-in}

Inbound, polled. `ses-in` gives partners a mail address of your own, in a domain the deployment
receives mail for with Amazon SES. An SES receipt rule stores each raw message in the deployment's
inbox, and the channel reads the messages from there and splits them into attachments like the
other mail types. Settings: [inbound](../reference/channels/ses-in.md#ses-in-in).

[`allowedSenders`](../reference/channels/ses-in.md#ses-in-in-allowedSenders) lists the sender
addresses, or whole domains written as `@partner.example`, whose mail is read; mail from anyone
else is skipped and remembered. The post-action is `delete` or `leave`. The messages come from
[`inboxPrefix`](../reference/channels/ses-in.md#ses-in-in-inboxPrefix) in the inbox bucket.

### Secrets

This type has no secret fields: Spur reads the deployment's own inbox with its own role, never
with credentials of the tenant.

### Local twin

There is no local twin yet (Q-339). The local worker does not register `ses-in`, so nothing polls
a `ses-in` channel locally, and the API's connection test refuses the `folder` setting with
`CONFIG_INVALID` ("The ses-in folder is only for local runs"). To try mail inbound offline, use the GreenMail twins of
[`imap`](#imap) and [`pop3`](#pop3): they split messages into attachments the same way.

### Under runtime aws

In this release `ses-in` does not receive mail under runtime `aws`. The `aws` worker has no inbox
bucket configured for the type, so a poll or a test fails with `CONFIG_INVALID` ("No inbox bucket
is configured for ses-in"). The inbox to come will take its prefix from the tenant and channel ids,
`t/<tenant>/inbox/<channel>/`, rather than from `inboxPrefix`. Until then use [`imap`](#imap) or
[`pop3`](#pop3) for mail in AWS. The receipt rule set and its domains are operator configuration.
