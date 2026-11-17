/**
 * `compile` means what the query means: for random queries over a random table, DuckDB 2.0 returns for the SQL
 * `compile` writes the rows the evaluator computes from the query itself, apart from reification, lowering and
 * DuckDB. The generated queries end unordered, so their rows are compared as multisets, a DOUBLE within a relative
 * tolerance (`pipelines.ts`). Each query's compiled form is also in the normal form (`normal.ts`).
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import { Query } from '../src/ast/relation.ts';
import { atBoundary } from '../src/node/engine_error.ts';
import { inOrder, withEngine } from './harness/engine.ts';
import { valuesOf, type Table } from './harness/evaluate.ts';
import { compared, type Compared } from './harness/pipelines.ts';
import { UNIFORM_TABLE, nextSeed, uniformQuery, uniformRows, type Uniformly } from './harness/uniform.ts';

/** One query, both ways, under the seed that made it. */
interface Seeded extends Compared {
  readonly seed: number;
}

const BARE: Compared = { reference: { ran: 'refused', issues: 'a bare table' }, ir: { ran: 'refused', issues: 'a bare table' }, agreed: true, normal: [] };

const TABLES: readonly Table[] = [{ name: UNIFORM_TABLE, rows: uniformRows(7, 40) }];

const seeded = async (connection: DuckDBConnection, seed: number, query: Uniformly): Promise<Seeded> => ({ seed, ...(query instanceof Query ? await compared(connection, query, TABLES) : BARE) });

/** The seeds of the queries compared: a chain from 1, the same on every run. */
const SEEDS = Array.from({ length: 1000 }, () => 'seed' as const).reduce<{ readonly seeds: readonly number[]; readonly seed: number }>(
  (built) => ({ seeds: [...built.seeds, built.seed], seed: nextSeed(built.seed) }),
  { seeds: [], seed: 1 },
).seeds;

describe('compile', () => {
  it('returns the rows the evaluator computes, for 1,000 random queries', async () => {
    const comparisons = await withEngine(async (connection) => {
      await atBoundary(connection.run(`CREATE TABLE ${UNIFORM_TABLE} (a DOUBLE, b DOUBLE, c DOUBLE); INSERT INTO ${UNIFORM_TABLE} VALUES ${valuesOf(uniformRows(7, 40))}`));
      return inOrder(SEEDS, (seed) => seeded(connection, seed, uniformQuery(seed)));
    });
    expect({
      compared: comparisons.length,
      differ: comparisons.filter((each) => !each.agreed),
      abnormal: comparisons.filter((each) => each.normal.length > 0).map((each) => ({ seed: each.seed, normal: each.normal })),
    }).toEqual({ compared: 1000, differ: [], abnormal: [] });
  });
});
