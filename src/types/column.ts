/**
 * A column type: a physical type, whether its values can be NULL, which IEEE classes they can take, and the
 * parser that turns a raw value into the TypeScript value its static type promises. `Column` is opaque: only
 * the constructors here make one, each composing its parser from its children's, so a column's static value
 * type and its parser cannot disagree.
 */
import type { FloatClass, Nullability } from './axes.ts';
import { FLOAT_CLASSES_OF, type FloatClassesOf, type ScalarKind } from './catalog.generated.ts';
import { scalar, type ScalarType, type DuckType } from './duck_type.ts';
import { NULL, type Null } from './null.ts';
import { SCALAR_PARSERS, orNull, notNull, type Parser, type ScalarValues } from './values.ts';

/** The static facts of a column: its physical type, nullability, float classes, and the value it parses to. */
export interface ColumnType<T extends DuckType, N extends Nullability, F extends FloatClass, V> {
  readonly type: T;
  readonly nullability: N;
  readonly float: F;
  readonly value: V;
}

export type AnyColumnType = ColumnType<DuckType, Nullability, FloatClass, unknown>;

export class Column<C extends AnyColumnType> {
  readonly #column = 'column';
  readonly type: C['type'];
  readonly nullability: C['nullability'];
  readonly floats: readonly C['float'][];
  readonly parse: Parser<C['value']>;

  constructor(type: C['type'], nullability: C['nullability'], floats: readonly C['float'][], parse: Parser<C['value']>) {
    this.type = type;
    this.nullability = nullability;
    this.floats = floats;
    this.parse = parse;
  }

  /** What kind of handle this is, for diagnostics. */
  get handle(): string {
    return this.#column;
  }

  /** A column holds itself, so a record of columns reads like a record of expressions: each by its `column`. */
  get column(): Column<C> {
    return this;
  }
}

/** A value whose column may hold NULL, or may not: `NULL` joins the values exactly when the column is nullable. */
export interface Nulled<V> {
  readonly nullable: V | Null;
  readonly 'not-null': V;
}

/** How a column's nullability wraps the parser of its non-NULL values. */
export const WRAP: { readonly [N in Nullability]: <V>(parse: Parser<V>) => Parser<Nulled<V>[N]> } = {
  nullable: (parse) => orNull(parse, NULL),
  'not-null': (parse) => notNull(parse, 'a value that is not NULL'),
};

/** A column of a scalar type. */
export type ScalarColumnType<K extends ScalarKind, N extends Nullability> = ColumnType<ScalarType<K>, N, FloatClassesOf[K], Nulled<ScalarValues[K]>[N]>;

export const column = <K extends ScalarKind, N extends Nullability>(kind: K, nullability: N): Column<ScalarColumnType<K, N>> =>
  new Column<ScalarColumnType<K, N>>(scalar(kind), nullability, FLOAT_CLASSES_OF[kind], WRAP[nullability](SCALAR_PARSERS[kind]));
