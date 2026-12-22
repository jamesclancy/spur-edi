import { spurTestConfig } from '../../vitest.shared.ts';

// Section 17: 80% lines and branches for the importer's own code (WP-111 AC8).
export default spurTestConfig({ coverageThreshold: 80 });
