// A demo route input without the mapping compiler: the sample grammars as YAML and JSON objects,
// and a stand-in for the compiled mapping (this package never runs it).
import { readFileSync } from 'node:fs';
import { parse } from 'yaml';
import type { DemoGrammar, DemoRouteInput } from '../src/dev-seed.ts';

const pack = (path: string): DemoGrammar => {
  const text = readFileSync(
    new URL(`../../grammar-packs/samples/${path}`, import.meta.url),
    'utf8',
  );
  const body = (path.endsWith('.json') ? JSON.parse(text) : parse(text)) as DemoGrammar['body'];
  const { editype, messageType, version } = body as {
    editype: string;
    messageType: string;
    version: number;
  };
  return { editype, messageType, version, body };
};

export function demoInput(folder = '/tmp/spur-demo'): DemoRouteInput {
  return {
    inboundFolder: `${folder}/inbound`,
    outboundFolder: `${folder}/outbound`,
    grammars: {
      orders: pack('edifact/ORDERS_D96A.sample.yaml'),
      order: pack('json/acme_order_v1.sample.json'),
    },
    mapping: {
      source: 'export default {};',
      compiledJs: 'module.exports = {};',
      sourceMap: null,
      sdkVersion: '1.0.0',
      sourceHash: 'a'.repeat(64),
    },
  };
}
