# Mail twin TLS material (dev-only)

These files are for the local twins only: the `mailpit` and `greenmail` services in `docker/compose.yaml` (WP-406b). The private key and keystore are committed on purpose, like the SFTP twin's `sftp/dev-only-host-keys/`. They are dev-only: never trust this CA, or use this key, anywhere but the local stack.

| File | What it is |
| --- | --- |
| `dev-only-ca.pem` | Self-signed CA certificate (EC P-256, 10 years). Paste it as a mail channel's `caCertificate`. |
| `dev-only-server.pem` | Server certificate signed by the CA for `localhost`, `127.0.0.1`, `mailpit` and `greenmail` (10 years). Mailpit's `MP_SMTP_TLS_CERT`. |
| `dev-only-server-key.pem` | The server certificate's private key. Mailpit's `MP_SMTP_TLS_KEY`. |
| `dev-only-server.p12` | PKCS#12 keystore of the server pair and the CA, alias `greenmail`, password `dev-only-greenmail-keystore`. GreenMail's `greenmail.tls.keystore.file`. |

Compose mounts this folder read-only at `/spur-mail-tls` in both services.

## Regenerating

`generate-dev-only-certs.sh` makes all four files with the `openssl` command line tool and nothing else; the CA's private key exists only in a temporary folder while it runs, so nothing can sign more certificates with this CA later.

```sh
sh docker/mail-tls/generate-dev-only-certs.sh
```

After regenerating, every channel that pasted the old CA needs the new `dev-only-ca.pem`.
