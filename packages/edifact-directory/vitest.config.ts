import { spurTestConfig } from '../../vitest.shared.ts';

// Section 17: 80% lines and branches; the parser tests moved here from tools/edifact-importer.
export default spurTestConfig({ coverageThreshold: 80 });
