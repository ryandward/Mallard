/**
 * Block fusion, pinned: the SQL the IR pipeline writes for one query per rule of the block algebra
 * (ARCHITECTURE.md, section 7), each run on DuckDB 2.0 to return the rows the evaluator computes. Operators fuse
 * into one SELECT where the clause order allows. An item the SELECT below computes is substituted where it is read
 * once, and read by name over a subquery where it would be computed twice. A filter on an aggregate is a HAVING
 * conjunct, a grouping without keys is `GROUP BY ()`, an order names its column, and a parameter written twice is
 * one parameter. An expression an operator reads twice is computed once, under it, unless it can fail and every
 * read of it is guarded. A chain of projections that each read a column twice, and a chain of expressions that
 * each read the one before twice, write text that grows by the same amount at every step.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import type { Schema } from '../src/ast/expr.ts';
import { add, and, coalesce, double, gt, integer, isNotNull, lt, multiply, tryCast, type ScalarExpr } from '../src/ast/ops.ts';
import { ascending, descending, groupBy, limit, orderBy, select, table, unordered, where, type Order, type Query, type Readable } from '../src/ast/relation.ts';
import { compile } from '../src/ir/compile.ts';
import { atBoundary } from '../src/node/engine_error.ts';
import type { Effect } from '../src/types/axes.ts';
import { column, type ScalarColumnType } from '../src/types/column.ts';
import { NULL } from '../src/types/null.ts';
import { andThen, map, ok, type Result } from '../src/types/result.ts';
import { inOrder, withEngine } from './harness/engine.ts';
import { rowOf, valuesOf, type Row, type Table } from './harness/evaluate.ts';
import type { NormalIssue } from './harness/normal.ts';
import { compared, type Compared } from './harness/pipelines.ts';
import { doubling } from './harness/scale.ts';

type Observation = {
  readonly id: ScalarColumnType<'INTEGER', 'not-null'>;
  readonly region: ScalarColumnType<'VARCHAR', 'nullable'>;
  readonly x: ScalarColumnType<'DOUBLE', 'nullable'>;
};

const OBSERVATIONS = table<Observation>({ first: 'main', rest: ['observations'] }, { id: column('INTEGER', 'not-null'), region: column('VARCHAR', 'nullable'), x: column('DOUBLE', 'nullable') });

const OBSERVATION_ROWS: readonly Row[] = [
  rowOf({ id: 1, region: 'north', x: 1.5 }),
  rowOf({ id: 2, region: 'south', x: -2 }),
  rowOf({ id: 3, region: NULL, x: 0.5 }),
  rowOf({ id: 4, region: 'north', x: NULL }),
  rowOf({ id: 5, region: 'south', x: 2 }),
];

const TABLES: readonly Table[] = [{ name: 'main.observations', rows: OBSERVATION_ROWS }];

const CREATE = `CREATE TABLE main.observations (id INTEGER NOT NULL, region VARCHAR, x DOUBLE); INSERT INTO main.observations VALUES ${valuesOf(OBSERVATION_ROWS)}`;

type AnyQuery = Query<Schema, never, Order, Effect>;

/** A query, by the rule it pins; it is a Result because a limit is. */
interface Named {
  readonly name: string;
  readonly query: Result<AnyQuery, unknown>;
}

/** A query, and the SQL the IR pipeline must write for it. */
interface Case extends Named {
  readonly sql: string;
}

type WithId = { readonly id: ScalarColumnType<'INTEGER', 'not-null'> };

const byId = <S extends Schema & WithId>(relation: Readable<S, never, Effect>) => orderBy(relation, (c) => ({ first: ascending(c('id'), 'nulls-last'), rest: [] }));

const CASES: readonly Case[] = [
  {
    name: 'a filter, a projection, an order and a limit fuse into one SELECT',
    query: limit(
      byId(select(where(OBSERVATIONS, (c) => isNotNull(c('region'))), (c) => ({ id: c('id'), twice: multiply(c('x'), double(2)) }))),
      3n,
    ),
    sql: 'SELECT "t"."id" AS "id", "t"."x" * $1 AS "twice" FROM "main"."observations" AS "t" WHERE "t"."region" IS NOT NULL ORDER BY "id" ASC NULLS LAST LIMIT $2',
  },
  {
    name: 'a projection that reads a computed column once takes its expression',
    query: ok(select(select(OBSERVATIONS, (c) => ({ id: c('id'), s: add(c('x'), double(1)) })), (c) => ({ id: c('id'), d: multiply(c('s'), double(2)) }))),
    sql: 'SELECT "t"."id" AS "id", ("t"."x" + $1) * $2 AS "d" FROM "main"."observations" AS "t"',
  },
  {
    name: 'a projection that reads a computed column twice reads it by name over a subquery',
    query: ok(select(select(OBSERVATIONS, (c) => ({ s: add(c('x'), double(1)) })), (c) => ({ d: multiply(c('s'), c('s')) }))),
    sql: 'SELECT "t"."s" * "t"."s" AS "d" FROM (SELECT "t"."x" + $1 AS "s" FROM "main"."observations" AS "t") AS "t"',
  },
  {
    name: 'a filter on a computed column reads it by name over a subquery, and passes every column on by *',
    query: ok(where(select(OBSERVATIONS, (c) => ({ s: add(c('x'), double(1)) })), (c) => gt(c('s'), double(0)))),
    sql: 'SELECT * FROM (SELECT "t"."x" + $1 AS "s" FROM "main"."observations" AS "t") AS "t" WHERE "t"."s" > $2',
  },
  {
    name: 'a filter on an aggregate is a HAVING conjunct',
    query: ok(
      where(
        groupBy(OBSERVATIONS, (c) => ({ region: c('region') }), (g) => ({ region: g.key('region'), total: g.sum(g.rows('x')) })),
        (c) => gt(c('total'), double(0)),
      ),
    ),
    sql: 'SELECT "t"."region" AS "region", "sum"("t"."x") AS "total" FROM "main"."observations" AS "t" GROUP BY "t"."region" HAVING "sum"("t"."x") > $1',
  },
  {
    name: 'a key computed below, with a parameter in it, is one parameter in GROUP BY and in the select list',
    query: ok(groupBy(select(OBSERVATIONS, (c) => ({ k: multiply(c('x'), double(2)) })), (c) => ({ k: c('k') }), (g) => ({ k: g.key('k'), n: g.count() }))),
    sql: 'SELECT "t"."x" * $1 AS "k", "count_star"() AS "n" FROM "main"."observations" AS "t" GROUP BY "t"."x" * $1',
  },
  {
    name: 'a grouping without keys is GROUP BY (), one row under a projection of constants',
    query: ok(select(groupBy(OBSERVATIONS, () => ({}), (g) => ({ n: g.count() })), () => ({ one: tryCast(double(1), 'DOUBLE') }))),
    sql: 'SELECT TRY_CAST($1 AS "DOUBLE") AS "one" FROM "main"."observations" AS "t" GROUP BY GROUPING SETS (())',
  },
  {
    name: 'an order names a computed column by its alias',
    query: ok(
      orderBy(select(OBSERVATIONS, (c) => ({ id: c('id'), s: add(c('x'), double(1)) })), (c) => ({ first: descending(c('s'), 'nulls-last'), rest: [ascending(c('id'), 'nulls-last')] })),
    ),
    sql: 'SELECT "t"."id" AS "id", "t"."x" + $1 AS "s" FROM "main"."observations" AS "t" ORDER BY "s" DESC NULLS LAST, "id" ASC NULLS LAST',
  },
  {
    name: 'an expression a projection reads twice is computed once, in a SELECT under it',
    query: ok(
      select(OBSERVATIONS, (c) => {
        const shifted = add(c('x'), double(1));
        return { d: multiply(shifted, shifted) };
      }),
    ),
    sql: 'SELECT "t"."e1" * "t"."e1" AS "d" FROM (SELECT "t"."x" + $1 AS "e1" FROM "main"."observations" AS "t") AS "t"',
  },
  {
    name: 'an expression a filter reads twice is computed under it, and left out of its output',
    query: ok(
      where(OBSERVATIONS, (c) => {
        const shifted = add(c('x'), double(1));
        return and(gt(shifted, double(0)), lt(shifted, double(2)));
      }),
    ),
    sql: 'SELECT "t"."id" AS "id", "t"."region" AS "region", "t"."x" AS "x" FROM (SELECT "t"."id" AS "id", "t"."region" AS "region", "t"."x" AS "x", "t"."x" + $1 AS "e1" FROM "main"."observations" AS "t") AS "t" WHERE "t"."e1" > $2 AND "t"."e1" < $3',
  },
  {
    name: 'an expression that can overflow is computed once where one of its reads runs on every row',
    query: map(integer(1), (one) =>
      select(OBSERVATIONS, (c) => {
        const next = add(c('id'), one);
        return { a: next, b: multiply(next, one) };
      }),
    ),
    sql: 'SELECT "t"."e1" AS "a", "t"."e1" * $1 AS "b" FROM (SELECT "t"."id" + $1 AS "e1" FROM "main"."observations" AS "t") AS "t"',
  },
  {
    name: 'an expression that can overflow stays at each read where every read of it is behind a COALESCE guard',
    query: map(integer(1), (one) =>
      select(OBSERVATIONS, (c) => {
        const next = add(c('id'), one);
        return { a: coalesce(c('id'), add(next, next)) };
      }),
    ),
    sql: 'SELECT COALESCE("t"."id", "t"."id" + $1 + ("t"."id" + $1)) AS "a" FROM "main"."observations" AS "t"',
  },
  {
    name: 'an expression that cannot fail is computed once even where every read of it is behind a COALESCE guard',
    query: ok(
      select(OBSERVATIONS, (c) => {
        const shifted = add(c('x'), double(1));
        return { a: coalesce(c('x'), multiply(shifted, shifted)) };
      }),
    ),
    sql: 'SELECT COALESCE("t"."x", "t"."e1" * "t"."e1") AS "a" FROM (SELECT "t"."x" AS "x", "t"."x" + $1 AS "e1" FROM "main"."observations" AS "t") AS "t"',
  },
  {
    name: 'a grouping whose items share an expression of its groups is a projection over a SELECT of its keys and aggregates',
    query: ok(
      groupBy(
        OBSERVATIONS,
        (c) => ({ region: c('region') }),
        (g) => {
          const shifted = add(g.avg(g.rows('x')), double(1));
          return { region: g.key('region'), a: shifted, b: multiply(shifted, shifted) };
        },
      ),
    ),
    sql: 'SELECT "t"."region" AS "region", "t"."e2" AS "a", "t"."e2" * "t"."e2" AS "b" FROM (SELECT "t"."region" AS "region", "avg"("t"."x") + $1 AS "e2" FROM "main"."observations" AS "t" GROUP BY "t"."region") AS "t"',
  },
  {
    name: 'a filter after the first rows reads them over a subquery, and passes every column on by *',
    query: map(limit(byId(OBSERVATIONS), 3n), (firstRows) => where(unordered(firstRows), (c) => isNotNull(c('x')))),
    sql: 'SELECT * FROM (SELECT "t"."id" AS "id", "t"."region" AS "region", "t"."x" AS "x" FROM "main"."observations" AS "t" ORDER BY "id" ASC NULLS LAST LIMIT $1) AS "t" WHERE "t"."x" IS NOT NULL',
  },
];

type Doubled = { readonly x: ScalarColumnType<'DOUBLE', 'nullable'> };

/** `x = x + x`, `depth` times over the observations' x. */
const doubled = (depth: number): Query<Doubled, never, 'unordered', Effect> =>
  Array.from({ length: depth }, () => 'step' as const).reduce<Query<Doubled, never, 'unordered', Effect>>(
    (relation) => select(relation, (c) => ({ x: add(c('x'), c('x')) })),
    select(OBSERVATIONS, (c) => ({ x: c('x') })),
  );

/** `y = x + x`, then `y + y`, and so on, `depth` times, each step reading the one before twice: shared by identity, in one expression. */
const sharedChain = (depth: number): Query<Doubled, never, 'unordered', Effect> => select(OBSERVATIONS, (c) => ({ x: doubling(c('x'), depth) }));

const sqlOf = (query: Result<AnyQuery, unknown>): Result<string, unknown> => andThen(query, (each) => map(compile(each), (compiled) => compiled.sql));

const lengthOf = (depth: number): Result<number, unknown> => map(compile(doubled(depth)), (compiled) => compiled.sql.length);

const sharedLengthOf = (depth: number): Result<number, unknown> => map(compile(sharedChain(depth)), (compiled) => compiled.sql.length);

/** `id * id`, then that product times itself, and so on, `depth` times: a chain that can overflow, each step reading the one before twice. */
const squaring = <O>(start: ScalarExpr<'INTEGER', 'not-null', 'row', O, 'overflow'>, depth: number): ScalarExpr<'INTEGER', 'not-null', 'row', O, 'overflow'> =>
  Array.from({ length: depth }, () => 'step' as const).reduce<ScalarExpr<'INTEGER', 'not-null', 'row', O, 'overflow'>>((value) => multiply(value, value), start);

/** The observations whose id, squared `depth` times over, is positive: the chain read in a filter. */
const filteredChain = (depth: number): Result<AnyQuery, unknown> => map(integer(0), (zero) => where(OBSERVATIONS, (c) => gt(squaring(c('id'), depth), zero)));

const filteredLengthOf = (depth: number): Result<number, unknown> => andThen(filteredChain(depth), (query) => map(compile(query), (compiled) => compiled.sql.length));

/** Whether a query, where it was built, came to the same thing both ways. */
const agreedIn = (both: Result<Compared, unknown>): boolean => {
  switch (both.result) {
    case 'ok':
      return both.value.agreed;
    case 'failed':
      return false;
  }
};

/** Each clause of the normal form a query's compiled form breaks, where the query was built. */
const abnormalIn = (both: Result<Compared, unknown>): readonly NormalIssue[] => {
  switch (both.result) {
    case 'ok':
      return both.value.normal;
    case 'failed':
      return [];
  }
};

/** A query both ways, where it was built: compiled and run, and evaluated. */
const bothOf = async (connection: DuckDBConnection, query: Result<AnyQuery, unknown>): Promise<Result<Compared, unknown>> => {
  switch (query.result) {
    case 'failed':
      return query;
    case 'ok':
      return ok(await compared(connection, query.value, TABLES));
  }
};

/**
 * The queries run against the evaluator, which evaluates a shared expression again at every read: the chain shared
 * by identity only as deep as that stays quick, 4,096 reads of its column for each row; and the integer chain in a
 * filter three deep, the largest id to the eighth power, which INTEGER still holds.
 */
const RUNS: readonly Named[] = [
  ...CASES,
  { name: 'x = x + x, 30 deep', query: ok(doubled(30)) },
  { name: 'y = y + y shared by identity, 12 deep', query: ok(sharedChain(12)) },
  { name: 'id squared three times over, in a filter', query: filteredChain(3) },
];

describe('block fusion', () => {
  it('writes the SQL each rule of the block algebra says', () => {
    expect(CASES.map((each) => ({ name: each.name, sql: sqlOf(each.query) }))).toEqual(CASES.map((each) => ({ name: each.name, sql: ok(each.sql) })));
  });

  it('writes text that grows by the same amount for each projection of a chain that reads its column twice', () => {
    const growth = andThen(lengthOf(10), (ten) => andThen(lengthOf(20), (twenty) => map(lengthOf(30), (thirty) => ({ first: twenty - ten, second: thirty - twenty }))));
    // Each projection after the first is `SELECT "t"."x" + "t"."x" AS "x" FROM (` and `) AS "t"` around the one below.
    expect(map(growth, (steps) => ({ even: steps.first === steps.second, perStep: steps.first / 10 }))).toEqual(ok({ even: true, perStep: 46 }));
  });

  it('writes text that grows by the same amount for each step of an expression that reads the one before twice', () => {
    // Names from e20 to e39 have two digits each, so every step from depth 20 to 40 writes the same text: a SELECT
    // of one hidden column, `"t"."e20" + "t"."e20" AS "e21"`, over the one below. A column is carried only up to the
    // layer that last reads it, so no layer carries the ones below it, nor the column the chain starts from, which
    // only the first layer reads; and the two columns nothing reads are not read from the table at all.
    const growth = andThen(sharedLengthOf(20), (twenty) => andThen(sharedLengthOf(30), (thirty) => map(sharedLengthOf(40), (forty) => ({ first: thirty - twenty, second: forty - thirty }))));
    expect(map(growth, (steps) => ({ even: steps.first === steps.second, perStep: steps.first / 10 }))).toEqual(ok({ even: true, perStep: 52 }));
  });

  it('writes text that grows by the same amount for every ten steps of a chain that can overflow, read in a filter', () => {
    // A filter guards nothing, so each product is computed once, under the filter, though it can overflow. A filter
    // passes on the relation's three columns, so every step carries them up: it writes `*` and its own product,
    // `"t"."e20" * "t"."e20" AS "e21"`, while the products below it that `*` carries unread are fewer than the three
    // columns it would name; at three, it names the columns instead, dropping them. So the steps repeat every three,
    // and the ten from depth 20 to 30 write what the ten from 30 to 40 do.
    const growth = andThen(filteredLengthOf(20), (twenty) => andThen(filteredLengthOf(30), (thirty) => map(filteredLengthOf(40), (forty) => ({ first: thirty - twenty, second: forty - thirty }))));
    expect(map(growth, (steps) => ({ even: steps.first === steps.second, perStep: steps.first / 10 }))).toEqual(ok({ even: true, perStep: 72.1 }));
  });

  it('returns the rows the evaluator computes, for every pinned query and for the chains', async () => {
    const outcomes = await withEngine(async (connection) => {
      await atBoundary(connection.run(CREATE));
      return inOrder(RUNS, async (each) => ({ name: each.name, both: await bothOf(connection, each.query) }));
    });
    expect(outcomes.map((each) => ({ name: each.name, ran: map(each.both, (both) => both.reference.ran) }))).toEqual(RUNS.map((each) => ({ name: each.name, ran: ok('rows') })));
    expect(outcomes.filter((each) => !agreedIn(each.both))).toEqual([]);
    expect(outcomes.map((each) => ({ name: each.name, normal: abnormalIn(each.both) })).filter((each) => each.normal.length > 0)).toEqual([]);
  });
});
