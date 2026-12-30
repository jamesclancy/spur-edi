import type { TraceData, TraceNode } from '../src/lib/trace.ts';

// A mock lineage shaped like the WP-008 fixtures: inbound file, documents, translated documents
// and outbound files, with one superseded branch (a reprocessed parse and its child). As in the
// tracking store, the received file has no partners and its documents RetailCo → Acme (Q-1047).

export const RETAILCO = { id: 'p-retailco', code: 'RETAILCO', name: 'RetailCo' };
export const ACME = { id: 'p-acme', code: 'ACME', name: 'Acme' };
export const GLOBEX = { id: 'p-globex', code: 'GLOBEX', name: 'Globex' };

const at = (h: number, m = 0) =>
  `2026-12-21T${String(h).padStart(2, '0')}:${String(m).padStart(2, '0')}:00.000Z`;

export function node(
  id: string,
  seed: Pick<TraceNode, 'kind' | 'direction' | 'stage' | 'status'> & Partial<TraceNode>,
): TraceNode {
  return {
    id,
    editype: 'EDIFACT',
    messageType: 'ORDERS',
    businessRef: 'PO-4711',
    controlRef: '00000017',
    test: false,
    filename: null,
    byteSize: null,
    ackState: 'NONE',
    ackDueAt: null,
    createdAt: at(8),
    updatedAt: at(8),
    fromPartner: null,
    toPartner: null,
    route: null,
    channel: null,
    mappingVersion: null,
    run: { id: 'run-1', status: 'OK', trigger: 'EVENT' },
    error: null,
    events: [],
    ...seed,
  };
}

export const MOCK_TRACE: TraceData = {
  root: { id: 'in-file' },
  nodes: [
    node('in-file', {
      kind: 'FILE',
      direction: 'IN',
      stage: 'RECEIVED',
      status: 'OK',
      filename: 'orders-4711.edi',
      createdAt: at(8, 1),
      events: [
        { at: at(8, 1), level: 'INFO', code: null, message: 'Received' },
        { at: at(8, 30), level: 'WARN', code: 'REPROCESS', message: 'Reprocessed' },
      ],
    }),
    node('doc-old', {
      kind: 'DOCUMENT',
      direction: 'IN',
      stage: 'PARSED',
      status: 'SUPERSEDED',
      fromPartner: RETAILCO,
      toPartner: ACME,
      createdAt: at(8, 2),
      events: [{ at: at(8, 2), level: 'INFO', code: null, message: 'Parsed (old)' }],
    }),
    node('doc-old-out', {
      kind: 'DOCUMENT',
      direction: 'OUT',
      stage: 'TRANSLATED',
      status: 'SUPERSEDED',
      createdAt: at(8, 3),
      events: [{ at: at(8, 3), level: 'ERROR', code: 'SCRIPT_ERROR', message: 'Mapping failed' }],
    }),
    node('doc', {
      kind: 'DOCUMENT',
      direction: 'IN',
      stage: 'PARSED',
      status: 'OK',
      fromPartner: RETAILCO,
      toPartner: ACME,
      createdAt: at(8, 31),
      events: [{ at: at(8, 31), level: 'INFO', code: null, message: 'Parsed' }],
    }),
    node('doc-out', {
      kind: 'DOCUMENT',
      direction: 'OUT',
      stage: 'TRANSLATED',
      status: 'OK',
      editype: 'X12',
      messageType: '850',
      createdAt: at(8, 32),
      events: [{ at: at(8, 32), level: 'INFO', code: null, message: 'Translated' }],
    }),
    node('out-file', {
      kind: 'FILE',
      direction: 'OUT',
      stage: 'SENT',
      status: 'OK',
      filename: 'GLOBEX-17.edi',
      ackState: 'ACCEPTED',
      createdAt: at(8, 33),
      events: [{ at: at(8, 33), level: 'INFO', code: null, message: 'Sent' }],
    }),
  ],
  edges: [
    { parentId: 'in-file', childId: 'doc-old' },
    { parentId: 'doc-old', childId: 'doc-old-out' },
    { parentId: 'in-file', childId: 'doc' },
    { parentId: 'doc', childId: 'doc-out' },
    { parentId: 'doc-out', childId: 'out-file' },
  ],
};
