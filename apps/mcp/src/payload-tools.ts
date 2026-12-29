// Payload access through the MCP server (REQ-MCP-004, REQ-MCP-010, Q-957, CR-094).
//
// Payload fields carry document content: names, addresses, prices. They may be selected only by
// the operations of payload tools, which the API serves on an MCP request only when the tenant has
// turned on `mcpPayloadAccess` and the role is Operator or above (WP-839). The manifest contract
// test (test/manifest.test.ts) fails the build when any other operation selects one.

/** Schema coordinates of every payload field REQ-MCP-004 lists (WP-816 and WP-817). */
export const PAYLOAD_FIELDS = [
  'Artifact.tree',
  'Artifact.downloadUrl',
  'ParseResult.tree',
  'MappingTestCase.inputDownloadUrl',
  'MappingTestCase.expectedDownloadUrl',
  'MappingTestCaseResult.output',
  'MappingTestCaseResult.diff',
  'DryRunOutput.preview',
  'ConfigBundle.downloadUrl',
  'PresignedUpload.url',
] as const;

/** Operation names of payload tools. Empty here: WP-840 adds its operations. */
export const PAYLOAD_TOOL_OPERATIONS: ReadonlySet<string> = new Set<string>();
