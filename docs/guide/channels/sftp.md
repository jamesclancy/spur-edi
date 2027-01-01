# SFTP channels

Two types use SFTP. With `sftp`, Spur connects to the partner's server, polls a folder and uploads
files. With `sftp-server`, the partner connects to Spur.

## sftp {#sftp}

Inbound and outbound. Use `sftp` when the partner runs an SFTP server and gives you an account on
it. This is the most common setup with larger partners. Settings:
[inbound](../reference/channels/sftp.md#sftp-in),
[outbound](../reference/channels/sftp.md#sftp-out),
[secrets](../reference/channels/sftp.md#sftp-secrets).

### Typical setups

- Inbound: `host`, `username`, `hostKeys` and `inboundPath`. Spur polls the folder on the channel
  schedule; subfolders are not read. The partner usually expects `postAction: "delete"` or
  `"move"`; the default `leave` keeps the file and remembers it.
- Outbound: the same connection fields and `outboundPath`. Each file is uploaded under a
  temporary name and renamed when it is complete. If the server refuses renames, turn
  `supportsRename` off and the file is written under its final name at once.

```json sftp in
{
  "host": "sftp.partner.example",
  "username": "acme-edi",
  "hostKeys": ["SHA256:Ex4mpleHostKeyFingerprintNotARealKeyAbCdEfG"],
  "inboundPath": "/outbox",
  "include": { "kind": "glob", "pattern": "*.edi" },
  "postAction": "move",
  "moveTo": "/outbox/collected"
}
```

```json sftp out
{
  "host": "sftp.partner.example",
  "username": "acme-edi",
  "hostKeys": ["SHA256:Ex4mpleHostKeyFingerprintNotARealKeyAbCdEfG"],
  "outboundPath": "/inbox"
}
```

### Host key pinning

The server's host key is pinned: [`hostKeys`](../reference/channels/sftp.md#sftp-in-hostKeys)
holds 1 to 16 SHA-256 fingerprints in the OpenSSH form `SHA256:` followed by 43 base64
characters. The key the server presents is checked during the key exchange, before any password
or key is sent. A key that matches no pin fails with `CHANNEL_AUTH`, in a poll, a send and a
connection test alike. Ask the partner for the fingerprint over a channel you trust, or read it
with `ssh-keyscan` and `ssh-keygen -lf` and confirm it with them. List both the old and the new
fingerprint while a partner rotates its key.

### Secrets

An Admin sets either `password`, or `privateKey` (an OpenSSH private key) with its `passphrase`
if the key has one. The partner adds the matching public key to the account.

### Local twin

The local twin is the `atmoz/sftp` server of the Compose stack, on `localhost` port 2222, with the
user `spur`, the password `dev-only-sftp` and the folder `upload`. Its host keys are committed in
`docker/sftp/dev-only-host-keys`; pin
`SHA256:9PuOhIvr5IGXbGYxY9E8XP/VutZtzGFLqYZA6Qk92aM` (ed25519). The partner simulator uses the
same server for the RetailCo persona.

```json sftp in
{
  "host": "localhost",
  "port": 2222,
  "username": "spur",
  "hostKeys": ["SHA256:9PuOhIvr5IGXbGYxY9E8XP/VutZtzGFLqYZA6Qk92aM"],
  "inboundPath": "/upload",
  "minAgeSeconds": 0
}
```

### Under runtime aws

The connection runs from a function inside the deployment's network and leaves through the NAT
gateways, so the partner sees the egress addresses listed on the Channels screen. The destination
policy applies: `host` must resolve to a public address (see
[allowed destinations](index.md#destinations)).

## sftp-server {#sftp-server}

Inbound only. Use `sftp-server` when the partner wants to push files to you over SFTP rather than
give you an account on its server. In AWS a deployment with a Transfer Family server offers SFTP
on it (a deployment can leave the server out to save cost, and then has no SFTP push), and each
partner user's home directory sits under its channel's inbox prefix,
`t/<tenant>/inbox/<channel>/`. An upload lands there and is received at once by an S3 event, with
the partner's file name. Partners connect to the Transfer Family endpoint's own Elastic IPs, on
port 22, from the networks the operator allows.

This release does not register an adapter for `sftp-server`, so it has no settings reference
page, and the console and the API refuse it as an unknown channel type. Transfer Family users are
operator configuration, not channel settings. Until the type can be configured, use
[`as2`](as2.md#as2), [`http-in`](http.md#http-in) or a partner-writable [`s3`](s3.md#s3) bucket
for partners who push.

### Secrets

The type has no secret fields in Spur: the partner's SSH public key is part of the Transfer
Family user.

### Local twin

There is no local twin yet. Section 11 plans the `atmoz/sftp` server with a watched shared
volume; until then, the [`localdir`](localdir.md#localdir) type stands in for files that a partner
pushes.
