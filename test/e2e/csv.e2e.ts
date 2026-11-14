/**
 * End to end on two real files in ~/Downloads, read in place: the schema DuckDB 2.0 infers for each parses
 * into Mallard's types with nothing lost, and a typed query over each runs live and returns what the same
 * query, written as SQL, returns. One thread, so DuckDB sums floats in the same order both times.
 *
 *   Blind-pan-cancer-data.csv: 801 samples by 20,531 genes, after a first column whose header is empty.
 *   CITE-seq WNN ALL cells with gene panel (2).csv: 144,027 cells by 88 columns.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { homedir } from 'node:os';
import { join } from 'node:path';
import { describe as suite, expect as assert, it } from 'vitest';
import { add, divide, double, gt } from '../../src/ast/ops.ts';
import { ascending, descending, groupBy, limit, orderBy, select, where } from '../../src/ast/relation.ts';
import { stringLiteral } from '../../src/emit/quote.ts';
import { typeSql } from '../../src/emit/type_sql.ts';
import { describe, expect, readCsv, type Described } from '../../src/node/describe.ts';
import { atBoundary } from '../../src/node/engine_error.ts';
import { column } from '../../src/types/column.ts';
import { NULL } from '../../src/types/null.ts';
import { andThen, issuesOf, map, valuesOf, type Result } from '../../src/types/result.ts';
import { withEngine } from '../harness/engine.ts';
import { outcomeOf } from '../harness/outcome.ts';

const PAN_CANCER = join(homedir(), 'Downloads', 'Blind-pan-cancer-data.csv');
const CITE_SEQ = join(homedir(), 'Downloads', 'CITE-seq WNN ALL cells with gene panel (2).csv');

const withOneThread = <T>(use: (connection: DuckDBConnection) => Promise<T>): Promise<T> =>
  withEngine(async (connection) => {
    await atBoundary(connection.run('SET threads = 1'));
    return use(connection);
  });

/** What DuckDB's own DESCRIBE says of a file: each column's name and type, as DuckDB renders them, in order. */
const describedByDuckDB = async (connection: DuckDBConnection, path: string): Promise<readonly string[]> => {
  const reader = await atBoundary(connection.runAndReadAll(`SELECT column_name || ' ' || column_type AS line FROM (DESCRIBE SELECT * FROM read_csv(${stringLiteral(path)}))`));
  return Object.values(reader.getColumnsObjectJS()).flat().map(String);
};

/** The same, from the schema Mallard parsed: each name, and its DuckType written in DuckDB's syntax. */
const describedByMallard = (described: Result<Described, unknown>): readonly string[] =>
  valuesOf(described).flatMap((parsed) => parsed.columns.map((each) => `${each.name} ${typeSql(each.type)}`));

/** What a raw SQL query returns, as an outcome: its rows, and its columns with SQL NULL as Mallard names it. */
const reference = async (connection: DuckDBConnection, sql: string): Promise<{ readonly ran: 'ok'; readonly rows: number; readonly columns: Readonly<Record<string, readonly unknown[]>> }> => {
  const reader = await atBoundary(connection.runAndReadAll(sql));
  return {
    ran: 'ok',
    rows: reader.currentRowCount,
    columns: Object.fromEntries(Object.entries(reader.getColumnsObjectJS()).map(([name, values]) => [name, values.map((value) => (value === null ? NULL : value))])),
  };
};

suite('the CITE-seq file', () => {
  it('parses with nothing lost, and a grouped, ordered, limited query over it returns what DuckDB returns', async () => {
    const found = await withOneThread(async (connection) => {
      const described = await describe(connection, readCsv(CITE_SEQ));
      const cells = andThen(described, (parsed) =>
        expect(parsed, {
          celltype: column('VARCHAR', 'nullable'),
          umap_1: column('DOUBLE', 'nullable'),
          umap_2: column('DOUBLE', 'nullable'),
          wnn_cluster: column('BIGINT', 'nullable'),
        }),
      );
      const query = andThen(
        map(cells, (relation) =>
          orderBy(
            groupBy(
              relation,
              (c) => ({ celltype: c('celltype') }),
              (g) => ({ celltype: g.key('celltype'), cells: g.count(), umap_1: g.avg(g.rows('umap_1')), umap_2: g.avg(g.rows('umap_2')), clusters: g.max(g.rows('wnn_cluster')) }),
            ),
            (c) => ({ first: descending(c('cells'), 'nulls-last'), rest: [ascending(c('celltype'), 'nulls-last')] }),
          ),
        ),
        (ordered) => limit(ordered, 5n),
      );
      const outcomes = await Promise.all(
        valuesOf(query).map((top) =>
          outcomeOf(connection, top, (result) => ({
            celltype: valuesOf(result.column('celltype')).flat(),
            cells: valuesOf(result.column('cells')).flat(),
            umap_1: valuesOf(result.column('umap_1')).flat(),
            umap_2: valuesOf(result.column('umap_2')).flat(),
            clusters: valuesOf(result.column('clusters')).flat(),
          })),
        ),
      );
      return {
        schema: describedByMallard(described),
        duckdb: await describedByDuckDB(connection, CITE_SEQ),
        outcomes,
        expected: await reference(
          connection,
          `SELECT celltype, count(*) AS cells, avg(umap_1) AS umap_1, avg(umap_2) AS umap_2, max(wnn_cluster) AS clusters
             FROM read_csv(${stringLiteral(CITE_SEQ)}) GROUP BY celltype ORDER BY cells DESC NULLS LAST, celltype ASC NULLS LAST LIMIT 5`,
        ),
        issues: issuesOf(query),
      };
    });
    assert({ columns: found.schema.length, schema: found.schema, outcomes: found.outcomes, rows: found.expected.rows, issues: found.issues }).toEqual({
      columns: 88,
      schema: found.duckdb,
      outcomes: [found.expected],
      rows: 5,
      issues: [],
    });
  });
});

suite('the pan-cancer file', () => {
  it('parses all 20,532 columns with nothing lost, and a filtered, projected, ordered query over it returns what DuckDB returns', async () => {
    const found = await withOneThread(async (connection) => {
      const described = await describe(connection, readCsv(PAN_CANCER));
      const samples = andThen(described, (parsed) =>
        expect(parsed, {
          column00000: column('VARCHAR', 'nullable'),
          gene_0: column('DOUBLE', 'nullable'),
          gene_17: column('DOUBLE', 'nullable'),
          gene_20530: column('DOUBLE', 'nullable'),
        }),
      );
      const query = andThen(
        map(samples, (relation) =>
          orderBy(
            select(
              where(relation, (c) => gt(c('gene_17'), double(1))),
              (c) => ({ sample: c('column00000'), gene_17: c('gene_17'), ratio: divide(c('gene_17'), add(c('gene_0'), double(1))), last: c('gene_20530') }),
            ),
            (c) => ({ first: descending(c('gene_17'), 'nulls-last'), rest: [ascending(c('sample'), 'nulls-last')] }),
          ),
        ),
        (ordered) => limit(ordered, 10n),
      );
      const outcomes = await Promise.all(
        valuesOf(query).map((top) =>
          outcomeOf(connection, top, (result) => ({
            sample: valuesOf(result.column('sample')).flat(),
            gene_17: valuesOf(result.column('gene_17')).flat(),
            ratio: valuesOf(result.column('ratio')).flat(),
            last: valuesOf(result.column('last')).flat(),
          })),
        ),
      );
      return {
        schema: describedByMallard(described),
        duckdb: await describedByDuckDB(connection, PAN_CANCER),
        outcomes,
        expected: await reference(
          connection,
          `SELECT column00000 AS sample, gene_17, gene_17 / (gene_0 + 1.0::DOUBLE) AS ratio, gene_20530 AS last
             FROM read_csv(${stringLiteral(PAN_CANCER)}) WHERE gene_17 > 1.0::DOUBLE ORDER BY gene_17 DESC NULLS LAST, sample ASC NULLS LAST LIMIT 10`,
        ),
        issues: issuesOf(query),
      };
    });
    assert({ columns: found.schema.length, schema: found.schema, outcomes: found.outcomes, rows: found.expected.rows, issues: found.issues }).toEqual({
      columns: 20_532,
      schema: found.duckdb,
      outcomes: [found.expected],
      rows: 6,
      issues: [],
    });
  });
});
