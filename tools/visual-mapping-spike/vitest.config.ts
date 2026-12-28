import { spurTestConfig } from '../../vitest.shared.ts';

// Section 17: 80% for the converters (src/*.ts). The React Flow page (src/ui, .tsx) runs only
// under `pnpm dev` and is not counted.
export default spurTestConfig({ coverageThreshold: 80 });
