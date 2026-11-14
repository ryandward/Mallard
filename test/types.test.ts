/**
 * Every DuckType Mallard can describe, written in DuckDB's type syntax, cast to by DuckDB 2.0, and read back
 * from the type the client reports, is the same type: nothing is lost on the way out or in, and no name a type
 * holds is read as syntax. DuckDB does not track whether a nested child can be NULL, so it reports every child
 * as nullable, and so does the expectation.
 */
import { describe, expect, it } from 'vitest';
import { atBoundary } from '../src/node/engine_error.ts';
import { readType } from '../src/node/types.ts';
import { typeSql } from '../src/emit/type_sql.ts';
import { SCALAR_KINDS } from '../src/types/catalog.generated.ts';
import {
  JSON_TYPE,
  array,
  child,
  decimal,
  enumOf,
  geometry,
  list,
  map,
  scalar,
  struct,
  tuple,
  union,
  typeKey,
  type Child,
  type DuckType,
} from '../src/types/duck_type.ts';
import { itemsOf, valuesOf, type Result } from '../src/types/result.ts';
import { inOrder, withEngine } from './harness/engine.ts';

/** The type as DuckDB reports it: every child nullable, at every depth. */
const asReported = (type: DuckType): DuckType => {
  const reported = (of: Child): Child => child(asReported(of.type), 'nullable');
  switch (type.type) {
    case 'scalar':
    case 'decimal':
    case 'enum':
    case 'json':
    case 'geometry':
      return type;
    case 'list':
      return list(reported(type.element));
    case 'array':
      return { ...type, element: reported(type.element) };
    case 'struct':
      return { ...type, fields: type.fields.map((field) => ({ name: field.name, child: reported(field.child) })) };
    case 'map':
      return map(asReported(type.key), reported(type.value));
    case 'union':
      return { ...type, members: { first: { tag: type.members.first.tag, child: reported(type.members.first.child) }, rest: type.members.rest.map((member) => ({ tag: member.tag, child: reported(member.child) })) } };
    case 'tuple':
      return tuple(type.items.map(reported));
  }
};

/** The value a constructor that checks its arguments made, or none if it refused them. */
const made = <T>(result: Result<T, unknown>): readonly T[] => valuesOf(result);

const INTEGER = child(scalar('INTEGER'), 'not-null');
const VARCHAR = child(scalar('VARCHAR'), 'nullable');

const NESTED: readonly DuckType[] = [
  ...made(decimal(38, 10)),
  ...made(decimal(1, 0)),
  ...made(enumOf({ first: 'a', rest: ["b'c", 'd"e', 'É'] })),
  JSON_TYPE,
  geometry({ crs: 'none' }),
  geometry({ crs: 'named', name: 'OGC:CRS84' }),
  list(INTEGER),
  list(child(list(VARCHAR), 'nullable')),
  list(child(scalar('TIME WITH TIME ZONE'), 'nullable')),
  ...made(array(child(scalar('DOUBLE'), 'nullable'), 3)),
  ...made(struct([{ name: 'a"b', child: INTEGER }, { name: 'c d', child: VARCHAR }, { name: 'select', child: VARCHAR }, { name: 'É', child: INTEGER }])),
  ...made(struct([])),
  map(scalar('VARCHAR'), child(list(INTEGER), 'nullable')),
  map(list(INTEGER), VARCHAR),
  ...made(union({ first: { tag: 'a"b', child: INTEGER }, rest: [{ tag: 't', child: VARCHAR }] })),
  tuple([INTEGER, VARCHAR]),
];

const TYPES: readonly DuckType[] = [...SCALAR_KINDS.map(scalar), ...NESTED];

describe('DuckType', () => {
  it('survives DuckDB 2.0: written as SQL, cast to, and read back from the client', async () => {
    const read = await withEngine((connection) =>
      inOrder(TYPES, async (type) => {
        const reader = await atBoundary(connection.runAndReadAll(`SELECT CAST(NULL AS ${typeSql(type)}) AS v`));
        return reader.columnTypes().map(readType).map((result) => (result.result === 'ok' ? typeKey(result.value) : JSON.stringify(itemsOf(result.issues))));
      }),
    );
    expect(read).toEqual(TYPES.map((type) => [typeKey(asReported(type))]));
  });

  it('refuses what DuckDB refuses, by name', () => {
    expect([
      decimal(39, 0),
      decimal(5, 6),
      array(INTEGER, 0),
      array(INTEGER, 100_001),
      struct([{ name: 'a', child: INTEGER }, { name: 'A', child: VARCHAR }]),
      struct([{ name: '', child: INTEGER }]),
      enumOf({ first: 'x', rest: ['x'] }),
    ]).toEqual([
      { result: 'failed', issues: { first: { issue: 'decimal-precision', precision: 39 }, rest: [] } },
      { result: 'failed', issues: { first: { issue: 'decimal-scale', precision: 5, scale: 6 }, rest: [] } },
      { result: 'failed', issues: { first: { issue: 'array-length', length: 0 }, rest: [] } },
      { result: 'failed', issues: { first: { issue: 'array-length', length: 100_001 }, rest: [] } },
      { result: 'failed', issues: { first: { issue: 'duplicate-name', of: 'STRUCT', names: 'a, A' }, rest: [] } },
      { result: 'failed', issues: { first: { issue: 'empty-name', of: 'STRUCT' }, rest: [] } },
      { result: 'failed', issues: { first: { issue: 'duplicate-name', of: 'ENUM', names: 'x, x' }, rest: [] } },
    ]);
  });

  it('folds names the way DuckDB does: ASCII letters only', async () => {
    const accepted = await withEngine(async (connection) => {
      const reader = await atBoundary(connection.runAndReadAll(`SELECT CAST(NULL AS STRUCT("é" INTEGER, "É" INTEGER)) AS v`));
      return reader.columnTypes().map(readType).map((result) => result.result);
    });
    expect([accepted, struct([{ name: 'é', child: INTEGER }, { name: 'É', child: INTEGER }]).result]).toEqual([['ok'], 'ok']);
  });
});
