/**
 * Queries at scale, for the tests that bound how a pass's time grows: a table of any width, a select of one
 * expression over each of its columns, a chain of expressions that each read the one before twice, and such a
 * chain filtering a table of any width.
 *
 * A run is timed in batches of enough runs to take fifty milliseconds together, so a short run is not lost in the
 * timer's grain and a collection the runtime makes is spread over many runs. Seven rounds each time a batch of the
 * smaller size and, right after it, a batch of the larger, and the growth is the median of the rounds' ratios: the
 * two batches of a round share whatever the machine is doing then, and the median sets aside a round that a pause
 * fell into.
 */
import { add, double, gt, type ScalarExpr } from '../../src/ast/ops.ts';
import { select, table, where, type Query, type Relation } from '../../src/ast/relation.ts';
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

/** A column added to itself, then that sum added to itself, and so on, `depth` times: one expression, shared by identity at every step. */
export const doubling = <O>(start: ScalarExpr<'DOUBLE', 'nullable', 'row', O, never>, depth: number): ScalarExpr<'DOUBLE', 'nullable', 'row', O, never> =>
  Array.from({ length: depth }, () => 'step' as const).reduce<ScalarExpr<'DOUBLE', 'nullable', 'row', O, never>>((value) => add(value, value), start);

/** A select of one column, computed by a chain of `depth` shared expressions over a table of one column. */
export const sharedChain = (depth: number): Query<Wide, never, 'unordered', Effect> => select(wideTable(1), (c) => ({ c0: doubling(c('c0'), depth) }));

/**
 * A filter of a table `width` columns wide by a chain of `depth` shared expressions over its first column. A filter
 * passes every column of the table on, so each SELECT that computes a step of the chain carries them all.
 */
export const filteredChain = (width: number, depth: number): Query<Wide, never, 'unordered', Effect> => where(wideTable(width), (c) => gt(doubling(c('c0'), depth), double(0)));

/** The milliseconds `runs` runs of some work take together. */
const elapsed = (work: () => void, runs: number): number => {
  const started = performance.now();
  for (const run of Array.from({ length: runs }, () => work)) {
    run();
  }
  return performance.now() - started;
};

/** How many runs of some work take fifty milliseconds together: doubling from one, which also warms the work up. */
const calibrated = (work: () => void, runs: number): number => (runs >= 1 << 20 || elapsed(work, runs) >= 50 ? runs : calibrated(work, runs * 2));

/** How much longer some work takes on the larger of two inputs than on the smaller, with each time in milliseconds. */
export interface Growth {
  readonly small: number;
  readonly large: number;
  readonly ratio: number;
}

/** One round: a batch on each input, one right after the other, each as milliseconds per run. */
interface Round {
  readonly small: number;
  readonly large: number;
}

/** The median of some numbers: the one with fewer than half of them below it and at most half above it. */
const medianOf = (values: readonly number[]): number =>
  Math.min(...values.filter((value) => 2 * values.filter((other) => other < value).length < values.length && 2 * values.filter((other) => other > value).length <= values.length));

export const growthOf = <T>(small: T, large: T, work: (input: T) => void): Growth => {
  const onSmall = (): void => work(small);
  const onLarge = (): void => work(large);
  const smallRuns = calibrated(onSmall, 1);
  const largeRuns = calibrated(onLarge, 1);
  const rounds = Array.from({ length: 7 }, (): Round => ({ small: elapsed(onSmall, smallRuns) / smallRuns, large: elapsed(onLarge, largeRuns) / largeRuns }));
  return {
    small: medianOf(rounds.map((round) => round.small)),
    large: medianOf(rounds.map((round) => round.large)),
    ratio: medianOf(rounds.map((round) => round.large / round.small)),
  };
};

/** How a growth reads in a test's note and its failure. */
export const growthText = (growth: Growth, small: string, large: string): string =>
  `${growth.small.toFixed(3)} ms at ${small}, ${growth.large.toFixed(3)} ms at ${large}: ${growth.ratio.toFixed(2)} times as long`;
