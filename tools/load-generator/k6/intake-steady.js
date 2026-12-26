// NFR-01: sustained intake at the design rate, 10 million files a day (about 116 a second), for
// 24 hours in staging (Q-690). Locally: SPUR_K6_RATE=2 SPUR_K6_DURATION=30s.
import { summary } from './lib/common.js';
import { intakeOptions, intakeSetup, sendFile } from './lib/intake.js';

export const options = intakeOptions({
  rate: 116,
  duration: '24h',
  thresholds: { spur_files_accepted: ['rate>=115.75'] },
});
export const setup = intakeSetup;
export default sendFile;
export const handleSummary = summary;
