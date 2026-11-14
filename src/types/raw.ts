/**
 * A value as a driver hands it over, before it is parsed against the type Mallard expects. Each adapter
 * (the node client now, WASM later) turns its own values into these, case for case and losing nothing;
 * parsers in `parse.ts` turn them into Mallard's values. The temporal types' infinities are cases of their
 * own, never sentinel numbers.
 */
import type { DuckType } from './duck_type.ts';

/** A point in time or a date: finite, or one of DuckDB's two infinities. */
export type Instant<T> = { readonly instant: 'finite'; readonly value: T } | { readonly instant: 'infinity' } | { readonly instant: '-infinity' };

/** The unit a timestamp counts from the epoch in. */
export type TimeUnit = 's' | 'ms' | 'us' | 'ns';

/** A `TIMESTAMP WITH TIME ZONE` counts from the epoch in UTC; a plain `TIMESTAMP` names a wall-clock time in no zone. */
export type TimeZone = 'utc' | 'none';

/** The type a VARIANT value carries with it: as the driver reported it, or none, or one the adapter could not read. */
export type VariantType =
  | { readonly variant: 'typed'; readonly type: DuckType }
  | { readonly variant: 'untyped' }
  | { readonly variant: 'unreadable'; readonly reason: string };

export type Raw =
  | { readonly raw: 'null' }
  | { readonly raw: 'boolean'; readonly value: boolean }
  | { readonly raw: 'number'; readonly value: number }
  | { readonly raw: 'bigint'; readonly value: bigint }
  | { readonly raw: 'string'; readonly value: string }
  | { readonly raw: 'uuid'; readonly text: string }
  | { readonly raw: 'bytes'; readonly bytes: Uint8Array }
  | { readonly raw: 'bits'; readonly bits: string }
  | { readonly raw: 'decimal'; readonly unscaled: bigint; readonly width: number; readonly scale: number }
  | { readonly raw: 'date'; readonly date: Instant<number> }
  | { readonly raw: 'time'; readonly micros: bigint }
  | { readonly raw: 'time-ns'; readonly nanos: bigint }
  | { readonly raw: 'time-tz'; readonly micros: bigint; readonly offsetSeconds: number }
  | { readonly raw: 'timestamp'; readonly unit: TimeUnit; readonly zone: TimeZone; readonly since: Instant<bigint> }
  | { readonly raw: 'interval'; readonly months: number; readonly days: number; readonly micros: bigint }
  | { readonly raw: 'list'; readonly items: readonly Raw[] }
  | { readonly raw: 'array'; readonly items: readonly Raw[] }
  | { readonly raw: 'struct'; readonly entries: ReadonlyMap<string, Raw> }
  | { readonly raw: 'tuple'; readonly items: readonly Raw[] }
  | { readonly raw: 'map'; readonly entries: readonly { readonly key: Raw; readonly value: Raw }[] }
  | { readonly raw: 'union'; readonly tag: string; readonly value: Raw }
  | { readonly raw: 'variant'; readonly value: Raw; readonly type: VariantType }
  | { readonly raw: 'geometry'; readonly wkb: Uint8Array };

export type RawShape = Raw['raw'];
