/**
 * The values Mallard parses each scalar type into, and the parsers that do it. Every value is exact: a
 * DECIMAL keeps its unscaled integer, a timestamp its count in its own unit, a 128-bit integer its bigint.
 * `SCALAR_PARSERS` is indexed by the scalar kinds the engine lists (`catalog.generated.ts`), so a kind the
 * engine adds without a parser here fails to compile.
 */
import type { ScalarKind } from './catalog.generated.ts';
import type { Instant, Raw, RawShape, TimeUnit, TimeZone, VariantType } from './raw.ts';
import { failed, ok, type Result } from './result.ts';

/** A DECIMAL value: `unscaled / 10^scale`, exactly. */
export interface Decimal {
  readonly unscaled: bigint;
  readonly precision: number;
  readonly scale: number;
}

/** A BIT value, as its bits from first to last. */
export interface Bits {
  readonly bits: string;
}

export interface Time {
  readonly micros: bigint;
}

export interface TimeNs {
  readonly nanos: bigint;
}

/** A TIME WITH TIME ZONE: microseconds since midnight, and the zone's offset from UTC in seconds. */
export interface TimeTz {
  readonly micros: bigint;
  readonly offsetSeconds: number;
}

/** A timestamp, counted in its unit from the epoch (in UTC when it has a zone), or one of DuckDB's infinities. */
export interface Timestamp<U extends TimeUnit, Z extends TimeZone> {
  readonly unit: U;
  readonly zone: Z;
  readonly since: Instant<bigint>;
}

export interface Interval {
  readonly months: number;
  readonly days: number;
  readonly micros: bigint;
}

/** A VARIANT value, as the driver handed it, with the type that travels with it; it is parsed when read. */
export interface Variant {
  readonly variant: Raw;
  readonly type: VariantType;
}

/** What each scalar type's non-NULL values parse to. The `NULL` type has none. */
export interface ScalarValues {
  readonly BIGINT: bigint;
  readonly BIGNUM: bigint;
  readonly BIT: Bits;
  readonly BLOB: Uint8Array;
  readonly BOOLEAN: boolean;
  readonly DATE: Instant<number>;
  readonly DOUBLE: number;
  readonly FLOAT: number;
  readonly HUGEINT: bigint;
  readonly INTEGER: number;
  readonly INTERVAL: Interval;
  readonly NULL: never;
  readonly SMALLINT: number;
  readonly TIME: Time;
  readonly 'TIME WITH TIME ZONE': TimeTz;
  readonly TIMESTAMP: Timestamp<'us', 'none'>;
  readonly 'TIMESTAMP WITH TIME ZONE': Timestamp<'us', 'utc'>;
  readonly TIMESTAMPTZ_NS: Timestamp<'ns', 'utc'>;
  readonly TIMESTAMP_MS: Timestamp<'ms', 'none'>;
  readonly TIMESTAMP_NS: Timestamp<'ns', 'none'>;
  readonly TIMESTAMP_S: Timestamp<'s', 'none'>;
  readonly TIME_NS: TimeNs;
  readonly TINYINT: number;
  readonly UBIGINT: bigint;
  readonly UHUGEINT: bigint;
  readonly UINTEGER: number;
  readonly USMALLINT: number;
  readonly UTINYINT: number;
  readonly UUID: string;
  readonly VARCHAR: string;
  readonly VARIANT: Variant;
}

/** Why a raw value did not parse as the value Mallard expected. */
export type ParseIssue =
  | { readonly issue: 'shape'; readonly expected: string; readonly found: RawShape }
  | { readonly issue: 'null'; readonly expected: string }
  | { readonly issue: 'unit'; readonly expected: string; readonly found: string }
  | { readonly issue: 'not-a-member'; readonly found: string }
  | { readonly issue: 'length'; readonly expected: number; readonly found: number }
  | { readonly issue: 'precision'; readonly expected: string; readonly found: string }
  | { readonly issue: 'tag'; readonly found: string };

export type Parser<V> = (raw: Raw) => Result<V, ParseIssue>;

const shape = (expected: string, raw: Raw): Result<never, ParseIssue> => failed({ issue: 'shape', expected, found: raw.raw });

const numbers =
  (expected: string): Parser<number> =>
  (raw) =>
    raw.raw === 'number' ? ok(raw.value) : shape(expected, raw);

const bigints =
  (expected: string): Parser<bigint> =>
  (raw) =>
    raw.raw === 'bigint' ? ok(raw.value) : shape(expected, raw);

const timestamps =
  <U extends TimeUnit, Z extends TimeZone>(expected: string, unit: U, zone: Z): Parser<Timestamp<U, Z>> =>
  (raw) =>
    raw.raw !== 'timestamp'
      ? shape(expected, raw)
      : raw.unit !== unit || raw.zone !== zone
        ? failed({ issue: 'unit', expected: `${unit} ${zone}`, found: `${raw.unit} ${raw.zone}` })
        : ok({ unit, zone, since: raw.since });

/** The NULL type holds no value but NULL, so nothing non-NULL parses as it. */
const nothing: Parser<never> = (raw) => shape('NULL', raw);

/** How each scalar type's non-NULL values are parsed, by kind. */
export const SCALAR_PARSERS: { readonly [K in ScalarKind]: Parser<ScalarValues[K]> } = {
  BIGINT: bigints('BIGINT'),
  BIGNUM: bigints('BIGNUM'),
  BIT: (raw) => (raw.raw === 'bits' ? ok({ bits: raw.bits }) : shape('BIT', raw)),
  BLOB: (raw) => (raw.raw === 'bytes' ? ok(Uint8Array.from(raw.bytes)) : shape('BLOB', raw)),
  BOOLEAN: (raw) => (raw.raw === 'boolean' ? ok(raw.value) : shape('BOOLEAN', raw)),
  DATE: (raw) => (raw.raw === 'date' ? ok(raw.date) : shape('DATE', raw)),
  DOUBLE: numbers('DOUBLE'),
  FLOAT: numbers('FLOAT'),
  HUGEINT: bigints('HUGEINT'),
  INTEGER: numbers('INTEGER'),
  INTERVAL: (raw) => (raw.raw === 'interval' ? ok({ months: raw.months, days: raw.days, micros: raw.micros }) : shape('INTERVAL', raw)),
  NULL: nothing,
  SMALLINT: numbers('SMALLINT'),
  TIME: (raw) => (raw.raw === 'time' ? ok({ micros: raw.micros }) : shape('TIME', raw)),
  'TIME WITH TIME ZONE': (raw) => (raw.raw === 'time-tz' ? ok({ micros: raw.micros, offsetSeconds: raw.offsetSeconds }) : shape('TIME WITH TIME ZONE', raw)),
  TIMESTAMP: timestamps('TIMESTAMP', 'us', 'none'),
  'TIMESTAMP WITH TIME ZONE': timestamps('TIMESTAMP WITH TIME ZONE', 'us', 'utc'),
  TIMESTAMPTZ_NS: timestamps('TIMESTAMPTZ_NS', 'ns', 'utc'),
  TIMESTAMP_MS: timestamps('TIMESTAMP_MS', 'ms', 'none'),
  TIMESTAMP_NS: timestamps('TIMESTAMP_NS', 'ns', 'none'),
  TIMESTAMP_S: timestamps('TIMESTAMP_S', 's', 'none'),
  TIME_NS: (raw) => (raw.raw === 'time-ns' ? ok({ nanos: raw.nanos }) : shape('TIME_NS', raw)),
  TINYINT: numbers('TINYINT'),
  UBIGINT: bigints('UBIGINT'),
  UHUGEINT: bigints('UHUGEINT'),
  UINTEGER: numbers('UINTEGER'),
  USMALLINT: numbers('USMALLINT'),
  UTINYINT: numbers('UTINYINT'),
  UUID: (raw) => (raw.raw === 'uuid' ? ok(raw.text) : shape('UUID', raw)),
  VARCHAR: (raw) => (raw.raw === 'string' ? ok(raw.value) : shape('VARCHAR', raw)),
  VARIANT: (raw) => (raw.raw === 'variant' ? ok({ variant: raw.value, type: raw.type }) : shape('VARIANT', raw)),
};

/** A parser that also takes SQL NULL, as `NULL`. */
export const orNull =
  <V, N>(parse: Parser<V>, none: N): Parser<V | N> =>
  (raw) =>
    raw.raw === 'null' ? ok(none) : parse(raw);

/** A parser that refuses SQL NULL by name, for a value that cannot be NULL. */
export const notNull =
  <V>(parse: Parser<V>, expected: string): Parser<V> =>
  (raw) =>
    raw.raw === 'null' ? failed({ issue: 'null', expected }) : parse(raw);
