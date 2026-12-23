// WP-407, Q-050: the `as2` channel never speaks AS2 itself. Transfer Family does, behind this
// interface; packages/adapters-aws implements it with @aws-sdk/client-transfer, and the local
// stub (`LocalAs2Transport`) stands in for it offline. packages/channels imports no AWS SDK.

/** What the channel tells the transport about one send, beyond the connector and object. */
export interface As2SendHints {
  tenantId: string;
  /** The outbound file artifact. */
  artifactId: string;
  /** The rendered outbound name. Transfer Family sends the object's own name; the stub keeps it. */
  filename: string;
  /** From the channel settings; Transfer Family takes this from the connector instead. */
  mdnExpected: boolean;
}

/** The connector as `describeConnector` reports it. */
export interface As2ConnectorInfo {
  connectorId: string;
  /** False when the connector exists but is not an AS2 connector. */
  isAs2: boolean;
  /** The partner endpoint URL; never carries credentials. */
  url?: string;
}

/**
 * Transfer Family AS2 operations the channel uses. Implementations throw a `ChannelFailure`
 * (`auth` for refused access, `connect` for throttling and service errors, `rejected` for a
 * request the service refuses) or a SpurError CONFIG_INVALID for an unknown connector, so that
 * `toChannelError` maps them (REQ-CH-005).
 */
export interface As2Transport {
  /**
   * Starts a connector transfer of one stored outbound object (section 7 `out/` key) and
   * returns the transfer id. The MDN arrives later as an event (`handleAs2Event`). An abort of
   * `signal` should cancel a request that has not been accepted yet.
   */
  startSend(
    connectorId: string,
    objectKey: string,
    hints: As2SendHints,
    signal?: AbortSignal,
  ): Promise<string>;
  /** Reads the connector, for the connection test. */
  describeConnector(connectorId: string): Promise<As2ConnectorInfo>;
}
