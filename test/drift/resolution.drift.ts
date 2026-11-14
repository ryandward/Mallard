/**
 * DuckDB 2.0's overload resolution, as `src/types/resolution.ts` states it, checked against the engine. Every
 * scalar, aggregate and window function is called with typed NULLs of the scalar kinds: every tuple of up to
 * two arguments, and a deterministic sample of longer ones (each overload's own kinds, each varied one
 * position at a time over every kind, and pseudo-random tuples), plus a few tuples of a count no overload
 * takes. The engine's answer is `typeof` of the call (aggregates as aggregates, windows over an ordered
 * window, which `fill` requires), or the class of the failure it raises. Calls the rule says bind are asked
 * many to a query, and a query that fails is split until the failing call is alone; calls it says are refused
 * are asked one to a query.
 *
 * The arguments are constants, and DuckDB folds a scalar function with default NULL handling that is given a
 * NULL constant into a NULL constant before its templates are bound (src/function/function_binder.cpp,
 * lines 922-944): typed as its declared return type where that is complete, and as NULL where it is not when
 * an argument is the untyped NULL. `duckdb_functions()` does not say which functions handle NULL that way, so
 * for a scalar call the folded answer is accepted beside the rule's own, and the test counts how often the
 * engine gave it.
 *
 * A function's own bind or resolve-types callback runs after its overload is chosen, and can refuse a call
 * the rule binds, or retype it. The catalog does not say which functions have one, so each function whose
 * callback answers a probe differently is listed in `EXPLAINED` with the line of DuckDB's source that does it.
 * Any other disagreement fails the test, printed whole, and so does an explanation no call needs any more.
 */
import { DuckDBInstance, type DuckDBConnection, type DuckDBResultReader } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import { readTargetCosts, type ArmCost } from '../../scripts/source.ts';
import { FUNCTIONS as AGGREGATE_FUNCTIONS } from '../../src/ast/aggregate_functions.generated.ts';
import { FUNCTIONS as SCALAR_FUNCTIONS } from '../../src/ast/scalar_functions.generated.ts';
import { FUNCTIONS as WINDOW_FUNCTIONS } from '../../src/ast/window_functions.generated.ts';
import { atBoundary } from '../../src/node/engine_error.ts';
import { BinderException, DuckDBException, type ExceptionType } from '../../src/node/exceptions.generated.ts';
import { SCALAR_KINDS, SCALAR_SQL, type ScalarKind } from '../../src/types/catalog.generated.ts';
import {
  AMENDMENTS,
  amendmentsFor,
  isComplete,
  overloadsOf,
  render,
  resolve,
  TARGET_COSTS,
  type Declared,
  type Overload,
  type Resolution,
  type Unparsed,
  type Variadic,
} from '../../src/types/resolution.ts';
import { gather, issuesOf, valuesOf } from '../../src/types/result.ts';

// --------------------------------------------------------------------------------------------------------
// The functions under test
// --------------------------------------------------------------------------------------------------------

type FunctionKind = 'scalar' | 'aggregate' | 'window';

/** A function, by kind and name, with its overloads as the rule reads them. */
interface Subject {
  readonly kind: FunctionKind;
  readonly name: string;
  readonly texts: readonly string[];
  readonly overloads: readonly Overload[];
}

/** A function's overloads that did not parse, by kind and name. */
interface Unread {
  readonly kind: FunctionKind;
  readonly name: string;
  readonly issues: readonly Unparsed[];
}

const TABLES: readonly { readonly kind: FunctionKind; readonly functions: { readonly [name: string]: readonly string[] } }[] = [
  { kind: 'scalar', functions: SCALAR_FUNCTIONS },
  { kind: 'aggregate', functions: AGGREGATE_FUNCTIONS },
  { kind: 'window', functions: WINDOW_FUNCTIONS },
];

const entriesOf = (kind: FunctionKind, functions: { readonly [name: string]: readonly string[] }): readonly { readonly kind: FunctionKind; readonly name: string; readonly texts: readonly string[] }[] =>
  Object.entries(functions).map(([name, texts]) => ({ kind, name, texts }));

const ENTRIES = TABLES.flatMap((table) => entriesOf(table.kind, table.functions));

const SUBJECTS: readonly Subject[] = ENTRIES.flatMap((entry) => valuesOf(overloadsOf(entry.name, entry.texts)).map((overloads) => ({ ...entry, overloads })));

const UNREAD: readonly Unread[] = ENTRIES.flatMap((entry) => {
  const issues = issuesOf(overloadsOf(entry.name, entry.texts));
  return issues.length === 0 ? [] : [{ kind: entry.kind, name: entry.name, issues }];
});

const variadicText = (variadic: Variadic): readonly string[] => {
  switch (variadic.variadic) {
    case 'none':
      return [];
    case 'positional':
    case 'keyword':
      return [`...${render(variadic.type)}`];
  }
};

/** An overload written back as the generated table writes it. */
const written = (overload: Overload): string => {
  const takes = [...overload.required, ...overload.defaulted].map(render).concat(variadicText(overload.variadic)).join('; ');
  return takes === '' ? `-> ${render(overload.returns)}` : `${takes} -> ${render(overload.returns)}`;
};

// --------------------------------------------------------------------------------------------------------
// Which argument tuples to try
// --------------------------------------------------------------------------------------------------------

type Tuple = readonly ScalarKind[];

/** Arities up to this one are tried exhaustively: 31 kinds make 961 pairs, and 29,791 triples would be too many. */
const EXHAUSTIVE_ARITY = 2;
/** Pseudo-random tuples tried at each sampled arity an overload takes, and at each arity none takes. */
const RANDOM_TAKEN = 48;
const RANDOM_REFUSED = 4;

/** The numbers from `low` to `high`, both included. */
const range = (low: number, high: number): readonly number[] => (low > high ? [] : [low, ...range(low + 1, high)]);

/** Every tuple of `arity` kinds. */
const everyTuple = (arity: number): readonly Tuple[] =>
  Array.from({ length: arity }, () => SCALAR_KINDS).reduce<readonly Tuple[]>((tuples, kinds) => tuples.flatMap((tuple) => kinds.map((kind): Tuple => [...tuple, kind])), [[]]);

/** A 32-bit FNV-1a hash of a text's UTF-8 bytes. */
const hashOf = (text: string): number => new TextEncoder().encode(text).reduce((hash, byte) => Math.imul(hash ^ byte, 16777619) >>> 0, 2166136261);

/** The kind a seed picks: the one whose hash with the seed is least, so the pick is deterministic and spread. */
const pick = (seed: string): ScalarKind =>
  SCALAR_KINDS.map((kind) => ({ kind, hash: hashOf(`${seed}/${kind}`) })).reduce((best, next) => (next.hash < best.hash ? next : best)).kind;

const randomTuples = (seed: string, arity: number, count: number): readonly Tuple[] =>
  range(1, count).map((sample) => range(1, arity).map((position) => pick(`${seed}/${String(sample)}/${String(position)}`)));

/** A kind an argument can be to reach a parameter cheaply, to center a sample on an overload. */
const representative = (declared: Declared): ScalarKind => {
  switch (declared.declared) {
    case 'kind':
      return declared.kind;
    case 'json':
      return 'VARCHAR';
    case 'any':
    case 'template':
    case 'decimal':
      return 'INTEGER';
    case 'list':
    case 'array':
    case 'map':
    case 'struct':
    case 'tuple':
    case 'unparameterized':
    case 'other':
      return 'NULL';
  }
};

/** The first `count` items of a list. */
const firstOf = <T>(items: readonly T[], count: number): readonly T[] => {
  const next = gather(items);
  switch (next.gathered) {
    case 'none':
      return [];
    case 'some':
      return count <= 0 ? [] : [next.items.first, ...firstOf(next.items.rest, count - 1)];
  }
};

/** Every tuple that differs from `base` in exactly one position, and `base` itself. */
const neighbours = (base: Tuple): readonly Tuple[] => {
  const next = gather(base);
  switch (next.gathered) {
    case 'none':
      return [[]];
    case 'some':
      return [...SCALAR_KINDS.map((kind): Tuple => [kind, ...next.items.rest]), ...neighbours(next.items.rest).map((tail): Tuple => [next.items.first, ...tail])];
  }
};

/** The parameters an overload's arguments fill, its variadic one twice over. */
const parameterList = (overload: Overload): readonly Declared[] => {
  const variadic = overload.variadic;
  switch (variadic.variadic) {
    case 'none':
    case 'keyword':
      return [...overload.required, ...overload.defaulted];
    case 'positional':
      return [...overload.required, ...overload.defaulted, variadic.type, variadic.type];
  }
};

/** Whether an overload takes any number of further arguments by position. */
const unbounded = (overload: Overload): boolean => {
  switch (overload.variadic.variadic) {
    case 'positional':
      return true;
    case 'none':
    case 'keyword':
      return false;
  }
};

/** The argument counts an overload takes: from its required parameters through its defaulted ones, and two extras for `*args`. */
const aritiesOf = (overload: Overload): readonly number[] => range(overload.required.length, parameterList(overload).length);

/** The tuples tried for a function at one arity, and whether that is every tuple. */
interface Sample {
  readonly arity: number;
  readonly tuples: readonly Tuple[];
  readonly exhaustive: boolean;
}

const keyOf = (tuple: Tuple): string => tuple.join(', ');

const distinct = (tuples: readonly Tuple[]): readonly Tuple[] => [...new Map(tuples.map((tuple) => [keyOf(tuple), tuple])).values()];

const takenSample = (subject: Subject, arity: number): Sample =>
  arity <= EXHAUSTIVE_ARITY
    ? { arity, tuples: everyTuple(arity), exhaustive: true }
    : {
        arity,
        tuples: distinct([
          ...subject.overloads
            .filter((overload) => aritiesOf(overload).includes(arity))
            .flatMap((overload) => neighbours(firstOf(parameterList(overload), arity).map(representative))),
          ...randomTuples(`${subject.kind}/${subject.name}/${String(arity)}`, arity, RANDOM_TAKEN),
        ]),
        exhaustive: false,
      };

const samplesOf = (subject: Subject): readonly Sample[] => {
  const taken = [...new Set(subject.overloads.flatMap(aritiesOf))].toSorted((left, right) => left - right);
  const highest = Math.max(...taken);
  const lowest = Math.min(...taken);
  const refused = range(Math.max(lowest - 1, 0), subject.overloads.some(unbounded) ? highest : highest + 1).filter((arity) => !taken.includes(arity));
  return [
    ...taken.map((arity) => takenSample(subject, arity)),
    ...refused.map((arity): Sample => ({ arity, tuples: distinct(randomTuples(`${subject.kind}/${subject.name}/${String(arity)}/refused`, arity, RANDOM_REFUSED)), exhaustive: false })),
  ];
};

// --------------------------------------------------------------------------------------------------------
// What the rule expects the engine to report
// --------------------------------------------------------------------------------------------------------

/** What the engine should report for a call: a type, a binding whose type a callback decides, or a refusal. */
type Expected = { readonly expect: 'type'; readonly type: string } | { readonly expect: 'binds' } | { readonly expect: 'refuses' };

/** A second answer the engine may give instead, or none. */
type Alternative = { readonly alternative: 'yes'; readonly expected: Expected } | { readonly alternative: 'no' };

const NULL_TYPE = SCALAR_SQL['NULL'];

const expectedOf = (resolution: Resolution): Expected => {
  switch (resolution.resolution) {
    case 'binds':
      switch (resolution.returns.returns) {
        case 'type':
          return { expect: 'type', type: render(resolution.returns.type) };
        case 'callback':
          return { expect: 'binds' };
      }
    case 'no-match':
    case 'ambiguous':
    case 'template-conflict':
    case 'unresolved-template':
      return { expect: 'refuses' };
  }
};

const refusing = (expected: Expected): boolean => {
  switch (expected.expect) {
    case 'refuses':
      return true;
    case 'type':
    case 'binds':
      return false;
  }
};

/** The type DuckDB gives a scalar call it folds into a NULL constant (function_binder.cpp, lines 899-902 and 925-938). */
const foldedType = (overload: Overload, tuple: Tuple): Alternative =>
  isComplete(overload.returns)
    ? { alternative: 'yes', expected: { expect: 'type', type: render(overload.returns) } }
    : tuple.includes('NULL')
      ? { alternative: 'yes', expected: { expect: 'type', type: NULL_TYPE } }
      : { alternative: 'no' };

/**
 * What a scalar function with default NULL handling reports instead, given only NULL constants: the folded
 * constant's type, wherever the fold comes before what the rule's answer depends on. A complete declared
 * return type is folded without binding templates, so a template refusal does not happen; an untyped NULL
 * folds an incomplete one to NULL. Otherwise the folded call binds its templates as the rule does.
 */
const foldedAlternative = (tuple: Tuple, resolution: Resolution): Alternative => {
  switch (resolution.resolution) {
    case 'binds':
    case 'template-conflict':
    case 'unresolved-template':
      return tuple.length === 0 ? { alternative: 'no' } : foldedType(resolution.overload, tuple);
    case 'no-match':
    case 'ambiguous':
      return { alternative: 'no' };
  }
};

/** Only a scalar function folds; an aggregate or a window function always binds its overload in full. */
const alternativeOf = (subject: Subject, tuple: Tuple, resolution: Resolution): Alternative => {
  switch (subject.kind) {
    case 'scalar':
      return foldedAlternative(tuple, resolution);
    case 'aggregate':
    case 'window':
      return { alternative: 'no' };
  }
};

const ruleText = (resolution: Resolution): string => {
  switch (resolution.resolution) {
    case 'binds':
      switch (resolution.returns.returns) {
        case 'type':
          return `binds ${resolution.overload.text}, returning ${render(resolution.returns.type)}`;
        case 'callback':
          return `binds ${resolution.overload.text}, its callback deciding the type`;
      }
    case 'no-match':
      return 'refuses: no overload matches';
    case 'ambiguous':
      return `refuses: ${resolution.candidates.map((overload) => overload.text).join(' | ')} tie at ${String(resolution.cost)}`;
    case 'template-conflict':
      return `refuses: ${resolution.overload.text} binds ${resolution.template} to kinds that do not unify`;
    case 'unresolved-template':
      return `refuses: ${resolution.overload.text} leaves ${resolution.template} unbound`;
  }
};

/** One call to try: the function, its argument kinds, and what the rule says. */
interface Item {
  readonly subject: Subject;
  readonly tuple: Tuple;
  readonly resolution: Resolution;
  readonly expected: Expected;
  readonly alternative: Alternative;
}

const callOf = (item: Item): string => `${item.subject.kind} ${item.subject.name}(${keyOf(item.tuple)})`;

// --------------------------------------------------------------------------------------------------------
// What the engine reports
// --------------------------------------------------------------------------------------------------------

/**
 * What the engine said about a call: the type it bound, a binder refusal, another failure by its type, or a
 * column that is missing, NULL or not text, which `typeof` never answers.
 */
type Observed =
  | { readonly observed: 'binds'; readonly type: string }
  | { readonly observed: 'refuses' }
  | { readonly observed: 'raises'; readonly type: ExceptionType }
  | { readonly observed: 'missing' }
  | { readonly observed: 'null' }
  | { readonly observed: 'not-text' };

const engineText = (observed: Observed): string => {
  switch (observed.observed) {
    case 'binds':
      return `binds, returning ${observed.type}`;
    case 'refuses':
      return 'refuses: BinderException';
    case 'raises':
      return `raises ${observed.type}`;
    case 'missing':
      return 'answers no column for the call';
    case 'null':
      return 'answers NULL';
    case 'not-text':
      return 'answers something other than text';
  }
};

const quotedName = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** The call as SQL, each argument a NULL of its kind; a window function over an ordered window, which `fill` needs. */
const sqlCall = (item: Item): string => {
  const call = `${quotedName(item.subject.name)}(${item.tuple.map((kind) => `CAST(NULL AS ${SCALAR_SQL[kind]})`).join(', ')})`;
  switch (item.subject.kind) {
    case 'scalar':
    case 'aggregate':
      return call;
    case 'window':
      return `${call} OVER (ORDER BY 1)`;
  }
};

/** Each call's column, named by the call itself, so its answer is read by name. */
const queryOf = (items: readonly Item[]): string => `SELECT ${items.map((item) => `typeof(${sqlCall(item)}) AS ${quotedName(callOf(item))}`).join(', ')}`;

/** A call and what the engine said about it. */
interface Probed {
  readonly item: Item;
  readonly observed: Observed;
}

/** Each call's answer, read from the query's one row by the call's column. */
const answersIn = (reader: DuckDBResultReader, items: readonly Item[]): readonly Probed[] =>
  reader.getRowObjectsJS().flatMap((row) =>
    items.map((item): Probed => {
      const answer = row[callOf(item)];
      return {
        item,
        observed:
          answer === undefined
            ? { observed: 'missing' }
            : answer === null
              ? { observed: 'null' }
              : typeof answer === 'string'
                ? { observed: 'binds', type: answer }
                : { observed: 'not-text' },
      };
    }),
  );

/** A query's answers, or the one failure it raised for all its calls. */
type Ran = { readonly ran: 'answered'; readonly probed: readonly Probed[] } | { readonly ran: 'failed'; readonly observed: Observed };

const run = (connection: DuckDBConnection, items: readonly Item[]): Promise<Ran> =>
  atBoundary(connection.runAndReadAll(queryOf(items))).then(
    (reader): Ran => ({ ran: 'answered', probed: answersIn(reader, items) }),
    (failure: unknown): Ran => {
      if (failure instanceof BinderException) {
        return { ran: 'failed', observed: { observed: 'refuses' } };
      }
      if (failure instanceof DuckDBException) {
        return { ran: 'failed', observed: { observed: 'raises', type: failure.type } };
      }
      throw failure;
    },
  );

/** A batch split in two, the one call it holds, or nothing. */
type Split = { readonly split: 'halves'; readonly left: readonly Item[]; readonly right: readonly Item[] } | { readonly split: 'single'; readonly item: Item } | { readonly split: 'empty' };

const halvesOf = (items: readonly Item[]): { readonly left: readonly Item[]; readonly right: readonly Item[] } =>
  items.reduce<{ readonly left: readonly Item[]; readonly right: readonly Item[] }>(
    (sofar, item) => (sofar.left.length <= sofar.right.length ? { left: [...sofar.left, item], right: sofar.right } : { left: sofar.left, right: [...sofar.right, item] }),
    { left: [], right: [] },
  );

const splitOf = (items: readonly Item[]): Split => {
  const next = gather(items);
  switch (next.gathered) {
    case 'none':
      return { split: 'empty' };
    case 'some':
      return next.items.rest.length === 0 ? { split: 'single', item: next.items.first } : { split: 'halves', ...halvesOf(items) };
  }
};

/** Asks the engine about a batch of calls in one query, splitting a batch that fails until each failing call is alone. */
const probe = async (connection: DuckDBConnection, items: readonly Item[]): Promise<readonly Probed[]> => {
  const ran = await run(connection, items);
  switch (ran.ran) {
    case 'answered':
      return ran.probed;
    case 'failed': {
      const split = splitOf(items);
      switch (split.split) {
        case 'empty':
          return [];
        case 'single':
          return [{ item: split.item, observed: ran.observed }];
        case 'halves':
          return [...(await probe(connection, split.left)), ...(await probe(connection, split.right))];
      }
    }
  }
};

/** Calls asked together in one query. */
const BATCH = 200;
/** Connections asking at once: DuckDB binds each connection's queries on a thread of its own. */
const LANES = 4;

/** Items in batches of up to `size`, each of one function kind, so a query mixes no windows with aggregates. */
const batchesOf = (items: readonly Item[], size: number): readonly (readonly Item[])[] =>
  TABLES.flatMap((table) =>
    items
      .filter((item) => item.subject.kind === table.kind)
      .reduce<readonly (readonly Item[])[]>((batches, item) => {
        const open = gather(batches);
        switch (open.gathered) {
          case 'none':
            return [[item]];
          case 'some':
            return open.items.first.length < size ? [[...open.items.first, item], ...open.items.rest] : [[item], ...batches];
        }
      }, []),
  );

/** The engine's answers to every batch, asked over `LANES` connections that each take the next batch when free. */
const probeAll = async (batches: readonly (readonly Item[])[]): Promise<readonly Probed[]> => {
  const instance = await DuckDBInstance.create(':memory:');
  const connections = await Promise.all(Array.from({ length: LANES }, () => instance.connect()));
  const queue = batches.values();
  return Promise.all(connections.map((connection) => Array.fromAsync(queue, (batch) => probe(connection, batch))))
    .then((lanes) => lanes.flat(2))
    .finally(() => {
      connections.forEach((connection) => connection.closeSync());
      instance.closeSync();
    });
};

// --------------------------------------------------------------------------------------------------------
// Agreement
// --------------------------------------------------------------------------------------------------------

const bindsAs = (observed: Observed, type: string): boolean => {
  switch (observed.observed) {
    case 'binds':
      return observed.type === type;
    case 'refuses':
    case 'raises':
    case 'missing':
    case 'null':
    case 'not-text':
      return false;
  }
};

const meets = (expected: Expected, observed: Observed): boolean => {
  switch (expected.expect) {
    case 'type':
      return bindsAs(observed, expected.type);
    case 'binds':
      return observed.observed === 'binds';
    case 'refuses':
      return observed.observed === 'refuses';
  }
};

const meetsAlternative = (alternative: Alternative, observed: Observed): boolean => {
  switch (alternative.alternative) {
    case 'yes':
      return meets(alternative.expected, observed);
    case 'no':
      return false;
  }
};

/** A call on which the rule and the engine disagree. */
interface Disagreement {
  readonly call: string;
  readonly rule: string;
  readonly engine: string;
}

/** What the rule said about a call, in kind. */
type Verdict = 'binds a type' | 'binds, its callback deciding the type' | 'refuses';

const verdictOf = (resolution: Resolution): Verdict => {
  switch (resolution.resolution) {
    case 'binds':
      switch (resolution.returns.returns) {
        case 'type':
          return 'binds a type';
        case 'callback':
          return 'binds, its callback deciding the type';
      }
    case 'no-match':
    case 'ambiguous':
    case 'template-conflict':
    case 'unresolved-template':
      return 'refuses';
  }
};

/** What the engine did with a call the rule disagrees with, in kind. */
type Outcome = 'binds another type' | 'refuses' | `raises ${ExceptionType}` | 'answers no column' | 'answers NULL' | 'answers something other than text';

const outcomeOf = (observed: Observed): Outcome => {
  switch (observed.observed) {
    case 'binds':
      return 'binds another type';
    case 'refuses':
      return 'refuses';
    case 'raises':
      return `raises ${observed.type}`;
    case 'missing':
      return 'answers no column';
    case 'null':
      return 'answers NULL';
    case 'not-text':
      return 'answers something other than text';
  }
};

/**
 * A function whose own code, run after its overload is chosen, refuses or retypes calls the rule binds: a
 * bind or resolve-types callback, which `duckdb_functions()` does not report. Each names what the rule said,
 * what the engine did instead, and where DuckDB's source does it.
 */
interface Explanation {
  readonly function: string;
  readonly rule: Verdict;
  readonly engine: Outcome;
  readonly source: string;
}

const CALLBACK_TYPE: Verdict = 'binds, its callback deciding the type';

/** Every function whose callbacks answer a probe differently from the rule, at v2.0.0. */
const EXPLAINED: readonly Explanation[] = [
  // A callback reads an argument as a constant that must not be NULL (`GetNonNullConstant`, src/function/function.cpp,
  // lines 628-653, or a NULL check of its own), and every probe passes NULLs.
  { function: 'aggregate approx_quantile', rule: 'binds a type', engine: 'refuses', source: 'extension/core_functions/aggregate/holistic/approximate_quantile.cpp:414' },
  { function: 'aggregate lttb', rule: 'binds a type', engine: 'refuses', source: 'extension/core_functions/aggregate/holistic/lttb.cpp:359' },
  { function: 'aggregate quantile_cont', rule: 'binds a type', engine: 'refuses', source: 'extension/core_functions/aggregate/holistic/quantile.cpp:637' },
  { function: 'aggregate quantile_disc', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/aggregate/holistic/quantile.cpp:633-637, which also wants a second argument' },
  { function: 'aggregate reservoir_quantile', rule: 'binds a type', engine: 'refuses', source: 'extension/core_functions/aggregate/holistic/reservoir_quantile.cpp:307 and 332' },
  { function: 'scalar create_sort_key', rule: 'binds a type', engine: 'refuses', source: 'src/function/scalar/create_sort_key.cpp:69-75, which also wants keys and sort specifiers in pairs' },
  { function: 'scalar current_setting', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/scalar/generic/current_setting.cpp:39' },
  { function: 'scalar decimal_division', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/scalar/operator/decimal_division.cpp:179' },
  { function: 'scalar regexp_extract', rule: 'binds a type', engine: 'raises INVALID_INPUT', source: 'src/function/scalar/string/regexp/regexp_util.cpp:75' },
  { function: 'scalar regexp_extract_all', rule: 'binds a type', engine: 'raises INVALID_INPUT', source: 'src/function/scalar/string/regexp/regexp_util.cpp:75' },
  { function: 'scalar regexp_full_match', rule: 'binds a type', engine: 'raises INVALID_INPUT', source: 'src/function/scalar/string/regexp/regexp_util.cpp:75' },
  { function: 'scalar regexp_matches', rule: 'binds a type', engine: 'raises INVALID_INPUT', source: 'src/function/scalar/string/regexp/regexp_util.cpp:75' },
  { function: 'scalar regexp_replace', rule: 'binds a type', engine: 'raises INVALID_INPUT', source: 'src/function/scalar/string/regexp/regexp_util.cpp:75' },
  { function: 'scalar string_split_regex', rule: 'binds a type', engine: 'raises INVALID_INPUT', source: 'src/function/scalar/string/regexp/regexp_util.cpp:75' },
  { function: 'scalar switch', rule: 'binds a type', engine: 'refuses', source: 'extension/core_functions/scalar/map/switch.cpp:45-49: the cases must be a constant map' },
  { function: 'scalar to_aggregate_state', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/scalar/system/aggregate_export.cpp:758-761' },
  { function: 'scalar vertex_extract', rule: 'binds a type', engine: 'refuses', source: 'src/function/scalar/geometry/geometry_functions.cpp:309' },
  { function: 'scalar cast_to_type', rule: CALLBACK_TYPE, engine: 'raises INVALID_INPUT', source: 'extension/core_functions/scalar/generic/cast_to_type.cpp:19: no cast to NULL' },
  { function: 'scalar replace_type', rule: CALLBACK_TYPE, engine: 'raises INVALID_INPUT', source: 'extension/core_functions/scalar/generic/replace_type.cpp:19: no replacing with NULL' },

  // A callback wants an argument of a type its signature does not state: one it declares as ANY, or one an
  // implicit cast reaches, which the callback checks before the cast.
  { function: 'aggregate combine_aggr', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/scalar/system/aggregate_export.cpp:354: an AGGREGATE_STATE' },
  { function: 'scalar combine', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/scalar/system/aggregate_export.cpp:354: an AGGREGATE_STATE' },
  { function: 'scalar finalize', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/scalar/system/aggregate_export.cpp:354: an AGGREGATE_STATE' },
  { function: 'aggregate decimal_average', rule: CALLBACK_TYPE, engine: 'raises INVALID_INPUT', source: 'src/function/aggregate/distributive/decimal_avg.cpp:127: a DECIMAL' },
  { function: 'scalar decimal_division', rule: CALLBACK_TYPE, engine: 'raises INVALID_INPUT', source: 'src/function/scalar/operator/decimal_division.cpp:174: two DECIMALs' },
  { function: 'scalar enum_code', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/scalar/enum/enum_functions.cpp:91: an ENUM' },
  { function: 'scalar enum_first', rule: 'binds a type', engine: 'refuses', source: 'extension/core_functions/scalar/enum/enum_functions.cpp:81: an ENUM' },
  { function: 'scalar enum_last', rule: 'binds a type', engine: 'refuses', source: 'extension/core_functions/scalar/enum/enum_functions.cpp:81: an ENUM' },
  { function: 'scalar enum_range', rule: 'binds a type', engine: 'refuses', source: 'extension/core_functions/scalar/enum/enum_functions.cpp:81: an ENUM' },
  { function: 'scalar enum_range_boundary', rule: 'binds a type', engine: 'refuses', source: 'extension/core_functions/scalar/enum/enum_functions.cpp:121-129: ENUMs' },
  { function: 'scalar invoke', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/scalar/generic/invoke.cpp:122: a lambda' },
  { function: 'scalar list_filter', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/scalar/list/list_filter.cpp:16: a lambda' },
  { function: 'scalar list_reduce', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/scalar/list/list_reduce.cpp:221: a lambda' },
  { function: 'scalar list_transform', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/scalar/list/list_transform.cpp:16: a lambda' },
  { function: 'scalar json_object', rule: 'binds a type', engine: 'refuses', source: 'extension/json/json_functions/json_create.cpp:316: VARCHAR keys' },
  { function: 'scalar list_aggregate', rule: CALLBACK_TYPE, engine: 'raises INVALID_INPUT', source: 'extension/core_functions/scalar/list/list_aggregates.cpp:518: a list, map or array' },
  {
    function: 'scalar list_distinct',
    rule: 'refuses',
    engine: 'raises INVALID_INPUT',
    source: 'extension/core_functions/scalar/list/list_aggregates.cpp:518: its resolve-types callback refuses VARIANT before the binder checks the template (src/function/function_binder.cpp:1551-1560)',
  },
  { function: 'scalar list_slice', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/scalar/list/array_slice.cpp:371: a list or VARCHAR' },
  { function: 'scalar list_slice', rule: CALLBACK_TYPE, engine: 'raises NOT_IMPLEMENTED', source: 'extension/core_functions/scalar/list/array_slice.cpp:349: no step for a string' },
  { function: 'scalar list_zip', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/scalar/list/list_zip.cpp:146-169: one list or more' },
  { function: 'scalar map_concat', rule: CALLBACK_TYPE, engine: 'raises INVALID_INPUT', source: 'extension/core_functions/scalar/map/map_concat.cpp:130 and 158: two maps or more' },
  { function: 'scalar parse_duckdb_log_message', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/scalar/system/parse_log_message.cpp:41: a VARCHAR log type, not a VARIANT cast to one' },
  { function: 'scalar remap_struct', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/scalar/struct/remap_struct.cpp:532: a nested type' },
  { function: 'scalar struct_concat', rule: CALLBACK_TYPE, engine: 'raises INVALID_INPUT', source: 'src/function/scalar/struct/struct_concat.cpp:29 and 45: one STRUCT or more' },
  { function: 'scalar struct_extract', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/scalar/struct/struct_extract.cpp:50: an unnamed struct for an integer key' },
  { function: 'scalar struct_insert', rule: CALLBACK_TYPE, engine: 'raises INVALID_INPUT', source: 'extension/core_functions/scalar/struct/struct_insert.cpp:43: a STRUCT' },
  { function: 'scalar struct_position', rule: 'binds a type', engine: 'refuses', source: 'src/function/scalar/struct/struct_contains.cpp:250-251: an unnamed struct' },
  { function: 'scalar struct_update', rule: CALLBACK_TYPE, engine: 'raises INVALID_INPUT', source: 'extension/core_functions/scalar/struct/struct_update.cpp:81: a STRUCT' },
  { function: 'scalar make_type', rule: 'binds a type', engine: 'refuses', source: 'src/function/type_constructor.cpp:231: a type that takes the parameters given' },
  { function: 'scalar write_log', rule: CALLBACK_TYPE, engine: 'raises INVALID_TYPE', source: 'src/function/scalar/system/write_log.cpp:55: a VARCHAR, not a VARIANT cast to one' },
  { function: 'window fill', rule: CALLBACK_TYPE, engine: 'refuses', source: 'src/function/window/window_value_function.cpp:1521: a type that supports subtraction' },

  // A callback combines its ANY arguments into one type, and refuses kinds that do not combine.
  { function: 'scalar greatest', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/scalar/generic/least.cpp:250' },
  { function: 'scalar least', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/scalar/generic/least.cpp:250' },
  { function: 'scalar array_value', rule: CALLBACK_TYPE, engine: 'raises NOT_IMPLEMENTED', source: 'src/common/types.cpp:1317-1322 (`LogicalType::MaxLogicalType`)' },
  { function: 'scalar array_value', rule: CALLBACK_TYPE, engine: 'raises INVALID_INPUT', source: 'extension/core_functions/scalar/array/array_value.cpp:53: one argument or more' },
  { function: 'scalar unpivot_list', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/scalar/list/list_value.cpp:261' },

  // A callback refuses an argument count its signature allows.
  { function: 'scalar array_to_json', rule: 'binds a type', engine: 'refuses', source: 'extension/json/json_functions/json_create.cpp:360: exactly one argument' },
  { function: 'scalar json_quote', rule: 'binds a type', engine: 'refuses', source: "extension/json/json_functions/json_create.cpp:350: exactly one argument, in to_json's callback" },
  { function: 'scalar row_to_json', rule: 'binds a type', engine: 'refuses', source: 'extension/json/json_functions/json_create.cpp:377: exactly one argument' },
  { function: 'scalar to_json', rule: 'binds a type', engine: 'refuses', source: 'extension/json/json_functions/json_create.cpp:350: exactly one argument' },
  { function: 'scalar union_value', rule: CALLBACK_TYPE, engine: 'refuses', source: 'extension/core_functions/scalar/union/union_value.cpp:41: exactly one argument' },

  // Internal functions refuse to be called from SQL.
  { function: 'scalar __between', rule: 'binds a type', engine: 'raises INVALID_INPUT', source: 'src/function/scalar/comparison/between.cpp:183' },
  { function: 'scalar __internal_json_copy_to_geojson', rule: 'binds a type', engine: 'refuses', source: 'extension/json/json_functions/json_create.cpp:1339-1346' },
  { function: 'scalar __internal_json_copy_to_json', rule: 'binds a type', engine: 'refuses', source: 'extension/json/json_functions/json_create.cpp:478' },
  { function: 'scalar __internal_tablefilter_bloom_filter', rule: 'binds a type', engine: 'refuses', source: 'src/planner/filter/table_filter_functions.cpp:20' },
  { function: 'scalar __internal_tablefilter_dynamic', rule: 'binds a type', engine: 'refuses', source: 'src/planner/filter/table_filter_functions.cpp:20' },
  { function: 'scalar __internal_tablefilter_optional', rule: 'binds a type', engine: 'refuses', source: 'src/planner/filter/table_filter_functions.cpp:20' },
  { function: 'scalar __internal_tablefilter_prefix_range', rule: 'binds a type', engine: 'refuses', source: 'src/planner/filter/table_filter_functions.cpp:20' },
  { function: 'scalar __internal_tablefilter_selectivity_optional', rule: 'binds a type', engine: 'refuses', source: 'src/planner/filter/table_filter_functions.cpp:20' },

  // A callback changes a complete declared return type: struct_position handles NULL itself (line 316), and its
  // resolve-types callback types a call on a NULL struct as NULL.
  { function: 'scalar struct_position', rule: 'binds a type', engine: 'binds another type', source: 'src/function/scalar/struct/struct_contains.cpp:237-241 and 316' },

  // DuckDB's own failures: a scale out of range, and internal errors where a proper refusal belongs.
  { function: 'scalar decimal_division', rule: CALLBACK_TYPE, engine: 'raises OUT_OF_RANGE', source: 'src/function/scalar/operator/decimal_division.cpp:199' },
  { function: 'scalar decimal_division', rule: CALLBACK_TYPE, engine: 'raises INTERNAL', source: 'src/function/scalar/operator/decimal_division.cpp:247: an integer argument reaches a DECIMAL-only path' },
  {
    function: 'scalar list_resize',
    rule: CALLBACK_TYPE,
    engine: 'raises INTERNAL',
    source: 'src/function/function_binder.cpp:1498-1502 and src/common/types.cpp:1579: its bind callback retypes a VARIANT argument, which the binder forbids',
  },
];

const costText = (cost: ArmCost): string => {
  switch (cost.cost) {
    case 'fixed':
      return String(cost.value);
    case 'computed':
      return cost.expression;
  }
};

/** The `TargetTypeCost` arms the rule writes as constants. */
const COSTED: readonly string[] = ['DECIMAL', 'STRUCT', 'TUPLE', 'MAP', 'LIST', 'UNION', 'ARRAY', 'TEMPLATE'];

describe('overload resolution', () => {
  it('reads every overload the generated tables write, and writes each back the same', () => {
    expect(UNREAD).toEqual([]);
    expect(SUBJECTS.flatMap((subject) => subject.overloads.map(written).filter((text) => !subject.texts.includes(text)))).toEqual([]);
  });

  it('amends only overloads that exist', () => {
    expect(AMENDMENTS.filter((amendment) => !SUBJECTS.some((subject) => subject.overloads.some((overload) => amendmentsFor(subject.name, overload.text).includes(amendment))))).toEqual([]);
  });

  it("costs what cast_rules.cpp's TargetTypeCost says", () => {
    const stated = valuesOf(readTargetCosts()).map((costs) => ({
      arms: Object.fromEntries(costs.arms.flatMap((arm) => arm.members.filter((member) => COSTED.includes(member)).map((member) => [member, costText(arm.cost)]))),
      fallback: costs.fallback,
    }));
    const nested = String(TARGET_COSTS.nested);
    expect(stated).toEqual([
      {
        arms: { DECIMAL: String(TARGET_COSTS.decimal), STRUCT: nested, TUPLE: nested, MAP: nested, LIST: nested, UNION: nested, ARRAY: nested, TEMPLATE: String(TARGET_COSTS.template) },
        fallback: TARGET_COSTS.other,
      },
    ]);
  });

  it('chooses what DuckDB v2.0.0 binds, for every function', async () => {
    const started = performance.now();
    const samples = SUBJECTS.map((subject) => ({ subject, samples: samplesOf(subject) }));
    const items = samples.flatMap((entry) =>
      entry.samples.flatMap((sample) =>
        sample.tuples.map((tuple): Item => {
          const resolution = resolve(entry.subject.overloads, tuple);
          return { subject: entry.subject, tuple, resolution, expected: expectedOf(resolution), alternative: alternativeOf(entry.subject, tuple, resolution) };
        }),
      ),
    );
    const ruled = performance.now();
    const binding = items.filter((item) => !refusing(item.expected));
    const refused = items.filter((item) => refusing(item.expected));
    const probed = await probeAll([...batchesOf(binding, BATCH), ...refused.map((item) => [item])]);
    const disagreeing = probed.filter((entry) => !meets(entry.item.expected, entry.observed) && !meetsAlternative(entry.item.alternative, entry.observed));
    const explains = (explanation: Explanation, entry: Probed): boolean =>
      explanation.function === `${entry.item.subject.kind} ${entry.item.subject.name}` &&
      explanation.rule === verdictOf(entry.item.resolution) &&
      explanation.engine === outcomeOf(entry.observed);
    const unexplained = disagreeing
      .filter((entry) => !EXPLAINED.some((explanation) => explains(explanation, entry)))
      .map((entry): Disagreement => ({ call: callOf(entry.item), rule: ruleText(entry.item.resolution), engine: engineText(entry.observed) }))
      .toSorted((left, right) => left.call.localeCompare(right.call));
    const unused = EXPLAINED.filter((explanation) => !disagreeing.some((entry) => explains(explanation, entry)));
    const folded = probed.filter((entry) => !meets(entry.item.expected, entry.observed) && meetsAlternative(entry.item.alternative, entry.observed)).length;
    const exhaustive = samples.filter((entry) => entry.samples.every((sample) => sample.exhaustive || !entry.subject.overloads.some((overload) => aritiesOf(overload).includes(sample.arity))));
    console.log(
      [
        `${String(items.length)} calls checked (${String(binding.length)} the rule binds, ${String(refused.length)} it refuses) over ${String(SUBJECTS.length)} functions:`,
        `${String(exhaustive.length)} exhaustive, ${String(SUBJECTS.length - exhaustive.length)} sampled;`,
        `${String(folded)} answered by the NULL-constant fold;`,
        `rule ${String(Math.round(ruled - started))} ms, engine ${String(Math.round(performance.now() - ruled))} ms;`,
        `${String(disagreeing.length)} answered by a callback after the overload was chosen, over ${String(EXPLAINED.length)} explained behaviors;`,
        `${String(unexplained.length)} unexplained.`,
      ].join(' '),
    );
    expect({ answered: probed.length, unexplained, unused }).toEqual({ answered: items.length, unexplained: [], unused: [] });
  });
});
