/**
 * Expressions: opaque handles over an immutable node, each carrying the facts its static type states (its
 * column type, level, owners and effects) as runtime values too, so the compiler can check what the types
 * cannot reach. Only Mallard's constructors make an `Expr`.
 */
import type { AnyParam } from '../emit/param.ts';
import type { Effect, Level } from '../types/axes.ts';
import type { AnyColumnType, Column } from '../types/column.ts';
import type { DuckType } from '../types/duck_type.ts';
import type { NonEmpty } from '../types/result.ts';

const ownerBrand: unique symbol = Symbol('mallard.owner');

/** Something a value can belong to: a row scope or a grouping. Its static type is a binder no other scope shares. */
export interface Owner {
  readonly [ownerBrand]: 'owner';
}

/** The rows one relation hands a callback: every column reference made there belongs to this scope. */
export class Scope implements Owner {
  readonly [ownerBrand] = 'owner' as const;
  readonly #scope = 'scope';

  /** What kind of handle this is, for diagnostics. */
  get handle(): string {
    return this.#scope;
  }
}

/** One grouping: its keys and aggregates belong to it, and to no other grouping or row scope. */
export class Group implements Owner {
  readonly [ownerBrand] = 'owner' as const;
  readonly #group = 'group';

  get handle(): string {
    return this.#group;
  }
}

export type BinaryOperator = '+' | '-' | '*' | '/' | '//' | '%' | '=' | '<>' | '<' | '<=' | '>' | '>=' | 'AND' | 'OR';

export type AggregateFunction = 'count' | 'sum' | 'avg' | 'min' | 'max';

/**
 * An expression as the compiler reads it. Its operands are expressions, not bare nodes, so every node of the
 * tree keeps the facts it was built with (column type, level, owners, effects), and a node read twice is one
 * object read twice.
 */
export type ExprNode =
  | { readonly node: 'column'; readonly scope: Scope; readonly name: string }
  | { readonly node: 'key'; readonly group: Group; readonly name: string; readonly key: AnyExpr }
  | { readonly node: 'param'; readonly param: AnyParam }
  | { readonly node: 'binary'; readonly operator: BinaryOperator; readonly left: AnyExpr; readonly right: AnyExpr }
  | { readonly node: 'not'; readonly operand: AnyExpr }
  | { readonly node: 'is-null'; readonly operand: AnyExpr }
  | { readonly node: 'is-not-null'; readonly operand: AnyExpr }
  | { readonly node: 'cast'; readonly operand: AnyExpr; readonly type: DuckType }
  | { readonly node: 'try-cast'; readonly operand: AnyExpr; readonly type: DuckType }
  | { readonly node: 'coalesce'; readonly operands: NonEmpty<AnyExpr> }
  | { readonly node: 'count-rows'; readonly group: Group }
  | { readonly node: 'aggregate'; readonly group: Group; readonly function: AggregateFunction; readonly argument: AnyExpr };

export class Expr<C extends AnyColumnType, L extends Level, O, E extends Effect> {
  readonly #expr = 'expr';
  readonly node: ExprNode;
  readonly column: Column<C>;
  readonly level: L;
  readonly owners: readonly O[];
  readonly effects: readonly E[];

  /**
   * Owners and effects are kept once each. An operator joins its operands' lists, so an expression that reads
   * one value twice would double them, and a chain of such reads (`x2 = x1 + x1`, `x3 = x2 + x2`, ...) would
   * grow them exponentially.
   */
  constructor(node: ExprNode, column: Column<C>, level: L, owners: readonly O[], effects: readonly E[]) {
    this.node = node;
    this.column = column;
    this.level = level;
    this.owners = [...new Set(owners)];
    this.effects = [...new Set(effects)];
  }

  get handle(): string {
    return this.#expr;
  }
}

/** Anything that holds a column: an expression, or a column itself (a `Column` holds itself). */
export interface Holder<C extends AnyColumnType> {
  readonly column: Column<C>;
}

/** A schema as types: each column's name and column type. */
export type Schema = { readonly [name: string]: AnyColumnType };

/** A relation's columns at run time, by name: what each holds, typed by the schema. */
export type Output<S extends Schema> = { readonly [K in keyof S]: Holder<S[K]> };

/** An expression of any type, as the compiler reads them. */
export type AnyExpr = Expr<AnyColumnType, Level, unknown, Effect>;
