/**
 * One query two ways: `compile`, run on DuckDB, and the evaluator (`evaluate.ts`), which is the reference. What
 * each came to is its rows; the failure it raised; or why it has none.
 *
 * Rows are compared by column name. A DOUBLE agrees within a relative tolerance, and every other type exactly:
 * DuckDB adds up a sum in an order of its own, which need not be the evaluator's, and a sum of values binary
 * floating point does not hold exactly can differ in its last places. The tolerance is measured against the
 * larger of the two values and 1, so values near zero are held to an absolute tolerance instead. The rows of a
 * query in no order agree as a multiset, each matched to a row that agrees with it; those of an ordered query, in
 * order.
 */
import type { DuckDBConnection, DuckDBValue } from '@duckdb/node-api';
import type { Holder, Schema } from '../../src/ast/expr.ts';
import type { Order, Query } from '../../src/ast/relation.ts';
import { compile, type Statement } from '../../src/ir/compile.ts';
import { execute } from '../../src/node/run.ts';
import type { Effect } from '../../src/types/axes.ts';
import type { AnyColumnType } from '../../src/types/column.ts';
import { typeKey } from '../../src/types/duck_type.ts';
import { gather } from '../../src/types/result.ts';
import { evaluate, type Row, type Table, type Unevaluated, type Value } from './evaluate.ts';
import { normalIssues, type NormalIssue } from './normal.ts';

/** A value as either way gives it: NULL, a number, an integer of 64 or 128 bits, text, a truth value, or anything else as its text. */
type Cell =
  | { readonly cell: 'null' }
  | { readonly cell: 'number'; readonly value: number }
  | { readonly cell: 'integer'; readonly value: bigint }
  | { readonly cell: 'text'; readonly value: string }
  | { readonly cell: 'truth'; readonly value: boolean }
  | { readonly cell: 'other'; readonly text: string };

/** A row, by column name. */
type CellRow = ReadonlyMap<string, Cell>;

/** What one way came to: its rows; the failure it raised; or why it has none. */
export type Ran = { readonly ran: 'rows'; readonly rows: readonly CellRow[] } | { readonly ran: 'failed'; readonly effect: Effect } | { readonly ran: 'refused'; readonly issues: string };

const NULL_CELL: Cell = { cell: 'null' };

/** A value DuckDB's client gives, other than NULL. */
const cellOfDuck = (value: NonNullable<DuckDBValue>): Cell => {
  switch (typeof value) {
    case 'number':
      return { cell: 'number', value };
    case 'bigint':
      return { cell: 'integer', value };
    case 'string':
      return { cell: 'text', value };
    case 'boolean':
      return { cell: 'truth', value };
    default:
      return { cell: 'other', text: String(value) };
  }
};

/** A value the evaluator computes. */
const cellOfValue = (value: Value): Cell => {
  switch (typeof value) {
    case 'number':
      return { cell: 'number', value };
    case 'bigint':
      return { cell: 'integer', value };
    case 'string':
      return { cell: 'text', value };
    case 'boolean':
      return { cell: 'truth', value };
    case 'symbol':
      return NULL_CELL;
  }
};

const ranOf = async (connection: DuckDBConnection, statement: Statement): Promise<Ran> => {
  const executed = await execute(connection, statement);
  switch (executed.executed) {
    case 'ok':
      return {
        ran: 'rows',
        rows: executed.reader.getRowObjects().map((record) => new Map(Object.entries(record).map(([name, value]): readonly [string, Cell] => [name, value === null ? NULL_CELL : cellOfDuck(value)]))),
      };
    case 'failed':
      return { ran: 'failed', effect: executed.effect };
  }
};

const unevaluatedRan = (unevaluated: Unevaluated): Ran => {
  switch (unevaluated.unevaluated) {
    case 'failed':
      return { ran: 'failed', effect: unevaluated.effect };
    case 'unbound':
      return { ran: 'refused', issues: `the evaluator found no column ${unevaluated.column}` };
    case 'unsupported':
      return { ran: 'refused', issues: `the evaluator does not evaluate ${unevaluated.what}` };
  }
};

const evaluatedRows = (rows: readonly Row[]): Ran => ({ ran: 'rows', rows: rows.map((row) => new Map([...row].map(([name, value]): readonly [string, Cell] => [name, cellOfValue(value)]))) });

/** How much two DOUBLEs may differ, relative to the larger of them and 1. */
const TOLERANCE = 1e-9;

/** How a column's values are compared: a DOUBLE or a FLOAT within the tolerance, any other type exactly. */
type Comparison = 'tolerant' | 'exact';

/** The comparison each column of a query's output takes, by name. */
const comparisonsOf = (output: { readonly [name: string]: Holder<AnyColumnType> }): ReadonlyMap<string, Comparison> =>
  new Map(
    Object.entries(output).map(([name, holder]): readonly [string, Comparison] => {
      switch (typeKey(holder.column.type)) {
        case 'DOUBLE':
        case 'FLOAT':
          return [name, 'tolerant'];
        default:
          return [name, 'exact'];
      }
    }),
  );

/** A column's comparison; a column the output does not have has none, and agrees with nothing. */
const comparisonIn = (comparisons: ReadonlyMap<string, Comparison>, name: string): Comparison | 'unknown' => {
  const comparison = comparisons.get(name);
  return comparison === undefined ? 'unknown' : comparison;
};

/** A row's value in a column, where it has that column. */
type Found = { readonly found: 'yes'; readonly cell: Cell } | { readonly found: 'no' };

const cellIn = (row: CellRow, name: string): Found => {
  const cell = row.get(name);
  return cell === undefined ? { found: 'no' } : { found: 'yes', cell };
};

const numbersAgree = (left: number, right: number, comparison: Comparison | 'unknown'): boolean => {
  switch (comparison) {
    case 'tolerant':
      return left === right || Math.abs(left - right) <= TOLERANCE * Math.max(1, Math.abs(left), Math.abs(right));
    case 'exact':
      return left === right;
    case 'unknown':
      return false;
  }
};

const cellsAgree = (left: Cell, right: Cell, comparison: Comparison | 'unknown'): boolean => {
  switch (left.cell) {
    case 'null':
      return right.cell === 'null';
    case 'number':
      return right.cell === 'number' && numbersAgree(left.value, right.value, comparison);
    case 'integer':
      return right.cell === 'integer' && left.value === right.value;
    case 'text':
      return right.cell === 'text' && left.value === right.value;
    case 'truth':
      return right.cell === 'truth' && left.value === right.value;
    case 'other':
      return right.cell === 'other' && left.text === right.text;
  }
};

/** Whether two rows agree: the same columns, each value agreeing with the other's in the same column. */
const rowsAgree = (left: CellRow, right: CellRow, comparisons: ReadonlyMap<string, Comparison>): boolean =>
  left.size === right.size &&
  [...left].every(([name, cell]) => {
    const other = cellIn(right, name);
    switch (other.found) {
      case 'no':
        return false;
      case 'yes':
        return cellsAgree(cell, other.cell, comparisonIn(comparisons, name));
    }
  });

/** Matching one list of rows against another: the rows not matched yet, or a row that matched none. */
type Matching = { readonly matching: 'so-far'; readonly unmatched: readonly CellRow[] } | { readonly matching: 'failed' };

/** A row matched to a row of the other list that agrees with it, in any order. */
const asMultiset = (sofar: Matching, row: CellRow, comparisons: ReadonlyMap<string, Comparison>): Matching => {
  switch (sofar.matching) {
    case 'failed':
      return sofar;
    case 'so-far': {
      const match = gather(sofar.unmatched.filter((candidate) => rowsAgree(candidate, row, comparisons)));
      switch (match.gathered) {
        case 'none':
          return { matching: 'failed' };
        case 'some':
          return { matching: 'so-far', unmatched: sofar.unmatched.filter((candidate) => candidate !== match.items.first) };
      }
    }
  }
};

/** A row matched to the next row of the other list. */
const inOrder = (sofar: Matching, row: CellRow, comparisons: ReadonlyMap<string, Comparison>): Matching => {
  switch (sofar.matching) {
    case 'failed':
      return sofar;
    case 'so-far': {
      const next = gather(sofar.unmatched);
      switch (next.gathered) {
        case 'none':
          return { matching: 'failed' };
        case 'some':
          return rowsAgree(next.items.first, row, comparisons) ? { matching: 'so-far', unmatched: next.items.rest } : { matching: 'failed' };
      }
    }
  }
};

const MATCHERS: { readonly [O in Order]: (sofar: Matching, row: CellRow, comparisons: ReadonlyMap<string, Comparison>) => Matching } = {
  unordered: asMultiset,
  ordered: inOrder,
  limited: inOrder,
};

const rowListsAgree = (reference: readonly CellRow[], ir: readonly CellRow[], order: Order, comparisons: ReadonlyMap<string, Comparison>): boolean => {
  const matched = ir.reduce<Matching>((sofar, row) => MATCHERS[order](sofar, row, comparisons), { matching: 'so-far', unmatched: reference });
  switch (matched.matching) {
    case 'failed':
      return false;
    case 'so-far':
      return matched.unmatched.length === 0;
  }
};

const ransAgree = (reference: Ran, ir: Ran, order: Order, comparisons: ReadonlyMap<string, Comparison>): boolean => {
  switch (reference.ran) {
    case 'rows':
      return ir.ran === 'rows' && rowListsAgree(reference.rows, ir.rows, order, comparisons);
    case 'failed':
      return ir.ran === 'failed' && ir.effect === reference.effect;
    case 'refused':
      return ir.ran === 'refused' && ir.issues === reference.issues;
  }
};

/** What one query came to each way, the evaluator's being the reference, whether the two agree, and each clause of the normal form its compiled form breaks. */
export interface Compared {
  readonly reference: Ran;
  readonly ir: Ran;
  readonly agreed: boolean;
  readonly normal: readonly NormalIssue[];
}

export const compared = async <S extends Schema, O extends Order, E extends Effect>(connection: DuckDBConnection, query: Query<S, never, O, E>, tables: readonly Table[]): Promise<Compared> => {
  const evaluated = evaluate(query, tables);
  const compiled = compile(query);
  const reference = evaluated.result === 'ok' ? evaluatedRows(evaluated.value) : unevaluatedRan(evaluated.issues.first);
  const ir: Ran = compiled.result === 'ok' ? await ranOf(connection, compiled.value) : { ran: 'refused', issues: JSON.stringify(compiled.issues) };
  return { reference, ir, agreed: ransAgree(reference, ir, query.order, comparisonsOf(query.output)), normal: await normalIssues(connection, query) };
};
