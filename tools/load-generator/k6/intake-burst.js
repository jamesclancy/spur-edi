// NFR-02: peak intake, 1,000 files a second for 15 minutes, no loss (staging, Q-690). The DLQ
// counts and the every-file-sent check come from `spur-load report`.
import { summary } from './lib/common.js';
import { intakeOptions, intakeSetup, sendFile } from './lib/intake.js';

export const options = intakeOptions({
  rate: 1000,
  duration: '15m',
  thresholds: { spur_files_accepted: ['rate>=1000'] },
});
export const setup = intakeSetup;
export default sendFile;
export const handleSummary = summary;
