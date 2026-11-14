/**
 * Loads a CSV file into a table, parsing the file once. DuckDB reads every row to type each column
 * (`sample_size = -1`), so a column of integers with `abc` on its last line is VARCHAR, which is what the
 * file holds, and the same statement loads the rows into a new table with those types. The table is then
 * described like any table. No relation reads a file: every query reads the table, so nothing can drift
 * between the types and the rows, and no query parses the file again.
 *
 * The caller names the table, as `table` does. The load never replaces a table: a name the catalog refuses
 * (taken, or in a schema that does not exist) is an outcome of its own.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { originDoc } from '../anf/compile.ts';
import type { Origin, QualifiedName } from '../ast/relation.ts';
import { concat, param, render, text } from '../emit/doc.ts';
import { Param } from '../emit/param.ts';
import { failed, type Result } from '../types/result.ts';
import { describe, type Described, type DescribeIssue } from './describe.ts';
import { CatalogException, InvalidInputException, IoException } from './exceptions.generated.ts';
import { runRendered } from './run.ts';

/**
 * Why a file was not loaded: DuckDB cannot open it, its CSV reader refuses what the file holds, or the
 * catalog refuses the table's name. Each is recognized by DuckDB's exception class, never by its message.
 */
export type LoadIssue =
  | { readonly issue: 'unreadable-file'; readonly message: string }
  | { readonly issue: 'malformed-file'; readonly message: string }
  | { readonly issue: 'name-refused'; readonly message: string };

type Loading = { readonly loading: 'loaded' } | { readonly loading: 'refused'; readonly issue: LoadIssue };

/** Loads the CSV file at `path` into a new table named `into`, and describes the table. */
export const loadCsv = async (connection: DuckDBConnection, path: string, into: QualifiedName): Promise<Result<Described, LoadIssue | DescribeIssue>> => {
  const table: Origin = { origin: 'table', name: into };
  const statement = concat(text('CREATE TABLE '), originDoc(table), text(' AS SELECT * FROM read_csv('), param(new Param('VARCHAR', path)), text(', sample_size = -1)'));
  const loading = await runRendered(connection, render(statement)).then(
    (): Loading => ({ loading: 'loaded' }),
    (failure: unknown): Loading => {
      if (failure instanceof IoException) {
        return { loading: 'refused', issue: { issue: 'unreadable-file', message: failure.message } };
      }
      if (failure instanceof InvalidInputException) {
        return { loading: 'refused', issue: { issue: 'malformed-file', message: failure.message } };
      }
      if (failure instanceof CatalogException) {
        return { loading: 'refused', issue: { issue: 'name-refused', message: failure.message } };
      }
      throw failure;
    },
  );
  switch (loading.loading) {
    case 'loaded':
      return describe(connection, table);
    case 'refused':
      return failed(loading.issue);
  }
};
