/**
 * The IR pipeline, end to end: a query reified into A-normal form, verified, lowered into DuckDB's parse tree,
 * and printed, with its parameters in the order the text binds them. What the verifier, the lowering or the
 * printer refuses comes back as an issue naming which of them refused, never as SQL.
 */
import type { Schema } from '../ast/expr.ts';
import type { Order, Query } from '../ast/relation.ts';
import type { Rendered } from '../emit/doc.ts';
import type { AnyParam } from '../emit/param.ts';
import { print } from '../emit/print.ts';
import type { Effect } from '../types/axes.ts';
import { all, failed, gather, map, ok, type NonEmpty, type Result } from '../types/result.ts';
import { lower, type LowerIssue, type Lowered } from './lower.ts';
import { reify } from './reify.ts';
import { verify, type VerifyIssue } from './verify.ts';

export type EmitIssue =
  | { readonly issue: 'unverified'; readonly issues: NonEmpty<VerifyIssue> }
  | { readonly issue: 'unlowered'; readonly issues: NonEmpty<LowerIssue> }
  | { readonly issue: 'unprinted'; readonly reasons: readonly [string, ...string[]] }
  | { readonly issue: 'unbound-parameter'; readonly identifier: string };

/** The parameter a printed identifier binds. */
const paramOf = (lowered: Lowered, identifier: string): Result<AnyParam, EmitIssue> => {
  const param = lowered.params.get(identifier);
  return param === undefined ? failed({ issue: 'unbound-parameter', identifier }) : ok(param);
};

const printedOf = (lowered: Lowered): Result<Rendered, EmitIssue> => {
  const printed = print(lowered.statement, lowered.raw);
  switch (printed.printed) {
    case 'no-sql':
      return failed({ issue: 'unprinted', reasons: printed.reasons });
    case 'sql':
      return map(all(printed.parameters.map((identifier) => paramOf(lowered, identifier))), (params) => ({ sql: printed.sql, params }));
  }
};

/** A query's SQL and the value of each `?` in it, by the IR pipeline. */
export const emit = <S extends Schema, F extends symbol, O extends Order, E extends Effect>(query: Query<S, F, O, E>): Result<Rendered, EmitIssue> => {
  const program = reify(query);
  const issues = gather(verify(program));
  switch (issues.gathered) {
    case 'some':
      return failed({ issue: 'unverified', issues: issues.items });
    case 'none': {
      const lowered = lower(program);
      switch (lowered.result) {
        case 'failed':
          return failed({ issue: 'unlowered', issues: lowered.issues });
        case 'ok':
          return printedOf(lowered.value);
      }
    }
  }
};
