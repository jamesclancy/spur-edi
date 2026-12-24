#!/bin/sh
# Regenerates the dev-only TLS material for the local mail twins (WP-406b). DEVELOPMENT ONLY:
# the keys are committed on purpose and must never be trusted or used outside the local stack.
# Needs only the openssl command line tool. Run from any folder: sh docker/mail-tls/generate-dev-only-certs.sh
set -eu
cd "$(dirname "$0")"
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT

# Self-signed CA, 10 years.
openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 3650 \
  -subj '/O=Spur local dev-only/CN=Spur local mail twins dev-only CA' \
  -addext 'basicConstraints=critical,CA:TRUE' \
  -addext 'keyUsage=critical,keyCertSign,cRLSign' \
  -keyout "$work/ca-key.pem" -out dev-only-ca.pem

# Server pair for the twins' names, signed by the CA, 10 years.
openssl req -new -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes \
  -subj '/O=Spur local dev-only/CN=localhost' \
  -keyout dev-only-server-key.pem -out "$work/server.csr"
cat > "$work/server.ext" <<'EXT'
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature
extendedKeyUsage=serverAuth
subjectAltName=DNS:localhost,IP:127.0.0.1,DNS:mailpit,DNS:greenmail
EXT
openssl x509 -req -in "$work/server.csr" -CA dev-only-ca.pem -CAkey "$work/ca-key.pem" \
  -CAcreateserial -CAserial "$work/ca.srl" -days 3650 -extfile "$work/server.ext" -out dev-only-server.pem

# PKCS#12 keystore of the server pair for GreenMail (password in docker/compose.yaml).
openssl pkcs12 -export -inkey dev-only-server-key.pem -in dev-only-server.pem \
  -certfile dev-only-ca.pem -name greenmail \
  -passout pass:dev-only-greenmail-keystore -out dev-only-server.p12

chmod 644 dev-only-ca.pem dev-only-server.pem dev-only-server-key.pem dev-only-server.p12
