/**
 * Probes what DuckDB 2.0's scalar functions raise. Every overload that is neither volatile nor side-effecting
 * (`TRY()` refuses those, and aggregates, when it binds them) is called on a grid of boundary values: the
 * cast probes' candidates and a few constructed ones, each held by a parameter's type when `TRY_CAST` turns
 * its text into a value of that type, and NULL. A grid crosses every parameter's values in full while it stays
 * under twenty thousand rows (one or two parameters always do); past that, it crosses each pair of parameters
 * in full while the others hold a typical value. Templates and `ANY` are probed at INTEGER and at VARCHAR,
 * `DECIMAL` at DECIMAL(4,1) and DECIMAL(38,10), an array of any size at size 3, and a variadic parameter with
 * one argument.
 *
 * `TRY()` swallows only INVALID_INPUT, OUT_OF_RANGE and CONVERSION (`Exception::IsExecutionError`,
 * `src/common/exception.cpp`, line 202), so `TRY(hash(f(...)))` is NULL exactly on the rows where the call
 * raised one of those. Rows that did are called again alone, without `TRY`, for DuckDB's exception type: enough
 * of them that every value of every parameter is among them. When the grid raises any other type, rows are
 * chosen the same way from all of them. A grid that runs a minute, or a call that runs five seconds, is
 * interrupted, and raises INTERRUPT. A call that leaves the database invalid stops its probe's calls.
 *
 * DuckDB's `memory_limit` does not bound what a function allocates for its result: under a 1 GB limit,
 * `repeat('x', 2000000000)` allocates 2 GB in 14 seconds, and `range(0, 300000000)` 2.4 GB in 65. So the probes
 * run in a process of their own (`effects_worker.ts`), under a 2 GB limit on its data, where such a call raises
 * OUT_OF_MEMORY at once. Each function is probed in a process of its own, six processes at a time. A
 * probe that kills its process is recorded with how the process ended; one that keeps it silent for two minutes
 * is killed, and is slow, like one that used more than 25 seconds of CPU. Either way a new process starts after
 * it.
 */
import { spawn } from 'node:child_process';
import { createInterface } from 'node:readline';
import { fileURLToPath } from 'node:url';
import type { DuckDBConnection, DuckDBPreparedStatement } from '@duckdb/node-api';
import { FUNCTIONS, SIDE_EFFECTS, VOLATILE } from '../src/ast/scalar_functions.generated.ts';
import { identifier, stringLiteral } from '../src/emit/quote.ts';
import { atBoundary } from '../src/node/engine_error.ts';
import { DuckDBException, type ExceptionType } from '../src/node/exceptions.generated.ts';
import { all, andThen, failed, gather, itemsOf, map, ok, type Result } from '../src/types/result.ts';
import { answerColumn } from './catalog.ts';
import { CANDIDATES, withProbeEngine } from './casts.ts';
import { findIn, textOf, unread, type Unread } from './source.ts';

/** Text only a constructed type holds: lists, arrays, structs, maps, a tuple, JSON and geometry. */
const CONSTRUCTED = ['[]', '[NULL]', '[1, 2, 3]', '[0, 0, 0]', "{'a': 1}", "{'a': NULL}", '{1=1}', '{}', '(1)', '{"a": 1}', '"x"', 'POINT (1 2)', 'POLYGON EMPTY'] as const;

const POOL = `(VALUES ${[...CANDIDATES, ...CONSTRUCTED].map((candidate) => `(${stringLiteral(candidate)})`).join(', ')}) AS pool(candidate)`;

/** The values a parameter holds while two others vary, most preferred first: it holds the first of them it can. */
const TYPICAL = `[${['1', '1970-01-01', '23:59:59.999999', '1 day', 'x', '[1, 2, 3]', "{'a': 1}", '{1=1}', '(1)', 'POINT (1 2)'].map((candidate) => stringLiteral(candidate)).join(', ')}]`;

/** The most rows a grid crosses in full. */
const GRID_LIMIT = 20_000;

/**
 * How long a grid, and one call, may run before it is interrupted. Both are longer than a probe may take
 * before it is slow, so an interrupted probe is always slow, and INTERRUPT never decides what one records.
 */
const GRID_MS = 120_000;
const CALL_MS = 60_000;

/**
 * The CPU time past which a probe is slow, and records only that. Of DuckDB 2.0's 1,649 probes, 1,638 take
 * less than a second, the slowest of the rest twelve; `bitstring(BIT, INTEGER)` and `range` and
 * `generate_series` over TIMESTAMP WITH TIME ZONE take 47 to 63, stepping hundreds of millions of times in one
 * call that nothing can interrupt. What a slow probe raises depends on when it is stopped, so it is not
 * recorded; CPU time, unlike the clock, is the same on a busy machine.
 */
const SLOW_CPU_MS = 25_000;

/** The limit on the data of the process the probes run in: 2 GB. */
const DATA_LIMIT = 2 * 1024 ** 3;

/**
 * How long a worker may print nothing before it is killed (SIGKILL): a probe that long is slow, and is recorded
 * as slow, the same as one that finished past its CPU time; a new worker starts after it.
 */
const STALL_MS = 120_000;

/** What a template, `ANY`, an unsized `DECIMAL` or a bare constructed type stands for in one probe. */
interface Sample {
  readonly scalar: string;
  readonly decimal: string;
  readonly struct: string;
  readonly tuple: string;
  readonly union: string;
}

const SAMPLES: readonly Sample[] = [
  { scalar: 'INTEGER', decimal: 'DECIMAL(4,1)', struct: 'STRUCT(a INTEGER)', tuple: 'TUPLE(INTEGER)', union: 'UNION(a INTEGER)' },
  { scalar: 'VARCHAR', decimal: 'DECIMAL(38,10)', struct: 'STRUCT(a VARCHAR)', tuple: 'TUPLE(VARCHAR)', union: 'UNION(a VARCHAR)' },
];

const TEMPLATED = /\[ANY\]|\b(?:DECIMAL|STRUCT|TUPLE|UNION)\b(?!\()|\b(?:T|K|V|ANY)\b/gu;

/** A declared parameter type with the sample's types in place of what it leaves open. */
const instantiated = (type: string, sample: Sample): string =>
  type.replaceAll(TEMPLATED, (token: string): string => {
    switch (token) {
      case '[ANY]':
        return '[3]';
      case 'DECIMAL':
        return sample.decimal;
      case 'STRUCT':
        return sample.struct;
      case 'TUPLE':
        return sample.tuple;
      case 'UNION':
        return sample.union;
      default:
        return sample.scalar;
    }
  });

/** What probing one overload with one sample's arguments does: call it, or say why it cannot. */
type Plan = { readonly plan: 'probe' } | { readonly plan: 'lambda' } | { readonly plan: 'shadowed'; readonly by: string } | { readonly plan: 'unread' };

/** One overload, called with one sample's arguments; its key sorts the probes and names it across processes. */
export interface Instance {
  readonly key: string;
  readonly name: string;
  readonly signature: string;
  readonly arguments: readonly string[];
  readonly plan: Plan;
}

/** Separates the parts of a key, and of a grid row's text. */
const UNIT = '\u001f';

const TAKES = /^(?<takes>.*?) ?-> /u;

/** The parameters an overload's signature declares, a variadic one with its `...` dropped, or none it can read. */
type Declared = { readonly declared: 'read'; readonly takes: string; readonly parameters: readonly string[] } | { readonly declared: 'unread' };

const declaredOf = (signature: string): Declared => {
  const found = findIn(signature, TAKES);
  switch (found.found) {
    case 'no':
      return { declared: 'unread' };
    case 'yes': {
      const takes = textOf(found.match, 'signature', 'takes');
      switch (takes.result) {
        case 'failed':
          return { declared: 'unread' };
        case 'ok':
          return {
            declared: 'read',
            takes: takes.value,
            parameters: takes.value === '' ? [] : takes.value.split('; ').map((parameter) => parameter.replace(/^\.\.\./u, '')),
          };
      }
    }
  }
};

interface Overload {
  readonly signature: string;
  readonly declared: Declared;
}

/** Why an overload's arguments are not called: a lambda, which no value stands for, or another overload that binds them first. */
const planOf = (overloads: readonly Overload[], signature: string, called: readonly string[]): Plan => {
  const shadowing = overloads.filter((other) => other.signature !== signature && other.declared.declared === 'read' && other.declared.takes === called.join('; '));
  return called.includes('LAMBDA')
    ? { plan: 'lambda' }
    : shadowing.length === 0
      ? { plan: 'probe' }
      : { plan: 'shadowed', by: shadowing.map((other) => other.signature).join(', ') };
};

const instancesOf = (name: string, signatures: readonly string[]): readonly Instance[] => {
  const overloads = signatures.map((signature): Overload => ({ signature, declared: declaredOf(signature) }));
  return overloads.flatMap((overload): readonly Instance[] => {
    switch (overload.declared.declared) {
      case 'unread':
        return [{ key: [name, overload.signature, ''].join(UNIT), name, signature: overload.signature, arguments: [], plan: { plan: 'unread' } }];
      case 'read': {
        const parameters = overload.declared.parameters;
        const called = new Map(SAMPLES.map((sample) => parameters.map((parameter) => instantiated(parameter, sample))).map((types) => [types.join('; '), types]));
        return [...called].map(([joined, types]) => ({
          key: [name, overload.signature, joined].join(UNIT),
          name,
          signature: overload.signature,
          arguments: types,
          plan: planOf(overloads, overload.signature, types),
        }));
      }
    }
  });
};

/** Functions DuckDB marks volatile or side-effecting: `TRY()` refuses them, and none is probed. */
const UNPROBED_FUNCTIONS: ReadonlySet<string> = new Set<string>([...VOLATILE, ...SIDE_EFFECTS]);

/** Every probe, in the order of its key. */
export const plannedInstances = (): readonly Instance[] =>
  Object.entries(FUNCTIONS)
    .flatMap(([name, signatures]) => (UNPROBED_FUNCTIONS.has(name) ? [] : instancesOf(name, signatures)))
    .toSorted((left, right) => (left.key < right.key ? -1 : left.key > right.key ? 1 : 0));

/** A query's run: refused when bound, answered, or raised while running. */
type Ran = { readonly ran: 'refused'; readonly type: ExceptionType } | { readonly ran: 'answered'; readonly text: string } | { readonly ran: 'raised'; readonly type: ExceptionType };

type Prepared = { readonly prepared: 'yes'; readonly statement: DuckDBPreparedStatement } | { readonly prepared: 'no'; readonly type: ExceptionType };

/** A run that outlasts its time is interrupted, and raises INTERRUPT. */
const timed = <T>(connection: DuckDBConnection, ms: number, work: Promise<T>): Promise<T> => {
  const timer = setTimeout(() => connection.interrupt(), ms);
  return work.finally(() => clearTimeout(timer));
};

/** Binds a query, so a refusal is told apart from a failure of the run. */
const preparedOf = (connection: DuckDBConnection, sql: string): Promise<Prepared> =>
  atBoundary(connection.prepare(sql)).then(
    (statement): Prepared => ({ prepared: 'yes', statement }),
    (failure: unknown): Prepared => {
      if (failure instanceof DuckDBException) {
        return { prepared: 'no', type: failure.type };
      }
      throw failure;
    },
  );

/** Runs a bound query: its `answer` column, or the type it raised. */
const runOf = (connection: DuckDBConnection, ms: number, statement: DuckDBPreparedStatement): Promise<Ran> =>
  timed(connection, ms, atBoundary(statement.runAndReadAll())).then(
    (reader): Ran => ({ ran: 'answered', text: answerColumn(reader) }),
    (failure: unknown): Ran => {
      if (failure instanceof DuckDBException) {
        return { ran: 'raised', type: failure.type };
      }
      throw failure;
    },
  );

const ranOf = async (connection: DuckDBConnection, ms: number, sql: string): Promise<Ran> => {
  const prepared = await preparedOf(connection, sql);
  switch (prepared.prepared) {
    case 'no':
      return { ran: 'refused', type: prepared.type };
    case 'yes':
      return runOf(connection, ms, prepared.statement);
  }
};

/**
 * A probe engine that runs each query on one thread. The same rows then always reach a function in the same
 * vectors, so a probe finds the same thing every time it runs: whether a call raises can depend on how its
 * rows are vectorized (`date_diff('0', d, NULL)` raises in a grid and gives NULL alone).
 */
const withEffectsEngine = <T>(use: (connection: DuckDBConnection) => Promise<T>): Promise<T> =>
  withProbeEngine(async (connection) => {
    await atBoundary(connection.run('SET threads = 1'));
    return use(connection);
  });

/** Whether the database still answers. */
const databaseAfter = async (connection: DuckDBConnection): Promise<'usable' | 'invalidated'> =>
  (await ranOf(connection, CALL_MS, 'SELECT 1 AS answer')).ran === 'answered' ? 'usable' : 'invalidated';

/** An argument of a call: its column, the column of the candidate text it came from, and its type. */
interface Column {
  readonly column: string;
  readonly label: string;
  readonly type: string;
}

const columnsOf = (types: readonly string[]): readonly Column[] =>
  types.reduce<readonly Column[]>((named, type) => [...named, { column: `v${named.length + 1}`, label: `l${named.length + 1}`, type }], []);

/** An argument whose type holds some candidates: how a candidate's text becomes its value, and how many it holds. */
interface Parameter extends Column {
  readonly made: (candidate: string) => string;
  readonly held: number;
}

type Holding = { readonly holding: 'some'; readonly held: number } | { readonly holding: 'none' } | { readonly holding: 'invalid' };

const holdingOf = async (connection: DuckDBConnection, made: (candidate: string) => string): Promise<Holding> => {
  const ran = await ranOf(connection, GRID_MS, `SELECT CAST(count(*) AS VARCHAR) AS answer FROM (SELECT ${made('candidate')} AS held FROM ${POOL}) AS made WHERE held IS NOT NULL`);
  switch (ran.ran) {
    case 'answered':
      return Number(ran.text) > 0 ? { holding: 'some', held: Number(ran.text) } : { holding: 'none' };
    case 'refused':
    case 'raised':
      return ran.type === 'FATAL' ? { holding: 'invalid' } : { holding: 'none' };
  }
};

type Setup = { readonly setup: 'ready'; readonly parameter: Parameter } | { readonly setup: 'no values'; readonly type: string } | { readonly setup: 'invalid' };

/** A type's candidates, cast from their text, or, where it casts from no text (a union), from their text as an INTEGER. */
const setupOf = async (connection: DuckDBConnection, column: Column): Promise<Setup> => {
  const direct = (candidate: string): string => `TRY_CAST(${candidate} AS ${column.type})`;
  const throughInteger = (candidate: string): string => `TRY_CAST(TRY_CAST(${candidate} AS INTEGER) AS ${column.type})`;
  const fromText = await holdingOf(connection, direct);
  switch (fromText.holding) {
    case 'invalid':
      return { setup: 'invalid' };
    case 'some':
      return { setup: 'ready', parameter: { ...column, made: direct, held: fromText.held } };
    case 'none': {
      const fromInteger = await holdingOf(connection, throughInteger);
      switch (fromInteger.holding) {
        case 'invalid':
          return { setup: 'invalid' };
        case 'some':
          return { setup: 'ready', parameter: { ...column, made: throughInteger, held: fromInteger.held } };
        case 'none':
          return { setup: 'no values', type: column.type };
      }
    }
  }
};

type Ready = { readonly ready: 'yes'; readonly parameters: readonly Parameter[] } | { readonly ready: 'no values'; readonly types: readonly string[] } | { readonly ready: 'invalid' };

const withMissing = (ready: Ready, type: string): Ready => {
  switch (ready.ready) {
    case 'invalid':
      return ready;
    case 'no values':
      return { ready: 'no values', types: [...ready.types, type] };
    case 'yes':
      return { ready: 'no values', types: [type] };
  }
};

const withParameter = (ready: Ready, parameter: Parameter): Ready => {
  switch (ready.ready) {
    case 'invalid':
    case 'no values':
      return ready;
    case 'yes':
      return { ready: 'yes', parameters: [...ready.parameters, parameter] };
  }
};

/** Every argument's parameter; or the types that hold no candidate; or that the database was already invalid. */
const readyOf = (setups: readonly Setup[]): Ready =>
  setups.reduce<Ready>(
    (ready, setup) => {
      switch (setup.setup) {
        case 'invalid':
          return { ready: 'invalid' };
        case 'no values':
          return withMissing(ready, setup.type);
        case 'ready':
          return withParameter(ready, setup.parameter);
      }
    },
    { ready: 'yes', parameters: [] },
  );

/** The name a grid binds a parameter's candidates to, and the name of its typical value. */
const candidatesOf = (parameter: Parameter): string => `${parameter.column}_candidates`;
const typicalOf = (parameter: Parameter): string => `${parameter.column}_typical`;

/**
 * Each parameter's candidates and NULL, each beside the text it came from, and the candidate it holds while two
 * others vary, bound once by name. A pairwise grid reads them in every one of its branches; written out in
 * each, a seven-parameter grid is 147 copies of the pool, and DuckDB runs out of memory planning it.
 */
const boundOf = (parameter: Parameter): string =>
  `${candidatesOf(parameter)} AS (SELECT * FROM (SELECT candidate AS ${parameter.label}, ${parameter.made('candidate')} AS ${parameter.column} FROM ${POOL}) AS made WHERE ${parameter.column} IS NOT NULL UNION ALL SELECT NULL, CAST(NULL AS ${parameter.type})), ` +
  `${typicalOf(parameter)} AS (SELECT * FROM ${candidatesOf(parameter)} WHERE ${parameter.column} IS NOT NULL ORDER BY list_position(${TYPICAL}, ${parameter.label}) NULLS LAST, ${parameter.label} LIMIT 1)`;

const selected = (parameters: readonly Parameter[]): string => parameters.flatMap((parameter) => [parameter.label, parameter.column]).join(', ');

const crossed = (parameters: readonly Parameter[], sources: readonly string[]): string => `SELECT ${selected(parameters)} FROM ${sources.join(' CROSS JOIN ')}`;

/** Each pair of parameters crossed in full, the others at their typical value. */
const pairwise = (parameters: readonly Parameter[]): string =>
  parameters
    .flatMap((varied) =>
      parameters
        .filter((other) => other.column > varied.column)
        .map((other) =>
          crossed(
            parameters,
            parameters.map((parameter) => (parameter.column === varied.column || parameter.column === other.column ? candidatesOf(parameter) : typicalOf(parameter))),
          ),
        ),
    )
    .join(' UNION ALL ');

const gridOf = (parameters: readonly Parameter[]): string =>
  parameters.length === 0
    ? 'SELECT 1 AS empty'
    : `WITH ${parameters.map(boundOf).join(', ')} ${
        parameters.length <= 2 || parameters.reduce((rows, parameter) => rows * (parameter.held + 1), 1) <= GRID_LIMIT
          ? crossed(parameters, parameters.map(candidatesOf))
          : pairwise(parameters)
      }`;

const callOf = (name: string, parameters: readonly Parameter[]): string => `${identifier(name)}(${parameters.map((parameter) => parameter.column).join(', ')})`;

/**
 * The call, hashed: `hash` reads every value and is never NULL, so `TRY(hash(f(...)))` is NULL exactly when
 * `f` raised. Asking `f(...) IS NULL` instead lets the optimizer skip the call: on arguments it knows are not
 * NULL, DuckDB folds that to false, and an overflow in `f` never happens.
 */
const calledOf = (name: string, parameters: readonly Parameter[]): string => `hash(${callOf(name, parameters)})`;

/** A grid row as text: `row`, then each argument's column and its candidate's text after `>`, or `-` for NULL, separated by a unit separator. */
const rowTextOf = (parameters: readonly Parameter[]): string =>
  `concat('row'${parameters.map((parameter) => `, chr(31), ${stringLiteral(parameter.column)}, coalesce('>' || ${parameter.label}, '-')`).join('')})`;

const VALUE_PART = /^(?<column>v\d+)>(?<text>.*)$/su;
const NULL_PART = /^(?<column>v\d+)-$/u;

type Label = { readonly label: 'null' } | { readonly label: 'text'; readonly text: string };

interface Part {
  readonly column: string;
  readonly label: Label;
}

const partOf = (part: string): Result<Part, Unread> => {
  const value = findIn(part, VALUE_PART);
  switch (value.found) {
    case 'yes':
      return andThen(textOf(value.match, 'grid row', 'column'), (column) =>
        map(textOf(value.match, 'grid row', 'text'), (candidate): Part => ({ column, label: { label: 'text', text: candidate } })),
      );
    case 'no': {
      const none = findIn(part, NULL_PART);
      switch (none.found) {
        case 'yes':
          return map(textOf(none.match, 'grid row', 'column'), (column): Part => ({ column, label: { label: 'null' } }));
        case 'no':
          return failed(unread('grid row', part));
      }
    }
  }
};

/** The label one row gives a parameter. */
const labelIn = (parts: readonly Part[], parameter: Parameter): Result<Label, Unread> => {
  const labels = gather(parts.filter((part) => part.column === parameter.column).map((part) => part.label));
  switch (labels.gathered) {
    case 'none':
      return failed(unread('grid row', `no ${parameter.column}`));
    case 'some':
      return labels.items.rest.length === 0 ? ok(labels.items.first) : failed(unread('grid row', `several ${parameter.column}`));
  }
};

/** What one row binds to a parameter of the call made alone: its candidate's text, or NULL. */
interface Bound {
  readonly column: string;
  readonly label: Label;
}

const rowOf = (parameters: readonly Parameter[], row: string): Result<readonly Bound[], Unread> =>
  andThen(all(row.split(UNIT).filter((part) => part !== 'row').map(partOf)), (parts) =>
    all(parameters.map((parameter) => map(labelIn(parts, parameter), (label): Bound => ({ column: parameter.column, label })))),
  );

/**
 * One row's call, alone: a one-row select of each parameter's candidate text, bound by name and cast as the
 * grid casts it, so the function binds as it does on the grid, on arguments it cannot fold. It is prepared
 * once, and each row binds its own text.
 */
const aloneOf = (name: string, parameters: readonly Parameter[]): string =>
  `SELECT CAST(${calledOf(name, parameters)} AS VARCHAR) AS answer FROM (SELECT ${
    parameters.length === 0 ? '1 AS empty' : parameters.map((parameter) => `${parameter.made(`CAST($${parameter.column} AS VARCHAR)`)} AS ${parameter.column}`).join(', ')
  }) AS grid`;

/** Binds one row's candidate texts to the prepared call. */
const bindRow = (statement: DuckDBPreparedStatement, row: readonly Bound[]): void => {
  for (const bound of row) {
    const index = statement.parameterIndex(bound.column);
    switch (bound.label.label) {
      case 'null':
        statement.bindNull(index);
        break;
      case 'text':
        statement.bindVarchar(index, bound.label.text);
        break;
    }
  }
};

/** What calling rows one at a time found: the types raised, how many answered, and how many were not called because the database was invalidated. */
interface Calls {
  readonly raised: readonly ExceptionType[];
  readonly answered: number;
  readonly unrun: number;
  readonly database: 'usable' | 'invalidated';
}

const callEach = (connection: DuckDBConnection, calls: readonly (() => Promise<Ran>)[]): Promise<Calls> =>
  calls.reduce<Promise<Calls>>(
    async (before, call) => {
      const sofar = await before;
      switch (sofar.database) {
        case 'invalidated':
          return { ...sofar, unrun: sofar.unrun + 1 };
        case 'usable': {
          const ran = await call();
          switch (ran.ran) {
            case 'answered':
              return { ...sofar, answered: sofar.answered + 1 };
            case 'refused':
            case 'raised':
              return {
                ...sofar,
                raised: sofar.raised.includes(ran.type) ? sofar.raised : [...sofar.raised, ran.type],
                database: ran.type === 'INTERNAL' || ran.type === 'FATAL' ? await databaseAfter(connection) : 'usable',
              };
          }
        }
      }
    },
    Promise.resolve({ raised: [], answered: 0, unrun: 0, database: 'usable' }),
  );

/** What probing one overload with one sample's arguments found. */
type Probe =
  | { readonly probe: 'raises'; readonly types: readonly ExceptionType[]; readonly contradicted: number; readonly unrun: number }
  | { readonly probe: 'refused'; readonly type: ExceptionType }
  | { readonly probe: 'no values'; readonly types: readonly string[] }
  | { readonly probe: 'lambda' }
  | { readonly probe: 'shadowed'; readonly by: string }
  | { readonly probe: 'invalid' }
  | { readonly probe: 'unread'; readonly issues: readonly Unread[] };

/**
 * The rows called alone, as text: of the rows a filter keeps, enough that every value of every parameter is
 * among them, each the first row with that value in the order of their text. Calling every failing row alone
 * costs thousands of calls where a grid mostly fails (`date_diff` with a part name that is not one); this costs
 * at most one call per value. A type that only a combination of values raises, which none of these rows has,
 * is missed, and recognized at run time instead.
 */
const coveringRowsOf = (parameters: readonly Parameter[], where: string): string =>
  parameters.length === 0
    ? `SELECT ${rowTextOf(parameters)} AS answer FROM (${gridOf(parameters)}) AS grid ${where}`
    : `SELECT answer FROM (SELECT ${rowTextOf(parameters)} AS answer, ${parameters.map((parameter) => parameter.label).join(', ')} FROM (${gridOf(parameters)}) AS grid ${where}) AS kept QUALIFY ${parameters
        .map((parameter) => `row_number() OVER (PARTITION BY ${parameter.label} ORDER BY answer) = 1`)
        .join(' OR ')} ORDER BY answer`;

/** The rows called alone: those that raised under `TRY`, or every row, after the grid raised a type `TRY` passes on. */
type Rows = { readonly rows: 'tried'; readonly where: string } | { readonly rows: 'all'; readonly raised: ExceptionType };

const rowsProbe = async (connection: DuckDBConnection, name: string, parameters: readonly Parameter[], rows: Rows): Promise<Probe> => {
  const listed = await ranOf(connection, GRID_MS, coveringRowsOf(parameters, rows.rows === 'tried' ? rows.where : ''));
  switch (listed.ran) {
    case 'refused':
    case 'raised':
      return listed.type === 'FATAL' ? { probe: 'invalid' } : { probe: 'unread', issues: [unread('grid rows', listed.type)] };
    case 'answered': {
      const read = all(
        listed.text
          .split('\n')
          .filter((row) => row !== '')
          .map((row) => rowOf(parameters, row)),
      );
      switch (read.result) {
        case 'failed':
          return { probe: 'unread', issues: itemsOf(read.issues) };
        case 'ok':
          return calledAlone(connection, name, parameters, rows, read.value);
      }
    }
  }
};

/** Calls each row alone, through one prepared call, for the type each raises. */
const calledAlone = async (connection: DuckDBConnection, name: string, parameters: readonly Parameter[], rows: Rows, bound: readonly (readonly Bound[])[]): Promise<Probe> => {
  const prepared = await preparedOf(connection, aloneOf(name, parameters));
  switch (prepared.prepared) {
    case 'no':
      return prepared.type === 'FATAL' ? { probe: 'invalid' } : { probe: 'unread', issues: [unread('call alone', prepared.type)] };
    case 'yes': {
      const statement = prepared.statement;
      const calls = await callEach(
        connection,
        bound.map((row) => () => {
          bindRow(statement, row);
          return runOf(connection, CALL_MS, statement);
        }),
      );
      return {
        probe: 'raises',
        types: [...new Set([...(rows.rows === 'all' ? [rows.raised] : []), ...calls.raised])].toSorted(),
        contradicted: rows.rows === 'tried' ? calls.answered : 0,
        unrun: calls.unrun,
      };
    }
  }
};

const gridProbe = async (connection: DuckDBConnection, name: string, parameters: readonly Parameter[]): Promise<Probe> => {
  const call = calledOf(name, parameters);
  const grid = await ranOf(
    connection,
    GRID_MS,
    `SELECT CAST(count(*) FILTER (WHERE tried IS NULL) AS VARCHAR) AS answer FROM (SELECT TRY(${call}) AS tried FROM (${gridOf(parameters)}) AS grid) AS tried`,
  );
  switch (grid.ran) {
    case 'refused':
      return grid.type === 'FATAL' ? { probe: 'invalid' } : { probe: 'refused', type: grid.type };
    case 'raised': {
      const rows: Rows = { rows: 'all', raised: grid.type };
      return grid.type === 'FATAL'
        ? { probe: 'invalid' }
        : (await databaseAfter(connection)) === 'usable'
          ? rowsProbe(connection, name, parameters, rows)
          : withEffectsEngine((fresh) => rowsProbe(fresh, name, parameters, rows));
    }
    case 'answered':
      return grid.text === '0' ? { probe: 'raises', types: [], contradicted: 0, unrun: 0 } : rowsProbe(connection, name, parameters, { rows: 'tried', where: `WHERE TRY(${call}) IS NULL` });
  }
};

const probeOf = async (connection: DuckDBConnection, instance: Instance): Promise<Probe> => {
  switch (instance.plan.plan) {
    case 'lambda':
      return { probe: 'lambda' };
    case 'shadowed':
      return { probe: 'shadowed', by: instance.plan.by };
    case 'unread':
      return { probe: 'unread', issues: [unread('signature', instance.signature)] };
    case 'probe': {
      const ready = readyOf(await Array.fromAsync(columnsOf(instance.arguments), (column) => setupOf(connection, column)));
      switch (ready.ready) {
        case 'invalid':
          return { probe: 'invalid' };
        case 'no values':
          return { probe: 'no values', types: ready.types };
        case 'yes':
          return gridProbe(connection, instance.name, ready.parameters);
      }
    }
  }
};

/** Whether a probe met a database an earlier probe invalidated. */
const metInvalid = (probe: Probe): boolean => probe.probe === 'invalid' || (probe.probe === 'raises' && probe.types.includes('FATAL'));

const note = (key: string, reason: string, detail: string): string => `unprobed\t${key}\t${reason}\t${detail}`;

/** The lines a finished probe prints: the types it raised, and why it is not complete. */
const probeLines = (key: string, probe: Probe): readonly string[] => {
  switch (probe.probe) {
    case 'raises':
      return [
        `raises\t${key}\t${probe.types.join(' ')}`,
        ...(probe.contradicted > 0 ? [note(key, 'contradicted', `${probe.contradicted} rows raised under TRY and answered alone`)] : []),
        ...(probe.unrun > 0 ? [note(key, 'unfinished', `${probe.unrun} rows not called after the database was invalidated`)] : []),
      ];
    case 'refused':
      return [note(key, 'refused', probe.type)];
    case 'no values':
      return [note(key, 'no values', probe.types.join(', '))];
    case 'lambda':
      return [note(key, 'lambda', '')];
    case 'shadowed':
      return [note(key, 'shadowed', probe.by)];
    case 'invalid':
      return [note(key, 'invalid database', '')];
    case 'unread':
      return [note(key, 'unread', JSON.stringify(probe.issues))];
  }
};

interface Probed {
  readonly instance: Instance;
  readonly probe: Probe;
}

/** Probes one instance, printing its key before and its lines after, so a process that dies names the probe it died in. */
const announced = async (connection: DuckDBConnection, instance: Instance): Promise<Probed> => {
  console.log(`start\t${instance.key}`);
  const began = process.cpuUsage();
  const probe = await probeOf(connection, instance);
  const used = process.cpuUsage(began);
  const lines = (used.user + used.system) / 1000 > SLOW_CPU_MS ? [note(instance.key, 'slow', '')] : probeLines(instance.key, probe);
  console.log([...lines, `done\t${instance.key}`].join('\n'));
  return { instance, probe };
};

/** One function's probes in an engine of their own; any that met a database another invalidated, again alone. */
const probeFunction = async (instances: readonly Instance[]): Promise<number> => {
  const probed = await withEffectsEngine((connection) => Array.fromAsync(instances, (instance) => announced(connection, instance)));
  const again = await Array.fromAsync(
    probed.filter((each) => metInvalid(each.probe)),
    (each) => withEffectsEngine((connection) => announced(connection, each.instance)),
  );
  return probed.length + again.length;
};

/** The lanes that probe at once, each a share of the functions, each function in a process of its own. */
const SHARDS = [0, 1, 2, 3, 4, 5] as const;

/** Which worker probes a function: the bytes of its name, hashed. */
const shardOf = (name: string): number => new TextEncoder().encode(name).reduce((hash, byte) => (hash * 31 + byte) % 1_000_003, 7) % SHARDS.length;

/** The function a worker probes and the key it starts after, as `effects.ts` names them, a unit separator between. */
const NAMED = /^(?<name>[^\u001f]*)\u001f(?<after>.*)$/su;

/** Runs in a worker, as named: probes one function after the key, or nothing when the name cannot be read. */
export const probeNamed = async (named: string): Promise<void> => {
  const found = findIn(named, NAMED);
  switch (found.found) {
    case 'no':
      return;
    case 'yes': {
      const read = andThen(textOf(found.match, 'worker', 'name'), (name) => map(textOf(found.match, 'worker', 'after'), (after) => ({ name, after })));
      switch (read.result) {
        case 'failed':
          return;
        case 'ok':
          return probeAfter(read.value.name, read.value.after);
      }
    }
  }
};

/** Every probe of one function whose key sorts after `after`, then how many ran. */
const probeAfter = async (name: string, after: string): Promise<void> => {
  const count = await probeFunction(plannedInstances().filter((instance) => instance.name === name && instance.key > after));
  console.log(`finished\t${count}`);
};

/** Why a probe is not complete, as the worker printed it. */
export interface Note {
  readonly reason: string;
  readonly detail: string;
}

/** A line the worker printed. */
type Line =
  | { readonly line: 'start'; readonly key: string }
  | { readonly line: 'raises'; readonly key: string; readonly types: readonly string[] }
  | { readonly line: 'unprobed'; readonly key: string; readonly note: Note }
  | { readonly line: 'done'; readonly key: string }
  | { readonly line: 'finished' };

const KEYED = /^(?<kind>start|done)\t(?<key>[^\t]*)$/u;
const RAISES = /^raises\t(?<key>[^\t]*)\t(?<types>[A-Z_ ]*)$/u;
const NOTE = /^unprobed\t(?<key>[^\t]*)\t(?<reason>[^\t]*)\t(?<detail>[^\t]*)$/u;
const FINISHED = /^finished\t\d+$/u;

const keyedOf = (match: RegExpMatchArray): Result<Line, Unread> =>
  andThen(textOf(match, 'worker line', 'kind'), (kind) => map(textOf(match, 'worker line', 'key'), (key): Line => (kind === 'start' ? { line: 'start', key } : { line: 'done', key })));

const raisesOf = (match: RegExpMatchArray): Result<Line, Unread> =>
  andThen(textOf(match, 'worker line', 'key'), (key) => map(textOf(match, 'worker line', 'types'), (types): Line => ({ line: 'raises', key, types: types === '' ? [] : types.split(' ') })));

const noteOf = (match: RegExpMatchArray): Result<Line, Unread> =>
  andThen(textOf(match, 'worker line', 'key'), (key) =>
    andThen(textOf(match, 'worker line', 'reason'), (reason) => map(textOf(match, 'worker line', 'detail'), (detail): Line => ({ line: 'unprobed', key, note: { reason, detail } }))),
  );

const finishedLineOf = (line: string): Result<Line, Unread> => {
  switch (findIn(line, FINISHED).found) {
    case 'yes':
      return ok({ line: 'finished' });
    case 'no':
      return failed(unread('worker line', line));
  }
};

const noteLineOf = (line: string): Result<Line, Unread> => {
  const noted = findIn(line, NOTE);
  switch (noted.found) {
    case 'yes':
      return noteOf(noted.match);
    case 'no':
      return finishedLineOf(line);
  }
};

const raisesLineOf = (line: string): Result<Line, Unread> => {
  const raises = findIn(line, RAISES);
  switch (raises.found) {
    case 'yes':
      return raisesOf(raises.match);
    case 'no':
      return noteLineOf(line);
  }
};

/** A worker line, read by the first pattern it matches. */
const lineOf = (line: string): Result<Line, Unread> => {
  const keyed = findIn(line, KEYED);
  switch (keyed.found) {
    case 'yes':
      return keyedOf(keyed.match);
    case 'no':
      return raisesLineOf(line);
  }
};

/** A probe the worker finished: the types it raised, and why it is not complete. */
interface Finished {
  readonly key: string;
  readonly raises: readonly string[];
  readonly notes: readonly Note[];
}

type Open = { readonly open: 'none' } | { readonly open: 'probe'; readonly probe: Finished };

/** What a worker's lines say: the probes it finished, the one it was in when it ended, and whether it finished them all. */
interface Reading {
  readonly finished: readonly Finished[];
  readonly open: Open;
  readonly complete: 'yes' | 'no';
}

const readingOf = (lines: readonly Line[]): Reading =>
  lines.reduce<Reading>(
    (reading, line) => {
      switch (line.line) {
        case 'start':
          return { ...reading, open: { open: 'probe', probe: { key: line.key, raises: [], notes: [] } } };
        case 'raises':
          return reading.open.open === 'probe' ? { ...reading, open: { open: 'probe', probe: { ...reading.open.probe, raises: line.types } } } : reading;
        case 'unprobed':
          return reading.open.open === 'probe' ? { ...reading, open: { open: 'probe', probe: { ...reading.open.probe, notes: [...reading.open.probe.notes, line.note] } } } : reading;
        case 'done':
          return reading.open.open === 'probe' ? { ...reading, finished: [...reading.finished, reading.open.probe], open: { open: 'none' } } : reading;
        case 'finished':
          return { ...reading, complete: 'yes' };
      }
    },
    { finished: [], open: { open: 'none' }, complete: 'no' },
  );

/** How a worker process ended. */
type Ended = { readonly ended: 'exited'; readonly code: number } | { readonly ended: 'killed'; readonly signal: string } | { readonly ended: 'unknown' };

const endedText = (ended: Ended): string => {
  switch (ended.ended) {
    case 'exited':
      return `exit ${ended.code}`;
    case 'killed':
      return ended.signal;
    case 'unknown':
      return 'unknown';
  }
};

interface WorkerRun {
  readonly output: readonly string[];
  readonly ended: Ended;
}

const WORKER = fileURLToPath(new URL('effects_worker.ts', import.meta.url));

/** Runs one worker under the data limit, for one function, starting after `after`, and reads all it printed. */
const workerRun = async (name: string, after: string): Promise<WorkerRun> => {
  const child = spawn('prlimit', [`--data=${DATA_LIMIT}`, process.execPath, WORKER], {
    stdio: ['ignore', 'pipe', 'inherit'],
    env: { ...process.env, MALLARD_EFFECTS: `${name}${UNIT}${after}` },
  });
  const ended = new Promise<Ended>((resolve) => {
    child.on('close', (code, signal) => {
      resolve(signal === null ? (code === null ? { ended: 'unknown' } : { ended: 'exited', code }) : { ended: 'killed', signal });
    });
  });
  const stalled = setTimeout(() => child.kill('SIGKILL'), STALL_MS);
  const output = await Array.fromAsync(createInterface({ input: child.stdout }), (line) => {
    stalled.refresh();
    return line;
  });
  clearTimeout(stalled);
  return { output, ended: await ended };
};

/** Why a probe its worker died in did not finish: killed for its silence, it was slow; otherwise the worker crashed. */
const endNoteOf = (ended: Ended): Note => {
  switch (ended.ended) {
    case 'killed':
      return ended.signal === 'SIGKILL' ? { reason: 'slow', detail: '' } : { reason: 'crashed', detail: ended.signal };
    case 'exited':
    case 'unknown':
      return { reason: 'crashed', detail: endedText(ended) };
  }
};

/** The latest key among some probes, or none. */
const latestOf = (probes: readonly Finished[]): string => probes.reduce((latest, probe) => (probe.key > latest ? probe.key : latest), '');

/**
 * Every probe after `after`: a worker that dies inside a probe has it recorded with how it ended, and a new
 * one starts after it; one that dies between probes starts again after the last it finished.
 */
const probedAfter = async (name: string, after: string, earlier: readonly Finished[]): Promise<Result<readonly Finished[], Unread>> => {
  const run = await workerRun(name, after);
  const lines = all(run.output.filter((line) => line !== '').map(lineOf));
  switch (lines.result) {
    case 'failed':
      return { result: 'failed', issues: lines.issues };
    case 'ok': {
      const reading = readingOf(lines.value);
      const sofar = [...earlier, ...reading.finished];
      switch (reading.open.open) {
        case 'probe':
          return probedAfter(name, reading.open.probe.key, [...sofar, { ...reading.open.probe, notes: [...reading.open.probe.notes, endNoteOf(run.ended)] }]);
        case 'none':
          return reading.complete === 'yes'
            ? ok(sofar)
            : reading.finished.length > 0
              ? probedAfter(name, latestOf(reading.finished), sofar)
              : failed(unread('effects worker', `${endedText(run.ended)} before finishing a probe`));
      }
    }
  }
};

/** What the probes found for one overload with one sample's arguments. */
export interface EffectFact {
  readonly name: string;
  readonly signature: string;
  readonly arguments: string;
  readonly raises: readonly string[];
  readonly notes: readonly Note[];
}

const KEY = /^(?<name>[^\u001f]*)\u001f(?<signature>[^\u001f]*)\u001f(?<arguments>[^\u001f]*)$/u;

const factOf = (probe: Finished): Result<EffectFact, Unread> => {
  const found = findIn(probe.key, KEY);
  switch (found.found) {
    case 'no':
      return failed(unread('probe key', probe.key));
    case 'yes':
      return andThen(textOf(found.match, 'probe key', 'name'), (name) =>
        andThen(textOf(found.match, 'probe key', 'signature'), (signature) =>
          map(textOf(found.match, 'probe key', 'arguments'), (called) => ({ name, signature, arguments: called, raises: probe.raises, notes: probe.notes })),
        ),
      );
  }
};

/**
 * One lane's functions, one after another, each in a worker of its own: what a probe meets in a process (the
 * memory an earlier one left held) then depends on its own function alone, so a probe finds the same thing
 * whatever ran before it.
 */
const probedFunctions = (names: readonly string[]): Promise<Result<readonly Finished[], Unread>> =>
  names.reduce<Promise<Result<readonly Finished[], Unread>>>(async (before, name) => {
    const sofar = await before;
    switch (sofar.result) {
      case 'failed':
        return sofar;
      case 'ok':
        return map(await probedAfter(name, '', []), (finished) => [...sofar.value, ...finished]);
    }
  }, Promise.resolve(ok([])));

/** Every probe's findings, six lanes at once, the last run of each where a probe ran twice. */
export const readEffects = async (): Promise<Result<readonly EffectFact[], Unread>> => {
  const names = [...new Set(plannedInstances().map((instance) => instance.name))];
  const lanes = await Promise.all(SHARDS.map((shard) => probedFunctions(names.filter((name) => shardOf(name) === shard))));
  return andThen(all(lanes), (shares) => all([...new Map(shares.flat().map((probe) => [probe.key, probe])).values()].map(factOf)));
};
