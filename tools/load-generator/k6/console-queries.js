// NFR-04: the console's filtered lists, text search and stats over 90 days of a seeded index
// (`spur-load seed-index`), as persisted documents with an API key (REQ-API-006).
//   SPUR_K6_API_URL   https://<api>/graphql
//   SPUR_K6_API_KEY   an API key of the seeded tenant
//   SPUR_K6_MANIFEST  the persisted-document manifest the API loads (the web build's)
//   SPUR_K6_LIST_OP, SPUR_K6_SEARCH_OP, SPUR_K6_STATS_OP  operation names (default ArtifactList,
//                     PaletteArtifacts, Dashboard)
//   SPUR_K6_RATE, SPUR_K6_DURATION, SPUR_K6_DAYS, SPUR_K6_END  queries a second, duration, window
import { check } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { numberFrom, required, SUMMARY_TREND_STATS, summary } from './lib/common.js';

const manifest = JSON.parse(open(required('SPUR_K6_MANIFEST')));

/** The manifest id of the operation named `op`; the script never sends document text. */
function documentId(op) {
  const pattern = new RegExp(`^\\s*query\\s+${op}\\b`);
  for (const [id, text] of Object.entries(manifest)) {
    if (pattern.test(text)) return id.startsWith('sha256:') ? id : `sha256:${id}`;
  }
  throw new Error(`The manifest has no query ${op}`);
}

const DOCUMENTS = {
  list: documentId(__ENV.SPUR_K6_LIST_OP || 'ArtifactList'),
  search: documentId(__ENV.SPUR_K6_SEARCH_OP || 'PaletteArtifacts'),
  stats: documentId(__ENV.SPUR_K6_STATS_OP || 'Dashboard'),
};
const rate = numberFrom('SPUR_K6_RATE', 20);

export const options = {
  scenarios: {
    queries: {
      executor: 'constant-arrival-rate',
      rate,
      timeUnit: '1s',
      duration: __ENV.SPUR_K6_DURATION || '10m',
      preAllocatedVUs: Math.max(2, rate),
      maxVUs: Math.max(8, rate * 4),
    },
  },
  thresholds: {
    'http_req_duration{query:list}': ['p(95)<500'],
    'http_req_duration{query:search}': ['p(95)<500'],
    // No target for stats; the threshold makes k6 report the tagged trend.
    'http_req_duration{query:stats}': ['max>=0'],
    http_req_failed: ['rate==0'],
    checks: ['rate==1'],
  },
  summaryTrendStats: SUMMARY_TREND_STATS,
};

export function setup() {
  // biome-ignore lint/plugin: k6 has no Clock port; the window ends now unless SPUR_K6_END is set
  const end = __ENV.SPUR_K6_END ? Date.parse(__ENV.SPUR_K6_END) : Date.now();
  const from = end - numberFrom('SPUR_K6_DAYS', 90) * 86_400_000;
  return { from: new Date(from).toISOString(), to: new Date(end).toISOString() };
}

const MESSAGE_TYPES = ['ORDERS', 'INVOIC', 'DESADV', '850', '810', '856'];
const FILTERS = [
  { status: ['ERROR'] },
  { kind: 'FILE', direction: 'IN' },
  { kind: 'DOCUMENT', status: ['OK'] },
  { direction: 'OUT', ackState: ['OVERDUE'] },
];
const pick = (items) => items[Math.floor(Math.random() * items.length)];

/** Six filtered lists, three searches and one stats query in every ten. */
function request(n, window) {
  const slot = n % 10;
  if (slot < 6) {
    const filter = {
      ...window,
      ...(slot % 2 ? pick(FILTERS) : { messageType: pick(MESSAGE_TYPES) }),
    };
    return ['list', { filter, first: 50 }];
  }
  if (slot < 9) {
    const ref = String(Math.floor(Math.random() * 10_000_000)).padStart(7, '0');
    return ['search', { q: `PO-${ref}`, ...window }];
  }
  return ['stats', { ...window, bucket: 'DAY' }];
}

export default function (window) {
  const [query, variables] = request(exec.scenario.iterationInTest, window);
  const response = http.post(
    required('SPUR_K6_API_URL'),
    JSON.stringify({ documentId: DOCUMENTS[query], variables }),
    {
      headers: {
        'content-type': 'application/json',
        authorization: `Bearer ${required('SPUR_K6_API_KEY')}`,
      },
      tags: { query, name: query },
    },
  );
  check(response, {
    'answered without errors': (r) => r.status === 200 && r.json('errors') === undefined,
  });
}

export const handleSummary = summary;
