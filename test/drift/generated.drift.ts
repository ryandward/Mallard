/**
 * The generated modules whose probes take too long for every unit run, derived again from DuckDB v2.0.0 and
 * compared with what is committed, each in a test of its own, so each has the project's whole time to run. A
 * different engine, or a hand edit, fails here.
 */
import { readFile } from 'node:fs/promises';
import { describe, expect, it } from 'vitest';
import { SLOW_MODULES } from '../../scripts/modules.ts';

describe('slow generated modules', () => {
  it.each(SLOW_MODULES)('$path is what DuckDB v2.0.0 says, exactly as committed', async (module) => {
    const committed = await readFile(new URL(`../../${module.path}`, import.meta.url), 'utf8');
    expect(committed).toEqual(await module.derive());
  });
});
