/**
 * Random queries for the differential test: chains of filters, projections, groupings and first rows over a
 * table whose every column, and every relation built from it, is a nullable DOUBLE named `a`, `b` or `c`. One
 * schema throughout lets a seeded generator choose any operator at any step and stay typed.
 *
 * The values are small integers and halves, and the queries add, subtract, multiply by a constant and multiply
 * two values together. A product of products soon needs more bits than a DOUBLE holds, and then a sum depends on
 * the order DuckDB adds in, so DOUBLE results are compared with the evaluator's (`evaluate.ts`) within a relative
 * tolerance (`pipelines.ts`). The first rows of an order are ordered by all three columns, so tied rows are equal
 * rows, and which of them are kept cannot change the result.
 */
import { add, coalesce, double, gt, isNotNull, multiply, subtract, tryCast } from '../../src/ast/ops.ts';
import { ascending, descending, groupBy, limit, orderBy, select, table, unordered, where, type Columns, type Readable, type RowProjection } from '../../src/ast/relation.ts';
import type { Effect } from '../../src/types/axes.ts';
import { column, type ScalarColumnType } from '../../src/types/column.ts';
import { NULL } from '../../src/types/null.ts';
import type { ScalarExpr } from '../../src/ast/ops.ts';
import { rowOf, type Row, type Value } from './evaluate.ts';

type Double = ScalarColumnType<'DOUBLE', 'nullable'>;

/** A type, not an interface: only a type's literal keys meet a schema's index signature. */
export type Uniform = {
  readonly a: Double;
  readonly b: Double;
  readonly c: Double;
};

export const UNIFORM_TABLE = 'main.uniform';

export const UNIFORM = table<Uniform>({ first: 'main', rest: ['uniform'] }, { a: column('DOUBLE', 'nullable'), b: column('DOUBLE', 'nullable'), c: column('DOUBLE', 'nullable') });

/** A relation of the uniform schema. */
export type Uniformly = Readable<Uniform, never, Effect>;

/** The next seed, by the constants of the C standard's example generator. */
export const nextSeed = (seed: number): number => (seed * 1103515245 + 12345) % 2 ** 31;

/** A choice among `count`, from a seed's high bits. */
const choose = (seed: number, count: number): number => Math.floor(seed / 65536) % count;

type Name = 'a' | 'b' | 'c';

const nameOf = (seed: number): Name => {
  switch (choose(seed, 3)) {
    case 0:
      return 'a';
    case 1:
      return 'b';
    default:
      return 'c';
  }
};

const constantOf = (seed: number): ScalarExpr<'DOUBLE', 'not-null', 'const', never, never> => {
  switch (choose(seed, 4)) {
    case 0:
      return double(0);
    case 1:
      return double(0.5);
    case 2:
      return double(-1);
    default:
      return double(2);
  }
};

/**
 * A value computed from a row: a column, or two columns or a column and a constant combined; or a sum read twice by
 * the one expression that holds it, once where every row evaluates it and once behind a COALESCE guard.
 */
const valueOf = <O>(c: Columns<Uniform, O>, seed: number): ScalarExpr<'DOUBLE', 'nullable', 'row', O, never> => {
  const first = nextSeed(seed);
  const second = nextSeed(first);
  switch (choose(seed, 6)) {
    case 0:
      return c(nameOf(first));
    case 1:
      return add(c(nameOf(first)), c(nameOf(second)));
    case 2:
      return subtract(c(nameOf(first)), c(nameOf(second)));
    case 3: {
      const sum = add(c(nameOf(first)), c(nameOf(second)));
      return multiply(sum, sum);
    }
    case 4: {
      const difference = subtract(c(nameOf(first)), c(nameOf(second)));
      return coalesce(c(nameOf(nextSeed(second))), add(difference, difference));
    }
    default:
      return multiply(c(nameOf(first)), constantOf(second));
  }
};

const filtered = (relation: Uniformly, seed: number): Uniformly =>
  where(relation, (c) => {
    const first = nextSeed(seed);
    switch (choose(seed, 3)) {
      case 0:
        return isNotNull(c(nameOf(first)));
      case 1:
        return gt(c(nameOf(first)), c(nameOf(nextSeed(first))));
      default:
        return gt(valueOf(c, first), constantOf(nextSeed(first)));
    }
  });

/** A constant of the uniform schema: never NULL, but typed as a value that can be, as TRY_CAST types it. */
const constantItemOf = (seed: number): ScalarExpr<'DOUBLE', 'nullable', 'const', never, never> => tryCast(constantOf(seed), 'DOUBLE');

/** A projection's items: values computed from each row, or constants alone, which read nothing of the relation below. */
const itemsOf = <O>(c: Columns<Uniform, O>, seed: number): RowProjection<Uniform, O, never> => {
  const second = nextSeed(seed);
  const third = nextSeed(second);
  const fourth = nextSeed(third);
  switch (choose(seed, 4)) {
    case 0:
      return { a: constantItemOf(second), b: constantItemOf(third), c: constantItemOf(fourth) };
    default:
      return { a: valueOf(c, second), b: valueOf(c, third), c: valueOf(c, fourth) };
  }
};

const projected = (relation: Uniformly, seed: number): Uniformly => select(relation, (c) => itemsOf(c, seed));

/**
 * A grouping by one column, or by none: one group of every row, which is one row even when there are no rows; or by
 * one column, with items that share an expression of their aggregates.
 */
const grouped = (relation: Uniformly, seed: number): Uniformly => {
  const second = nextSeed(seed);
  const third = nextSeed(second);
  switch (choose(nextSeed(third), 4)) {
    case 0:
      return groupBy(
        relation,
        () => ({}),
        (g) => ({ a: g.sum(g.rows(nameOf(seed))), b: g.sum(g.rows(nameOf(second))), c: g.max(g.rows(nameOf(third))) }),
      );
    case 1:
      return groupBy(
        relation,
        (c) => ({ a: c(nameOf(seed)) }),
        (g) => {
          const spread = subtract(g.max(g.rows(nameOf(second))), g.sum(g.rows(nameOf(third))));
          return { a: g.key('a'), b: spread, c: multiply(spread, spread) };
        },
      );
    default:
      return groupBy(
        relation,
        (c) => ({ a: c(nameOf(seed)) }),
        (g) => ({ a: g.key('a'), b: g.sum(g.rows(nameOf(second))), c: g.max(g.rows(nameOf(third))) }),
      );
  }
};

/** The first rows of an order by every column; a count no limit accepts leaves the relation as it is. */
const firstRows = (relation: Uniformly, seed: number): Uniformly => {
  const ordered = orderBy(relation, (c) => ({ first: ascending(c('a'), 'nulls-last'), rest: [descending(c('b'), 'nulls-first'), ascending(c('c'), 'nulls-last')] }));
  const limited = limit(ordered, BigInt(choose(seed, 6)));
  switch (limited.result) {
    case 'ok':
      return unordered(limited.value);
    case 'failed':
      return relation;
  }
};

const stepOf = (relation: Uniformly, seed: number): Uniformly => {
  const next = nextSeed(seed);
  switch (choose(seed, 4)) {
    case 0:
      return filtered(relation, next);
    case 1:
      return projected(relation, next);
    case 2:
      return grouped(relation, next);
    default:
      return firstRows(relation, next);
  }
};

/** A random chain of one to six operators over the uniform table, the same for the same seed. */
export const uniformQuery = (seed: number): Uniformly => {
  const mixed = nextSeed(nextSeed(seed));
  const length = 1 + choose(mixed, 6);
  return Array.from({ length }, () => 'step' as const).reduce<{ readonly relation: Uniformly; readonly seed: number }>(
    (built) => ({ relation: stepOf(built.relation, built.seed), seed: nextSeed(nextSeed(built.seed)) }),
    { relation: UNIFORM, seed: nextSeed(mixed) },
  ).relation;
};

/** The uniform table's rows, as SQL: values from a small set of integers, halves and NULLs. */
/** A value of the uniform table, from a seed: an integer or a half from -2 to 2, or NULL. */
const tableValueOf = (pick: number): Value => {
  switch (choose(pick, 8)) {
    case 0:
      return NULL;
    case 1:
      return -2;
    case 2:
      return -1;
    case 3:
      return 0;
    case 4:
      return 0.5;
    case 5:
      return 1;
    case 6:
      return 1.5;
    default:
      return 2;
  }
};

/** The uniform table's rows, the same for the same seed. */
export const uniformRows = (seed: number, count: number): readonly Row[] =>
  Array.from({ length: count }, () => 'row' as const).reduce<{ readonly rows: readonly Row[]; readonly seed: number }>(
    (built) => {
      const a = nextSeed(built.seed);
      const b = nextSeed(a);
      const c = nextSeed(b);
      return { rows: [...built.rows, rowOf({ a: tableValueOf(a), b: tableValueOf(b), c: tableValueOf(c) })], seed: c };
    },
    { rows: [], seed },
  ).rows;
