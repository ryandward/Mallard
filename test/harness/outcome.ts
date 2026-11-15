/**
 * What compiling and running a query came to, as plain data a test compares whole.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import type { Schema } from '../../src/ast/expr.ts';
import type { Order, Query } from '../../src/ast/relation.ts';
import { compile } from '../../src/ir/compile.ts';
import { run, type ResultSet } from '../../src/node/run.ts';
import type { Effect } from '../../src/types/axes.ts';
import { itemsOf } from '../../src/types/result.ts';

export type Outcome =
  | { readonly compiled: 'failed'; readonly issues: readonly unknown[] }
  | { readonly ran: 'ok'; readonly rows: number; readonly columns: unknown }
  | { readonly ran: 'failed'; readonly effect: Effect }
  | { readonly ran: 'broke-contract'; readonly issues: readonly unknown[] };

export const outcomeOf = async <R extends Schema, O extends Order, E extends Effect>(
  connection: DuckDBConnection,
  query: Query<R, never, O, E>,
  read: (result: ResultSet<R>) => unknown,
): Promise<Outcome> => {
  const compiled = compile(query);
  switch (compiled.result) {
    case 'failed':
      return { compiled: 'failed', issues: itemsOf(compiled.issues) };
    case 'ok': {
      const ran = await run(connection, compiled.value);
      switch (ran.ran) {
        case 'ok':
          return { ran: 'ok', rows: ran.result.rows, columns: read(ran.result) };
        case 'failed':
          return { ran: 'failed', effect: ran.effect };
        case 'broke-contract':
          return { ran: 'broke-contract', issues: itemsOf(ran.issues) };
      }
    }
  }
};

/** The SQL a query compiles to and the value bound to each `$n` in it, n-th, or its compile issues. */
export const sqlOf = <R extends Schema, O extends Order, E extends Effect>(query: Query<R, never, O, E>): unknown => {
  const compiled = compile(query);
  switch (compiled.result) {
    case 'failed':
      return { compiled: 'failed', issues: itemsOf(compiled.issues) };
    case 'ok':
      return { sql: compiled.value.sql, values: compiled.value.params.map((bound) => bound.value) };
  }
};
