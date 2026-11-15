/**
 * The IR pipeline means what today's lowering means: for random queries over a random table, DuckDB 2.0 returns
 * the same rows for the SQL each writes, or fails the same way. Rows are compared as multisets: the generated
 * queries end unordered, so no order is promised.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import { compile } from '../src/anf/compile.ts';
import { Query } from '../src/ast/relation.ts';
import { render, type Rendered } from '../src/emit/doc.ts';
import { emit } from '../src/ir/emit.ts';
import { atBoundary } from '../src/node/engine_error.ts';
import { execute } from '../src/node/run.ts';
import { inOrder, withEngine } from './harness/engine.ts';
import { UNIFORM_TABLE, nextSeed, uniformQuery, uniformRows, type Uniformly } from './harness/uniform.ts';

/** What running SQL came to, as text that compares: its rows, sorted, or the failure it raised. */
const outcomeOf = async (connection: DuckDBConnection, rendered: Rendered): Promise<string> => {
  const executed = await execute(connection, rendered);
  switch (executed.executed) {
    case 'ok':
      return JSON.stringify(
        executed.reader
          .getRows()
          .map((row) => JSON.stringify(row))
          .toSorted(),
      );
    case 'failed':
      return `failed: ${executed.effect}`;
  }
};

/** One query, by both pipelines: what each came to, or why it wrote no SQL. */
interface Compared {
  readonly seed: number;
  readonly reference: string;
  readonly ir: string;
}

const compared = async (connection: DuckDBConnection, seed: number, query: Uniformly): Promise<Compared> => {
  if (!(query instanceof Query)) {
    return { seed, reference: 'a bare table', ir: 'a bare table' };
  }
  const reference = compile(query);
  const ir = emit(query);
  return {
    seed,
    reference: reference.result === 'ok' ? await outcomeOf(connection, render(reference.value.statement)) : `refused: ${JSON.stringify(reference.issues)}`,
    ir: ir.result === 'ok' ? await outcomeOf(connection, ir.value) : `refused: ${JSON.stringify(ir.issues)}`,
  };
};

/** The seeds of the queries compared: a chain from 1, the same on every run. */
const SEEDS = Array.from({ length: 300 }, () => 'seed' as const).reduce<{ readonly seeds: readonly number[]; readonly seed: number }>(
  (built) => ({ seeds: [...built.seeds, built.seed], seed: nextSeed(built.seed) }),
  { seeds: [], seed: 1 },
).seeds;

describe('the IR pipeline', () => {
  it("returns the rows today's lowering returns, for 300 random queries", async () => {
    const comparisons = await withEngine(async (connection) => {
      await atBoundary(connection.run(`CREATE TABLE ${UNIFORM_TABLE} (a DOUBLE, b DOUBLE, c DOUBLE); INSERT INTO ${UNIFORM_TABLE} VALUES ${uniformRows(7, 40)}`));
      return inOrder(SEEDS, (seed) => compared(connection, seed, uniformQuery(seed)));
    });
    expect({ compared: comparisons.length, differ: comparisons.filter((each) => each.reference !== each.ir) }).toEqual({ compared: 300, differ: [] });
  });
});
