/**
 * One query by both pipelines: the old lowering (`src/anf/compile.ts`), which is the reference, and `compile`, the
 * IR pipeline. What each came to is its rows, in the order the query promises or sorted where it promises none;
 * the failure it raised; or why it wrote no SQL.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { compile as referenceCompile } from '../../src/anf/compile.ts';
import type { Schema } from '../../src/ast/expr.ts';
import type { Order, Query } from '../../src/ast/relation.ts';
import { render, type Rendered } from '../../src/emit/doc.ts';
import { compile } from '../../src/ir/compile.ts';
import { execute } from '../../src/node/run.ts';
import type { Effect } from '../../src/types/axes.ts';

/** What one pipeline came to: the rows, as text; the failure DuckDB raised; or why the pipeline wrote no SQL. */
export type Ran = { readonly ran: 'rows'; readonly rows: string } | { readonly ran: 'failed'; readonly effect: Effect } | { readonly ran: 'refused'; readonly issues: string };

/** Rows as text: in the order a query promises, or sorted where it promises none. */
const rowsText = (rows: readonly string[], order: Order): string => {
  switch (order) {
    case 'unordered':
      return JSON.stringify(rows.toSorted());
    case 'ordered':
    case 'limited':
      return JSON.stringify(rows);
  }
};

const ranOf = async (connection: DuckDBConnection, rendered: Rendered, order: Order): Promise<Ran> => {
  const executed = await execute(connection, rendered);
  switch (executed.executed) {
    case 'ok':
      return {
        ran: 'rows',
        rows: rowsText(
          executed.reader.getRowsJson().map((row) => JSON.stringify(row)),
          order,
        ),
      };
    case 'failed':
      return { ran: 'failed', effect: executed.effect };
  }
};

/** What one query came to by each pipeline. */
export interface Compared {
  readonly reference: Ran;
  readonly ir: Ran;
}

export const compared = async <S extends Schema, O extends Order, E extends Effect>(connection: DuckDBConnection, query: Query<S, never, O, E>): Promise<Compared> => {
  const reference = referenceCompile(query);
  const ir = compile(query);
  return {
    reference: reference.result === 'ok' ? await ranOf(connection, render(reference.value.statement), query.order) : { ran: 'refused', issues: JSON.stringify(reference.issues) },
    ir: ir.result === 'ok' ? await ranOf(connection, ir.value, query.order) : { ran: 'refused', issues: JSON.stringify(ir.issues) },
  };
};

/** Whether both pipelines came to the same thing. */
export const agreed = (both: Compared): boolean => JSON.stringify(both.reference) === JSON.stringify(both.ir);
