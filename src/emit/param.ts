/**
 * A value a query binds instead of writing into its text. Wherever a parameter occurs, rendering writes `?`
 * and lists its value at the same point of the same walk, so composing queries never creates a placeholder
 * without its value or a value without its placeholder. Each carries its exact DuckDB type, which the adapter
 * passes to the driver, so the engine never guesses a type from a JavaScript value.
 */
import type { ScalarValues } from '../types/values.ts';

/** The kinds a parameter can have in phase 1: the scalar kinds whose values the driver binds directly. */
export type ParamKind =
  | 'BOOLEAN'
  | 'TINYINT'
  | 'SMALLINT'
  | 'INTEGER'
  | 'BIGINT'
  | 'HUGEINT'
  | 'UTINYINT'
  | 'USMALLINT'
  | 'UINTEGER'
  | 'UBIGINT'
  | 'UHUGEINT'
  | 'FLOAT'
  | 'DOUBLE'
  | 'VARCHAR';

export class Param<K extends ParamKind> {
  readonly #param = 'param';
  readonly kind: K;
  readonly value: ScalarValues[K];

  constructor(kind: K, value: ScalarValues[K]) {
    this.kind = kind;
    this.value = value;
  }

  /** What kind of handle this is, for diagnostics. */
  get handle(): string {
    return this.#param;
  }
}

export type AnyParam = Param<ParamKind>;

/** Why a JavaScript value cannot be bound as the type asked for. */
export type BindIssue =
  | { readonly issue: 'not-an-integer'; readonly kind: ParamKind; readonly value: number }
  | { readonly issue: 'out-of-range'; readonly kind: ParamKind; readonly value: string }
  | { readonly issue: 'not-a-float32'; readonly value: number };
