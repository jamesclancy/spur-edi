import { spurTestConfig } from '../../vitest.shared.ts';

// Section 17: 80% lines and branches for the benchmark's own code (WP-207 AC12). The child process
// entry and the command line (src/cli) run outside the test process and are not counted.
export default spurTestConfig({ coverageThreshold: 80 });
