/**
 * One query two ways: `compile`, run on DuckDB, and the evaluator (`evaluate.ts`), which is the reference. What
 * each came to is its rows, in the order the query promises or sorted where it promises none; the failure it
 * raised; or why it has no rows.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import type { Schema } from '../../src/ast/expr.ts';
import type { Order, Query } from '../../src/ast/relation.ts';
import { compile, type Statement } from '../../src/ir/compile.ts';
import { execute } from '../../src/node/run.ts';
import type { Effect } from '../../src/types/axes.ts';
import { evaluate, type Table, type Unevaluated } from './evaluate.ts';

/** What one way came to: the rows, as text; the failure it raised; or why it has none. */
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

const ranOf = async (connection: DuckDBConnection, statement: Statement, order: Order): Promise<Ran> => {
  const executed = await execute(connection, statement);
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

const unevaluatedText = (unevaluated: Unevaluated): Ran => {
  switch (unevaluated.unevaluated) {
    case 'failed':
      return { ran: 'failed', effect: unevaluated.effect };
    case 'unbound':
      return { ran: 'refused', issues: `the evaluator found no column ${unevaluated.column}` };
    case 'unsupported':
      return { ran: 'refused', issues: `the evaluator does not evaluate ${unevaluated.what}` };
  }
};

/** What one query came to by each way: the evaluator's, the reference, and `compile`'s. */
export interface Compared {
  readonly reference: Ran;
  readonly ir: Ran;
}

export const compared = async <S extends Schema, O extends Order, E extends Effect>(connection: DuckDBConnection, query: Query<S, never, O, E>, tables: readonly Table[]): Promise<Compared> => {
  const reference = evaluate(query, tables);
  const ir = compile(query);
  return {
    reference: reference.result === 'ok' ? { ran: 'rows', rows: rowsText(reference.value, query.order) } : unevaluatedText(reference.issues.first),
    ir: ir.result === 'ok' ? await ranOf(connection, ir.value, query.order) : { ran: 'refused', issues: JSON.stringify(ir.issues) },
  };
};

/** Whether both ways came to the same thing. */
export const agreed = (both: Compared): boolean => JSON.stringify(both.reference) === JSON.stringify(both.ir);
