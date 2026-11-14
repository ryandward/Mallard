/**
 * Two suites: `unit` runs everything under `test/` against in-memory DuckDB in seconds; `e2e` reads the two
 * large CSV files in `~/Downloads`, where DuckDB's sniffer alone takes about twenty seconds a query.
 */
import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    projects: [
      { test: { name: 'unit', include: ['test/**/*.test.ts'], testTimeout: 120_000 } },
      { test: { name: 'e2e', include: ['test/e2e/**/*.e2e.ts'], testTimeout: 600_000, hookTimeout: 600_000 } },
    ],
  },
});
