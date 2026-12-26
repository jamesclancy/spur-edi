import { check } from 'k6';
import exec from 'k6/execution';
import http from 'k6/http';
import { Counter } from 'k6/metrics';
import { numberFrom, required, SUMMARY_TREND_STATS } from './common.js';

// Files posted to an `http-in` channel (REQ-CH-008) at a constant arrival rate.
//   SPUR_K6_INTAKE_URL  the channel URL, https://<api>/inbound/<tenant>/<channel>
//   SPUR_K6_API_KEY     the channel's API key (auth: apiKey)
//   SPUR_K6_RATE, SPUR_K6_DURATION, SPUR_K6_VUS  files a second, k6 duration, VUs to start with
//   SPUR_K6_SENDER, SPUR_K6_RECIPIENT  UNB identifiers (qualifier ZZ) the route knows
//   SPUR_K6_RUN_ID      names the run's files; default the start time, so reruns send new files

const accepted = new Counter('spur_files_accepted');
const refused = new Counter('spur_files_refused');

/** Scenario and thresholds; `thresholds` adds the NFR target of the script. */
export function intakeOptions(defaults) {
  const rate = numberFrom('SPUR_K6_RATE', defaults.rate);
  const vus = numberFrom('SPUR_K6_VUS', Math.max(2, Math.ceil(rate / 2)));
  return {
    scenarios: {
      intake: {
        executor: 'constant-arrival-rate',
        rate,
        timeUnit: '1s',
        duration: __ENV.SPUR_K6_DURATION || defaults.duration,
        preAllocatedVUs: vus,
        maxVUs: vus * 4,
      },
    },
    // No loss: every POST accepted, and the generator kept up with the target rate.
    thresholds: {
      http_req_failed: ['rate==0'],
      checks: ['rate==1'],
      dropped_iterations: ['count==0'],
      ...defaults.thresholds,
    },
    summaryTrendStats: SUMMARY_TREND_STATS,
  };
}

export function intakeSetup() {
  // biome-ignore lint/plugin: k6 has no Clock port; the start time only names the run's files
  return { runId: __ENV.SPUR_K6_RUN_ID || String(Date.now()) };
}

/** An EDIFACT ORDERS D96A interchange numbered `n`; all values synthetic. */
export function orders(n) {
  const from = __ENV.SPUR_K6_SENDER || 'SPURBUYER';
  const to = __ENV.SPUR_K6_RECIPIENT || 'SPURSUPPLIER';
  const ref = `K${n}`;
  return (
    `UNA:+.? 'UNB+UNOC:3+${from}:ZZ+${to}:ZZ+261221:0930+${ref}'UNH+1+ORDERS:D:96A:UN'` +
    `BGM+220+PO-${n}+9'DTM+137:20261221:102'NAD+BY+B::9'NAD+SU+S::9'LIN+1++ITEM:EN'` +
    `QTY+21:${(n % 500) + 1}'UNS+S'UNT+9+1'UNZ+1+${ref}'`
  );
}

/** One file: a POST with the run's file name as `Idempotency-Key`; 202 is accepted. */
export function sendFile(data) {
  const n = exec.scenario.iterationInTest;
  const name = `k6-${data.runId}-${n}.edi`;
  const url = `${required('SPUR_K6_INTAKE_URL')}?filename=${encodeURIComponent(name)}`;
  const response = http.post(url, orders(n), {
    headers: {
      'content-type': 'application/edifact',
      'x-spur-api-key': required('SPUR_K6_API_KEY'),
      'idempotency-key': name,
    },
    tags: { name: 'http-in' },
  });
  const ok = check(response, { 'accepted (202)': (r) => r.status === 202 });
  (ok ? accepted : refused).add(1);
}
