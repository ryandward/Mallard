/**
 * Three suites: `unit` runs everything under `test/` against in-memory DuckDB in seconds; `drift` derives the
 * generated modules whose engine probes take longer again and compares them with what is committed; `e2e`
 * loads the two large CSV files in `~/Downloads` into tables, once each, and queries them.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/**/*.test.ts'], testTimeout: 120_000 } },
      { test: { name: 'drift', include: ['test/drift/**/*.drift.ts'], testTimeout: 600_000 } },
      { test: { name: 'e2e', include: ['test/e2e/**/*.e2e.ts'], testTimeout: 600_000, hookTimeout: 600_000 } },
    ],
  },
});
