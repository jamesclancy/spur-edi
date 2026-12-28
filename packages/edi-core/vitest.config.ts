import { mergeConfig } from 'vitest/config';
import { spurTestConfig } from '../../vitest.shared.ts';

const full = { lines: 100, branches: 100, functions: 100, statements: 100 };

// Section 17: edi-core needs 90% lines and branches. Section 18 (WP-101 AC3): the path and
// field-address parsers (and their shared scanner) need 100% coverage, enforced per file.
export default mergeConfig(spurTestConfig({ coverageThreshold: 90 }), {
  test: {
    coverage: {
      thresholds: {
        'src/path/parse.ts': full,
        'src/path/field-address.ts': full,
        'src/path/scanner.ts': full,
        // Section 18 (WP-106 AC7): 90% lines and branches for the JSON codec module.
        'src/codecs/json/**': { lines: 90, branches: 90 },
        // Section 18 (WP-104 AC7): 90% lines and branches for the CSV codec module.
        'src/codecs/csv/**': { lines: 90, branches: 90 },
        // Section 18 (WP-105 AC7): 90% lines and branches for the fixed-width codec module.
        'src/codecs/fixed/**': { lines: 90, branches: 90 },
        // Section 18 (WP-109 AC9): 90% lines and branches for the X12 codec module.
        'src/codecs/x12/**': { lines: 90, branches: 90 },
        // Section 18 (WP-107 AC8): 90% lines and branches for the XML codec module.
        'src/codecs/xml/**': { lines: 90, branches: 90 },
        // Section 18 (WP-108 AC9): 90% lines and branches for the EDIFACT codec module.
        'src/codecs/edifact/**': { lines: 90, branches: 90 },
        // WP-702: the same bar for the TRADACOMS codec module.
        'src/codecs/tradacoms/**': { lines: 90, branches: 90 },
        // WP-705: the same bar for the xlsx codec module.
        'src/codecs/xlsx/**': { lines: 90, branches: 90 },
      },
    },
  },
});
