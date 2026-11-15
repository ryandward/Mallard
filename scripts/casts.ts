/**
 * Asks the engine what casting one scalar kind to another does. Whether it casts implicitly is its own
 * `can_cast_implicitly`. What an explicit cast does to values is found by casting a fixed pool of boundary
 * candidates: the limits of each integer width, IEEE specials, temporal extremes and infinities, and text that
 * is no number. The engine decides which candidates each kind holds (`TRY_CAST` into it); a held value whose
 * cast to the target fails under `TRY_CAST` is cast again without it, and DuckDB's exception type for the
 * failure is recorded. The pool can show that a cast fails; it cannot prove that one never does.
 *
 * `TRY_CAST` itself can raise. DuckDB 2.0's casts from BIGNUM to the integer kinds are not marked fallible,
 * so under `TRY_CAST` a value they refuse raises an INTERNAL error instead of becoming NULL, and that
 * invalidates the whole database. Each source kind's casts are probed in an engine of their own; a pair whose
 * batched `TRY_CAST` raises records what it raised and whether the database survived, and its values are then
 * cast one at a time, without `TRY`, in a fresh engine. A pair that met a database another pair invalidated is
 * probed again in an engine of its own. Every probe runs after the one before it ends, with the session's time
 * zone set to UTC.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { stringLiteral } from '../src/emit/quote.ts';
import { atBoundary } from '../src/node/engine_error.ts';
import { DuckDBException, type ExceptionType } from '../src/node/exceptions.generated.ts';
import { all, andThen, failed, map, ok, type Result } from '../src/types/result.ts';
import { answerColumn, sqlNameOf, withEngine } from './catalog.ts';
import { findIn, textOf, unread, type Unread } from './source.ts';

/** The powers of two around which the limits of DuckDB's integer widths fall. */
const WIDTHS = [7, 8, 15, 16, 31, 32, 63, 64, 127, 128] as const;

const limitsAround = (bits: number): readonly string[] => {
  const power = 2n ** BigInt(bits);
  return [power - 1n, power, -power, -power - 1n].map(String);
};

/** The candidate values, as text the engine casts into each kind. */
export const CANDIDATES: readonly string[] = [
  '0',
  '1',
  '-1',
  ...WIDTHS.flatMap(limitsAround),
  '0.5',
  '-0.5',
  '1.5',
  '1e38',
  '3.5e38',
  '1e39',
  '1e308',
  '-1e308',
  '1e-45',
  '1e-320',
  'nan',
  'inf',
  '-inf',
  'x',
  '',
  'true',
  'false',
  'infinity',
  '-infinity',
  '1970-01-01',
  '2000-02-29',
  '5881580-07-10',
  '5877642-06-25 (BC)',
  '294247-01-10 04:00:54.775806',
  '290309-12-22 (BC) 00:00:00',
  '2262-04-11 23:47:16.854775807',
  '1677-09-21 00:12:43.145224193',
  '23:59:59.999999',
  '24:00:00',
  '00:00:00+15:59',
  '12:00:00-15:59',
  '1 day',
  '178000000 years',
  '-178000000 years',
  '\\x00\\xFF',
  '0101',
  '00000000-0000-0000-0000-000000000000',
  'ffffffff-ffff-ffff-ffff-ffffffffffff',
];

const POOL = `(VALUES ${CANDIDATES.map((candidate) => `(${stringLiteral(candidate)})`).join(', ')}) AS pool(candidate)`;

/** The candidates `from` holds, each as a value of `from` beside the text it came from. */
const heldBy = (from: string): string => `(SELECT candidate, TRY_CAST(candidate AS ${sqlNameOf(from)}) AS held FROM ${POOL}) AS probe WHERE held IS NOT NULL`;

/** A held candidate, cast to `from` again from its text. */
const valueOf = (candidate: string, from: string): string => `CAST(${stringLiteral(candidate)} AS ${sqlNameOf(from)})`;

/** Casts between zoned and unzoned kinds depend on the session's time zone; every probe engine is set to UTC, so the facts are the same on every machine. */
export const withProbeEngine = <T>(use: (connection: DuckDBConnection) => Promise<T>): Promise<T> =>
  withEngine(async (connection) => {
    await atBoundary(connection.run("SET TimeZone = 'UTC'"));
    return use(connection);
  });

/** A probe's run: the text of its `answer` column, or the type of the exception DuckDB raised. */
type Run = { readonly run: 'answered'; readonly text: string } | { readonly run: 'raised'; readonly type: ExceptionType };

const run = (connection: DuckDBConnection, sql: string): Promise<Run> =>
  atBoundary(connection.runAndReadAll(sql)).then(
    (reader): Run => ({ run: 'answered', text: answerColumn(reader) }),
    (failure: unknown): Run => {
      if (failure instanceof DuckDBException) {
        return { run: 'raised', type: failure.type };
      }
      throw failure;
    },
  );

/** Whether the engine casts one kind to another implicitly. */
export type Implicit =
  | { readonly implicit: 'yes' }
  | { readonly implicit: 'no' }
  | { readonly implicit: 'raised'; readonly type: ExceptionType }
  | { readonly implicit: 'unread'; readonly answer: string };

/** Whether a raise left the database usable, or invalidated it for every connection. */
export type Invalidates = 'database' | 'nothing';

/** How many of the held values an explicit cast converts to a value. */
export type Coverage = 'all' | 'some' | 'none';

/** What `TRY_CAST` does with a value it cannot convert: gives NULL, as it should, or raises. */
export type TryCast = { readonly tryCast: 'safe' } | { readonly tryCast: 'raises'; readonly type: ExceptionType; readonly invalidates: Invalidates };

/**
 * What an explicit cast does to the values the source kind holds, on four independent axes: how many it
 * converts, the exception types `CAST` raises for the rest, whether `CAST` turns any value into NULL
 * without raising, and whether `TRY_CAST` stays safe.
 */
export type Outcome =
  | { readonly cast: 'probed'; readonly converts: Coverage; readonly fails: readonly ExceptionType[]; readonly nullifies: 'yes' | 'no'; readonly tryCast: TryCast }
  | { readonly cast: 'unread'; readonly answer: string };

/** What the engine said about casting `from` to `to`. */
export interface CastProbe {
  readonly from: string;
  readonly to: string;
  readonly implicit: Implicit;
  readonly outcome: Outcome;
}

const implicitOf = (ran: Run): Implicit => {
  switch (ran.run) {
    case 'raised':
      return { implicit: 'raised', type: ran.type };
    case 'answered':
      return ran.text === 'true' ? { implicit: 'yes' } : ran.text === 'false' ? { implicit: 'no' } : { implicit: 'unread', answer: ran.text };
  }
};

/** How many candidates the source holds, and how many of those fail the cast. */
interface Counts {
  readonly held: number;
  readonly failing: number;
}

const COUNTS = /^(?<held>\d+) (?<failing>\d+)$/u;

const countsOf = (text: string): Result<Counts, Unread> => {
  const found = findIn(text, COUNTS);
  switch (found.found) {
    case 'no':
      return failed(unread('counts', text));
    case 'yes':
      return andThen(textOf(found.match, 'counts', 'held'), (held) => map(textOf(found.match, 'counts', 'failing'), (failing) => ({ held: Number(held), failing: Number(failing) })));
  }
};

const LINE = /^>(?<candidate>.*)$/u;

const candidateOf = (line: string): Result<string, Unread> => {
  const found = findIn(line, LINE);
  switch (found.found) {
    case 'no':
      return failed(unread('candidate', line));
    case 'yes':
      return textOf(found.match, 'candidate', 'candidate');
  }
};

/** The candidates a query lists, one per row, each written `>candidate` so an empty one still has a line. */
const candidatesOf = (ran: Run): Result<readonly string[], Unread> => {
  switch (ran.run) {
    case 'answered':
      return ran.text === '' ? ok([]) : all(ran.text.split('\n').map(candidateOf));
    case 'raised':
      return failed(unread('candidates', `raised ${ran.type}`));
  }
};

/** The exception types among some runs, each once, sorted. */
const raisedIn = (runs: readonly Run[]): readonly ExceptionType[] =>
  [
    ...new Set(
      runs.flatMap((ran): readonly ExceptionType[] => {
        switch (ran.run) {
          case 'raised':
            return [ran.type];
          case 'answered':
            return [];
        }
      }),
    ),
  ].toSorted();

/** Candidates cast without `TRY`, one at a time: each run answers whether the cast gave NULL, or raises. */
const castEach = (connection: DuckDBConnection, from: string, to: string, candidates: readonly string[]): Promise<readonly Run[]> =>
  Array.fromAsync(candidates, (candidate) => run(connection, `SELECT CAST(CAST(${valueOf(candidate, from)} AS ${sqlNameOf(to)}) IS NULL AS VARCHAR) AS answer`));

/** What casting some held values without `TRY` did: how many converted to a value, the types raised, and whether any became NULL. */
interface Cast {
  readonly converted: number;
  readonly fails: readonly ExceptionType[];
  readonly nullifies: 'yes' | 'no';
}

const castOf = (runs: readonly Run[]): Cast => ({
  converted: runs.filter((ran) => ran.run === 'answered' && ran.text === 'false').length,
  fails: raisedIn(runs),
  nullifies: runs.some((ran) => ran.run === 'answered' && ran.text === 'true') ? 'yes' : 'no',
});

const coverageOf = (converted: number, held: number): Coverage => (converted === held ? 'all' : converted === 0 ? 'none' : 'some');

const unreadOutcome = (issues: unknown): Outcome => ({ cast: 'unread', answer: JSON.stringify(issues) });

/**
 * A pair whose batched `TRY_CAST` did not raise: the values it failed are cast again without `TRY`, which
 * either raises or gives NULL for each; one that converts there contradicts `TRY_CAST`, and is unread.
 */
const batchedOutcome = async (connection: DuckDBConnection, from: string, to: string, counts: Counts): Promise<Outcome> => {
  const failing = candidatesOf(
    await run(connection, `SELECT '>' || candidate AS answer FROM ${heldBy(from)} AND TRY_CAST(held AS ${sqlNameOf(to)}) IS NULL ORDER BY candidate`),
  );
  switch (failing.result) {
    case 'failed':
      return unreadOutcome(failing.issues);
    case 'ok': {
      const cast = castOf(await castEach(connection, from, to, failing.value));
      return cast.converted > 0
        ? unreadOutcome(`${cast.converted} values failed under TRY_CAST and converted under CAST`)
        : { cast: 'probed', converts: coverageOf(counts.held - counts.failing, counts.held), fails: cast.fails, nullifies: cast.nullifies, tryCast: { tryCast: 'safe' } };
    }
  }
};

/** Whether the database still answers after a raise. */
const invalidatesOf = (ran: Run): Invalidates => (ran.run === 'raised' ? 'database' : 'nothing');

/**
 * A pair whose batched `TRY_CAST` raised: whether that left the database usable, and, in a fresh engine, what
 * casting each held value without `TRY` does.
 */
const raisingOutcome = async (connection: DuckDBConnection, from: string, to: string, raises: ExceptionType): Promise<Outcome> => {
  const invalidates = invalidatesOf(await run(connection, 'SELECT 1 AS answer'));
  return withProbeEngine(async (fresh) => {
    const held = candidatesOf(await run(fresh, `SELECT '>' || candidate AS answer FROM ${heldBy(from)} ORDER BY candidate`));
    switch (held.result) {
      case 'failed':
        return unreadOutcome(held.issues);
      case 'ok': {
        const cast = castOf(await castEach(fresh, from, to, held.value));
        return {
          cast: 'probed',
          converts: coverageOf(cast.converted, held.value.length),
          fails: cast.fails,
          nullifies: cast.nullifies,
          tryCast: { tryCast: 'raises', type: raises, invalidates },
        };
      }
    }
  });
};

const outcomeOf = async (connection: DuckDBConnection, from: string, to: string): Promise<Outcome> => {
  const batch = await run(
    connection,
    `SELECT CAST(count(*) AS VARCHAR) || ' ' || CAST(count(*) FILTER (WHERE TRY_CAST(held AS ${sqlNameOf(to)}) IS NULL) AS VARCHAR) AS answer FROM ${heldBy(from)}`,
  );
  switch (batch.run) {
    case 'raised':
      return raisingOutcome(connection, from, to, batch.type);
    case 'answered': {
      const counts = countsOf(batch.text);
      switch (counts.result) {
        case 'failed':
          return unreadOutcome(counts.issues);
        case 'ok':
          return counts.value.failing === 0
            ? { cast: 'probed', converts: 'all', fails: [], nullifies: 'no', tryCast: { tryCast: 'safe' } }
            : batchedOutcome(connection, from, to, counts.value);
      }
    }
  }
};

const probe = async (connection: DuckDBConnection, from: string, to: string): Promise<CastProbe> => ({
  from,
  to,
  implicit: implicitOf(await run(connection, `SELECT CAST(can_cast_implicitly(CAST(NULL AS ${sqlNameOf(from)}), CAST(NULL AS ${sqlNameOf(to)})) AS VARCHAR) AS answer`)),
  outcome: await outcomeOf(connection, from, to),
});

/** Whether a `TRY_CAST` outcome is the FATAL of a database already invalid. */
const fatalTry = (tryCast: TryCast): boolean => {
  switch (tryCast.tryCast) {
    case 'safe':
      return false;
    case 'raises':
      return tryCast.type === 'FATAL';
  }
};

const fatalOutcome = (outcome: Outcome): boolean => {
  switch (outcome.cast) {
    case 'probed':
      return fatalTry(outcome.tryCast);
    case 'unread':
      return false;
  }
};

/** Whether a probe met a database that was already invalid: its implicit cast, or its batch, raised FATAL. */
const metInvalidDatabase = (found: CastProbe): boolean => (found.implicit.implicit === 'raised' && found.implicit.type === 'FATAL') || fatalOutcome(found.outcome);

/**
 * What the engine says about every cast between two of `kinds`, sources and targets in the order given: each
 * source kind's casts in an engine of their own, and any pair that met a database another pair invalidated
 * probed again alone.
 */
export const readCasts = async (kinds: readonly string[]): Promise<readonly CastProbe[]> => {
  const shared = await Array.fromAsync(kinds, (from) => withProbeEngine((connection) => Array.fromAsync(kinds, (to) => probe(connection, from, to))));
  return Array.fromAsync(shared.flat(), (found) => (metInvalidDatabase(found) ? withProbeEngine((connection) => probe(connection, found.from, found.to)) : Promise.resolve(found)));
};
