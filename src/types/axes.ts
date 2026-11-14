/**
 * The facts Mallard tracks about a value besides its physical type, each on its own axis: whether it can be
 * NULL, which IEEE classes a float can take, where it is evaluated, and how evaluating it can fail. Each
 * combining rule is a table indexed by the operands' facts, so an operator's static type and its runtime
 * value come from the same entry.
 */

export type Nullability = 'nullable' | 'not-null';

/** The nullability of a value computed from two others: NULL in, NULL out. */
export const NULLABILITY_JOIN = {
  nullable: { nullable: 'nullable', 'not-null': 'nullable' },
  'not-null': { nullable: 'nullable', 'not-null': 'not-null' },
} as const satisfies { readonly [A in Nullability]: { readonly [B in Nullability]: Nullability } };
export type NullabilityJoin = typeof NULLABILITY_JOIN;

/** The classes an IEEE 754 float can fall in. A FLOAT or DOUBLE read from storage may be any of them. */
export type FloatClass = 'finite' | 'nan' | '+inf' | '-inf';
export const FLOAT_CLASSES: readonly FloatClass[] = ['finite', 'nan', '+inf', '-inf'];

/**
 * Where a value is evaluated: once (`const`), for each row of a scope (`row`), for each group of a grouping
 * (`group`), or for each row over a window of rows (`window`).
 */
export type Level = 'const' | 'row' | 'group' | 'window';

/**
 * The level of a value computed from two others, for the pairs that can meet in one expression. A row value
 * and a group value cannot: a grouping's projection reads rows only through aggregates.
 */
const LEVEL_PAIRS = {
  const: { const: 'const', row: 'row', group: 'group', window: 'window' },
  row: { const: 'row', row: 'row', window: 'window' },
  group: { const: 'group', group: 'group' },
  window: { const: 'window', row: 'window', window: 'window' },
} as const;

/**
 * The table's type states that every entry is a level, so an entry read with generic keys is still known to
 * be one: TypeScript substitutes the keys into the mapped type.
 */
type LevelTable<T> = { readonly [A in keyof T]: { readonly [B in keyof T[A]]: T[A][B] & Level } };

export const LEVEL_JOIN: LevelTable<typeof LEVEL_PAIRS> = LEVEL_PAIRS;
export type LevelJoin = typeof LEVEL_JOIN;

/**
 * How evaluating a value can fail in DuckDB 2.0: exact arithmetic out of range (`Out of Range`), `//` or `%`
 * by zero, a cast that cannot convert its value (`Conversion`), and a scalar subquery of more than one row.
 * Float arithmetic never fails: it is IEEE, so `1/0` is infinity.
 */
export type Effect = 'overflow' | 'division-by-zero' | 'cast' | 'cardinality';
