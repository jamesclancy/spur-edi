// The parse worker's request handler (WP-835). The parser itself, which bundles `typescript`, is
// passed in by parse.worker.ts, the only console module that imports it, so the compiler loads in
// the worker's chunk when the Visual tab first opens (Q-970). Parsing evaluates nothing.
import type { MappingGraph, ParseFailure } from '@spur/mapping-graph';
import { z } from 'zod';
import { type ParseResponse, toParsed } from './visual';

const Request = z.object({ id: z.number().int(), source: z.string() });

export function handleParse(
  data: unknown,
  parse: (source: string) => MappingGraph | ParseFailure,
): ParseResponse {
  const request = Request.safeParse(data);
  if (!request.success) {
    return { id: -1, result: { ok: false, reason: 'the parser received an invalid request' } };
  }
  const { id, source } = request.data;
  try {
    return { id, result: toParsed(source, parse(source)) };
  } catch {
    // A parser bug must not take the studio down: the Visual tab says so and the Code tab works.
    return { id, result: { ok: false, reason: 'the parser failed on this script' } };
  }
}
