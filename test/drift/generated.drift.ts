/**
 * The generated modules whose probes take too long for every unit run, derived again from DuckDB v2.0.0 and
 * compared with what is committed. A different engine, or a hand edit, fails here.
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { SLOW_MODULES } from '../../scripts/modules.ts';

describe('slow generated modules', () => {
  it('are what DuckDB v2.0.0 says, each exactly as committed', async () => {
    const pairs = await Array.fromAsync(SLOW_MODULES, async (module) => ({
      path: module.path,
      committed: await readFile(new URL(`../../${module.path}`, import.meta.url), 'utf8'),
      derived: await module.derive(),
    }));
    expect(pairs.map((pair) => ({ path: pair.path, text: pair.committed }))).toEqual(pairs.map((pair) => ({ path: pair.path, text: pair.derived })));
  });
});
