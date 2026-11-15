/**
 * Queries and programs at scale, for the tests that bound how a pass's time grows: a table of any width, a select
 * of one expression over each of its columns (as a query, and as the program reification makes of it), and a
 * chain of expressions that each read the one before twice.
 *
 * A run is timed in batches of enough runs to take ten milliseconds together, so a short run is not lost in the
 * timer's grain. Two sizes are timed in turn, seven batches each, and the fastest batch of each counts: a pause
 * the runtime takes, or a slow stretch of the machine, falls on both sizes or on neither.
 */
import { Scope } from '../../src/ast/expr.ts';
import { add, double, type ScalarExpr } from '../../src/ast/ops.ts';
import { select, table, type Query, type Relation, type SourceColumn } from '../../src/ast/relation.ts';
import { Param } from '../../src/emit/param.ts';
import type { ExpressionBinding, NamedAtom, Program, RelationBinding } from '../../src/ir/ir.ts';
import type { Effect } from '../../src/types/axes.ts';
import { column, type ScalarColumnType } from '../../src/types/column.ts';

const DIGITS: readonly string[] = [...'0123456789'];

/** Every number of up to five digits, in order. */
const NUMBERS: readonly number[] = DIGITS.flatMap((a) => DIGITS.flatMap((b) => DIGITS.flatMap((c) => DIGITS.flatMap((d) => DIGITS.map((e) => Number(`${a}${b}${c}${d}${e}`))))));

/** The pan-cancer file's width: a sample column and 20,531 genes. */
export const PAN_CANCER_WIDTH = 20_532;

/** A quarter of it, so that four times it is the whole. */
export const QUARTER_WIDTH = 5_133;

type Value = ScalarColumnType<'DOUBLE', 'nullable'>;

/** A schema of any number of nullable DOUBLE columns. */
export type Wide = { readonly [name: string]: Value };

/** The numbers of a table's columns, from 0 to its width. */
const numbersBelow = (width: number): readonly number[] => NUMBERS.filter((number) => number < width);

/** The names of a table `width` columns wide: `c0` and on. */
export const namesOf = (width: number): readonly string[] => numbersBelow(width).map((number) => `c${number}`);

export const wideTable = (width: number): Relation<Wide, never> =>
  table<Wide>({ first: 'main', rest: ['wide'] }, Object.fromEntries(namesOf(width).map((name) => [name, column('DOUBLE', 'nullable')])));

/** A select of one expression over each column of a table `width` columns wide: the column plus one. */
export const perColumn = (width: number): Query<Wide, never, 'unordered', Effect> => {
  const names = namesOf(width);
  return select(wideTable(width), (c) => Object.fromEntries(names.map((name) => [name, add(c(name), double(1))])));
};

/**
 * The program reification makes of `perColumn(width)`, made by hand, so that a pass after reification is timed at
 * a width whatever reification costs there: a source, one binding for each column plus one, and a select of them.
 */
export const perColumnProgram = (width: number): Program => {
  const scope = new Scope();
  const numbers = numbersBelow(width);
  const columns: readonly SourceColumn[] = numbers.map((number) => ({ name: `c${number}`, column: column('DOUBLE', 'nullable') }));
  const expressions: readonly ExpressionBinding[] = numbers.map((number) => ({
    name: `e${number + 1}`,
    operation: { op: 'binary', operator: '+', left: { atom: 'column', scope, name: `c${number}` }, right: { atom: 'param', param: new Param('DOUBLE', 1) } },
    column: column('DOUBLE', 'nullable'),
    level: 'row',
    purity: 'pure',
    effects: [],
    uses: 1,
  }));
  const items: readonly NamedAtom[] = numbers.map((number) => ({ name: `c${number}`, value: { atom: 'expression', name: `e${number + 1}` } }));
  const relations: readonly RelationBinding[] = [
    {
      name: 'r1',
      operation: { op: 'source', source: { origin: { origin: 'table', name: { first: 'main', rest: ['wide'] } }, columns } },
      columns,
      purity: 'pure',
      determinism: 'deterministic',
      effects: [],
      uses: 1,
    },
    { name: 'r2', operation: { op: 'select', from: 'r1', scope, items }, columns, purity: 'pure', determinism: 'deterministic', effects: [], uses: 1 },
  ];
  return { relations, expressions, body: { body: 'rows', relation: 'r2' } };
};

/** A column added to itself, then that sum added to itself, and so on, `depth` times: one expression, shared by identity at every step. */
export const doubling = <O>(start: ScalarExpr<'DOUBLE', 'nullable', 'row', O, never>, depth: number): ScalarExpr<'DOUBLE', 'nullable', 'row', O, never> =>
  Array.from({ length: depth }, () => 'step' as const).reduce<ScalarExpr<'DOUBLE', 'nullable', 'row', O, never>>((value) => add(value, value), start);

/** A select of one column, computed by a chain of `depth` shared expressions over a table of one column. */
export const sharedChain = (depth: number): Query<Wide, never, 'unordered', Effect> => select(wideTable(1), (c) => ({ c0: doubling(c('c0'), depth) }));

/** The milliseconds `runs` runs of some work take together. */
const elapsed = (work: () => void, runs: number): number => {
  const started = performance.now();
  for (const run of Array.from({ length: runs }, () => work)) {
    run();
  }
  return performance.now() - started;
};

/** How many runs of some work take ten milliseconds together: doubling from one, which also warms the work up. */
const calibrated = (work: () => void, runs: number): number => (runs >= 1 << 20 || elapsed(work, runs) >= 10 ? runs : calibrated(work, runs * 2));

/** How much longer some work takes on the larger of two inputs than on the smaller, with each time in milliseconds. */
export interface Growth {
  readonly small: number;
  readonly large: number;
  readonly ratio: number;
}

/** One round: a batch on each input, in turn, each as milliseconds per run. */
interface Round {
  readonly small: number;
  readonly large: number;
}

export const growthOf = <T>(small: T, large: T, work: (input: T) => void): Growth => {
  const onSmall = (): void => work(small);
  const onLarge = (): void => work(large);
  const smallRuns = calibrated(onSmall, 1);
  const largeRuns = calibrated(onLarge, 1);
  const fastest = Array.from({ length: 7 }, (): Round => ({ small: elapsed(onSmall, smallRuns) / smallRuns, large: elapsed(onLarge, largeRuns) / largeRuns })).reduce<Round>(
    (best, round) => ({ small: Math.min(best.small, round.small), large: Math.min(best.large, round.large) }),
    { small: Number.POSITIVE_INFINITY, large: Number.POSITIVE_INFINITY },
  );
  return { small: fastest.small, large: fastest.large, ratio: fastest.large / fastest.small };
};

/** How a growth reads in a test's failure. */
export const growthText = (growth: Growth, small: string, large: string): string => `${growth.small.toFixed(3)} ms at ${small}, ${growth.large.toFixed(3)} ms at ${large}`;
