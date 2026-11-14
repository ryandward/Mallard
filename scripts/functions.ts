/**
 * Reads DuckDB 2.0's functions from its own catalog, `duckdb_functions()`: every scalar, aggregate and window
 * function, each overload with the parameter types DuckDB declares (templates `T`, `T[]` and `ANY`
 * included), the type of the further arguments a variadic one takes, its return type, its stability and
 * whether it has side effects, and the function it is an alias of. Each overload's fields come back joined by
 * control characters no type name contains, and are read with a pattern, so nothing unread passes.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { all, andThen, failed, map, type Result } from '../src/types/result.ts';
import { ask } from './catalog.ts';
import { findIn, textOf, unread, type Unread } from './source.ts';

/** The kinds of function Mallard reads. */
export const FUNCTION_KINDS = ['scalar', 'aggregate', 'window'] as const;
export type FunctionKind = (typeof FUNCTION_KINDS)[number];

/** One overload as DuckDB declares it. */
export interface OverloadFact {
  readonly kind: FunctionKind;
  readonly name: string;
  readonly aliasOf: string;
  readonly parameters: readonly string[];
  readonly varargs: string;
  readonly returns: string;
  readonly stability: string;
  readonly sideEffects: string;
}

const FIELD = '\u001e';
const ITEM = '\u001f';

const OVERLOAD = new RegExp(
  `^(?<kind>[^${FIELD}]*)${FIELD}(?<name>[^${FIELD}]*)${FIELD}(?<aliasOf>[^${FIELD}]*)${FIELD}(?<parameters>[^${FIELD}]*)${FIELD}(?<varargs>[^${FIELD}]*)${FIELD}(?<returns>[^${FIELD}]*)${FIELD}(?<stability>[^${FIELD}]*)${FIELD}(?<sideEffects>[^${FIELD}]*)$`,
  'u',
);

const kindOf = (text: string): Result<FunctionKind, Unread> =>
  FUNCTION_KINDS.filter((kind) => kind === text).reduce<Result<FunctionKind, Unread>>((_, kind) => ({ result: 'ok', value: kind }), failed(unread('function_type', text)));

const overloadOf = (line: string): Result<OverloadFact, Unread> => {
  const found = findIn(line, OVERLOAD);
  switch (found.found) {
    case 'no':
      return failed(unread('overload', line));
    case 'yes': {
      const field = (name: string): Result<string, Unread> => textOf(found.match, 'overload', name);
      return andThen(andThen(field('kind'), kindOf), (kind) =>
        andThen(field('name'), (name) =>
          andThen(field('aliasOf'), (aliasOf) =>
            andThen(field('parameters'), (parameters) =>
              andThen(field('varargs'), (varargs) =>
                andThen(field('returns'), (returns) =>
                  andThen(field('stability'), (stability) =>
                    map(field('sideEffects'), (sideEffects) => ({
                      kind,
                      name,
                      aliasOf,
                      parameters: parameters === '' ? [] : parameters.split(ITEM),
                      varargs,
                      returns,
                      stability,
                      sideEffects,
                    })),
                  ),
                ),
              ),
            ),
          ),
        ),
      );
    }
  }
};

/**
 * Every overload of every scalar, aggregate and window function, ordered so the same engine always gives the
 * same order. A field DuckDB leaves NULL (no alias, no varargs) reads as empty text, which no name or type is.
 */
export const readFunctions = async (connection: DuckDBConnection): Promise<Result<readonly OverloadFact[], Unread>> => {
  const answer = await ask(
    connection,
    `SELECT concat_ws(chr(30), function_type, function_name, coalesce(alias_of, ''), array_to_string(parameter_types, chr(31)), coalesce(varargs, ''),
              coalesce(return_type, ''), coalesce(stability, ''), CAST(has_side_effects AS VARCHAR)) AS answer
       FROM duckdb_functions()
      WHERE function_type IN ('scalar', 'aggregate', 'window')
      ORDER BY function_type, function_name, array_to_string(parameter_types, chr(31)), coalesce(varargs, ''), coalesce(return_type, '')`,
  );
  switch (answer.answer) {
    case 'refused':
      return failed(unread('duckdb_functions', answer.message));
    case 'value':
      return all(answer.text.split('\n').map(overloadOf));
  }
};
