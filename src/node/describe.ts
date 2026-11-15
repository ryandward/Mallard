/**
 * Asks DuckDB what columns a source has: a table, or SQL text from `mallard/unsafe`. The source is read as a
 * row, `SELECT "r" FROM (SELECT * FROM source) AS "r" LIMIT 0`, which DuckDB types as one STRUCT whose
 * fields are the columns, by
 * name and in order; so the client's structured types come back paired with their names, never by position
 * and never as rendered text. DuckDB reports no nullability for a query's columns, so every described
 * column may be NULL.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import type { Holder, Output, Schema } from '../ast/expr.ts';
import { sourced, type Origin, type Relation } from '../ast/relation.ts';
import { identifier } from '../emit/quote.ts';
import type { Nullability } from '../types/axes.ts';
import type { AnyColumnType } from '../types/column.ts';
import { typeKey, type DuckType } from '../types/duck_type.ts';
import { failed, gather, itemsOf, ok, type Result } from '../types/result.ts';
import { CatalogException, IoException } from './exceptions.generated.ts';
import { readType, type TypeReadIssue } from './types.ts';
import { execute } from './run.ts';

export interface DescribedColumn {
  readonly name: string;
  readonly type: DuckType;
  readonly nullability: Nullability;
}

/** A source and its columns, in DuckDB's order, as DuckDB infers them. */
export interface Described {
  readonly origin: Origin;
  readonly columns: readonly DescribedColumn[];
}

/** Why a source could not be described: DuckDB cannot read it, or reports a type Mallard cannot read. */
export type DescribeIssue =
  | { readonly issue: 'unreadable'; readonly message: string }
  | { readonly issue: 'not-a-row'; readonly found: string }
  | { readonly issue: 'type'; readonly type: TypeReadIssue };

/** The row type DuckDB reports for the source, read as a DuckType, or why it could not be. */
type RowType = { readonly row: 'read'; readonly type: Result<DuckType, TypeReadIssue> } | { readonly row: 'unreadable'; readonly message: string };

/**
 * Where a source's rows come from, as SQL: a quoted table name, or the caller's SQL in parentheses, closed on a
 * line of its own, so that a line comment the caller's SQL ends with cannot comment the parenthesis out.
 */
const originSql = (origin: Origin): string => {
  switch (origin.origin) {
    case 'table':
      return itemsOf(origin.name).map(identifier).join('.');
    case 'unverified':
      return `(${origin.text.sql}\n)`;
  }
};

export const describe = async (connection: DuckDBConnection, origin: Origin): Promise<Result<Described, DescribeIssue>> => {
  const row = await execute(connection, { sql: `SELECT ${identifier('r')} FROM (SELECT * FROM ${originSql(origin)}) AS ${identifier('r')} LIMIT 0`, params: [] }).then(
    (executed): RowType => {
      switch (executed.executed) {
        case 'ok':
          return { row: 'read', type: executed.reader.columnTypes().map(readType).reduce<Result<DuckType, TypeReadIssue>>((_, read) => read, failed({ issue: 'not-a-column', type: 'no column' })) };
        case 'failed':
          return { row: 'unreadable', message: executed.message };
      }
    },
    (failure: unknown): RowType => {
      if (failure instanceof IoException || failure instanceof CatalogException) {
        return { row: 'unreadable', message: failure.message };
      }
      throw failure;
    },
  );
  switch (row.row) {
    case 'unreadable':
      return failed({ issue: 'unreadable', message: row.message });
    case 'read':
      return columnsOf(origin, row.type);
  }
};

/** Why a declared column does not match what DuckDB inferred. */
export type ExpectIssue =
  | { readonly issue: 'missing-column'; readonly column: string }
  | { readonly issue: 'type'; readonly column: string; readonly declared: string; readonly inferred: string }
  | { readonly issue: 'nullability'; readonly column: string; readonly declared: Nullability; readonly inferred: Nullability };

/** Where a declared column stands among the described ones: found, or missing. */
type Match = { readonly match: 'found'; readonly described: DescribedColumn } | { readonly match: 'missing' };

const columnIssues = (name: string, declared: Holder<AnyColumnType>, described: DescribedColumn): readonly ExpectIssue[] => [
  ...(typeKey(declared.column.type) === typeKey(described.type) ? [] : [{ issue: 'type', column: name, declared: typeKey(declared.column.type), inferred: typeKey(described.type) } satisfies ExpectIssue]),
  ...(declared.column.nullability === 'not-null' && described.nullability === 'nullable'
    ? [{ issue: 'nullability', column: name, declared: declared.column.nullability, inferred: described.nullability } satisfies ExpectIssue]
    : []),
];

const expectationIssues = (described: Described, declared: { readonly [name: string]: Holder<AnyColumnType> }): readonly ExpectIssue[] => {
  const byName = new Map(described.columns.map((column) => [column.name, column]));
  return Object.entries(declared).flatMap(([name, holder]) => {
    const found = byName.get(name);
    const match: Match = found === undefined ? { match: 'missing' } : { match: 'found', described: found };
    switch (match.match) {
      case 'missing':
        return [{ issue: 'missing-column', column: name } satisfies ExpectIssue];
      case 'found':
        return columnIssues(name, holder, match.described);
    }
  });
};

/**
 * The columns a caller states a described source has, checked against what DuckDB inferred: the same name,
 * the same type to every width and child, and NULL wherever DuckDB allows it. The relation has those
 * columns and no others; a runtime name never becomes a static schema without this check.
 */
export const expect = <S extends Schema>(described: Described, declared: Output<S>): Result<Relation<S, never>, ExpectIssue> => {
  const issues = gather(expectationIssues(described, declared));
  switch (issues.gathered) {
    case 'none':
      return ok(sourced(described.origin, declared));
    case 'some':
      return { result: 'failed', issues: issues.items };
  }
};

const columnsOf = (origin: Origin, read: Result<DuckType, TypeReadIssue>): Result<Described, DescribeIssue> => {
  switch (read.result) {
    case 'failed':
      return { result: 'failed', issues: { first: { issue: 'type', type: read.issues.first }, rest: read.issues.rest.map((type) => ({ issue: 'type', type })) } };
    case 'ok':
      return read.value.type === 'struct'
        ? ok({ origin, columns: read.value.fields.map((field) => ({ name: field.name, type: field.child.type, nullability: 'nullable' })) })
        : failed({ issue: 'not-a-row', found: read.value.type });
  }
};
