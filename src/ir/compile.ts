/**
 * Compilation: a query, through the IR pipeline, to the SQL DuckDB runs and the contract its result is read by.
 * Reification puts the query in A-normal form, the verifier checks it, lowering writes it as DuckDB's parse tree,
 * and the printer writes that as text, each parameter `$n`, the values listed n-th. What the verifier, the lowering
 * or the printer refuses comes back as an issue naming which of them refused, never as SQL. A query whose types
 * hold cannot be refused: an issue here is a Mallard bug, or a caller that went around the types.
 */
import type { Output, Schema } from '../ast/expr.ts';
import type { Order, Query } from '../ast/relation.ts';
import type { AnyParam } from '../emit/param.ts';
import { print } from '../emit/print.ts';
import type { Effect } from '../types/axes.ts';
import { all, failed, gather, map, ok, type NonEmpty, type Result } from '../types/result.ts';
import { lower, type LowerIssue, type Lowered } from './lower.ts';
import { reify } from './reify.ts';
import { verify, type VerifyIssue } from './verify.ts';

/** Why a query has no SQL: which part of the pipeline refused it, and why. */
export type CompileIssue =
  | { readonly issue: 'unverified'; readonly issues: NonEmpty<VerifyIssue> }
  | { readonly issue: 'unlowered'; readonly issues: NonEmpty<LowerIssue> }
  | { readonly issue: 'unprinted'; readonly reasons: readonly [string, ...string[]] }
  | { readonly issue: 'unbound-parameter'; readonly identifier: string };

/** SQL text, and the value of each `$n` in it, n-th. */
export interface Statement {
  readonly sql: string;
  readonly params: readonly AnyParam[];
}

/** A compiled query: its SQL, the value of each `$n` in it, n-th, the columns it returns, and the effects it can fail with. */
export interface Compiled<R extends Schema, E extends Effect> extends Statement {
  readonly output: Output<R>;
  readonly effects: readonly E[];
}

/** The parameter a printed identifier binds. */
const paramOf = (lowered: Lowered, identifier: string): Result<AnyParam, CompileIssue> => {
  const param = lowered.params.get(identifier);
  return param === undefined ? failed({ issue: 'unbound-parameter', identifier }) : ok(param);
};

const statementOf = (lowered: Lowered): Result<Statement, CompileIssue> => {
  const printed = print(lowered.statement, lowered.raw);
  switch (printed.printed) {
    case 'no-sql':
      return failed({ issue: 'unprinted', reasons: printed.reasons });
    case 'sql':
      return map(all(printed.parameters.map((identifier) => paramOf(lowered, identifier))), (params) => ({ sql: printed.sql, params }));
  }
};

/** A query's SQL, the value of each `$n` in it, and the contract its result is read by. */
export const compile = <R extends Schema, O extends Order, E extends Effect>(query: Query<R, never, O, E>): Result<Compiled<R, E>, CompileIssue> => {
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
          return map(statementOf(lowered.value), (statement): Compiled<R, E> => ({ ...statement, output: query.output, effects: query.effects }));
      }
    }
  }
};
