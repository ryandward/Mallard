# Mallard: the target architecture

This is the design Mallard moves to. SPEC.md describes what is built today. Every statement here about DuckDB
was checked against the pinned engine (`@duckdb/node-api` 2.0.0-r.1, v2.0.0) or its source at tag `v2.0.0`
when this was written; where something is a design choice rather than a fact, it says so.

## 1. Thesis

Mallard is a compiler. It takes query values written in TypeScript and produces DuckDB 2.0 SQL that is already
in a stated normal form. Three parts, each with one authority:

1. **The language surface** (what DuckDB 2.0 accepts, and what each construct returns) is generated from
   DuckDB: its catalog, its engine's own answers, and its source. Nothing in it is written by hand.
2. **Well-formedness** (DuckDB's binder rules) is a set of laws. Each law is encoded in the types and proven by
   a negative type test, so an ill-formed query does not compile.
3. **The SQL** (which relations are bound, fused, shared or materialized) is decided by Mallard's optimizer over
   an A-normal-form IR, under laws of purity and sharing, and every compiled query is checked against the
   normal form those laws define.

Where Mallard's types meet the live engine, a contract is checked once: the catalog going in, the result coming
out.

## 2. What changes from today

| Today | Target | Why |
|---|---|---|
| `letCte(binder, definition, body)` and the `Free` type parameter | Removed. Relations are closed values; sharing is JavaScript identity, found by the compiler | Caller-made binders caused the reused-symbol hole and TypeScript's inference failures on crossing CTEs. A closed value cannot be read out of scope |
| `table(name, columns)`, a schema claim nothing checks | Table modules generated from a database's catalog, and a catalog contract checked inside the query's transaction | An unchecked claim let a column the query never projects change its result silently |
| Operator and aggregate tables generated; functions to be added slice by slice | The whole function surface generated from `duckdb_functions()`, with overloads resolved by the engine | No feature slices: windows, list functions and the rest come from the same tables |
| One CTE per step; optimization left to DuckDB | An ANF IR with optimizer passes and a normal form | Mallard decides binding, fusion and sharing before anything runs |
| Seven runtime scope checks, one reachable from typed code | Type laws with negative tests; the checks become an IR verifier run between passes | Ill-formed queries are unrepresentable for typed callers, and an optimizer bug cannot emit ill-scoped SQL |

Kept as they are: DuckType descriptors and value parsers, `?` parameters and the document renderer, the result
contract, effects recognized by exception class, `describe` and `expect`, and `mallard/unsafe`.

## 3. Sources of truth

| Fact | Source, as verified | Generated into |
|---|---|---|
| Scalar kinds and parameterized types | `duckdb_types()`; `LogicalTypeId` in `types.hpp` | `catalog.generated.ts` (exists) |
| Implicit casts | `can_cast_implicitly(source, target)`, the engine's `CastRules::ImplicitCast` as a function: INTEGER to BIGINT and DATE to TIMESTAMP are implicit, BIGINT to INTEGER and VARCHAR to INTEGER are not | `casts.generated.ts` |
| Implicit cast costs | `TargetTypeCost` and the per-source `ImplicitCast...` rules in `cast_rules.cpp` at v2.0.0 (BIGINT 101, INTEGER 102, HUGEINT 103, DOUBLE 104, VARCHAR 149, nested types 160, templates 1,000,000), checked pair by pair against `can_cast_implicitly` | `casts.generated.ts` |
| Explicit casts, and whether one can fail | Whether `TRY_CAST(NULL::A AS B)` binds; failure found by casting each source kind's boundary values under `TRY()`, and the failure's exception class by casting a failing value without it | `casts.generated.ts` |
| Functions | `duckdb_functions()`: 1,672 scalar overloads (784 names), 1,168 aggregate (79), 13 window, 140 macros, 168 table functions; `parameter_types` with templates (`T`, `T[]`, `ANY`), `return_type`, `varargs`, `stability`, `has_side_effects` | `functions.generated.ts` |
| Overload resolution | DuckDB's binder rule applied to generated data: the overload with the cheapest sum of implicit-cast costs wins, and a tie is ambiguous. The drift test checks the rule's choice against the engine's own `typeof(...)` | `functions.generated.ts` |
| Purity | `stability`: CONSISTENT, CONSISTENT_WITHIN_QUERY (13 scalar functions), VOLATILE (19 overloads); `has_side_effects` (`random`, `gen_random_uuid`, `nextval`, `error`, ...) | `functions.generated.ts` |
| Function effects | Each overload evaluated on a grid of boundary values under `TRY()`, with a memory limit; a failing value is re-run without `TRY()` for DuckDB's exception class. Side-effecting functions are never evaluated | `functions.generated.ts` |
| The SQL AST | `src/include/duckdb/storage/serialization/*.json` at v2.0.0: 19 expression classes, 9 query nodes (select, set operation, CTE, recursive CTE, insert, update, delete, merge, copy), 9 table references, 5 result modifiers; enum values from `enum_util.cpp` | `sql_ast.generated.ts` |
| Whether emitted SQL means what Mallard built | `json_serialize_sql(sql, skip_default := true)`, DuckDB's own parse tree of Mallard's text. Without `skip_default`, an unset `query_location` is 18446744073709551615, which `JSON.parse` silently rounds to 18446744073709552000 | tests |
| Exception classes | `EXCEPTION_MAP` in `exception.cpp` | `exceptions.generated.ts` (exists) |
| Client type ids | `@duckdb/node-api` | `type_ids.generated.ts` (exists) |
| A database's tables | `duckdb_columns()` (types, `is_nullable`); `duckdb_constraints()` (NOT NULL, PRIMARY KEY, UNIQUE) | per-project table modules |

Every generator prints its module; the module is committed; a drift test regenerates it and fails on any
difference, as the existing four do. Probes too slow for every test run (resolution checks, effect grids) run in
a test project of their own, as the CSV suite does.

**What the cast probes found in DuckDB 2.0,** each now a fact in `casts.generated.ts`:

- `TRY_CAST` from BIGNUM to any integer kind is not marked fallible: a value it refuses raises an INTERNAL
  error, and the database is invalidated for every connection until it is restarted. It refuses 2^64 into
  HUGEINT, which holds it. A plain `CAST` of the same values fails cleanly, with OUT_OF_RANGE.
- `CAST` of an infinite TIMESTAMP WITH TIME ZONE to TIME WITH TIME ZONE gives NULL without raising, so a cast
  can turn a value into NULL.
- 43 implicit casts can fail at run time: DATE to every timestamp kind, TIMESTAMP to the zoned and
  nanosecond kinds, FLOAT and DOUBLE to BIGNUM, and VARIANT to almost anything.
- Casts between zoned and unzoned kinds depend on the session's time zone. The probes set it to UTC, so the
  facts are the same on every machine; under another zone, such a cast can fail where UTC's does not.

**What the function probes found in DuckDB 2.0,** each now a fact in `scalar_effects.generated.ts` or in how
`scripts/effects.ts` probes:

- `memory_limit` bounds the buffer manager, not what a scalar function allocates for its result. Under a 1 GB
  limit, `repeat('x', 2000000000)` allocates 2 GB in 14 seconds and `range(0, 300000000)` 2.4 GB in 65. An
  argument can exhaust the process's memory, and then the kernel ends the process: no outcome is a value. Under
  an operating-system limit on the process's data (`prlimit --data`), the same calls raise OUT_OF_MEMORY at
  once. The probes run that way, under 2 GB, so a function whose result size follows an argument shows
  OUT_OF_MEMORY in its effects. Section 8 says how Mallard covers this.
- `TRY()` swallows only INVALID_INPUT, OUT_OF_RANGE and CONVERSION (`Exception::IsExecutionError`,
  `src/common/exception.cpp`, line 202). Every other type, OUT_OF_MEMORY and INTERNAL among them, passes through.
- The optimizer can skip a call that would raise. On arguments it knows are not NULL, it folds `f(x) IS NULL` to
  false without calling `f`, so `CAST(v * 2 IS NULL AS VARCHAR)` over a one-row select of `9223372036854775807`
  answers `false` where `v * 2` overflows. A probe that asks whether a call is NULL misses its failures; the
  probes hash the call's value instead. An expression's probed effects are what it can raise, not what it must.
- Whether a call raises can depend on how its rows are vectorized: `date_diff('0', d, NULL)` raises across a
  grid of rows and gives NULL alone. The probes run each function on one thread, in a process of its own, so a
  probe finds the same thing every time; 27 record such rows as `contradicted`.
- A single call can run for a minute: `bitstring(BIT, INTEGER)`, and `range` and `generate_series` over TIMESTAMP
  WITH TIME ZONE, step hundreds of millions of times inside one call, which neither the data limit nor an
  interrupt stops. Their probes are recorded as `slow`, without effects, since what they raise depends on when
  they are stopped. Seven functions' results follow an argument's size (`repeat`, `lpad`, `rpad`, `range`,
  `generate_series`, `list_resize`, `bitstring`), each with OUT_OF_MEMORY among its effects.

**What the parse tree and resolution checks found,** each in `sql_ast.generated.ts`, `src/types/resolution.ts` or
their tests:

- The serializers, not the JSON schemas, say what `json_serialize_sql` writes: the four hand-serialized classes
  (CAST, FUNCTION, OPERATOR, WINDOW) write keys their schema entries do not list.
- A CTE_NODE loses its CTE when deserialized: a CTE_NODE for `x` comes back as `SELECT a FROM x`, the `WITH`
  gone. The 2.0 parser never makes one, so lowering writes CTEs only in a SELECT node's `cte_map`.
- VALUES never round-trips (DuckDB prints it back as a subquery, one level deeper each time), and `RESPECT
  NULLS` is dropped when a window function is printed.
- `duckdb_functions()` does not report default parameter values (`lag`, `lead`, `to_base`, ...) or variadics
  that take only named arguments (`struct_pack`, `union_value`, ...); the rule lists them with their source
  lines. A scalar function with default NULL handling folds a call with a NULL constant into a NULL of its
  declared type before its templates bind, and 66 functions' own callbacks refuse or retype calls after the
  overload is chosen. The rule states what the signature determines; the drift test names each callback's
  behavior with the line that does it, and fails on any other disagreement.
- `list_resize` given a VARIANT and `decimal_division` given two integers raise INTERNAL where a refusal belongs.

**What block fusion found,** each in `src/ir/lower.ts`, `src/emit/print.ts` or their tests:

- A `?` written twice is two parameters, so a GROUP BY expression holding one never matches its copy in the
  select list, and DuckDB refuses the query ("must appear in the GROUP BY clause"). `$1` written twice is one
  parameter, and matches. DuckDB indexes `?` and named parameters in the order its transformer reads them, but
  `$n` by its number, whatever that order is (`peg/transformer/transform_expression.cpp`).
- DuckDB refuses a parameter as a GROUP BY or ORDER BY expression (ParameterNotAllowedException), reads an
  integer constant there as a position in the select list, and refuses a non-integer constant in ORDER BY.
- An unqualified name in ORDER BY binds to the select-list item of that alias before any column of FROM
  (`OrderBinder::TryGetProjectionReference`); so does a name qualified by a table called `alias`.
- `GROUP BY ()` is one empty grouping set, and returns one row even when there are no rows. Without it, a SELECT
  is an aggregate only while its select list or HAVING holds one.
- A projection evaluates every operand of AND and OR on every row, but a filter short-circuits them in an order
  its `AdaptiveFilter` changes as it runs (`execute_conjunction.cpp`). COALESCE evaluates an operand only on the
  rows the operands before it left NULL.
- DuckDB's own common-subexpression optimizer does not respect a COALESCE guard. It treats AND, OR and CASE as
  short-circuiting (`cse_optimizer.cpp`), but not COALESCE, so an expression written twice in one projection is
  hoisted out of COALESCE and evaluated on every row: `SELECT COALESCE(a, CAST(s AS INTEGER)) AS p FROM t`
  returns rows, and the same with a second copy of the cast raises a Conversion Error on a row where `a` is not
  NULL. Mallard's lowering never hoists out of a guard itself; a query that writes such an expression twice
  raises in DuckDB, and the effect it raises is one the query declares.

**Why resolution is a rule, not a table.** Enumerating every argument tuple the implicit casts allow is
5,263,449 engine probes, about 43 minutes at half a millisecond each; eight high-arity functions account for
most of it (`to_aggregate_state` with five arguments alone is 1,620,000), and a table that size could not be a
TypeScript type. So the types apply DuckDB's binder rule to compact generated data, and the engine checks the
rule: exhaustively for functions with few tuples, by sample for the rest.

**What is not data anywhere, stated plainly:**

- **Binder rules.** Which clauses a window function needs, which frames are valid, where an aggregate may appear:
  these are C++ in DuckDB's binder, not rows in a catalog. Mallard states each as a law, cites the binder source
  it mirrors, and checks it against the engine with generated probes. This is the one part that is written,
  not generated.
- **Which inputs make a function raise.** The catalog says nothing about failure. Effects are derived by probing
  boundary values; run-time recognition of undeclared effects stays as the backstop, so an effect no probe found
  comes back as `broke-contract`, never silently.
- **Templated signatures over nested types** (`T[]`, structs) range over infinitely many types. They are
  generated as symbolic rules from `parameter_types` and checked by sampled probes, not enumerated.
- **Bind-time constant parameters** (date part names, struct field keys, format strings) are found by probing: a
  NULL constant is refused, a sample constant is accepted. Their value domains come from DuckDB's source enums
  where it has one.
- **Macros** declare no return type; they are typed by probing, like any function.
- **Which window functions depend on the order of tied rows.** The catalog does not say. The rank family
  (`rank`, `dense_rank`, `percent_rank`, `cume_dist`) computes over groups of peers and is tie-insensitive;
  every other window function, and any aggregate over a ROWS frame, is treated as tie-sensitive. That default
  can only over-materialize, never under.

## 4. The pipeline

```
 DuckDB 2.0: engine (catalog, can_cast_implicitly, typeof), source at v2.0.0, node-api
        |  scripts/ generators: print, commit, drift-test
        v
 generated surface: kinds, casts, functions (resolution, purity, effects), SQL AST, exceptions, type ids
        |                                            a database's catalog
        |                                                   |  catalog generator
        v                                                   v
 typed front end: laws in the types  <---------  generated table modules (declared columns)
        |  callers build
        v
 query DAG: immutable expression and relation nodes, shared by identity
        |  reify: use counts, purity, determinism, hash-consing
        v
 ANF IR: one binding per relation and per non-trivial expression
        |  passes, each followed by the IR verifier:
        |  dead bindings, CSE, linear inlining, block fusion, sharing decisions
        v
 SELECT blocks, as nodes of the generated SQL AST
        |  print: DuckDB's parse tree as text, $n parameters
        v
 SQL text and its values
        |  run, in one transaction:
        |  catalog contract, execute, result contract, per-column parse
        v
 a typed result, or a named outcome
```

## 5. The front end: laws in the types

| Law | The DuckDB fact behind it | Encoding | State |
|---|---|---|---|
| Row-scope isolation | A column belongs to the FROM it is read from | A rank-2 owner type per callback | Built; negative tests |
| Grouping and levels | A grouped projection reads only keys and aggregates | A rank-2 group type and the level lattice | Built; negative tests |
| Closed relations | (Mallard's own) | No binders: a relation value has no free variables, so any use of it is in scope | Replaces `letCte` and `Free` |
| Non-empty outputs | `SELECT` with an empty list is a parser error ("SELECT clause without selection list") | A record with no keys is a type error | Encoding verified |
| Folded uniqueness | DuckDB resolves a name to the first column that matches it under ASCII case folding, quoted and qualified alike: `SELECT t."A" FROM (SELECT 1 AS "a", 2 AS "A") AS t` returns 1 | An ASCII fold as a tail-recursive template literal type (TypeScript's `Lowercase` folds all of Unicode; DuckDB folds ASCII only); keys remapped by their fold, so two names that fold together merge, and a merged key is the error | Encoding verified (below) |
| Argument kinds | Overload resolution with implicit casts | One generic function per SQL function, its result an indexed access into the generated resolution table (L508 forbids overload sets) | Built for operators; functions to generate |
| Order states | SQL does not carry a subquery's order outward | The `Order` parameter | Built |
| Tables | The catalog | Generated modules whose declared columns are the catalog contract | To build |

The folded-uniqueness encoding was measured through the TypeScript compiler API at the pan-cancer file's width:
20,532 lowercase names check in 1.7 s, and one injected `GENE_17` beside `gene_17` is caught in 1.4 s. When every
one of 20,532 names has a capital, every name takes the character-by-character fold, and TypeScript stops at its
instantiation limit (TS2589) after 6.6 s. That refuses the record rather than passing it, so the law fails closed,
but a projection that wide with mixed-case names cannot be written. Tables never need the law: `CREATE TABLE`
refuses a folded duplicate ("Column with name "A" already exists!"). It guards the records a caller writes.

With these laws in the types, the runtime scope pass stops being anyone's defense. It becomes the IR verifier
(section 7), which checks the same laws on the IR after every optimizer pass. A failure there is a Mallard bug
or a caller in plain JavaScript, never a typed caller's mistake.

## 6. The query DAG

- **Nodes are immutable, and JavaScript identity is sharing.** `const base = where(t, p)` read twice is one node
  read twice. JavaScript's `const` is Mallard's `let`; the compiler, not the caller, decides where SQL binds it.
- **Value semantics.** An expression is one value: `const r = random()` read twice is one number twice; two calls
  are two numbers. A relation is one set of rows: a shared relation is the same rows in every use, even when it
  calls `random()` or takes the first rows of an order with ties.
- **Purity,** per node, bottom-up, from the generated stability and side effects: pure (CONSISTENT), stable for
  the query (CONSISTENT_WITHIN_QUERY), or volatile (VOLATILE, or any side effect).
- **Determinism of relations.** ORDER BY with LIMIT is deterministic only when its keys are total, meaning a
  PRIMARY KEY or a UNIQUE NOT NULL column is among them (known from `duckdb_constraints()`). Otherwise ties make
  it nondeterministic. The same check applies wherever the order of tied rows shows: a tie-sensitive window
  function (`row_number`, `ntile`, `lag`, `lead`, `first_value`, `last_value`, `nth_value`, or an aggregate over
  a ROWS frame) is deterministic only when its partition and order keys together are total, and an aggregate
  whose result depends on input order (`list`, `string_agg`, `first`) only when its own ORDER BY is. A shared
  relation that is nondeterministic by any of these is MATERIALIZED.
- **Hash-consing.** Structurally equal pure nodes are one node, which is how common subexpressions are found.
  Volatile nodes are equal only by identity.

## 7. The ANF IR and its passes

Every relation node and every non-trivial expression gets a binding, in topological order, carrying its use
count, purity, determinism, effects and type. Each pass rewrites the IR, and the verifier checks the laws of
section 5 after it.

1. **Dead bindings.** Remove every binding no result reaches. A SELECT has no side effects; the statements of
   phase 3 keep theirs. (Amended in Step 3. A binding is dead also where only a dead column reads it: the
   lowering keeps of each relation only the columns something reads, from the statement's own columns down, so
   the items a later projection replaces are never written, and the sharing only they needed never happens. An
   order also keeps the columns it orders by, which ORDER BY names by alias.)
2. **Common subexpressions.** Merge structurally equal pure bindings, relations and expressions alike.
3. **Linear inlining.** Substitute every binding used once into its consumer, whatever its purity: it is
   evaluated once either way.
4. **Block fusion.** Compose operators into SELECT blocks by the algebra below. Fusing substitutes the items of
   the block below into the operator's expressions, and substitution never computes an item twice: an item the
   block below computes is substituted only where it is read once, and an operator that keeps the select list (a
   filter, an order) must not read it at all. Copying a column, a parameter, or in a grouped block a key or an
   aggregate computes nothing, since DuckDB binds each copy to the one value it equals. This keeps a volatile
   item to one evaluation, and the text linear along a chain of projections that each read a column twice,
   which free substitution doubles at every step. (Amended in Step 3. The rule was "a projection is substituted
   only where every item it duplicates is pure", which let a pure item be computed twice in one block, against
   the normal form below.)
5. **Sharing.** A binding used two or more times becomes a WITH entry. A pure, deterministic one gets no hint:
   the WITH keeps the text linear in the size of the DAG, and DuckDB may inline or materialize it, both correct.
   A volatile, side-effecting or nondeterministic one is MATERIALIZED. That is required, not tuning: DuckDB 2.0
   inlines a CTE read once, and may inline one read several times when it is cheap or read under a LIMIT
   (`src/optimizer/cte_inlining.cpp`), which would evaluate it twice.
6. **Expression sharing.** A non-trivial expression read twice is hoisted into the projection of a block below
   its readers, as a hidden column they read by name and their output leaves out; one read twice by another
   hoisted expression goes one block further down, and a hidden column is carried up only as far as its last
   reader, so the text stays linear however deep the sharing goes. (Amended in Step 3. A column of the relation
   is carried the same way: a projection's or a grouping's blocks carry it only as far as the block that last
   reads it, while a filter and an order, which pass every column on, carry each up to themselves. Before, every
   column of the relation rode up through every block. A block that would name most of the columns of the block
   below it writes `*` instead, which passes them all on, where the columns `*` would carry unread are fewer than
   those it would name; so a filter of a wide table over shared expressions many blocks deep writes each block's
   own expressions alone, and not the table's columns again at each one.) Hoisting evaluates the expression on
   every row, and one guarded by a CASE branch or by a later `coalesce` argument must not run where its guard
   fails. So a pure expression is hoisted when it is total (no probed effects), or when one of its reads already
   runs on every row, which evaluates it there anyway; one that can fail and is read only behind guards stays at each
   read, and being pure, its copies agree. A filter is not a guard: what an earlier filter rejected is already
   gone from the block a hoisted expression is computed in, and DuckDB evaluates the conjuncts of one filter in
   an order its adaptive filter changes as it runs, so no conjunct is sure to run only where another held. A
   volatile or side-effecting expression shared by identity is hoisted only when none of its reads is guarded;
   shared across a guard, it is a named compile issue, because one evaluation and the guard cannot both hold. A
   grouping whose items share an expression of its keys and aggregates becomes a block computing the keys and
   aggregates, with a projection above it that shares like any other. (Amended in Step 3. The rule kept every
   pure expression that can fail at each use, which left the text exponential for a chain of integer
   expressions that each read the one before twice; and a first amendment counted a filter as a guard, which
   left that chain exponential in a WHERE.)

**The block algebra.** A SELECT block's clauses run in a fixed order: FROM, WHERE, GROUP BY, HAVING, WINDOW,
QUALIFY, SELECT, DISTINCT, ORDER BY, LIMIT. An operator applied to a block fuses into it only where that order
allows:

| Operator on a block | Fuses into | When the block has |
|---|---|---|
| filter | WHERE | no grouping, window, DISTINCT or LIMIT, and the filter reads no computed item |
| filter | HAVING | grouping, but no window, DISTINCT or LIMIT, and the filter reads no computed item |
| filter | QUALIFY | windows, but no DISTINCT or LIMIT, and the filter reads no computed item |
| projection | SELECT, by substitution | no LIMIT, and the projection reads no computed item twice |
| grouping | GROUP BY | no grouping, window, DISTINCT or LIMIT, no computed item read twice, and no key a bare parameter |
| window | the block's windows | no DISTINCT or LIMIT |
| distinct | DISTINCT | no ORDER BY or LIMIT |
| order, limit | ORDER BY, LIMIT | no LIMIT, and the order reads no computed item; they close the block |

Anything else starts a new block that reads the old one in FROM, inline when the old one is used once and as a
WITH entry when it is shared. An order names a column by its alias, which DuckDB binds to that item before
anything else, so ordering by a column never copies it. A key that would be a bare parameter is grouped by name
over a new block, since DuckDB refuses a parameter in GROUP BY. A grouping without keys is `GROUP BY ()`, one
grouping set with nothing in it: it is one row even on no rows, and stays an aggregate whatever a projection
fused into it later keeps.

**The normal form,** checked on every query the differential and lowering tests compile
(`test/harness/normal.ts`), apart from the lowering: the check applies the block algebra again to the tree, and
two adjacent blocks would fuse when every operator the outer one holds could fuse into the inner one. It sees no
types, so of an expression computed twice in one block it tests only that every copy is behind a guard; that one
which cannot fail is computed once even there is pinned in `test/lower.test.ts`.

- every binding is used;
- every WITH entry is read at least twice;
- every MATERIALIZED entry is volatile, side-effecting or nondeterministic;
- no two adjacent blocks would fuse under the algebra;
- no pure non-trivial expression is computed twice in one block, except one that can fail and is read only
  behind guards;
- the text parses, under `json_serialize_sql(sql, skip_default := true)`, to exactly the AST Mallard built,
  `named_param_map` compared as a set: DuckDB writes it in hash order (`SELECT ?, ?` writes "2" before "1").

"Optimal" means this normal form. Join order and physical plans stay with DuckDB, because only the engine has
statistics.

**Correctness.** The reference semantics is an evaluator of the query DAG over rows held in memory, in the tests
(`test/harness/evaluate.ts`), apart from reification, lowering and DuckDB; it refuses by name anything it does
not evaluate. Differential tests generate random query DAGs over random tables, compile and run each on DuckDB,
evaluate it, and compare the results. (Amended in Step 3. The reference was the first lowering, one CTE per
node with nothing rewritten; it was retired once `compile` ran the IR pipeline and the two agreed, since it
expanded every read of a shared expression and could not compile a deep chain at all.)

## 8. Contracts at the engine boundary

- **The catalog contract, going in.** Every table a query reads carries its declared columns. `run` opens a
  transaction, checks those columns against `duckdb_columns()` and `duckdb_constraints()` (names, types,
  nullability), runs the query, and commits. DuckDB 2.0's catalog is transactional: inside the transaction a
  concurrent `ALTER TABLE` stays invisible and the query binds against the same snapshot (verified), so the check
  and the query cannot disagree. A mismatch is a named outcome.
- **The result contract, coming out.** As built.
- **Effects.** Recognized by exception class, and an undeclared one is `broke-contract`. Effects become the
  generated exception classes. The two refinements `engine_error.ts` makes today by matching message text
  ("Division by zero in expression", "More than one row returned by a subquery") go, because a failure is
  classified by its class alone.

- **Memory (proposed).** DuckDB's `memory_limit` does not bound what a function allocates for its result
  (section 3), and nothing inside the process can: a call that asks for more memory than the machine has ends
  the process, with no outcome. Two parts cover it. The functions whose result size follows an argument are
  known, as OUT_OF_MEMORY among their probed effects, and the surface takes their size arguments only with a
  stated maximum. A process that runs Mallard on arguments it does not control runs under a limit on its data,
  where exhaustion raises OUT_OF_MEMORY and comes back as an outcome like any other.

What compile time cannot do: TypeScript sees a catalog as it was when its module was generated, never the live
database. The generated types make a query well-formed against that snapshot; the catalog contract makes running
it sound against the live one. Neither is enough alone.

## 9. Build order

1. Generators: casts (relation, costs, failure classes), functions (overloads, purity, probed effects), the SQL
   AST; each with its drift test, and the slow engine checks in a test project of their own.
2. The IR, reification and the verifier, with today's lowering kept as the reference semantics.
3. The passes, lowering into the generated AST, and emission; the normal-form and differential tests.
4. The front-end laws: closed relations replace `letCte`; non-empty and folded-unique outputs.
5. The catalog generator and the catalog contract.
6. Windows, joins and the rest of the surface: each arrives from the generated tables plus the binder laws it
   needs, not as a hand-written slice.

## 10. Limits

- The binder rules are written, as laws with probes, because DuckDB keeps them in code, not data.
- Effects come from probes; one no probe finds surfaces at run time as `broke-contract`, never silently.
- Templated signatures are rules checked by samples, because their type space is infinite.
- TypeScript's checker has a budget: every generated table and law runs under the 20,532-column test, and the
  folded-uniqueness law fails closed past it.
- Compile time sees a catalog snapshot; the transactional catalog contract covers the live database.
- "Optimal" is a normal form, not a cost model.
