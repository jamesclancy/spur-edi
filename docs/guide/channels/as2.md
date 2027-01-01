# AS2 channels

## as2 {#as2}

Inbound and outbound. Use `as2` for partners who require AS2, common in retail: files travel
signed and encrypted over HTTP, and the receiver answers with a signed receipt, the MDN. Spur does
not speak AS2 itself. In AWS it uses Transfer Family: an AS2 server with agreements receives,
connectors send, and profiles hold each side's AS2 identity and certificates. The channel settings
only refer to these resources by their ids. Settings:
[inbound](../reference/channels/as2.md#as2-in),
[outbound](../reference/channels/as2.md#as2-out).

### Profiles, agreements and connectors

| Resource | Setting | Role |
| --- | --- | --- |
| Local profile | `localProfileId` | Your AS2 id and certificates. |
| Partner profile | `partnerProfileId` | The partner's AS2 id and certificates. |
| Agreement | `agreementId`, `serverId` | Inbound: which partner may send to which server, and where the files land. |
| Connector | `connectorId` | Outbound: the partner's URL and the signing, encryption and MDN options. |

These are created in Transfer Family, outside Spur; the channel only names them. Each id has the
Transfer Family form, such as `a-0123456789abcdef0` for an agreement.

```json as2 in
{
  "agreementId": "a-0123456789abcdef0",
  "serverId": "s-0123456789abcdef0",
  "localProfileId": "p-0123456789abcdef0",
  "partnerProfileId": "p-0fedcba9876543210"
}
```

```json as2 out
{
  "connectorId": "c-0123456789abcdef0",
  "localProfileId": "p-0123456789abcdef0",
  "partnerProfileId": "p-0fedcba9876543210",
  "mdnExpected": true
}
```

### Inbound

The agreement writes each received payload into the channel's inbox prefix,
`t/<tenant>/inbox/<channel>/`. When Transfer Family reports the receipt as completed, Spur receives
the file, with the AS2 ids kept on it. Partners connect to the Transfer Family endpoint's own
addresses, not to Spur's egress addresses.

### Outbound and MDNs

Each file is sent through the connector in one step. With `mdnExpected` on (the default) the
partner returns an MDN. The result arrives as a Transfer Family event and is recorded on the
outbound file: a positive MDN as an `AS2_MDN` event, a negative MDN or a failed send as a
`CHANNEL_REJECTED` error event. The file's status itself does not change. The MDN is a transport
receipt; a functional acknowledgement such as an EDIFACT `CONTRL` or an X12 `997` is a separate
document, handled by the route (see [acknowledgements](../acknowledgements.md)).

### Secrets

This type has no secret fields: the private keys and certificates live in Transfer Family, never
in Spur's settings or secret store.

### Local twin

The local twin is a folder stub that stands in for Transfer Family, under `docker/as2-stub` by
default (`SPUR_AS2_STUB_DIR`). A send writes the bytes and a `manifest.json` to
`outbox/<connectorId>/<transferId>/`, and the stub reports a synthetic MDN, positive by default.
A file dropped into `inbox/<channelId>/` is received as if a partner had sent it. The partner
simulator's BigBox persona trades through the same folders.

### Under runtime aws

The channel uses the real Transfer Family server, agreements and connectors. The connector makes
the outbound connection, so the destination policy of Spur's own connections does not apply to
it; the partner's URL is part of the connector.

A deployment can run without a Transfer Family server, to save its hourly cost; a test
environment often does. There, `as2` is not available: saving an `as2` channel is refused with
`CONFIG_INVALID` and the message "AS2 is not available in this deployment: it has no AWS Transfer
Family server", and a connection test or a send on an `as2` channel saved earlier fails with the
same error. Ask your operator which deployments have the server.
