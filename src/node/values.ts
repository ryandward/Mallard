/**
 * Where a value the DuckDB client hands over enters Mallard: each of node-api's value classes becomes the
 * raw form Mallard's parsers read, case for case and losing nothing. The client hands SQL NULL over as
 * `null`, so every place a value is read from it names NULL there, before anything else sees the value.
 * The temporal types' infinities are read through the client's own `isFinite`, never from sentinel numbers.
 */
import {
  DuckDBArrayValue,
  DuckDBBitValue,
  DuckDBBlobValue,
  DuckDBDateValue,
  DuckDBDecimalValue,
  DuckDBGeometryValue,
  DuckDBIntervalValue,
  DuckDBListValue,
  DuckDBMapValue,
  DuckDBStructValue,
  DuckDBTimeNSValue,
  DuckDBTimeTZValue,
  DuckDBTimeValue,
  DuckDBTimestampMillisecondsValue,
  DuckDBTimestampNanosecondsValue,
  DuckDBTimestampSecondsValue,
  DuckDBTimestampTZNanosecondsValue,
  DuckDBTimestampTZValue,
  DuckDBTupleValue,
  DuckDBUUIDValue,
  DuckDBUnionValue,
  DuckDBVariantValue,
  type DuckDBType,
  type DuckDBValue,
} from '@duckdb/node-api';
import type { Instant, Raw, TimeUnit, TimeZone, VariantType } from '../types/raw.ts';
import { readIssues, readType } from './types.ts';

/** SQL NULL, as the raw form names it. */
export const NULL_RAW: Raw = { raw: 'null' };

/** A finite count, or the infinity on its side. */
const instant = <T extends number | bigint>(finite: boolean, value: T, positive: boolean): Instant<T> =>
  finite ? { instant: 'finite', value } : positive ? { instant: 'infinity' } : { instant: '-infinity' };

const timestamp = (unit: TimeUnit, zone: TimeZone, finite: boolean, count: bigint): Raw => ({
  raw: 'timestamp',
  unit,
  zone,
  since: instant(finite, count, count > 0n),
});

/** A type the client reported for a VARIANT value, as a DuckType, or why it could not be read. */
const variantTypeOf = (reported: DuckDBType): VariantType => {
  const read = readType(reported);
  switch (read.result) {
    case 'ok':
      return { variant: 'typed', type: read.value };
    case 'failed':
      return { variant: 'unreadable', reason: JSON.stringify(readIssues(read)) };
  }
};

/** A value the client handed over that is not NULL, in the raw form Mallard's parsers read. */
export const rawOf = (value: NonNullable<DuckDBValue>): Raw => {
  switch (typeof value) {
    case 'boolean':
      return { raw: 'boolean', value };
    case 'number':
      return { raw: 'number', value };
    case 'bigint':
      return { raw: 'bigint', value };
    case 'string':
      return { raw: 'string', value };
    case 'object':
      return objectRaw(value);
  }
};

const objectRaw = (value: Exclude<NonNullable<DuckDBValue>, boolean | number | bigint | string>): Raw =>
  value instanceof DuckDBListValue
    ? { raw: 'list', items: value.items.map((item) => (item === null ? NULL_RAW : rawOf(item))) }
    : value instanceof DuckDBArrayValue
      ? { raw: 'array', items: value.items.map((item) => (item === null ? NULL_RAW : rawOf(item))) }
      : value instanceof DuckDBStructValue
        ? { raw: 'struct', entries: new Map(Object.entries(value.entries).map(([name, entry]) => [name, entry === null ? NULL_RAW : rawOf(entry)])) }
        : value instanceof DuckDBTupleValue
          ? { raw: 'tuple', items: value.items.map((item) => (item === null ? NULL_RAW : rawOf(item))) }
          : value instanceof DuckDBMapValue
            ? {
                raw: 'map',
                entries: value.entries.map((entry) => ({
                  key: entry.key === null ? NULL_RAW : rawOf(entry.key),
                  value: entry.value === null ? NULL_RAW : rawOf(entry.value),
                })),
              }
            : value instanceof DuckDBUnionValue
              ? { raw: 'union', tag: value.tag, value: value.value === null ? NULL_RAW : rawOf(value.value) }
              : value instanceof DuckDBVariantValue
                ? {
                    raw: 'variant',
                    value: value.value === null ? NULL_RAW : rawOf(value.value),
                    type: value.type === undefined ? { variant: 'untyped' } : variantTypeOf(value.type),
                  }
                : value instanceof DuckDBDecimalValue
                  ? { raw: 'decimal', unscaled: value.value, width: value.width, scale: value.scale }
                  : value instanceof DuckDBUUIDValue
                    ? { raw: 'uuid', text: value.toString() }
                    : value instanceof DuckDBBlobValue
                      ? { raw: 'bytes', bytes: value.bytes }
                      : value instanceof DuckDBGeometryValue
                        ? { raw: 'geometry', wkb: value.bytes }
                        : value instanceof DuckDBBitValue
                          ? { raw: 'bits', bits: value.toString() }
                          : value instanceof DuckDBDateValue
                            ? { raw: 'date', date: instant(value.isFinite, value.days, value.days > 0) }
                            : value instanceof DuckDBTimeValue
                              ? { raw: 'time', micros: value.micros }
                              : value instanceof DuckDBTimeNSValue
                                ? { raw: 'time-ns', nanos: value.nanos }
                                : value instanceof DuckDBTimeTZValue
                                  ? { raw: 'time-tz', micros: value.micros, offsetSeconds: value.offset }
                                  : value instanceof DuckDBIntervalValue
                                    ? { raw: 'interval', months: value.months, days: value.days, micros: value.micros }
                                    : value instanceof DuckDBTimestampSecondsValue
                                      ? timestamp('s', 'none', value.isFinite, value.seconds)
                                      : value instanceof DuckDBTimestampMillisecondsValue
                                        ? timestamp('ms', 'none', value.isFinite, value.millis)
                                        : value instanceof DuckDBTimestampNanosecondsValue
                                          ? timestamp('ns', 'none', value.isFinite, value.nanos)
                                          : value instanceof DuckDBTimestampTZNanosecondsValue
                                            ? timestamp('ns', 'utc', value.isFinite, value.nanos)
                                            : value instanceof DuckDBTimestampTZValue
                                              ? timestamp('us', 'utc', value.isFinite, value.micros)
                                              : timestamp('us', 'none', value.isFinite, value.micros);
