# FTP and FTPS

`ftp` and `ftps` connect to a partner's FTP server, poll a folder and upload files. They share
their settings; `ftps` adds TLS. Both always use passive mode: Spur opens every data connection,
and active mode is not offered.

## ftp {#ftp}

Inbound and outbound. Use `ftp` only for a partner that offers nothing better: plain FTP sends the
password and the files in clear text. Prefer [`ftps`](#ftps) or [`sftp`](sftp.md#sftp) wherever
the partner supports them. Settings: [inbound](../reference/channels/ftp.md#ftp-in),
[outbound](../reference/channels/ftp.md#ftp-out),
[secrets](../reference/channels/ftp.md#ftp-secrets).

### Typical setups

- Inbound: `host`, `username` and `inboundPath`; subfolders are not read. Set `postAction` to what
  the partner expects once a file is collected.
- Outbound: `host`, `username` and `outboundPath`. Each file is uploaded under a temporary name
  and renamed when it is complete; turn `supportsRename` off for a server that refuses renames.

```json ftp in
{
  "host": "ftp.partner.example",
  "username": "acme",
  "inboundPath": "/out",
  "postAction": "delete"
}
```

### Passive mode and data connections

Spur asks for a data connection with `EPSV` and falls back to `PASV`. The data connection always
goes to the address of the control connection, which has passed the destination check. If a
server's `PASV` answer names another address, such as a private address behind its NAT, that
address is ignored and the event is logged. This keeps a server from steering Spur to an internal
host (see [allowed destinations](index.md#destinations)).

### Secrets

An Admin sets `password`, the password of the FTP account.

### Local twin

The local twin is the `pure-ftpd` server of the Compose stack, on `localhost` port 2121 with
passive ports 30000 to 30009, the user `spur` and the password `dev-only-ftp`. It accepts plain
FTP and explicit FTPS.

```json ftp out
{
  "host": "localhost",
  "port": 2121,
  "username": "spur",
  "outboundPath": "/"
}
```

### Under runtime aws

The connection leaves through the NAT gateways, so the partner sees the egress addresses listed
on the Channels screen. `host` must resolve to a public address, and so must every data
connection.

## ftps {#ftps}

Inbound and outbound, FTP over TLS. Settings: [inbound](../reference/channels/ftps.md#ftps-in),
[outbound](../reference/channels/ftps.md#ftps-out),
[secrets](../reference/channels/ftps.md#ftps-secrets).

### Explicit and implicit TLS

[`tlsMode`](../reference/channels/ftps.md#ftps-in-tlsMode) is required:

- `explicit`: Spur connects to the control port (21 unless `port` says otherwise) and upgrades the
  connection with `AUTH TLS` before it signs in. This is the common form.
- `implicit`: the connection is TLS from the first byte, usually on port 990, which is the default
  for this mode.

Either way the data connections are TLS too (`PBSZ 0`, `PROT P`), TLS 1.2 is the lowest version
accepted (`minTlsVersion` can raise it to TLS 1.3), and the certificate is validated against the
configured host name.

### Certificates and pinning

The server certificate must chain to a trusted root. For a partner with a private certificate
authority, put its PEM CA certificate in
[`caCertificate`](../reference/channels/ftps.md#ftps-in-caCertificate); it is a public value, not
a secret. Optionally pin the certificate as well:
[`certificateFingerprints`](../reference/channels/ftps.md#ftps-in-certificateFingerprints) takes 1
to 10 SHA-256 fingerprints, 64 hex digits, plain or in colon-separated pairs. When pins are set,
a certificate that validates but matches no pin fails with `CHANNEL_AUTH`, on the control and on
every data connection.

```json ftps out
{
  "host": "ftps.partner.example",
  "username": "acme",
  "tlsMode": "explicit",
  "outboundPath": "/in",
  "certificateFingerprints": [
    "0123456789abcdef0123456789abcdef0123456789abcdef0123456789abcdef"
  ]
}
```

### Secrets

An Admin sets `password`, the password of the FTP account.

### Local twin

The same `pure-ftpd` twin as `ftp`, with `tlsMode: "explicit"` on port 2121. It creates a
self-signed `dev-only` certificate for `localhost` when it starts, so put that certificate in
`caCertificate` (for example from `openssl s_client -starttls ftp -connect localhost:2121`). The
twin does not offer implicit TLS.

### Under runtime aws

As for `ftp`: the connection leaves through the NAT gateways and every address is checked.
