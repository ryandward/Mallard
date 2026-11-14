/**
 * Mallard: a typed query language for DuckDB 2.0. A query is an immutable value; its result type is
 * computed from it; it compiles to SQL in A-normal form; and its result is parsed, where it enters, against
 * a contract derived from the same query. Handles are exported as types only: Mallard alone makes them.
 */
export { NULL, type Null } from './types/null.ts';
export { ok, failed, all, andThen, map, itemsOf, gather, type Result, type NonEmpty, type Gathered } from './types/result.ts';
export type { Effect, FloatClass, Level, Nullability } from './types/axes.ts';
export { SCALAR_KINDS, NUMERIC_KINDS, FLOAT_KINDS, type ScalarKind } from './types/catalog.generated.ts';
export {
  JSON_TYPE,
  array,
  child,
  decimal,
  enumOf,
  geometry,
  list,
  map as mapType,
  scalar,
  struct,
  tuple,
  union,
  typeKey,
  sameType,
  type Child,
  type Crs,
  type DuckType,
  type Field,
  type Member,
  type TypeIssue,
} from './types/duck_type.ts';
export { column, type AnyColumnType, type ColumnType, type Nulled, type ScalarColumnType } from './types/column.ts';
export type { Column } from './types/column.ts';
export type { Bits, Decimal, Interval, ParseIssue, ScalarValues, Time, TimeNs, TimeTz, Timestamp, Variant } from './types/values.ts';
export type { Instant, TimeUnit, TimeZone } from './types/raw.ts';

export type { Expr, Holder, Output, Owner, Schema } from './ast/expr.ts';
export type { Columns, GroupContext, Materialization, Nulls, Order, OrderKey, Origin, QualifiedName, Query, Relation } from './ast/relation.ts';
export { ascending, descending, groupBy, letCte, limit, orderBy, select, table, unordered, where } from './ast/relation.ts';
export {
  add,
  and,
  bigint,
  boolean,
  cast,
  coalesce,
  divide,
  double,
  eq,
  ge,
  gt,
  integer,
  integerDivide,
  isNotNull,
  isNull,
  le,
  lt,
  modulo,
  multiply,
  ne,
  not,
  or,
  subtract,
  tryCast,
  varchar,
  type ScalarExpr,
} from './ast/ops.ts';
export type { BindIssue } from './emit/param.ts';
export { render, type Rendered } from './emit/doc.ts';

export { compile, type CompileIssue, type Compiled } from './anf/compile.ts';

export { describe, expect, type Described, type DescribedColumn, type DescribeIssue, type ExpectIssue } from './node/describe.ts';
export { loadCsv, type LoadIssue } from './node/load.ts';
export { run, type ColumnIssue, type ContractIssue, type Ran } from './node/run.ts';
export type { ResultSet } from './node/run.ts';
