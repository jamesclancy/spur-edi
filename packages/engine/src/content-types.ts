import type { Editype } from '@spur/domain';

const CONTENT_TYPES: Partial<Record<Editype, string>> = {
  x12: 'application/edi-x12',
  edifact: 'application/edifact',
  xml: 'application/xml',
  json: 'application/json',
  csv: 'text/csv',
};

/** The content type of an outbound file. */
export const contentTypeOf = (editype: Editype | undefined): string =>
  (editype && CONTENT_TYPES[editype]) ?? 'application/octet-stream';
