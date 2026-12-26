// Shared by the WP-608 k6 scripts. k6 runs from its pinned container image (section 5); these
// files are not part of the TypeScript build.

/** An environment variable, or a clear error naming it (never its value). */
export function required(name) {
  const value = __ENV[name];
  if (value === undefined || value === '') throw new Error(`Set ${name}`);
  return value;
}

export const numberFrom = (name, fallback) => Number(__ENV[name] || fallback);

/** Trend statistics in the summary: p50, p95 and p99 for the report (spur-load report). */
export const SUMMARY_TREND_STATS = ['avg', 'min', 'med', 'max', 'p(50)', 'p(95)', 'p(99)'];

/**
 * The end-of-test summary as JSON: to the file SPUR_K6_SUMMARY names, else one stdout line
 * `SPUR_K6_SUMMARY <json>` (the integration tests read it from the container log).
 */
export function summary(data) {
  const json = JSON.stringify(data);
  const path = __ENV.SPUR_K6_SUMMARY;
  if (path) return { [path]: json, stdout: `summary written to ${path}\n` };
  return { stdout: `SPUR_K6_SUMMARY ${json}\n` };
}
