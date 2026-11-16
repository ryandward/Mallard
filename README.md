# Mallard

Mallard is a typed query language for DuckDB 2.0, written in TypeScript. A query is built from TypeScript
values, and the TypeScript compiler checks it against DuckDB's own type system before it reaches the engine:
which column types an operator accepts and what it returns, which values can be NULL, which expressions are
read per row and which per group, which columns a step can see, and how evaluating it can fail. Mallard then
writes the SQL, runs it, and reads the result back through the types the query declared. A query either
returns typed columns, or names the failure it hit.

## An example

```ts
import { ascending, column, compile, double, isNotNull, multiply, orderBy, run, select, table, where } from 'mallard';

const observations = table(
  { first: 'main', rest: ['observations'] },
  { id: column('INTEGER', 'not-null'), region: column('VARCHAR', 'nullable'), x: column('DOUBLE', 'nullable') },
);

const query = orderBy(
  select(
    where(observations, (c) => isNotNull(c('region'))),
    (c) => ({ id: c('id'), region: c('region'), twice: multiply(c('x'), double(2)) }),
  ),
  (c) => ({ first: ascending(c('id'), 'nulls-last'), rest: [] }),
);

const compiled = compile(query); // the SQL, with $n parameters, and the result's contract
```

`c('region')` is typed by the table's declaration. `multiply` accepts only the operand kinds DuckDB multiplies,
and its result type, nullability and failure modes come from tables generated from the engine. Reading a column
of another step, an aggregate outside its grouping, or a projection with no columns does not compile.
`run(connection, compiled)` runs the SQL and parses every column through its declared type. It returns the
typed columns; a failure the query declares (an overflow, a division by zero, a cast that fails); or the ways
the result broke its contract.

## How it is built

Mallard does not write down DuckDB's facts by hand. It derives them from DuckDB v2.0.0, from the pinned engine
(`@duckdb/node-api` 2.0.0-r.1) and from the source at the `v2.0.0` tag, and a test derives each generated
module again and compares it with what is committed:

- the type catalog; the implicit casts and their costs; what every explicit cast does to boundary values;
- every scalar, aggregate and window function's overloads, aliases, stability and side effects;
- overload resolution, written as DuckDB's binder rule over those tables and checked against the engine on
  273,064 calls;
- the exception types each scalar function raises, probed on grids of boundary values;
- DuckDB's SELECT parse tree, with writers whose JSON is exactly what `json_serialize_sql` writes, and a printer
  whose SQL parses back to the same tree.

Building them turned up DuckDB behavior the documentation does not state, recorded in
[ARCHITECTURE.md](ARCHITECTURE.md): `memory_limit` does not bound what a function allocates for its result,
`TRY()` swallows only three of DuckDB's exception types, the optimizer can skip a call that would raise, and a
single-subquery IN list silently becomes an ANY subquery.

## The compiler

A query is a DAG of immutable nodes, shared by identity. It is reified into A-normal form: one binding per
relation and per expression that is not an atom, each with its use count, purity, determinism, effects and
type. A verifier checks the laws the types state, and each binding's claims, after every step. Passes rewrite
the IR (dead bindings, common subexpressions, inlining, block fusion, sharing), and the result is lowered into
DuckDB's own parse tree and printed. `compile` runs that pipeline. Its reference, on random queries over random
tables, is an evaluator of the query itself over rows held in memory, in the tests, apart from all of it.

## Status

- Done: the generators and their drift tests; the IR, reification and the verifier; the printer; the lowering,
  which fuses operators into as few SELECTs as SQL allows, computes an expression read twice once, and writes
  text linear in the query however deep its sharing goes; `compile` and `run` on that pipeline, which return
  the rows an evaluator of the query computes, on 1,000 random queries; and every pass linear in the query's
  width, up to the pan-cancer file's 20,532 columns, and in the depth of its sharing, held there by the scale
  tests.
- Next: the normal-form check; then the front-end laws, a generator for a database's catalog, and windows and
  joins from the generated tables.

## Working on it

Node 26 runs the TypeScript directly; `npm install` sets up the rest.

- `npm test`: the unit project, including queries run on an in-memory DuckDB, then the scale project, which
  holds each pass to linear growth, one file at a time, and prints what it measured (`npm run test:scale`
  alone).
- `npm run test:drift`: derives the slow modules again (casts, function effects, overload resolution), about
  four minutes.
- `npm run test:e2e`: end to end on two CSV files read in place from `~/Downloads`.
- `npm run typecheck`, and `npm run generate -- <module>` to print a generated module.

The generators read DuckDB's source at the `v2.0.0` tag from `~/Git/duckdb`. The code is held to a strict
linter, L: no `any`, casts or non-null assertions, no writes into shared data, no reading lists by position, and
every value that can be empty given a name of its own.

[ARCHITECTURE.md](ARCHITECTURE.md) is the design and the build order; [SPEC.md](SPEC.md) describes what is built.
