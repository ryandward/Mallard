# Mallard

Mallard is a typed query language for DuckDB 2.0, written in TypeScript. A query is an immutable value; its
result type is computed from the query that produced it; it compiles to SQL in A-normal form, where every
intermediate relation is bound by name like a `let`; and its results are parsed, where they enter, against a
contract derived from the same query. It is a standalone library tied to no application.

Mallard is not an ORM. There are no entities, sessions, identity maps, units of work, change tracking or lazy
loading. Rows are not objects that save themselves: a write is a statement built and run like any query.

## 1. Authority

DuckDB 2.0 defines Mallard's semantics, in this order:

1. The pinned engine, live: `@duckdb/node-api` `2.0.0-r.1`, which reports `v2.0.0`. Catalog functions
   (`duckdb_types()`, `duckdb_functions()`, `duckdb_keywords()`), `typeof(...)` and running the query settle
   what a construct means.
2. DuckDB's source at tag `v2.0.0`: the PEG grammar (`src/parser/peg/grammar/`), the types
   (`src/include/duckdb/common/types.hpp`), implicit casts (`src/function/cast_rules.cpp`), exception names
   (`src/common/exception.cpp`) and the sqllogictests under `test/sql/`.
3. `@duckdb/node-api`'s declarations, for exactly what the client hands back.

Wherever Mallard holds a table of DuckDB facts (type names, operator result types, exception names), a script
under `scripts/` derives it from the engine or the source and prints it; the printed module is committed, and
a test fails when the engine and the committed table disagree.

## 2. The rules the code is held to

Every TypeScript file, library code included, is checked by L. The design follows from five guarantees:

- A value from outside (a query result, a driver type, raw SQL) becomes a typed value once, where it enters,
  through a parse that returns the type or a named failure.
- Every outcome a caller treats differently is a value the caller gets back, with its cause. A failure nobody
  is meant to handle propagates; nothing is caught unless it is recognized.
- A state that can't happen has no representation.
- Data is never changed once made.
- Nothing is read by position.

### What TypeScript can verify, and the shape that follows

L allows no casts, so every type Mallard claims must be one TypeScript can check. TypeScript cannot verify a
generic function that builds a record (`Object.fromEntries`, a computed key, a fold) as a mapped type over its
type parameter: `{ [key]: value }` is `{ [x: string]: V }`, never `Record<K, V>`. It can verify:

- generic composition in a single type (`list<V>(element: Parser<V>): Parser<readonly V[]>`);
- an indexed access into a mapped type by a type parameter (`table[k]` where `table: { [P in keyof X]: F<P> }`
  and `k: K extends keyof X` has type `F<K>`), which is how a table keyed by a generic key stays correlated;
- members of a generic interface instantiated with a type parameter (`column.parse: Parser<C['value']>`).

So Mallard never builds a record whose type is computed from a type parameter:

- **Schemas** are records the caller writes (or, for a schema DuckDB infers, records keyed by `string`). Their
  static type is inferred from the caller's literal by reverse mapping.
- **Column access** is a call, `c('celltype')`, which indexes the schema at a key; a relation's columns are
  never materialized as an object of expressions.
- **Results** are read per column by the column's key in the projection the caller wrote
  (`result.column('n')`). The projection object is stored as written and typed as a mapped type over the row's
  column types, so `projection[k].parse` has the column's own parser type.
- **Composite values** (STRUCT, UNION, TUPLE) are immutable accessor objects read by field, for the same
  reason; LIST, ARRAY and MAP values are readonly arrays.
- **Operator result types** come from tables keyed by DuckDB type kinds, generated from the engine, and indexed
  by the operands' kinds as type parameters.

## 3. The type algebra

An expression's static type carries six independent facts. Each has a runtime value that agrees with it, so
the types are never a claim without a witness, and a validation pass can check what the types cannot.

| Axis | Static | Runtime |
|---|---|---|
| Physical type | `T`, a DuckType descriptor type, exact to width and nested structure | the descriptor |
| Nullability | `N`: `'nullable' \| 'not-null'`, at every nesting level | per column and per child |
| Value | `V`: the TypeScript value a non-null or nullable value parses to | the column's parser |
| Float class | `F` ⊆ `'finite' \| 'nan' \| '+inf' \| '-inf'` | the set of classes the value may take |
| Level | `L`: `'const' \| 'row' \| 'group' \| 'window'` | the level |
| Owner | `O`: the binders the value refers to (row scopes, groups) | the set of owner tokens |
| Effects | `E` ⊆ `'overflow' \| 'division-by-zero' \| 'cast' \| 'cardinality'` | the set of effects |

Physical type, nullability, float class and value make up a **column type**
`ColumnType<T, N, F, V>`. A schema maps names to column types. An expression is
`Expr<C extends ColumnType, L, O, E>`.

### 3.1 Physical types

DuckType mirrors `LogicalTypeId` as the engine exposes it (`duckdb_types()`), every width distinct:

- **Scalars**, generated from the catalog: `BOOLEAN`; `TINYINT`, `SMALLINT`, `INTEGER`, `BIGINT`, `HUGEINT`;
  `UTINYINT`, `USMALLINT`, `UINTEGER`, `UBIGINT`, `UHUGEINT`; `BIGNUM`; `FLOAT`, `DOUBLE`; `VARCHAR`; `BLOB`;
  `BIT`; `UUID`; `DATE`; `TIME`, `TIME_NS`, `TIME WITH TIME ZONE`; `TIMESTAMP_S`, `TIMESTAMP_MS`, `TIMESTAMP`,
  `TIMESTAMP_NS`, `TIMESTAMP WITH TIME ZONE`, `TIMESTAMPTZ_NS`; `INTERVAL`; `VARIANT`; and `"NULL"`, the type of
  the bare `NULL` literal, whose only value is SQL NULL.
- **Aliases** DuckDB reports by name and treats as their own type in function binding: `JSON` (over `VARCHAR`).
- **Parameterized**: `DECIMAL(p, s)` with `1 ≤ p ≤ 38`, `0 ≤ s ≤ p`; `ENUM(m₁, …)` with at least one member and
  no duplicates; `GEOMETRY` with or without a CRS.
- **Nested**: `LIST(child)`; `ARRAY(child, n)` with `1 ≤ n ≤ 100000` (DuckDB's `MAX_ARRAY_SIZE`);
  `STRUCT(f₁ c₁, …)`, ordered, with distinct field names, possibly empty (DuckDB 2.0 renders `{}` as `STRUCT`);
  `MAP(key, child)`, whose keys are never NULL; `UNION(t₁ c₁, …)` with 1 to 255 distinct tags; `TUPLE(c₁, …)`,
  DuckDB 2.0's unnamed struct (`row(1, 'a')`).

A child of a nested type is a column type: it has its own nullability and float class. A MAP key has no
nullability slot, because DuckDB refuses a NULL key: that state has no representation.

Constructors validate parameters (precision, scale, array length, duplicate and empty names, member counts)
and return a `Result` with a named issue. Constants for the scalars and literal-checked constructors make the
common cases total.

### 3.2 Values and SQL NULL

| Physical type | TypeScript value |
|---|---|
| `BOOLEAN` | `boolean` |
| integers up to 32 bits, `FLOAT`, `DOUBLE` | `number` |
| 64- and 128-bit integers, `BIGNUM` | `bigint` |
| `DECIMAL(p, s)` | `Decimal`: the unscaled `bigint` with its precision and scale |
| `VARCHAR`, `JSON`, `UUID` | `string` |
| `ENUM(…)` | the union of its members |
| `BLOB`, `GEOMETRY` | `Uint8Array` |
| `BIT` | `Bits`, the bit string |
| `DATE`, timestamps | a finite value in the type's unit (`bigint`), or `+infinity`/`-infinity` by name |
| `TIME`, `TIME_NS`, `TIME WITH TIME ZONE`, `INTERVAL` | their exact parts (`bigint` microseconds or nanoseconds) |
| `LIST`, `ARRAY`, `MAP` | readonly arrays (a MAP is its entries, in order) |
| `STRUCT`, `UNION`, `TUPLE` | accessor objects, read by field |
| `"NULL"` | nothing but SQL NULL |

SQL NULL is a value of its own, `NULL` (a unique symbol), never JavaScript `null` or `undefined`, and it is
part of `V` exactly when the column is nullable. NULL is independent of NaN and infinity: `coalesce` removes
NULL and leaves NaN; `isnan(NULL)` is NULL; a DOUBLE column's float class says whether NaN or an infinity can
occur, and its nullability says whether NULL can.

### 3.3 Nullability rules

Nullability is derived, not declared, wherever DuckDB derives it: an operator over a nullable operand is
nullable; `coalesce` is not-null when any argument is; `TRY_CAST`, `LAG`/`LEAD`, a possibly empty scalar
subquery and the unmatched side of an outer join are nullable; every aggregate except `count` is nullable
(an empty group). NULL arrays, NULL structs and NULL children are distinct states, each with its own slot.

### 3.4 Float classes and effects

A FLOAT or DOUBLE read from storage may be any class. Arithmetic in DuckDB 2.0 is IEEE: `1/0` is `+inf` and
`1e308*10` is `+inf`, so a float result's classes follow from its operands' and the operation. Exact
arithmetic reports failures instead: integer and DECIMAL overflow raise `Out of Range`, `//` and `%` by zero
raise `Division by zero`, a failed `CAST` raises `Conversion`, and a scalar subquery of more than one row
raises a cardinality error. Each is an **effect** an expression carries; running a query whose expressions
carry effects can fail with exactly those causes, each recognized from the engine's exception type and
returned as a value. Any other engine failure propagates.

### 3.5 Levels and owners

- `const`: no column references; usable anywhere.
- `row`: refers to the columns of a row scope; usable in a row projection, a filter, a group key and an
  aggregate's arguments.
- `group`: a group key or an aggregate, owned by one grouping; usable only in that grouping's projection and
  filter.
- `window`: a window function over a row scope; usable only in a row projection (phase 2).

An operator's operands must have compatible levels (`row` with `group` is refused), and its owner set is the
union of its operands'. An aggregate's arguments must be `const` or `row`, which refuses nested aggregates.

## 4. Handles

`Expr`, `Relation`, `Query` and group keys are immutable class instances with a `#private` brand. TypeScript
treats a class with a private field nominally, so no object literal is assignable to one, and the classes'
constructors are not exported, so only Mallard makes them. Every type parameter appears in a member whose
runtime value agrees with it, so instantiations are not interchangeable.

- `Expr<C, L, O, E>`: a scalar expression.
- `Relation<S, Free>`: something rows are read from: a table, a table function (`read_csv`), a CTE binder, a
  query used as a subquery. `Free` is the set of CTE binders it refers to and does not bind.
- `Query<S, Free, Order>`: a relational expression with schema `S`, which is also a relation. `Order` is
  `'unordered'` or `'ordered'`.

### 4.1 Lexical scope

- **Row scopes.** A query's projection and filter are callbacks generic in the scope's owner, `<O>(c) => …`.
  Inside, `O` is rigid, so an expression owned by another scope does not type-check.
- **Groups.** A grouping's projection is a callback generic in the group, `<G>(g) => …`; its keys and
  aggregates are owned by `G`, so a key cannot move to another grouping or into a row projection.
- **CTEs.** `letCte(binder, definition, body, { materialization })` binds a fresh symbol the caller creates
  (`const means = Symbol('means')`), whose type is unique. The body receives a relation whose `Free` is that
  symbol; `letCte` removes it from the body's free set. `compile` accepts only a query with no free binders,
  so a CTE reference used outside its body does not type-check. Materialization is `auto` (no hint),
  `materialized` or `not-materialized`.
- **Validation pass.** TypeScript's checks can be evaded by code that widens a type or by plain JavaScript, so
  the compiler checks every owner token and binder against the lexical environment it reaches and refuses,
  as a named failure, a reference that escapes its query, a group key in another grouping, and a CTE
  reference outside its body. A query assembled any other way is refused the same way.

### 4.2 Ordering

Ordering is part of a query's type. `orderBy` makes an `ordered` query; `limit` requires one, and is emitted in
the same SELECT as its `ORDER BY`. A projection or filter over an ordered query is `unordered`, because SQL
does not carry a subquery's order outward; Mallard never emits an `ORDER BY` that a later step discards. Every
ordering key states its direction and its NULL placement; nothing depends on `default_order` or
`default_null_order`. A row number takes its ordering explicitly, so it never emits `OVER ()`; a
whole-partition window over an ordering emits `ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING`
(DuckDB's default frame for an ordered window is cumulative).

## 5. Emission

- SQL is an immutable **document tree**: text leaves, concatenations, and parameter references. Rendering
  walks the tree once; nothing concatenates growing arrays.
- **Parameters**: every value becomes a typed parameter (`$p1`, …, numbered by first occurrence in the
  document). A parameter is an object; the same object used twice is one binding, so composition cannot create
  unused or mismatched placeholders. Each binding carries its DuckDB type, which is passed to the driver.
- **Parentheses**: every compound operand is parenthesized, so no expression depends on DuckDB 2.0's operator
  precedence (`src/parser/peg/grammar/statements/expression.gram`).
- **Quoting**: every identifier is quoted (`"` doubled), including struct field names and union tags inside
  type syntax; every string literal is single-quoted (`'` doubled). Types render in DuckDB's own syntax
  (`STRUCT("a""b" INTEGER)`, `ENUM('x', 'y''z')`, `INTEGER[3]`, `"NULL"`).
- **Names**: the compiler names every relation it binds (`r0`, `r1`, …) by its position in the A-normal form;
  user code never chooses a SQL name, so names cannot collide.

## 6. Compilation to A-normal form

`compile(query)` lowers a query to a sequence of named bindings, one per intermediate relation, then the final
statement:

```sql
WITH "r0" AS (SELECT … FROM read_csv($p1)),
     "r1" AS (SELECT … FROM "r0" WHERE …)
SELECT … FROM "r1" ORDER BY … LIMIT $p2
```

The last step is the statement body, never a CTE, so its order is the result's order. A `letCte` binding
appears once, where it is bound, with its materialization. Compilation returns the document, the bindings and
the result contract, or the scope failures the validation pass found.

## 7. Results

Running a compiled query returns a value:

- `failed`: an effect the query carries, recognized from the engine's exception (`overflow`,
  `division-by-zero`, `cast`, `cardinality`), with the engine's message.
- `ran`: the result.

The result's schema is checked first, as a contract: the column names, their order and their DuckDB types must
be exactly the query's. A mismatch is a named failure. A column is then read by its key in the projection:
`result.column('n')` parses that column with the column's own parser and returns its values, or a named
failure (a NULL where the column is not-null, a value of the wrong shape). Composite values are read by field
the same way.

Phase 2 adds Arrow: the same contract checks an Arrow schema (field names, types, dimensions, child types,
nested validity) and reads its batches, keeping validity apart from IEEE values.

## 8. Schemas from outside

A schema DuckDB infers (`DESCRIBE`, a result's column types) is parsed from the driver's structured types,
never from rendered strings, into a **parsed schema**: the columns in DuckDB's order, each with its exact
DuckType and nullability. Nothing is dropped: every name, width, parameter and child survives. A caller then
states the columns it needs, `expect(parsed, { celltype: column(VARCHAR, 'nullable') })`, which returns a
typed relation or a named mismatch for each column that is missing or differs. Runtime column names never
become a static schema by annotation alone.

A schema of 20,000 columns stays workable: schema types are mapped types over the caller's record, never
recursive tuples, and a test compiles a 20,000-column schema and a query over it.

## 9. Raw SQL

Raw SQL enters only through `mallard/unsafe`: `unverified(sql, reason)` returns an `Unverified` query handle,
which records the reason and carries no schema. Running it returns rows only as a parsed schema and dynamic
values; a caller who wants types states them with `expect`, as for any outside schema. Nothing in the core
accepts SQL text.

## 10. Module layout

| Module | Holds |
|---|---|
| `src/types/` | DuckType descriptors and constructors, the generated type catalog, SQL NULL, nullability, float classes, effects, levels, values and their parsers, column types and schemas |
| `src/emit/` | the document tree, quoting, type rendering, parameters and bindings |
| `src/ast/` | the opaque handles, expression and relation nodes, operators and aggregates, generated operator tables, `letCte` |
| `src/anf/` | lowering to A-normal form and the scope-validation pass |
| `src/arrow/` | Arrow schema contracts (phase 2) |
| `src/node/` | the `@duckdb/node-api` adapter: driver types to DuckType, driver values to raw values, running a compiled query, recognizing engine failures |
| `src/index.ts` | the public entry, `mallard` |
| `src/unsafe.ts` | the raw-SQL entry, `mallard/unsafe` |
| `scripts/` | generators that read the engine or DuckDB's source and print modules |
| `test/` | live tests against in-memory DuckDB 2.0, negative type tests, generator drift tests |

## 11. Tests

- **Live**: every construct is run against an in-memory DuckDB 2.0 and its result compared with the engine's
  own answer, including the CSV files: the inferred schema parses with nothing lost, and a typed query over
  each runs.
- **Negative type tests**: a source string is compiled with the TypeScript compiler API against the library
  and the expected diagnostic is asserted. No test switches the compiler off.
- **Drift**: each generated module is regenerated from the engine and compared.

## 12. Phases

1. The DuckType system, opaque `Expr`/`Relation`/`Query` handles, lexical `letCte`, the scope-validation pass,
   emission and A-normal form for select, filter, grouping, ordering and limit; the node adapter; negative type
   tests for each; end to end on both CSVs.
2. Joins (with nullable unmatched sides), windows with full frames, set operations, `VALUES`, unnest, the
   function catalog generated from `duckdb_functions()`, Arrow contracts.
3. Statements beyond SELECT: `CREATE`, `INSERT`, `COPY`, `SET`, macros, recursive CTEs, the WASM adapter.
