/**
 * Reads the facts Mallard holds about DuckDB from the engine itself: which logical types exist and how each
 * scalar type renders, which operators bind for which operand kinds and what they return, and what each
 * aggregate returns. `generate.ts` prints these as TypeScript; `test/generated.test.ts` reads them again and
 * compares them with what is committed, so a different engine fails the tests instead of drifting.
 */
import * as nodeApi from '@duckdb/node-api';
import { DuckDBInstance, DuckDBTypeId, type DuckDBConnection, type DuckDBResultReader } from '@duckdb/node-api';
import { BinderException } from '../src/node/exceptions.generated.ts';
import { atBoundary } from '../src/node/engine_error.ts';

/** A logical type whose values Mallard models without parameters, as the engine names and renders it. */
export interface ScalarFact {
  readonly kind: string;
  readonly sql: string;
  readonly category: string;
}

/** The logical types that take parameters or children, which Mallard models by their own constructors. */
export const CONSTRUCTED = ['ARRAY', 'DECIMAL', 'ENUM', 'GEOMETRY', 'LIST', 'MAP', 'STRUCT', 'TUPLE', 'UNION'] as const;

/** `TYPE` is the engine's type of type parameters; no column holds one. */
export const META = ['TYPE'] as const;

/** A value read from a catalog row: text, the column missing, SQL NULL, or something other than text. */
type Cell =
  | { readonly cell: 'text'; readonly text: string }
  | { readonly cell: 'missing'; readonly column: string }
  | { readonly cell: 'null'; readonly column: string }
  | { readonly cell: 'not-text'; readonly column: string };

/** The cells of one column of a result, in its row order. */
const cellsOf = (reader: DuckDBResultReader, column: string): readonly Cell[] =>
  reader.getRowObjectsJS().map((row): Cell => {
    const value = row[column];
    return value === undefined
      ? { cell: 'missing', column }
      : value === null
        ? { cell: 'null', column }
        : typeof value === 'string'
          ? { cell: 'text', text: value }
          : { cell: 'not-text', column };
  });

/** The text of a cell as a reader of the catalog sees it; a cell that held no text says so in place of the text. */
const textOf = (cell: Cell): string => {
  switch (cell.cell) {
    case 'text':
      return cell.text;
    case 'missing':
      return `<no column ${cell.column}>`;
    case 'null':
      return `<${cell.column} is NULL>`;
    case 'not-text':
      return `<${cell.column} is not text>`;
  }
};

/** Opens an in-memory engine for the length of `use`, and closes it however `use` ends. */
export const withEngine = async <T>(use: (connection: DuckDBConnection) => Promise<T>): Promise<T> => {
  const instance = await DuckDBInstance.create(':memory:');
  const connection = await instance.connect();
  return use(connection).finally(() => {
    connection.closeSync();
    instance.closeSync();
  });
};

/** The `answer` column of a result, its rows' text joined by newlines. */
export const answerColumn = (reader: DuckDBResultReader): string => cellsOf(reader, 'answer').map(textOf).join('\n');

/** What the engine answered a probe: its text, or the binder's refusal in its own words. */
export type Answer = { readonly answer: 'value'; readonly text: string } | { readonly answer: 'refused'; readonly message: string };

/**
 * Asks the engine for the `answer` column of a query. A query the binder refuses is a fact about DuckDB (an
 * operator that does not take those operands); every other failure propagates.
 */
export const ask = (connection: DuckDBConnection, sql: string): Promise<Answer> =>
  atBoundary(connection.runAndReadAll(sql)).then(
    (reader): Answer => ({ answer: 'value', text: answerColumn(reader) }),
    (failure: unknown): Answer => {
      if (failure instanceof BinderException) {
        return { answer: 'refused', message: failure.message };
      }
      throw failure;
    },
  );

/** Each logical type the engine knows, with the category it reports for it (`uncategorized` where it reports none). */
const logicalTypes = async (connection: DuckDBConnection): Promise<readonly { readonly kind: string; readonly category: string }[]> => {
  const reader = await atBoundary(
    connection.runAndReadAll(
      `SELECT logical_type || chr(31) || coalesce(any_value(type_category), 'uncategorized') AS answer
         FROM duckdb_types() WHERE database_name = 'system' GROUP BY logical_type ORDER BY logical_type`,
    ),
  );
  return cellsOf(reader, 'answer')
    .map(textOf)
    .map((line) => line.split('\u001f'))
    .map((parts) => ({ kind: parts.reduce((first, part) => (first === '' ? part : first), ''), category: parts.reduce((_, part) => part, '') }));
};

/** The SQL that names a scalar type in a cast: `NULL` is quoted because it is a keyword. */
export const sqlNameOf = (kind: string): string => (kind === 'NULL' ? '"NULL"' : kind);

/** What the engine's catalog says: the scalar types, sorted by kind, and the constructed and meta types it lists. */
export interface TypeCatalog {
  readonly scalars: readonly ScalarFact[];
  readonly constructed: readonly string[];
  readonly meta: readonly string[];
}

/** An answer as a reader of the catalog sees it; a refusal says so in place of the text. */
const answerText = (answer: Answer): string => {
  switch (answer.answer) {
    case 'value':
      return answer.text;
    case 'refused':
      return `<refused: ${answer.message}>`;
  }
};

export const readTypeCatalog = async (connection: DuckDBConnection): Promise<TypeCatalog> => {
  const types = await logicalTypes(connection);
  const isConstructed = (kind: string): boolean => CONSTRUCTED.some((name) => name === kind);
  const isMeta = (kind: string): boolean => META.some((name) => name === kind);
  const scalars = await Promise.all(
    types
      .filter((type) => !isConstructed(type.kind) && !isMeta(type.kind))
      .map(async (type): Promise<ScalarFact> => ({
        kind: type.kind,
        sql: answerText(await ask(connection, `SELECT typeof(CAST(NULL AS ${sqlNameOf(type.kind)})) AS answer`)),
        category: type.category,
      })),
  );
  return {
    scalars,
    constructed: types.filter((type) => isConstructed(type.kind)).map((type) => type.kind),
    meta: types.filter((type) => isMeta(type.kind)).map((type) => type.kind),
  };
};

/** The binary arithmetic operators Mallard models in phase 1, as DuckDB spells them. */
export const ARITHMETIC = ['+', '-', '*', '/', '//', '%'] as const;

/** That an operator binds for a pair of operand kinds, and the type it returns as the engine renders it. */
export interface OperatorFact {
  readonly operator: string;
  readonly left: string;
  readonly right: string;
  readonly result: string;
}

/**
 * Every pair of scalar kinds the engine binds `operator` for, with the type it returns. Typed NULLs carry the
 * operand types, so the binder chooses the overload it would choose for columns of those types.
 */
export const readOperator = async (connection: DuckDBConnection, operator: string, kinds: readonly string[]): Promise<readonly OperatorFact[]> => {
  const pairs = kinds.flatMap((left) => kinds.map((right) => ({ left, right })));
  const answers = await Promise.all(
    pairs.map(async (pair) => ({
      pair,
      answer: await ask(connection, `SELECT typeof(CAST(NULL AS ${sqlNameOf(pair.left)}) ${operator} CAST(NULL AS ${sqlNameOf(pair.right)})) AS answer`),
    })),
  );
  return answers.flatMap(({ pair, answer }): readonly OperatorFact[] => {
    switch (answer.answer) {
      case 'value':
        return [{ operator, left: pair.left, right: pair.right, result: answer.text }];
      case 'refused':
        return [];
    }
  });
};

/** A driver type id, by its member name in node-api's `DuckDBTypeId`, a type the engine reports with it, and the class the client describes it with. */
export interface TypeIdFact {
  readonly sql: string;
  readonly id: string;
  readonly className: string;
}

/** The members of node-api's `DuckDBTypeId` whose value is `typeId`, by name (a numeric enum also maps each value back to its name). */
const idNames = (typeId: number): readonly string[] =>
  Object.entries(DuckDBTypeId).flatMap(([name, value]) => (value === typeId && name !== String(typeId) ? [name] : []));

/** The type id the client reports for a column of each type, by asking the engine for a NULL of it. */
export const readTypeIds = async (connection: DuckDBConnection, sqls: readonly string[]): Promise<readonly TypeIdFact[]> => {
  const readers = await Promise.all(sqls.map(async (sql) => ({ sql, reader: await atBoundary(connection.runAndReadAll(`SELECT CAST(NULL AS ${sql}) AS answer`)) })));
  return readers.flatMap(({ sql, reader }) => reader.columnTypes().flatMap((type) => idNames(type.typeId).map((id) => ({ sql, id, className: type.constructor.name }))));
};

/** Every member name of node-api's `DuckDBTypeId`. */
export const allTypeIds = (): readonly string[] => Object.keys(DuckDBTypeId).filter((name) => !/^[0-9]+$/u.test(name));

/**
 * The type ids node-api has a class without parameters for, by name, with the class: each such class
 * exports a static `instance`, a type whose `typeId` says which id it describes.
 */
export const instanceClasses = (): readonly { readonly id: string; readonly className: string }[] =>
  Object.entries(nodeApi).flatMap(([className, exported]) =>
    typeof exported === 'function' && 'instance' in exported && exported.instance instanceof nodeApi.BaseDuckDBType
      ? idNames(exported.instance.typeId).map((id) => ({ id, className }))
      : [],
  );

/** The aggregates Mallard models in phase 1. */
export const AGGREGATES = ['sum', 'avg', 'min', 'max'] as const;

/** That an aggregate binds for an argument kind, and the type it returns as the engine renders it. */
export interface AggregateFact {
  readonly aggregate: string;
  readonly argument: string;
  readonly result: string;
}

export const readAggregate = async (connection: DuckDBConnection, aggregate: string, kinds: readonly string[]): Promise<readonly AggregateFact[]> => {
  const answers = await Promise.all(
    kinds.map(async (argument) => ({
      argument,
      answer: await ask(connection, `SELECT typeof(${aggregate}(CAST(NULL AS ${sqlNameOf(argument)}))) AS answer`),
    })),
  );
  return answers.flatMap(({ argument, answer }): readonly AggregateFact[] => {
    switch (answer.answer) {
      case 'value':
        return [{ aggregate, argument, result: answer.text }];
      case 'refused':
        return [];
    }
  });
};
