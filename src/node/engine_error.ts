/**
 * The boundary where a failure the DuckDB client reports enters Mallard. The client throws plain `Error`s
 * whose message opens with DuckDB's exception type (`ErrorData::ConstructFinalMessage`), so that opening is
 * parsed once, here, into the class of its type, with the client's error kept as the cause. Code past this
 * boundary recognizes a failure by its class and passes on every failure it does not recognize.
 */
import { EXCEPTIONS, InvalidInputException, type DuckDBException } from './exceptions.generated.ts';

/** `//` or `%` by zero (`src/function/scalar/operator/arithmetic.cpp`, v2.0.0, line 1177). */
export class DivisionByZeroException extends InvalidInputException {}

/** A scalar subquery that returned more than one row (`src/planner/binder/query_node/plan_subquery.cpp`, line 315). */
export class SubqueryCardinalityException extends InvalidInputException {}

interface Parser {
  readonly opening: string;
  readonly parse: (message: string, cause: Error) => DuckDBException;
}

/** Failures DuckDB reports as `Invalid Input` that Mallard tells apart, by the message DuckDB's source writes for each. */
const REFINEMENTS: readonly Parser[] = [
  {
    opening: 'Invalid Input Error: Division by zero in expression',
    parse: (message, cause) => new DivisionByZeroException(message, { cause }),
  },
  {
    opening: 'Invalid Input Error: More than one row returned by a subquery used as an expression',
    parse: (message, cause) => new SubqueryCardinalityException(message, { cause }),
  },
];

/** Refinements come first, so a failure is parsed into the most specific class whose opening its message has. */
const PARSERS: readonly Parser[] = [...REFINEMENTS, ...EXCEPTIONS];

/**
 * What a thrown failure is: one DuckDB reported, parsed into its class; an `Error` whose message DuckDB did
 * not write (the client's own refusal of its arguments); or something thrown that is not an `Error` at all.
 */
export type Failure =
  | { readonly failure: 'duckdb'; readonly exception: DuckDBException }
  | { readonly failure: 'unreported' }
  | { readonly failure: 'not-an-error' };

const parseError = (error: Error): Failure => {
  const parser = PARSERS.find((entry) => error.message.startsWith(entry.opening));
  return parser === undefined ? { failure: 'unreported' } : { failure: 'duckdb', exception: parser.parse(error.message, error) };
};

/** Parses a failure the client threw. */
export const parseFailure = (failure: unknown): Failure => (failure instanceof Error ? parseError(failure) : { failure: 'not-an-error' });

/** What the boundary throws in place of a failure: its DuckDB class, or the failure itself when DuckDB did not report it. */
const thrownFor = (failure: unknown): unknown => {
  const parsed = parseFailure(failure);
  switch (parsed.failure) {
    case 'duckdb':
      return parsed.exception;
    case 'unreported':
    case 'not-an-error':
      return failure;
  }
};

/** The client's work, with a failure DuckDB reported parsed into its class, and any other failure passed on as it was. */
export const atBoundary = <T>(work: Promise<T>): Promise<T> =>
  work.then(
    (value) => value,
    (failure: unknown) => {
      throw thrownFor(failure);
    },
  );
