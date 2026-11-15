/**
 * Block fusion, pinned: the SQL the IR pipeline writes for one query per rule of the block algebra
 * (ARCHITECTURE.md, section 7), each run on DuckDB 2.0 to return what today's lowering returns. Operators fuse
 * into one SELECT where the clause order allows. An item the SELECT below computes is substituted where it is read
 * once, and read by name over a subquery where it would be computed twice. A filter on an aggregate is a HAVING
 * conjunct, a grouping without keys is `GROUP BY ()`, an order names its column, and a parameter written twice is
 * one parameter. A chain of projections that each read a column twice writes text that grows by the same amount
 * at every step.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import type { Schema } from '../src/ast/expr.ts';
import { add, double, gt, isNotNull, multiply, tryCast } from '../src/ast/ops.ts';
import { ascending, descending, groupBy, limit, orderBy, select, table, unordered, where, type Order, type Query, type Readable } from '../src/ast/relation.ts';
import { emit } from '../src/ir/emit.ts';
import { atBoundary } from '../src/node/engine_error.ts';
import type { Effect } from '../src/types/axes.ts';
import { column, type ScalarColumnType } from '../src/types/column.ts';
import { andThen, map, ok, type Result } from '../src/types/result.ts';
import { inOrder, withEngine } from './harness/engine.ts';
import { compared, type Compared } from './harness/pipelines.ts';

type Observation = {
  readonly id: ScalarColumnType<'INTEGER', 'not-null'>;
  readonly region: ScalarColumnType<'VARCHAR', 'nullable'>;
  readonly x: ScalarColumnType<'DOUBLE', 'nullable'>;
};

const OBSERVATIONS = table<Observation>({ first: 'main', rest: ['observations'] }, { id: column('INTEGER', 'not-null'), region: column('VARCHAR', 'nullable'), x: column('DOUBLE', 'nullable') });

const CREATE = "CREATE TABLE main.observations (id INTEGER NOT NULL, region VARCHAR, x DOUBLE); INSERT INTO main.observations VALUES (1, 'north', 1.5), (2, 'south', -2), (3, NULL, 0.5), (4, 'north', NULL), (5, 'south', 2)";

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
    name: 'a filter on a computed column reads it by name over a subquery',
    query: ok(where(select(OBSERVATIONS, (c) => ({ s: add(c('x'), double(1)) })), (c) => gt(c('s'), double(0)))),
    sql: 'SELECT "t"."s" AS "s" FROM (SELECT "t"."x" + $1 AS "s" FROM "main"."observations" AS "t") AS "t" WHERE "t"."s" > $2',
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
    name: 'a filter after the first rows reads them over a subquery',
    query: map(limit(byId(OBSERVATIONS), 3n), (firstRows) => where(unordered(firstRows), (c) => isNotNull(c('x')))),
    sql: 'SELECT "t"."id" AS "id", "t"."region" AS "region", "t"."x" AS "x" FROM (SELECT "t"."id" AS "id", "t"."region" AS "region", "t"."x" AS "x" FROM "main"."observations" AS "t" ORDER BY "id" ASC NULLS LAST LIMIT $1) AS "t" WHERE "t"."x" IS NOT NULL',
  },
];

type Doubled = { readonly x: ScalarColumnType<'DOUBLE', 'nullable'> };

/** `x = x + x`, `depth` times over the observations' x. */
const doubled = (depth: number): Query<Doubled, never, 'unordered', Effect> =>
  Array.from({ length: depth }, () => 'step' as const).reduce<Query<Doubled, never, 'unordered', Effect>>(
    (relation) => select(relation, (c) => ({ x: add(c('x'), c('x')) })),
    select(OBSERVATIONS, (c) => ({ x: c('x') })),
  );

const sqlOf = (query: Result<AnyQuery, unknown>): Result<string, unknown> => andThen(query, (each) => map(emit(each), (rendered) => rendered.sql));

const lengthOf = (depth: number): Result<number, unknown> => map(emit(doubled(depth)), (rendered) => rendered.sql.length);

/** Both pipelines on a query, where it was built. */
const bothOf = async (connection: DuckDBConnection, query: Result<AnyQuery, unknown>): Promise<Result<Compared, unknown>> => {
  switch (query.result) {
    case 'failed':
      return query;
    case 'ok':
      return ok(await compared(connection, query.value));
  }
};

const RUNS: readonly Named[] = [...CASES, { name: 'x = x + x, 30 deep', query: ok(doubled(30)) }];

describe('block fusion', () => {
  it('writes the SQL each rule of the block algebra says', () => {
    expect(CASES.map((each) => ({ name: each.name, sql: sqlOf(each.query) }))).toEqual(CASES.map((each) => ({ name: each.name, sql: ok(each.sql) })));
  });

  it('writes text that grows by the same amount for each projection of a chain that reads its column twice', () => {
    const growth = andThen(lengthOf(10), (ten) => andThen(lengthOf(20), (twenty) => map(lengthOf(30), (thirty) => ({ first: twenty - ten, second: thirty - twenty }))));
    // Each projection after the first is `SELECT "t"."x" + "t"."x" AS "x" FROM (` and `) AS "t"` around the one below.
    expect(map(growth, (steps) => ({ even: steps.first === steps.second, perStep: steps.first / 10 }))).toEqual(ok({ even: true, perStep: 46 }));
  });

  it("returns the rows today's lowering returns, for every pinned query and for the chain", async () => {
    const outcomes = await withEngine(async (connection) => {
      await atBoundary(connection.run(CREATE));
      return inOrder(RUNS, async (each) => ({ name: each.name, both: await bothOf(connection, each.query) }));
    });
    expect(outcomes.map((each) => ({ name: each.name, ran: map(each.both, (both) => both.reference.ran) }))).toEqual(RUNS.map((each) => ({ name: each.name, ran: ok('rows') })));
    expect(outcomes).toEqual(outcomes.map((each) => ({ ...each, both: map(each.both, (both) => ({ ...both, ir: both.reference })) })));
  });
});
