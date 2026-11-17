# Mallard

This document describes what is built. ARCHITECTURE.md is the design Mallard is moving to: a generated
language surface, binder laws in the types, and an optimizing ANF compiler.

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

Every pass over a query takes time linear in the query, and a standing rule holds it there. Reification, the
verifier, the lowering, the printer, and `compile`, which runs all four, each have scale tests (`test/scale/`) on
three queries: a select of one expression per column at the pan-cancer file's width, 20,532 columns (20,531 genes
and the sample column), against a quarter of that width; a chain of shared expressions forty deep, each reading
the one before twice, against one ten deep; and such a chain filtering a table, forty deep at the full width
against ten deep at a quarter of it, which grows the query four times in both at once, so that a pass whose cost
is the product of width and depth misses its bound. At four times the size, each takes at most five times as
long. A pass that misses its bound is fixed in the pass.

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
returned as a value. An effect the query did not declare is a broken contract (section 7), and any other
engine failure propagates.

A filter's and an ordering's effects are exact. A projection's are over-approximated: TypeScript infers a
projection's schema from the record the caller writes (reverse mapping), but cannot infer its effects in the
same pass, so `select` and `groupBy` declare every effect unless the caller states them.

`BIGNUM`, `"NULL"` and `VARIANT` are not operands of arithmetic or comparison. DuckDB casts them implicitly in
ways that fail at run time (`'nan'::FLOAT + BIGNUM` raises a Conversion error), so the generated operator
tables leave them out.

### 3.5 Levels and owners

- `const`: no column references; usable anywhere but as a group key or an order key. DuckDB refuses a
  parameter in GROUP BY and ORDER BY, and reads an integer literal there as a position in the select list, so a
  constant key could be written neither way; ordering by a constant orders nothing, and grouping by one is a
  grouping with no keys, filtered on its count.
- `row`: refers to the columns of a row scope; usable in a row projection, a filter, a group key, an order key
  and an aggregate's arguments.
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
- `Relation<S, Free>`: something rows are read from: a table, a CTE reference, or text from
  `mallard/unsafe`. A file is never one: Mallard reads no files (section 8). `Free` is the
  set of CTE binders it refers to and does not bind.
- `Query<S, Free, Order, E>`: a relational expression with schema `S` and effects `E`, which is also a
  relation. `Order` is `'unordered'`, `'ordered'` or `'limited'` (the first rows of an order).

### 4.1 Lexical scope

- **Row scopes.** A query's projection and filter are callbacks generic in the scope's owner, `<O>(c) => …`.
  Inside, `O` is rigid, so an expression owned by another scope does not type-check.
- **Groups.** A grouping's projection is a callback generic in the group, `<G>(g) => …`; its keys and
  aggregates are owned by `G`, so a key cannot move to another grouping or into a row projection.
- **CTEs.** `letCte(binder, definition, body)` binds a symbol the caller creates
  (`const means = Symbol('means')`), whose type is unique. The body receives a relation whose `Free` is that
  symbol; `letCte` removes it from the body's free set. `compile` accepts only a query with no free binders,
  so a CTE reference used outside its body does not type-check. A CTE carries no materialization hint:
  whether it is a WITH entry, and whether that is MATERIALIZED, is the compiler's to decide (6.2), since a
  relation read twice whose rows are not determined must be computed once.
- **CTE identity.** A reference holds the frame its own `letCte` call made, not the symbol. A nested `letCte`
  that reuses the symbol therefore does not capture an outer reference, and a reference carried out of its
  body (which the types cannot see when the symbol is reused) reads the relation its frame defines.
- **Verification.** TypeScript's checks can be evaded by code that widens a type or by plain JavaScript, so
  the verifier checks every program reification makes (6.1). It refuses, each as a named issue: a column of
  another row scope, or one the input does not have; a group key or aggregate of another grouping; a row column
  in a grouped projection outside an aggregate; an output with no columns; and two output names DuckDB would
  read as one.

### 4.2 Ordering

Ordering is part of a query's type. `orderBy` makes an `ordered` query; `limit` requires one and makes a
`limited` one, and the limit is written into the ordered step's own plan, so it is always emitted in the same
SELECT as its `ORDER BY`. A projection or filter takes only an `unordered` query, because SQL does not carry
a subquery's order outward; a caller drops an order by saying so (`unordered`), which keeps the first rows of
a limited query as a set of their own. Mallard never emits an `ORDER BY` that a later step discards. Every
ordering key states its direction and its NULL placement; nothing depends on `default_order` or
`default_null_order`.

Windows arrive in phase 2 under the same rule: a row number takes its ordering explicitly, so it never emits
`OVER ()`, and a whole-partition window over an ordering emits
`ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING` (DuckDB's default frame for an ordered window is
cumulative).

## 5. Emission

SQL text is written once, by the printer, from DuckDB's own parse tree (6.2).

- **Parameters**: every value becomes a typed parameter, written `$n`, numbered by where the text first writes
  it; DuckDB binds `$n` to the n-th value whatever order its parser reads the text in, and a parameter written
  twice is one parameter. Each value is passed with its DuckDB type.
- **Parentheses**: an operand is parenthesized where its form binds more loosely than its place in DuckDB
  2.0's expression grammar takes (`src/parser/peg/grammar/statements/expression.gram`), and nowhere else.
- **Quoting**: every identifier is quoted (`"` doubled), function and type names included; every string
  literal is single-quoted (`'` doubled). `src/emit/type_sql.ts` writes a type in DuckDB's own syntax
  (`STRUCT("a""b" INTEGER)`, `ENUM('x', 'y''z')`, `INTEGER[3]`), as `DESCRIBE` prints it.
- **Names**: the compiler names every relation it binds (`r1`, `r2`, …) and every hidden column (after the
  expression it holds); user code never chooses a SQL name the compiler writes.

## 6. Compilation to A-normal form

`compile(query)` (`src/ir/compile.ts`) reifies a query into the IR (6.1), verifies it, lowers it into DuckDB's
parse tree and prints it (6.2):

```sql
SELECT "t"."region" AS "region", "count_star"() AS "n" FROM "main"."cells" AS "t"
WHERE "t"."region" IS NOT NULL GROUP BY "t"."region" ORDER BY "n" DESC NULLS LAST LIMIT $1
```

It returns the SQL, the value of each `$n` in it, n-th, the result contract (the output columns) and the
effects; or which part of the pipeline refused the query, with its issues. The statement's own SELECT closes
with the query's order and limit, so its order is the result's order. A `letCte` frame is the relation it
defines, bound once, and sharing decides whether it is a WITH entry and whether it is MATERIALIZED (6.2).

### 6.1 The IR

`reify(query)` (`src/ir/reify.ts`) turns a query's DAG into the IR of ARCHITECTURE.md, section 7. Every node
carries the facts it was built with, operands included, so reification reads them instead of computing them
again. Each relation and each expression that is not an atom (a column, a group key, a parameter) becomes one
binding, made after everything it reads, with its use count, purity, effects and type, and, for a relation,
whether its rows are determined. A node read in several places is one object, so it is one binding read that
many times; a pure expression with the same operation over the same atoms as one already bound is that
binding. A `letCte` frame is the relation it defines, bound once wherever it is read: that relation reads
nothing from outside itself, so a handle read outside its `letCte`, which the types refuse, is a relation like
any other. A frame no one reads is never bound. The first rows of an order are not
determined, since nothing yet says its keys are total, and neither is anything that reads them.

`verify(program)` (`src/ir/verify.ts`) checks the IR against the front end's laws and against what each
binding claims, and returns every issue as a value: a name read before it is bound, a binding nothing reads, a
use count that is not the count of reads; a column of another scope, or one the input does not have; a
grouping that reads rows outside an aggregate, or another grouping's key or aggregate; an output with no
columns, or two columns DuckDB reads as one; a binding that claims to be purer, to raise less, or to be more
determined than what it reads. Structure is checked first, and the rest only when it is sound. Each binding
is verified once, in one pass over the bindings in order: what it reads that the laws judge is recorded for
it, and a read of it is judged by that record, never by reading its expression again, so a binding read many
times costs one check. A flaw a read reaches by two paths through a shared binding is reported once. A typed
caller cannot fail it; it checks Mallard.

### 6.2 Lowering and printing

`lower(program)` (`src/ir/lower.ts`) writes a verified program as DuckDB's own parse tree
(`src/emit/sql_ast.generated.ts`), in as few SELECTs as SQL allows without computing anything twice. A relation
read once fuses into the SELECT that reads it where the clause order allows (ARCHITECTURE.md, section 7): a
filter is a WHERE conjunct, or a HAVING conjunct after a grouping; a projection replaces the select list; a
grouping is GROUP BY on a SELECT not yet grouped; an order and a limit close it. Fusing substitutes the items of
the SELECT below, and an item that SELECT computes is substituted only where it is read once: an operator that
reads it twice, or a filter or an order that reads it at all (the item is already in the select list), reads it
by name over a subquery instead. A column, a parameter, and in a grouped SELECT a key or an aggregate, are copied
freely, since DuckDB binds each copy of a key or an aggregate to the one value it equals. So the text grows
linearly along a chain of projections that each read a column twice. An order names a column by its alias. A
grouping without keys is `GROUP BY ()`, one row even on no rows, whatever a projection fused into it later keeps.
A relation read twice is a WITH entry, MATERIALIZED when its rows are not determined. A column nothing reads is
never written: the lowering keeps of each relation the columns something reads, from the statement's own columns
down, and an order also keeps what it orders by, which ORDER BY names by alias. A projection none of whose
columns is read is its input to its readers, and a grouping none of whose columns is read outputs a count of its
rows. A filter writes a predicate the WHERE or HAVING it joins already holds only where evaluating it again could
differ, which is a volatile one; and an aggregate copied into several items is computed once by DuckDB, so what
it reads below counts as read once.

An expression an operator reads twice is computed once, as a hidden column of a SELECT under the operator, which
the operator reads by name and leaves out of its output; an expression read twice by another shared expression
is computed one SELECT further down, and every column, hidden or of the relation, is carried up only as far as
its last reader, so the text grows linearly however deep the sharing goes. A filter and an order pass every
column of their input on, and so read each up to themselves; a projection and a grouping read only what their own
items read, and a column only a shared expression reads stops at the SELECT that computes it. A SELECT that reads
another as its subquery writes `*` where the columns `*` would carry that nothing above reads are fewer than the
columns it would name, and DuckDB drops those unread ones when it plans the query: so a filter of a wide table
over shared expressions many SELECTs deep writes each SELECT's own expressions alone, and names the table's
columns once, in its own SELECT, which outputs exactly the relation's columns. Moving an expression under its
readers evaluates it on every row, so it moves only where that changes nothing: where it cannot fail, or where
one of its reads already runs on every row. A read behind a COALESCE operand after the first runs only where the
operands before it are NULL; an expression that can fail and is read only there stays at each read, and a
volatile one read there is an issue (`shared-across-guard`). A filter guards nothing: what an earlier filter
rejected is gone from the SELECT a shared expression is computed in, and DuckDB runs the conjuncts of one filter
in no order it promises. A grouping whose items share an expression of its keys and aggregates becomes a SELECT
of those keys and aggregates, with a projection above it that shares the expression like any other.

The `test/scale/` suite holds each pass to the standing rule of section 2. It runs one file at a time, after the
unit suite, so that nothing else shares the machine while it times. A size is timed in batches of runs that take
at least fifty milliseconds together; each of seven rounds times a batch of the smaller size and, right after
it, a batch of the larger, and the growth is the median of the rounds' ratios, so a pause the machine takes falls
in one round and is set aside. Each test notes both times and their ratio, which `npm run test:scale` prints.

`print(statement, sources)` (`src/emit/print.ts`) writes the tree as text DuckDB parses back to the same tree.
Each parameter is written `$n`, numbered from 1 by where the text first writes it, and `print` lists each
identifier once, n-th. DuckDB binds `$n` to the n-th value whatever order its parser reads the text in, and a
parameter written twice is one parameter, so a GROUP BY expression that holds one matches its copy in the select
list; with a `?` for each copy, DuckDB sees two parameters and refuses the query. The printer builds the text as
a tree whose parts hold the parts inside them, never a copy of their text, and reads the tree once, in order,
numbering each parameter where it first meets it, so text nested n deep prints in time linear in n.

## 7. Results

Running a compiled query returns a value, `Ran`:

- `ok`: the result.
- `failed`: an effect the query declares, recognized from the engine's exception class (`overflow`,
  `division-by-zero`, `cast`, `cardinality`), with the engine's message.
- `broke-contract`: the result's columns are not the query's, or the engine raised an effect the query did
  not declare. Each issue is named.

Any other engine failure propagates. The result's schema is checked first, as a contract: the column names,
their order and their DuckDB types must be exactly the query's, compared in the form DuckDB reports (the
engine says nothing about whether a child can be NULL, so children compare as nullable). A column is then read
by its key in the projection: `result.column('n')` parses that column with the column's own parser and
returns its values, or a named failure with the count of values that failed and the first of them (a NULL
where the column is not-null, a value of the wrong shape).

Phase 2 adds Arrow: the same contract checks an Arrow schema (field names, types, dimensions, child types,
nested validity) and reads its batches, keeping validity apart from IEEE values.

## 8. Schemas from outside

Mallard reads no files. A source is a table DuckDB holds or SQL text from `mallard/unsafe`; how rows get
into a table is the caller's business, outside the library. A table's rows always fit its column types, so
a query over a table has no parse left to fail.

`describe(connection, origin)` asks DuckDB for the row type of a source (a table, or text from
`mallard/unsafe`) and parses it from the driver's structured types, never from rendered strings, into a
**described schema**: the columns in DuckDB's order, each with its exact DuckType. Nothing is dropped: every
name, width, parameter and child survives. DuckDB reports no nullability for a query's columns, so every
described column is nullable. A caller then states the columns it needs,
`expect(described, { celltype: column('VARCHAR', 'nullable') })`, which returns a typed relation, or a named
issue for each column that is missing, has another type, or is declared not-null. Runtime column names never
become a static schema by annotation alone.

A schema of 20,000 columns stays workable: schema types are mapped types over the caller's record, never
recursive tuples. A test compiles the pan-cancer file's 20,532-column schema, declared statically, and a
query over it in seconds, and the same schema still refuses a column it does not have.

## 9. Raw SQL

Raw SQL enters only through `mallard/unsafe`: `unverified(sql, reason)` returns a source whose text is an
`UnverifiedSql`, a nominal class (`#private`) of which `mallard` exports no value, so no object written
elsewhere passes for one. The source carries no schema: a caller describes it and states its columns with
`expect`, as for any outside source. Nothing in the core accepts SQL text.

## 10. Module layout

| Module | Holds |
|---|---|
| `src/types/` | DuckType descriptors and constructors, the generated type catalog, SQL NULL, nullability, float classes, effects, levels, values and their parsers, column types and schemas |
| `src/emit/` | DuckDB's SELECT parse tree and its printer, quoting, type rendering, parameters |
| `src/ast/` | the opaque handles, expression and relation nodes, operators and aggregates, generated operator tables, `letCte` |
| `src/ir/` | the A-normal-form IR, reification of a query's DAG into it, the verifier, lowering into DuckDB's parse tree, and `compile` |
| `src/arrow/` | Arrow schema contracts (phase 2) |
| `src/node/` | the `@duckdb/node-api` adapter: driver types to DuckType, driver values to raw values, describing a source, running a compiled query, recognizing engine failures by their generated exception classes |
| `src/index.ts` | the public entry, `mallard` |
| `src/unsafe.ts` | the raw-SQL entry, `mallard/unsafe` |
| `scripts/` | generators that read the engine or DuckDB's source and print modules |
| `test/` | live tests against in-memory DuckDB 2.0, the evaluator the differential tests compare against, negative type tests, the wide-schema test, generator drift tests |
| `test/scale/` | the passes timed at two sizes, held to linear growth (`npm run test:scale`) |
| `test/e2e/` | the CSV files, end to end (`npm run test:e2e`) |

Each generated module is printed by `scripts/generate.ts`, landed with an edit, and compared with a fresh
derivation by a test: the quick ones on every unit run, the slow ones in the drift project.

- Quick: `src/node/exceptions.generated.ts` (DuckDB's exception types, from `exception.cpp`),
  `src/types/catalog.generated.ts` (scalar kinds, float kinds, orderable and constructed kinds),
  `src/ast/operators.generated.ts` (arithmetic, comparison and aggregate result kinds, asked of the engine),
  `src/node/type_ids.generated.ts` (what each client type id means), `src/ast/{scalar,aggregate,window}_functions.generated.ts`
  (every overload, alias, stability and side effect `duckdb_functions()` declares) and `src/emit/sql_ast.generated.ts`
  (the SELECT parse tree, with a writer whose JSON is what `json_serialize_sql` writes).
- Slow: `src/types/casts.generated.ts` (implicit cast costs, and what explicit casts do to boundary values) and
  `src/ast/scalar_effects.generated.ts` (the exception types each scalar overload raised on a grid of boundary values).

Overload resolution is a rule, not a table (`src/types/resolution.ts`): DuckDB's binder over the generated
overloads and costs, every part citing the source it mirrors, and checked against the engine by its drift test.

## 11. Tests

- **Live**: every construct is run against an in-memory DuckDB 2.0 and its result compared with the engine's
  own answer.
- **Differential**: random queries over a random table, and the lowering's pinned queries, are compiled and run
  on DuckDB, and their rows compared with the rows an evaluator of the query DAG computes over the same rows in
  memory (`test/harness/evaluate.ts`), apart from reification, lowering and DuckDB. The evaluator refuses by name
  what it does not evaluate, so a query that strays outside it fails rather than agreeing by accident. Rows are
  compared by column name, a DOUBLE within a relative tolerance and every other type exactly, since DuckDB adds a
  sum in an order of its own (`test/harness/pipelines.ts`). Each query's compiled form is also held to the
  normal form of ARCHITECTURE.md, section 7 (`test/harness/normal.ts`).
- **End to end** (`test/e2e/`, read in place from `~/Downloads`): the test's own setup loads each CSV file
  once into a table with one DuckDB statement, outside Mallard; the table's schema parses into Mallard's types
  and renders back to exactly what DuckDB's `DESCRIBE` prints, and a typed query over the table returns what
  the same query written as SQL returns.
- **Negative type tests**: a source string is compiled with the TypeScript compiler API against the library
  and the expected diagnostic is asserted. No test switches the compiler off.
- **Drift**: each generated module is regenerated from the engine and DuckDB's source, and compared.
- **Scale** (`test/scale/`): every pass over a query is timed at two sizes four times apart and held to the
  standing rule of section 2 (6.2).

## 12. Phases

1. The DuckType system, opaque `Expr`/`Relation`/`Query` handles, lexical `letCte`, the scope-validation pass,
   emission and A-normal form for select, filter, grouping, ordering and limit; the node adapter; negative type
   tests for each; end to end on both CSVs.
2. Joins (with nullable unmatched sides), windows with full frames, set operations, `VALUES`, unnest, the
   function catalog generated from `duckdb_functions()`, Arrow contracts.
3. Statements beyond SELECT: `CREATE`, `INSERT`, `COPY`, `SET`, macros, recursive CTEs, the WASM adapter.
