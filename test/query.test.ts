/**
 * Queries built with Mallard, compiled to A-normal form and run on DuckDB 2.0, return what DuckDB returns,
 * read through the types the queries state.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import { add, divide, double, gt, isNotNull, multiply } from '../src/ast/ops.ts';
import { ascending, descending, groupBy, letCte, limit, orderBy, select, table, unordered, where } from '../src/ast/relation.ts';
import { atBoundary } from '../src/node/engine_error.ts';
import { column } from '../src/types/column.ts';
import { NULL } from '../src/types/null.ts';
import { valuesOf } from '../src/types/result.ts';
import { withEngine } from './harness/engine.ts';
import { outcomeOf, sqlOf } from './harness/outcome.ts';

const OBSERVATIONS = `CREATE TABLE main.observations (id INTEGER NOT NULL, region VARCHAR, x DOUBLE);
  INSERT INTO main.observations VALUES (1, 'north', 1.5), (2, 'north', 2.5), (3, 'south', NULL), (4, NULL, 4.0), (2147483647, 'east', 0.5)`;

const observations = table(
  { first: 'main', rest: ['observations'] },
  {
    id: column('INTEGER', 'not-null'),
    region: column('VARCHAR', 'nullable'),
    x: column('DOUBLE', 'nullable'),
  },
);

const withObservations = <T>(use: (connection: DuckDBConnection) => Promise<T>): Promise<T> =>
  withEngine(async (connection) => {
    await atBoundary(connection.run(OBSERVATIONS));
    return use(connection);
  });

describe('a query', () => {
  it('filters and projects, with NULL as a value of its own', async () => {
    const query = orderBy(
      select(
        where(observations, (c) => isNotNull(c('region'))),
        (c) => ({ id: c('id'), region: c('region'), twice: multiply(c('x'), double(2)) }),
      ),
      (c) => ({ first: ascending(c('id'), 'nulls-last'), rest: [] }),
    );
    const outcome = await withObservations((connection) =>
      outcomeOf(connection, query, (result) => ({ id: result.column('id'), region: result.column('region'), twice: result.column('twice') })),
    );
    expect(outcome).toEqual({
      ran: 'ok',
      rows: 4,
      columns: {
        id: { result: 'ok', value: [1, 2, 3, 2147483647] },
        region: { result: 'ok', value: ['north', 'north', 'south', 'east'] },
        twice: { result: 'ok', value: [3, 5, NULL, 1] },
      },
    });
  });

  it('groups, orders and limits, writing ORDER BY and LIMIT in the statement body', async () => {
    const grouped = groupBy(
      where(observations, (c) => isNotNull(c('region'))),
      (c) => ({ region: c('region') }),
      (g) => ({ region: g.key('region'), n: g.count(), mean: g.avg(g.rows('x')) }),
    );
    const query = limit(
      orderBy(grouped, (c) => ({ first: descending(c('n'), 'nulls-last'), rest: [ascending(c('region'), 'nulls-first')] })),
      2n,
    );
    const outcomes = await withObservations((connection) =>
      Promise.all(valuesOf(query).map((limited) => outcomeOf(connection, limited, (result) => ({ region: result.column('region'), n: result.column('n'), mean: result.column('mean') })))),
    );
    expect([valuesOf(query).map(sqlOf), outcomes]).toEqual([
      [
        {
          sql:
            'WITH "r0" AS (SELECT "t"."id" AS "id", "t"."region" AS "region", "t"."x" AS "x" FROM "main"."observations" AS "t"), ' +
            '"r1" AS (SELECT * FROM "r0" AS "t" WHERE "t"."region" IS NOT NULL), ' +
            '"r2" AS (SELECT "t"."region" AS "region", count(*) AS "n", avg("t"."x") AS "mean" FROM "r1" AS "t" GROUP BY "t"."region") ' +
            'SELECT * FROM "r2" AS "t" ORDER BY "t"."n" DESC NULLS LAST, "t"."region" ASC NULLS FIRST LIMIT ?',
          values: [2n],
        },
      ],
      [{ ran: 'ok', rows: 2, columns: { region: { result: 'ok', value: ['north', 'east'] }, n: { result: 'ok', value: [2n, 1n] }, mean: { result: 'ok', value: [2, 0.5] } } }],
    ]);
  });

  it('binds a CTE by a symbol, and reads it in its body', async () => {
    const north = Symbol('north');
    const query = letCte(
      north,
      where(observations, (c) => gt(c('x'), double(2))),
      (rows) => select(rows, (c) => ({ id: c('id'), quarter: divide(c('x'), double(4)) })),
      'materialized',
    );
    const outcome = await withObservations((connection) => outcomeOf(connection, query, (result) => ({ id: result.column('id'), quarter: result.column('quarter') })));
    expect([sqlOf(query), outcome]).toEqual([
      {
        sql:
          'WITH "r0" AS (SELECT "t"."id" AS "id", "t"."region" AS "region", "t"."x" AS "x" FROM "main"."observations" AS "t"), ' +
          '"r1" AS (SELECT * FROM "r0" AS "t" WHERE "t"."x" > ?), ' +
          '"r2" AS MATERIALIZED (SELECT * FROM "r1"), ' +
          '"r3" AS (SELECT "t"."id" AS "id", "t"."x" / ? AS "quarter" FROM "r2" AS "t") SELECT * FROM "r3"',
        values: [2, 4],
      },
      { ran: 'ok', rows: 2, columns: { id: { result: 'ok', value: [2, 4] }, quarter: { result: 'ok', value: [0.625, 1] } } },
    ]);
  });

  it('returns an overflow as the effect the query declares', async () => {
    const query = select(observations, (c) => ({ doubled: add(c('id'), c('id')) }));
    const outcome = await withObservations((connection) => outcomeOf(connection, query, (result) => result.column('doubled')));
    expect(outcome).toEqual({ ran: 'failed', effect: 'overflow' });
  });

  it('keeps the first rows of an order as a set only when told to', async () => {
    const top = limit(
      orderBy(observations, (c) => ({ first: descending(c('id'), 'nulls-last'), rest: [] })),
      2n,
    );
    const ids = await withObservations((connection) =>
      Promise.all(
        valuesOf(top).map((limited) =>
          outcomeOf(connection, select(unordered(limited), (c) => ({ id: c('id') })), (result) => valuesOf(result.column('id')).flat().toSorted((a, b) => a - b)),
        ),
      ),
    );
    expect(ids).toEqual([{ ran: 'ok', rows: 2, columns: [4, 2147483647] }]);
  });
});
