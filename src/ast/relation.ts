/**
 * Relations and queries: opaque handles over an immutable plan. A `Relation` is something rows are read from
 * (a table, a CSV file, a CTE's binder); a `Query` is a relation built from others. Each carries its schema
 * `S`, the CTE binders `F` it refers to without binding, whether its rows are in an order `O`, and the effects
 * `E` its expressions can fail with.
 *
 * Every callback that reads rows is generic in the scope's owner, `<O>(c) => …`, so inside it `O` is rigid:
 * an expression owned by another scope does not type-check there. A grouping's projection is generic in its
 * group the same way. `letCte` binds a symbol the caller makes, whose type no other binder shares, and a
 * reference to the CTE holds the frame its own call made.
 *
 * An ordered query is a plan of its own: the CTEs around it, the rows it orders, its keys and its limit. A
 * limit can only be written into that plan, so it is always in the same SELECT as the keys it limits by.
 */
import { Param, type BindIssue } from '../emit/param.ts';
import type { Effect, Level, Nullability } from '../types/axes.ts';
import { FLOATNESS, type FloatnessOf, type ScalarKind } from '../types/catalog.generated.ts';
import { column, type AnyColumnType, type Column } from '../types/column.ts';
import { failed, itemsOf, ok, type NonEmpty, type Result } from '../types/result.ts';
import { Expr, Group, Scope, type AggregateFunction, type AnyExpr, type ExprNode, type Holder, type Output, type Owner, type Schema } from './expr.ts';
import { AVG, MAX, MIN, SUM, type Avg, type Max, type Min, type Sum } from './operators.generated.ts';
import type { ScalarExpr } from './ops.ts';

/** Whether a relation's rows are in no order, in an order, or the first rows of an order. */
export type Order = 'unordered' | 'ordered' | 'limited';

/** Whether DuckDB is told to compute a CTE once and hold it, to inline it, or to choose. `auto` writes no hint. */
export type Materialization = 'auto' | 'materialized' | 'not-materialized';

/** A name in the catalog: its parts, from the outermost (catalog or schema) to the table. */
export type QualifiedName = NonEmpty<string>;

/**
 * SQL text a caller wrote, with the reason they gave for writing it. The class is nominal and `mallard`
 * exports no value of it, so the one way to make one is `mallard/unsafe`: no object written elsewhere passes
 * for it, and no other door lets SQL text into a query.
 */
export class UnverifiedSql {
  readonly #unverified = 'unverified';
  readonly sql: string;
  readonly reason: string;

  constructor(sql: string, reason: string) {
    this.sql = sql;
    this.reason = reason;
  }

  /** What kind of handle this is, for diagnostics. */
  get handle(): string {
    return this.#unverified;
  }
}

/** Where a source's rows come from: a table the database holds, or SQL text a caller wrote. Mallard reads no files. */
export type Origin = { readonly origin: 'table'; readonly name: QualifiedName } | { readonly origin: 'unverified'; readonly text: UnverifiedSql };

/** A column a source states it has: its name, and what it holds. */
export interface SourceColumn {
  readonly name: string;
  readonly column: Column<AnyColumnType>;
}

/** A source as the compiler reads it: where its rows come from, and the columns of them its relation has. */
export interface Source {
  readonly origin: Origin;
  readonly columns: readonly SourceColumn[];
}

/** An output column of a step: its name, and the expression that computes it. */
export interface Item {
  readonly name: string;
  readonly expr: AnyExpr;
}

export interface OrderNode {
  readonly expr: AnyExpr;
  readonly direction: 'ASC' | 'DESC';
  readonly nulls: 'NULLS FIRST' | 'NULLS LAST';
}

/**
 * A CTE a plan is written inside of: its binder, what it binds, and its materialization. Each `letCte` call
 * makes its own frame, and a reference to the CTE holds that frame, not the binder: a binder used for two
 * CTEs names two frames, and a reference reads the CTE its own call made.
 */
export interface LetFrame {
  readonly binder: symbol;
  readonly definition: RelNode;
  readonly materialization: Materialization;
}

export type Limit = { readonly limit: 'none' } | { readonly limit: 'first'; readonly count: Param<'BIGINT'> };

/** An ordered step: the CTEs it is written inside of (outermost first), the rows it orders, its keys and its limit. */
export interface OrderedPlan {
  readonly lets: readonly LetFrame[];
  readonly from: RelNode;
  readonly scope: Scope;
  readonly keys: NonEmpty<OrderNode>;
  readonly limit: Limit;
}

/** A relation as the compiler reads it. */
export type RelNode =
  | { readonly rel: 'source'; readonly source: Source }
  | { readonly rel: 'cte'; readonly frame: LetFrame }
  | { readonly rel: 'where'; readonly from: RelNode; readonly scope: Scope; readonly predicate: AnyExpr }
  | { readonly rel: 'select'; readonly from: RelNode; readonly scope: Scope; readonly items: readonly Item[] }
  | { readonly rel: 'group'; readonly from: RelNode; readonly scope: Scope; readonly group: Group; readonly keys: readonly Item[]; readonly items: readonly Item[] }
  | { readonly rel: 'first-rows'; readonly plan: OrderedPlan }
  | { readonly rel: 'let'; readonly frame: LetFrame; readonly body: RelNode };

/** The plan each order state has: a relation, or an ordered step. */
export interface PlanOf {
  readonly unordered: RelNode;
  readonly ordered: OrderedPlan;
  readonly limited: OrderedPlan;
}

/**
 * Something rows are read from. `F` is the CTE binders it refers to without binding, as its type states: the
 * compiler finds them by walking the plan, so `free` is a witness of the type only and holds nothing.
 */
export class Relation<S extends Schema, F extends symbol> {
  readonly #relation = 'relation';
  readonly node: RelNode;
  readonly output: Output<S>;
  readonly free: readonly F[] = [];

  constructor(node: RelNode, output: Output<S>) {
    this.node = node;
    this.output = output;
  }

  get handle(): string {
    return this.#relation;
  }
}

/** A relation built from others, with its order, its plan for that order, and the effects its expressions can fail with. */
export class Query<S extends Schema, F extends symbol, O extends Order, E extends Effect> {
  readonly #query = 'query';
  readonly plan: PlanOf[O];
  readonly output: Output<S>;
  readonly free: readonly F[] = [];
  readonly order: O;
  readonly effects: readonly E[];

  constructor(plan: PlanOf[O], output: Output<S>, order: O, effects: readonly E[]) {
    this.plan = plan;
    this.output = output;
    this.order = order;
    this.effects = effects;
  }

  get handle(): string {
    return this.#query;
  }
}

/** What a step reads from: a relation, or a query whose rows are in no order. */
export type Readable<S extends Schema, F extends symbol, E extends Effect> = Relation<S, F> | Query<S, F, 'unordered', E>;

const nodeOf = <S extends Schema, F extends symbol, E extends Effect>(from: Readable<S, F, E>): RelNode => (from instanceof Query ? from.plan : from.node);

const effectsOf = <S extends Schema, F extends symbol, E extends Effect>(from: Readable<S, F, E>): readonly E[] => (from instanceof Query ? from.effects : []);

/** The columns a row scope hands a callback, read by name. */
export type Columns<S extends Schema, O> = <K extends keyof S & string>(name: K) => Expr<S[K], 'row', O, never>;

const columnsOf =
  <S extends Schema>(output: Output<S>, scope: Scope): Columns<S, Scope> =>
  <K extends keyof S & string>(name: K): Expr<S[K], 'row', Scope, never> =>
    new Expr<S[K], 'row', Scope, never>({ node: 'column', scope, name }, output[name].column, 'row', [scope], []);

/** A relation read from an origin, with the columns of it the caller states, and only those. */
export const sourced = <S extends Schema>(origin: Origin, columns: Output<S>): Relation<S, never> =>
  new Relation({ rel: 'source', source: { origin, columns: sourceColumnsOf(columns) } }, columns);

/** The columns a source states, each by name with what it holds. */
const sourceColumnsOf = (columns: { readonly [name: string]: Holder<AnyColumnType> }): readonly SourceColumn[] =>
  Object.entries(columns).map(([name, holder]): SourceColumn => ({ name, column: holder.column }));

/** A table the database holds, with the columns the caller states it has; running a query over it checks them. */
export const table = <S extends Schema>(name: QualifiedName, columns: Output<S>): Relation<S, never> => sourced({ origin: 'table', name }, columns);

/** A projection a row scope's callback returns: each output column's expression, at most row level. */
export type RowProjection<R extends Schema, O, E extends Effect> = { readonly [K in keyof R]: Expr<R[K], 'const' | 'row', O, E> };

/** Expressions by name, of any column type, as the compiler lists them. */
type Exprs<L extends Level, O, E extends Effect> = { readonly [name: string]: Expr<AnyColumnType, L, O, E> };

const listed = <L extends Level, O, E extends Effect>(projection: Exprs<L, O, E>): readonly Item[] => Object.entries(projection).map(([name, expr]): Item => ({ name, expr }));

const projectionEffects = <L extends Level, O, E extends Effect>(projection: Exprs<L, O, E>): readonly E[] => Object.values(projection).flatMap((expr) => expr.effects);

/**
 * A projection's effects are not tracked statically: TypeScript infers a projection's schema from the object
 * the callback returns by reverse mapping, which recovers the schema and nothing else, so `EP` falls back to
 * every effect. The query's runtime list of effects, which decides what `run` recognizes, is exact.
 */
export const select = <S extends Schema, F extends symbol, E extends Effect = never, R extends Schema = Schema, EP extends Effect = Effect>(
  from: Readable<S, F, E>,
  project: <O extends Owner>(columns: Columns<S, O>) => RowProjection<R, O, EP>,
): Query<R, F, 'unordered', E | EP> => {
  const scope = new Scope();
  const projection = project(columnsOf(from.output, scope));
  return new Query<R, F, 'unordered', E | EP>({ rel: 'select', from: nodeOf(from), scope, items: listed(projection) }, projection, 'unordered', [...effectsOf(from), ...projectionEffects(projection)]);
};

/** A condition on a row: a BOOLEAN, at most row level. */
export type Predicate<O, N extends Nullability, E extends Effect> = ScalarExpr<'BOOLEAN', N, 'const' | 'row', O, E>;

export const where = <S extends Schema, F extends symbol, E extends Effect = never, N extends Nullability = Nullability, EP extends Effect = never>(
  from: Readable<S, F, E>,
  predicate: <O extends Owner>(columns: Columns<S, O>) => Predicate<O, N, EP>,
): Query<S, F, 'unordered', E | EP> => {
  const scope = new Scope();
  const condition = predicate(columnsOf(from.output, scope));
  return new Query<S, F, 'unordered', E | EP>({ rel: 'where', from: nodeOf(from), scope, predicate: condition }, from.output, 'unordered', [...effectsOf(from), ...condition.effects]);
};

/** What `sum` and `avg` can fail with, by whether their argument computes in floats or exactly. */
const SUM_EFFECTS = { float: [], exact: ['overflow'] } as const satisfies { readonly float: readonly Effect[]; readonly exact: readonly Effect[] };
type SumEffects = typeof SUM_EFFECTS;

/** A row-level argument of an aggregate, owned by the grouping's rows. */
type Argument<K extends ScalarKind, N extends Nullability, O, E extends Effect> = ScalarExpr<K, N, 'const' | 'row', O, E>;

/**
 * What a grouping's projection reads: its keys, the rows of each group (only inside an aggregate), and the
 * aggregates, every one owned by this grouping `G`. Every aggregate but `count` is NULL over an empty group.
 */
export interface GroupContext<S extends Schema, K extends Schema, O, G> {
  readonly key: <N extends keyof K & string>(name: N) => Expr<K[N], 'group', G, never>;
  readonly rows: Columns<S, O>;
  /** `count(*)`: the rows of the group, never NULL. */
  readonly count: () => ScalarExpr<'BIGINT', 'not-null', 'group', G, never>;
  readonly sum: <A extends ScalarKind & keyof Sum, N extends Nullability, E extends Effect>(argument: Argument<A, N, O, E>) => ScalarExpr<Sum[A], 'nullable', 'group', G, E | SumEffects[FloatnessOf[A]][number]>;
  readonly avg: <A extends ScalarKind & keyof Avg, N extends Nullability, E extends Effect>(argument: Argument<A, N, O, E>) => ScalarExpr<Avg[A], 'nullable', 'group', G, E | SumEffects[FloatnessOf[A]][number]>;
  readonly min: <A extends ScalarKind & keyof Min, N extends Nullability, E extends Effect>(argument: Argument<A, N, O, E>) => ScalarExpr<Min[A], 'nullable', 'group', G, E>;
  readonly max: <A extends ScalarKind & keyof Max, N extends Nullability, E extends Effect>(argument: Argument<A, N, O, E>) => ScalarExpr<Max[A], 'nullable', 'group', G, E>;
}

/** A grouping's projection: each output column's expression, a constant or of the group. */
export type GroupProjection<R extends Schema, G, E extends Effect> = { readonly [N in keyof R]: Expr<R[N], 'const' | 'group', G, E> };

/**
 * The keys a grouping groups by: expressions that read the row, by name. A constant is not a key. DuckDB refuses a
 * parameter in GROUP BY and reads an integer literal there as a position in the select list, so no constant could
 * be written there safely; and a grouping by a constant is one group when there are rows, which a grouping with no
 * keys, filtered on its count, says plainly.
 */
export type Keys<K extends Schema, O, E extends Effect> = { readonly [N in keyof K]: Expr<K[N], 'row', O, E> };

const aggregate = (group: Group, aggregateFunction: AggregateFunction, argument: AnyExpr): ExprNode => ({ node: 'aggregate', group, function: aggregateFunction, argument });

const contextOf = <S extends Schema, K extends Schema, EK extends Effect>(output: Output<S>, scope: Scope, group: Group, keys: Keys<K, Scope, EK>): GroupContext<S, K, Scope, Group> => ({
  key: <N extends keyof K & string>(name: N): Expr<K[N], 'group', Group, never> =>
    new Expr<K[N], 'group', Group, never>({ node: 'key', group, name, key: keys[name] }, keys[name].column, 'group', [group], []),
  rows: columnsOf(output, scope),
  count: () => new Expr({ node: 'count-rows', group }, column('BIGINT', 'not-null'), 'group', [group], []),
  sum: (argument) => new Expr(aggregate(group, 'sum', argument), column(SUM[argument.column.type.kind], 'nullable'), 'group', [group], [...argument.effects, ...SUM_EFFECTS[FLOATNESS[argument.column.type.kind]]]),
  avg: (argument) => new Expr(aggregate(group, 'avg', argument), column(AVG[argument.column.type.kind], 'nullable'), 'group', [group], [...argument.effects, ...SUM_EFFECTS[FLOATNESS[argument.column.type.kind]]]),
  min: (argument) => new Expr(aggregate(group, 'min', argument), column(MIN[argument.column.type.kind], 'nullable'), 'group', [group], argument.effects),
  max: (argument) => new Expr(aggregate(group, 'max', argument), column(MAX[argument.column.type.kind], 'nullable'), 'group', [group], argument.effects),
});

/** As with `select`, the keys' and the projection's effects fall back to every effect statically; the runtime list is exact. */
export const groupBy = <S extends Schema, F extends symbol, E extends Effect = never, K extends Schema = Schema, EK extends Effect = Effect, R extends Schema = Schema, EP extends Effect = Effect>(
  from: Readable<S, F, E>,
  keys: <O extends Owner>(columns: Columns<S, O>) => Keys<K, O, EK>,
  project: <O extends Owner, G extends Owner>(group: GroupContext<S, K, O, G>) => GroupProjection<R, G, EP>,
): Query<R, F, 'unordered', E | EK | EP> => {
  const scope = new Scope();
  const group = new Group();
  const grouped = keys(columnsOf(from.output, scope));
  const projection = project(contextOf(from.output, scope, group, grouped));
  return new Query<R, F, 'unordered', E | EK | EP>(
    { rel: 'group', from: nodeOf(from), scope, group, keys: listed(grouped), items: listed(projection) },
    projection,
    'unordered',
    [...effectsOf(from), ...projectionEffects(grouped), ...projectionEffects(projection)],
  );
};

/** An ordering key: an expression, its direction, and where NULLs go, stated rather than left to a setting. */
export class OrderKey<O, E extends Effect> {
  readonly #key = 'order-key';
  readonly order: OrderNode;
  readonly owners: readonly O[];
  readonly effects: readonly E[];

  constructor(order: OrderNode, owners: readonly O[], effects: readonly E[]) {
    this.order = order;
    this.owners = owners;
    this.effects = effects;
  }

  get handle(): string {
    return this.#key;
  }
}

export type Nulls = 'nulls-first' | 'nulls-last';

const NULLS = { 'nulls-first': 'NULLS FIRST', 'nulls-last': 'NULLS LAST' } as const;

/**
 * An order key reads the row. A constant orders nothing, and no constant could be written as a key safely: DuckDB
 * refuses a parameter in ORDER BY, and reads an integer literal there as a position in the select list.
 */
export const ascending = <C extends AnyColumnType, O, E extends Effect>(expr: Expr<C, 'row', O, E>, nulls: Nulls): OrderKey<O, E> =>
  new OrderKey({ expr, direction: 'ASC', nulls: NULLS[nulls] }, expr.owners, expr.effects);

/** As `ascending`, largest first. */
export const descending = <C extends AnyColumnType, O, E extends Effect>(expr: Expr<C, 'row', O, E>, nulls: Nulls): OrderKey<O, E> =>
  new OrderKey({ expr, direction: 'DESC', nulls: NULLS[nulls] }, expr.owners, expr.effects);

export const orderBy = <S extends Schema, F extends symbol, E extends Effect = never, EO extends Effect = never>(
  from: Readable<S, F, E>,
  keys: <O extends Owner>(columns: Columns<S, O>) => NonEmpty<OrderKey<O, EO>>,
): Query<S, F, 'ordered', E | EO> => {
  const scope = new Scope();
  const ordered = keys(columnsOf(from.output, scope));
  return new Query<S, F, 'ordered', E | EO>(
    { lets: [], from: nodeOf(from), scope, keys: { first: ordered.first.order, rest: ordered.rest.map((key) => key.order) }, limit: { limit: 'none' } },
    from.output,
    'ordered',
    [...effectsOf(from), ...itemsOf(ordered).flatMap((key) => key.effects)],
  );
};

const LIMIT_MAX = 2n ** 63n - 1n;

/** The first `count` rows of an ordered query, in its order: the limit goes in the same SELECT as the keys. */
export const limit = <S extends Schema, F extends symbol, E extends Effect>(ordered: Query<S, F, 'ordered', E>, count: bigint): Result<Query<S, F, 'limited', E>, BindIssue> =>
  count < 0n || count > LIMIT_MAX
    ? failed({ issue: 'out-of-range', kind: 'BIGINT', value: String(count) })
    : ok(new Query<S, F, 'limited', E>({ ...ordered.plan, limit: { limit: 'first', count: new Param('BIGINT', count) } }, ordered.output, 'limited', ordered.effects));

/** The CTEs around a relation, as nested lets, outermost first. */
export const insideLets = (lets: readonly LetFrame[], body: RelNode): RelNode => lets.reduceRight<RelNode>((inner, frame) => ({ rel: 'let', frame, body: inner }), body);

/**
 * An ordered query's rows as a set, for a step that does not keep their order: said here, never assumed. An
 * order without a limit says nothing about which rows there are, so it is dropped; the first rows of an
 * order are a set of their own.
 */
export const unordered = <S extends Schema, F extends symbol, E extends Effect>(ordered: Query<S, F, 'ordered' | 'limited', E>): Query<S, F, 'unordered', E> => {
  const plan = ordered.plan;
  const node: RelNode = plan.limit.limit === 'none' ? insideLets(plan.lets, plan.from) : { rel: 'first-rows', plan };
  return new Query<S, F, 'unordered', E>(node, ordered.output, 'unordered', ordered.effects);
};

/** How a CTE frame wraps a plan of each order state. */
const WRAP_IN_LET: { readonly [K in Order]: (plan: PlanOf[K], frame: LetFrame) => PlanOf[K] } = {
  unordered: (plan, frame) => ({ rel: 'let', frame, body: plan }),
  ordered: (plan, frame) => ({ ...plan, lets: [frame, ...plan.lets] }),
  limited: (plan, frame) => ({ ...plan, lets: [frame, ...plan.lets] }),
};

/**
 * Binds `definition` to `binder` for `body`, as a CTE. The binder is a symbol the caller makes
 * (`const means = Symbol('means')`), so its type is unique: a reference to it outside `body` leaves it free,
 * and a query with a free binder does not compile. The reference `body` gets holds this call's own frame, so
 * a nested `letCte` under the same binder does not capture it, and a reference carried out of `body` (which
 * the types can't see when the binder is reused) is free wherever it is read, and refused by `compile`.
 */
export const letCte = <B extends symbol, S extends Schema, FD extends symbol, ED extends Effect, R extends Schema, FB extends symbol, O extends Order, EB extends Effect>(
  binder: B,
  definition: Readable<S, FD, ED>,
  body: (reference: Relation<S, B>) => Query<R, FB, O, EB>,
  materialization: Materialization,
): Query<R, FD | Exclude<FB, B>, O, ED | EB> => {
  const frame: LetFrame = { binder, definition: nodeOf(definition), materialization };
  const result = body(new Relation({ rel: 'cte', frame }, definition.output));
  return new Query<R, FD | Exclude<FB, B>, O, ED | EB>(WRAP_IN_LET[result.order](result.plan, frame), result.output, result.order, [...effectsOf(definition), ...result.effects]);
};
