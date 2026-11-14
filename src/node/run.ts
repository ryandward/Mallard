/**
 * Running a compiled query on the DuckDB client, and reading what it returns. Before any value is read, the
 * result is held to its contract: its column names, in order, and their types must be the query's. A value
 * is parsed when its column is read, by the column's own parser, so the static type of what comes back is
 * the type of the query that produced it.
 *
 * A failure DuckDB reports is recognized by its class. One the query's effects declare comes back as that
 * effect; one they do not is a broken contract, named as such; any other failure propagates.
 */
import {
  BIGINT,
  BOOLEAN,
  DOUBLE,
  FLOAT,
  HUGEINT,
  INTEGER,
  SMALLINT,
  TINYINT,
  UBIGINT,
  UHUGEINT,
  UINTEGER,
  USMALLINT,
  UTINYINT,
  VARCHAR,
  type DuckDBConnection,
  type DuckDBResultReader,
  type DuckDBType,
  type DuckDBValue,
} from '@duckdb/node-api';
import type { Compiled } from '../anf/compile.ts';
import type { Holder, Output, Schema } from '../ast/expr.ts';
import { render, type Rendered } from '../emit/doc.ts';
import type { Param, ParamKind } from '../emit/param.ts';
import type { Effect } from '../types/axes.ts';
import type { AnyColumnType } from '../types/column.ts';
import { reportedForm, typeKey } from '../types/duck_type.ts';
import type { Raw } from '../types/raw.ts';
import { ok, valuesOf, type NonEmpty, type Result } from '../types/result.ts';
import type { ParseIssue, ScalarValues } from '../types/values.ts';
import { DivisionByZeroException, SubqueryCardinalityException, atBoundary } from './engine_error.ts';
import { ConversionException, OutOfRangeException } from './exceptions.generated.ts';
import { readIssues, readType } from './types.ts';
import { rawOf } from './values.ts';

/** How each parameter kind is handed to the client: its DuckDB type, and its value as the client takes it. */
const DRIVER: { readonly [K in ParamKind]: { readonly type: DuckDBType; readonly value: (value: ScalarValues[K]) => NonNullable<DuckDBValue> } } = {
  BOOLEAN: { type: BOOLEAN, value: (value) => value },
  TINYINT: { type: TINYINT, value: (value) => value },
  SMALLINT: { type: SMALLINT, value: (value) => value },
  INTEGER: { type: INTEGER, value: (value) => value },
  BIGINT: { type: BIGINT, value: (value) => value },
  HUGEINT: { type: HUGEINT, value: (value) => value },
  UTINYINT: { type: UTINYINT, value: (value) => value },
  USMALLINT: { type: USMALLINT, value: (value) => value },
  UINTEGER: { type: UINTEGER, value: (value) => value },
  UBIGINT: { type: UBIGINT, value: (value) => value },
  UHUGEINT: { type: UHUGEINT, value: (value) => value },
  FLOAT: { type: FLOAT, value: (value) => value },
  DOUBLE: { type: DOUBLE, value: (value) => value },
  VARCHAR: { type: VARCHAR, value: (value) => value },
};

const driverValue = <K extends ParamKind>(param: Param<K>): NonNullable<DuckDBValue> => DRIVER[param.kind].value(param.value);
const driverType = <K extends ParamKind>(param: Param<K>): DuckDBType => DRIVER[param.kind].type;

/** What the engine came to: rows to read, or one of the failures queries declare, recognized by its class. */
export type Executed =
  | { readonly executed: 'ok'; readonly reader: DuckDBResultReader }
  | { readonly executed: 'failed'; readonly effect: Effect; readonly message: string };

/**
 * Runs rendered SQL with the value of each `?`, each passed with its exact type, and reads the whole result.
 * A failure is DuckDB's own, parsed into its class at the boundary.
 */
export const runRendered = (connection: DuckDBConnection, rendered: Rendered): Promise<DuckDBResultReader> =>
  atBoundary(
    connection.runAndReadAll(
      rendered.sql,
      rendered.params.map((bound) => driverValue(bound)),
      rendered.params.map((bound) => driverType(bound)),
    ),
  );

/** Runs a rendered query, and recognizes by its class each failure a query can declare. */
export const execute = (connection: DuckDBConnection, rendered: Rendered): Promise<Executed> =>
  runRendered(connection, rendered).then(
    (reader): Executed => ({ executed: 'ok', reader }),
    (failure: unknown): Executed => {
      if (failure instanceof DivisionByZeroException) {
        return { executed: 'failed', effect: 'division-by-zero', message: failure.message };
      }
      if (failure instanceof SubqueryCardinalityException) {
        return { executed: 'failed', effect: 'cardinality', message: failure.message };
      }
      if (failure instanceof OutOfRangeException) {
        return { executed: 'failed', effect: 'overflow', message: failure.message };
      }
      if (failure instanceof ConversionException) {
        return { executed: 'failed', effect: 'cast', message: failure.message };
      }
      throw failure;
    },
  );

/** Why a result does not match its query's contract: its columns, their types, or a failure its effects do not declare. */
export type ContractIssue =
  | { readonly issue: 'columns'; readonly expected: string; readonly found: string }
  | { readonly issue: 'types'; readonly expected: string; readonly found: string }
  | { readonly issue: 'undeclared-effect'; readonly effect: Effect; readonly message: string };

/** Why a column of a result did not parse: how many values failed, and the first one's reason. */
export interface ColumnIssue {
  readonly column: string;
  readonly failures: number;
  readonly first: ParseIssue;
}

/** The first failure among a column's parsed values, and how many there are. */
type Failures = { readonly found: 'none' } | { readonly found: 'some'; readonly first: ParseIssue; readonly count: number };

const failuresOf = <V>(parsed: readonly Result<V, ParseIssue>[]): Failures =>
  parsed.reduce<Failures>((sofar, value) => {
    switch (value.result) {
      case 'ok':
        return sofar;
      case 'failed':
        return sofar.found === 'none' ? { found: 'some', first: value.issues.first, count: 1 } : { ...sofar, count: sofar.count + 1 };
    }
  }, { found: 'none' });

/** A result that met its contract: its rows, read a column at a time by the query's own parsers. */
export class ResultSet<R extends Schema> {
  readonly #result = 'result';
  readonly output: Output<R>;
  readonly rows: number;
  readonly #columns: Readonly<Record<string, readonly Raw[]>>;

  constructor(output: Output<R>, rows: number, columns: Readonly<Record<string, readonly Raw[]>>) {
    this.output = output;
    this.rows = rows;
    this.#columns = columns;
  }

  get handle(): string {
    return this.#result;
  }

  /** A column's values, in row order, each parsed to the value its type promises. */
  column<K extends keyof R & string>(name: K): Result<readonly R[K]['value'][], ColumnIssue> {
    const raws = this.#columns[name];
    const parse = this.output[name].column.parse;
    const parsed = raws === undefined ? [] : raws.map(parse);
    const failures = failuresOf(parsed);
    switch (failures.found) {
      case 'none':
        return ok(parsed.flatMap(valuesOf));
      case 'some':
        return { result: 'failed', issues: { first: { column: name, failures: failures.count, first: failures.first }, rest: [] } };
    }
  }
}

/** What running a query came to: its result, an effect it declares, or a result that broke its contract. */
export type Ran<R extends Schema, E extends Effect> =
  | { readonly ran: 'ok'; readonly result: ResultSet<R> }
  | { readonly ran: 'failed'; readonly effect: E; readonly message: string }
  | { readonly ran: 'broke-contract'; readonly issues: NonEmpty<ContractIssue> };

/** The types of a query's columns, as the engine would report them, as one text to compare whole. */
const expectedTypes = (output: { readonly [name: string]: Holder<AnyColumnType> }): string => JSON.stringify(Object.values(output).map((holder) => typeKey(reportedForm(holder.column.type))));

const reportedTypes = (types: readonly DuckDBType[]): string =>
  JSON.stringify(
    types.map(readType).map((read) => {
      switch (read.result) {
        case 'ok':
          return typeKey(reportedForm(read.value));
        case 'failed':
          return JSON.stringify(readIssues(read));
      }
    }),
  );

/** A column the client read, each value raw: SQL NULL named where it is read. */
const rawColumn = (values: readonly DuckDBValue[]): readonly Raw[] => values.map((value) => (value === null ? { raw: 'null' } : rawOf(value)));

/** Holds a reader to the contract of a compiled query, and reads its columns by name. */
const resultOf = <R extends Schema, E extends Effect>(compiled: Compiled<R, E>, reader: DuckDBResultReader): Ran<R, E> => {
  const expectedColumns = JSON.stringify(Object.keys(compiled.output));
  const foundColumns = JSON.stringify(reader.columnNames());
  const expected = expectedTypes(compiled.output);
  const found = reportedTypes(reader.columnTypes());
  return foundColumns !== expectedColumns
    ? { ran: 'broke-contract', issues: { first: { issue: 'columns', expected: expectedColumns, found: foundColumns }, rest: [] } }
    : found !== expected
      ? { ran: 'broke-contract', issues: { first: { issue: 'types', expected, found }, rest: [] } }
      : {
          ran: 'ok',
          result: new ResultSet(compiled.output, reader.currentRowCount, Object.fromEntries(Object.entries(reader.getColumnsObject()).map(([name, values]) => [name, rawColumn(values)]))),
        };
};

/** The query's own declaration of an effect, if it declares it. */
type Declared<E extends Effect> = { readonly declared: 'yes'; readonly effect: E } | { readonly declared: 'no' };

const declaration = <E extends Effect>(effects: readonly E[], effect: Effect): Declared<E> =>
  effects.reduce<Declared<E>>((found, each) => (found.declared === 'no' && each === effect ? { declared: 'yes', effect: each } : found), { declared: 'no' });

/** Runs a compiled query and reads its result, or the declared effect that failed it. */
export const run = async <R extends Schema, E extends Effect>(connection: DuckDBConnection, compiled: Compiled<R, E>): Promise<Ran<R, E>> => {
  const executed = await execute(connection, render(compiled.statement));
  switch (executed.executed) {
    case 'ok':
      return resultOf(compiled, executed.reader);
    case 'failed': {
      const declared = declaration(compiled.effects, executed.effect);
      switch (declared.declared) {
        case 'yes':
          return { ran: 'failed', effect: declared.effect, message: executed.message };
        case 'no':
          return { ran: 'broke-contract', issues: { first: { issue: 'undeclared-effect', effect: executed.effect, message: executed.message }, rest: [] } };
      }
    }
  }
};
