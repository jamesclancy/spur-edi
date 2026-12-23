import type { As2Transport } from '@spur/channels';

/**
 * Key of the copy an AS2 send transfers (Q-134): Transfer Family names the payload after the
 * key's last segment. The copy is a sibling of the stored object, not below it, because a folder
 * store cannot hold a file and a folder of the same name.
 */
export function as2ObjectKey(objectKey: string, filename: string): string {
  const cut = objectKey.lastIndexOf('/') + 1;
  return `${objectKey.slice(0, cut)}as2/${objectKey.slice(cut)}/${filename}`;
}

/**
 * Makes an AS2 transport send the copy the deliver stage stored under the rendered name. The
 * worker wraps the transport it gives to `registerAs2Channel`.
 *
 * MDN events name the copy; `parseOutboundKey` in packages/channels reads the file artifact id
 * from its key (Q-264).
 */
export function withAs2ObjectNames(transport: As2Transport): As2Transport {
  return {
    startSend: (connectorId, objectKey, hints) =>
      transport.startSend(connectorId, as2ObjectKey(objectKey, hints.filename), hints),
    describeConnector: (connectorId) => transport.describeConnector(connectorId),
  };
}
