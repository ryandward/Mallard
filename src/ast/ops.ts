/**
 * Scalar operators. Each one's result type is an entry of a table the engine answered
 * (`operators.generated.ts`), indexed by its operands' kinds as type parameters, so the static type and the
 * runtime column come from the same entry. Nullability and level combine through the tables in `axes.ts`;
 * owners and effects are unions. Effects follow DuckDB 2.0 as tested: exact arithmetic fails on overflow,
 * float arithmetic is IEEE, `//` fails on a zero divisor even for floats, `%` of floats does not.
 */
import { Param, type BindIssue } from '../emit/param.ts';
import { LEVEL_JOIN, NULLABILITY_JOIN, type Effect, type Level, type LevelJoin, type Nullability, type NullabilityJoin } from '../types/axes.ts';
import { FLOATNESS, type FloatnessOf, type ScalarKind } from '../types/catalog.generated.ts';
import { column, type AnyColumnType, type ScalarColumnType } from '../types/column.ts';
import { failed, ok, type Result } from '../types/result.ts';
import { Expr, type BinaryOperator, type ExprNode } from './expr.ts';
import {
  DIVIDE,
  INTEGER_DIVIDE,
  MINUS,
  MODULO,
  PLUS,
  TIMES,
  type Compare,
  type Divide,
  type IntegerDivide,
  type Minus,
  type Modulo,
  type Plus,
  type Times,
} from './operators.generated.ts';

/** An expression of a scalar kind. */
export type ScalarExpr<K extends ScalarKind, N extends Nullability, L extends Level, O, E extends Effect> = Expr<ScalarColumnType<K, N>, L, O, E>;

const binary = <K extends ScalarKind, N extends Nullability, L extends Level, O, E extends Effect>(
  operator: BinaryOperator,
  left: ExprNode,
  right: ExprNode,
  kind: K,
  nullability: N,
  level: L,
  owners: readonly O[],
  effects: readonly E[],
): ScalarExpr<K, N, L, O, E> => new Expr({ node: 'binary', operator, left, right }, column(kind, nullability), level, owners, effects);

/** What each arithmetic operator can fail with, by whether its result computes in floats or exactly. */
const ADDITIVE_EFFECTS = { float: [], exact: ['overflow'] } as const satisfies { readonly float: readonly Effect[]; readonly exact: readonly Effect[] };
const DIVIDE_EFFECTS = { float: [], exact: ['division-by-zero', 'overflow'] } as const satisfies { readonly float: readonly Effect[]; readonly exact: readonly Effect[] };
const INTEGER_DIVIDE_EFFECTS = { float: ['division-by-zero'], exact: ['division-by-zero', 'overflow'] } as const satisfies { readonly float: readonly Effect[]; readonly exact: readonly Effect[] };
const MODULO_EFFECTS = { float: [], exact: ['division-by-zero', 'overflow'] } as const satisfies { readonly float: readonly Effect[]; readonly exact: readonly Effect[] };
type AdditiveEffects = typeof ADDITIVE_EFFECTS;
type DivideEffects = typeof DIVIDE_EFFECTS;
type IntegerDivideEffects = typeof INTEGER_DIVIDE_EFFECTS;
type ModuloEffects = typeof MODULO_EFFECTS;

export const add = <KA extends ScalarKind & keyof Plus, KB extends ScalarKind & keyof Plus[KA], NA extends Nullability, NB extends Nullability, LA extends Level, LB extends Level & keyof LevelJoin[LA], OA, OB, EA extends Effect, EB extends Effect>(
  a: ScalarExpr<KA, NA, LA, OA, EA>,
  b: ScalarExpr<KB, NB, LB, OB, EB>,
): ScalarExpr<Plus[KA][KB], NullabilityJoin[NA][NB], LevelJoin[LA][LB], OA | OB, EA | EB | AdditiveEffects[FloatnessOf[Plus[KA][KB]]][number]> => {
  const kind = PLUS[a.column.type.kind][b.column.type.kind];
  return binary('+', a.node, b.node, kind, NULLABILITY_JOIN[a.column.nullability][b.column.nullability], LEVEL_JOIN[a.level][b.level], [...a.owners, ...b.owners], [
    ...a.effects,
    ...b.effects,
    ...ADDITIVE_EFFECTS[FLOATNESS[kind]],
  ]);
};

export const subtract = <KA extends ScalarKind & keyof Minus, KB extends ScalarKind & keyof Minus[KA], NA extends Nullability, NB extends Nullability, LA extends Level, LB extends Level & keyof LevelJoin[LA], OA, OB, EA extends Effect, EB extends Effect>(
  a: ScalarExpr<KA, NA, LA, OA, EA>,
  b: ScalarExpr<KB, NB, LB, OB, EB>,
): ScalarExpr<Minus[KA][KB], NullabilityJoin[NA][NB], LevelJoin[LA][LB], OA | OB, EA | EB | AdditiveEffects[FloatnessOf[Minus[KA][KB]]][number]> => {
  const kind = MINUS[a.column.type.kind][b.column.type.kind];
  return binary('-', a.node, b.node, kind, NULLABILITY_JOIN[a.column.nullability][b.column.nullability], LEVEL_JOIN[a.level][b.level], [...a.owners, ...b.owners], [
    ...a.effects,
    ...b.effects,
    ...ADDITIVE_EFFECTS[FLOATNESS[kind]],
  ]);
};

export const multiply = <KA extends ScalarKind & keyof Times, KB extends ScalarKind & keyof Times[KA], NA extends Nullability, NB extends Nullability, LA extends Level, LB extends Level & keyof LevelJoin[LA], OA, OB, EA extends Effect, EB extends Effect>(
  a: ScalarExpr<KA, NA, LA, OA, EA>,
  b: ScalarExpr<KB, NB, LB, OB, EB>,
): ScalarExpr<Times[KA][KB], NullabilityJoin[NA][NB], LevelJoin[LA][LB], OA | OB, EA | EB | AdditiveEffects[FloatnessOf[Times[KA][KB]]][number]> => {
  const kind = TIMES[a.column.type.kind][b.column.type.kind];
  return binary('*', a.node, b.node, kind, NULLABILITY_JOIN[a.column.nullability][b.column.nullability], LEVEL_JOIN[a.level][b.level], [...a.owners, ...b.owners], [
    ...a.effects,
    ...b.effects,
    ...ADDITIVE_EFFECTS[FLOATNESS[kind]],
  ]);
};

/** `/`: in DuckDB 2.0 it divides integers as DOUBLE, so `1/0` is infinity; only an INTERVAL result can fail. */
export const divide = <KA extends ScalarKind & keyof Divide, KB extends ScalarKind & keyof Divide[KA], NA extends Nullability, NB extends Nullability, LA extends Level, LB extends Level & keyof LevelJoin[LA], OA, OB, EA extends Effect, EB extends Effect>(
  a: ScalarExpr<KA, NA, LA, OA, EA>,
  b: ScalarExpr<KB, NB, LB, OB, EB>,
): ScalarExpr<Divide[KA][KB], NullabilityJoin[NA][NB], LevelJoin[LA][LB], OA | OB, EA | EB | DivideEffects[FloatnessOf[Divide[KA][KB]]][number]> => {
  const kind = DIVIDE[a.column.type.kind][b.column.type.kind];
  return binary('/', a.node, b.node, kind, NULLABILITY_JOIN[a.column.nullability][b.column.nullability], LEVEL_JOIN[a.level][b.level], [...a.owners, ...b.owners], [
    ...a.effects,
    ...b.effects,
    ...DIVIDE_EFFECTS[FLOATNESS[kind]],
  ]);
};

/** `//`: fails on a zero divisor for every kind, floats included, and on overflow where exact. */
export const integerDivide = <KA extends ScalarKind & keyof IntegerDivide, KB extends ScalarKind & keyof IntegerDivide[KA], NA extends Nullability, NB extends Nullability, LA extends Level, LB extends Level & keyof LevelJoin[LA], OA, OB, EA extends Effect, EB extends Effect>(
  a: ScalarExpr<KA, NA, LA, OA, EA>,
  b: ScalarExpr<KB, NB, LB, OB, EB>,
): ScalarExpr<IntegerDivide[KA][KB], NullabilityJoin[NA][NB], LevelJoin[LA][LB], OA | OB, EA | EB | IntegerDivideEffects[FloatnessOf[IntegerDivide[KA][KB]]][number]> => {
  const kind = INTEGER_DIVIDE[a.column.type.kind][b.column.type.kind];
  return binary('//', a.node, b.node, kind, NULLABILITY_JOIN[a.column.nullability][b.column.nullability], LEVEL_JOIN[a.level][b.level], [...a.owners, ...b.owners], [
    ...a.effects,
    ...b.effects,
    ...INTEGER_DIVIDE_EFFECTS[FLOATNESS[kind]],
  ]);
};

/** `%`: exact remainders fail on a zero divisor and on overflow; a float remainder by zero is NaN. */
export const modulo = <KA extends ScalarKind & keyof Modulo, KB extends ScalarKind & keyof Modulo[KA], NA extends Nullability, NB extends Nullability, LA extends Level, LB extends Level & keyof LevelJoin[LA], OA, OB, EA extends Effect, EB extends Effect>(
  a: ScalarExpr<KA, NA, LA, OA, EA>,
  b: ScalarExpr<KB, NB, LB, OB, EB>,
): ScalarExpr<Modulo[KA][KB], NullabilityJoin[NA][NB], LevelJoin[LA][LB], OA | OB, EA | EB | ModuloEffects[FloatnessOf[Modulo[KA][KB]]][number]> => {
  const kind = MODULO[a.column.type.kind][b.column.type.kind];
  return binary('%', a.node, b.node, kind, NULLABILITY_JOIN[a.column.nullability][b.column.nullability], LEVEL_JOIN[a.level][b.level], [...a.owners, ...b.owners], [
    ...a.effects,
    ...b.effects,
    ...MODULO_EFFECTS[FLOATNESS[kind]],
  ]);
};

type ComparisonOperator = '=' | '<>' | '<' | '<=' | '>' | '>=';

/** A comparison of two kinds the engine compares without an implicit cast that can fail (`COMPARE`). */
const comparison =
  (operator: ComparisonOperator) =>
  <KA extends ScalarKind & keyof Compare, KB extends ScalarKind & keyof Compare[KA], NA extends Nullability, NB extends Nullability, LA extends Level, LB extends Level & keyof LevelJoin[LA], OA, OB, EA extends Effect, EB extends Effect>(
    a: ScalarExpr<KA, NA, LA, OA, EA>,
    b: ScalarExpr<KB, NB, LB, OB, EB>,
  ): ScalarExpr<'BOOLEAN', NullabilityJoin[NA][NB], LevelJoin[LA][LB], OA | OB, EA | EB> =>
    binary(operator, a.node, b.node, 'BOOLEAN', NULLABILITY_JOIN[a.column.nullability][b.column.nullability], LEVEL_JOIN[a.level][b.level], [...a.owners, ...b.owners], [
      ...a.effects,
      ...b.effects,
    ]);

export const eq = comparison('=');
export const ne = comparison('<>');
export const lt = comparison('<');
export const le = comparison('<=');
export const gt = comparison('>');
export const ge = comparison('>=');

const logical =
  (operator: 'AND' | 'OR') =>
  <NA extends Nullability, NB extends Nullability, LA extends Level, LB extends Level & keyof LevelJoin[LA], OA, OB, EA extends Effect, EB extends Effect>(
    a: ScalarExpr<'BOOLEAN', NA, LA, OA, EA>,
    b: ScalarExpr<'BOOLEAN', NB, LB, OB, EB>,
  ): ScalarExpr<'BOOLEAN', NullabilityJoin[NA][NB], LevelJoin[LA][LB], OA | OB, EA | EB> =>
    binary(operator, a.node, b.node, 'BOOLEAN', NULLABILITY_JOIN[a.column.nullability][b.column.nullability], LEVEL_JOIN[a.level][b.level], [...a.owners, ...b.owners], [
      ...a.effects,
      ...b.effects,
    ]);

export const and = logical('AND');
export const or = logical('OR');

export const not = <N extends Nullability, L extends Level, O, E extends Effect>(a: ScalarExpr<'BOOLEAN', N, L, O, E>): ScalarExpr<'BOOLEAN', N, L, O, E> =>
  new Expr({ node: 'not', operand: a.node }, column('BOOLEAN', a.column.nullability), a.level, a.owners, a.effects);

/** Whether a value is SQL NULL. It is never NULL itself, and it says nothing about NaN. */
export const isNull = <C extends AnyColumnType, L extends Level, O, E extends Effect>(a: Expr<C, L, O, E>): ScalarExpr<'BOOLEAN', 'not-null', L, O, E> =>
  new Expr({ node: 'is-null', operand: a.node }, column('BOOLEAN', 'not-null'), a.level, a.owners, a.effects);

export const isNotNull = <C extends AnyColumnType, L extends Level, O, E extends Effect>(a: Expr<C, L, O, E>): ScalarExpr<'BOOLEAN', 'not-null', L, O, E> =>
  new Expr({ node: 'is-not-null', operand: a.node }, column('BOOLEAN', 'not-null'), a.level, a.owners, a.effects);

/** `CAST(a AS kind)`: NULL stays NULL, and a value the engine cannot convert fails the query (`Conversion`). */
export const cast = <K extends ScalarKind, C extends AnyColumnType, L extends Level, O, E extends Effect>(a: Expr<C, L, O, E>, kind: K): ScalarExpr<K, C['nullability'], L, O, E | 'cast'> =>
  new Expr({ node: 'cast', operand: a.node, type: column(kind, a.column.nullability).type }, column(kind, a.column.nullability), a.level, a.owners, [...a.effects, 'cast']);

/** `TRY_CAST(a AS kind)`: a value the engine cannot convert becomes NULL, so the result can always be NULL. */
export const tryCast = <K extends ScalarKind, C extends AnyColumnType, L extends Level, O, E extends Effect>(a: Expr<C, L, O, E>, kind: K): ScalarExpr<K, 'nullable', L, O, E> =>
  new Expr({ node: 'try-cast', operand: a.node, type: column(kind, 'nullable').type }, column(kind, 'nullable'), a.level, a.owners, a.effects);

/** The nullability of `coalesce(a, b)`: NULL only where both can be. */
const COALESCE_JOIN = {
  nullable: { nullable: 'nullable', 'not-null': 'not-null' },
  'not-null': { nullable: 'not-null', 'not-null': 'not-null' },
} as const satisfies { readonly [A in Nullability]: { readonly [B in Nullability]: Nullability } };
type CoalesceJoin = typeof COALESCE_JOIN;

/** `coalesce(a, b)`: removes SQL NULL, and leaves NaN and infinities as they are. */
export const coalesce = <K extends ScalarKind, NA extends Nullability, NB extends Nullability, LA extends Level, LB extends Level & keyof LevelJoin[LA], OA, OB, EA extends Effect, EB extends Effect>(
  a: ScalarExpr<K, NA, LA, OA, EA>,
  b: ScalarExpr<K, NB, LB, OB, EB>,
): ScalarExpr<K, CoalesceJoin[NA][NB], LevelJoin[LA][LB], OA | OB, EA | EB> =>
  new Expr(
    { node: 'coalesce', operands: { first: a.node, rest: [b.node] } },
    column(a.column.type.kind, COALESCE_JOIN[a.column.nullability][b.column.nullability]),
    LEVEL_JOIN[a.level][b.level],
    [...a.owners, ...b.owners],
    [...a.effects, ...b.effects],
  );

/** A constant, bound as a parameter of its exact type. */
const constant = <K extends 'BOOLEAN' | 'INTEGER' | 'BIGINT' | 'DOUBLE' | 'VARCHAR'>(param: Param<K>): ScalarExpr<K, 'not-null', 'const', never, never> =>
  new Expr({ node: 'param', param }, column(param.kind, 'not-null'), 'const', [], []);

/** A DOUBLE, any IEEE value: NaN, the infinities and negative zero are bound as they are. */
export const double = (value: number): ScalarExpr<'DOUBLE', 'not-null', 'const', never, never> => constant(new Param('DOUBLE', value));

export const varchar = (value: string): ScalarExpr<'VARCHAR', 'not-null', 'const', never, never> => constant(new Param('VARCHAR', value));

export const boolean = (value: boolean): ScalarExpr<'BOOLEAN', 'not-null', 'const', never, never> => constant(new Param('BOOLEAN', value));

const INTEGER_MIN = -(2 ** 31);
const INTEGER_MAX = 2 ** 31 - 1;
const BIGINT_MIN = -(2n ** 63n);
const BIGINT_MAX = 2n ** 63n - 1n;

/** An INTEGER, if the number is one: a whole number that fits in 32 bits. */
export const integer = (value: number): Result<ScalarExpr<'INTEGER', 'not-null', 'const', never, never>, BindIssue> =>
  !Number.isInteger(value)
    ? failed({ issue: 'not-an-integer', kind: 'INTEGER', value })
    : value < INTEGER_MIN || value > INTEGER_MAX
      ? failed({ issue: 'out-of-range', kind: 'INTEGER', value: String(value) })
      : ok(constant(new Param('INTEGER', value)));

/** A BIGINT, if the number fits in 64 bits. */
export const bigint = (value: bigint): Result<ScalarExpr<'BIGINT', 'not-null', 'const', never, never>, BindIssue> =>
  value < BIGINT_MIN || value > BIGINT_MAX ? failed({ issue: 'out-of-range', kind: 'BIGINT', value: String(value) }) : ok(constant(new Param('BIGINT', value)));
