/**
 * DuckDB 2.0's physical types, as data. A descriptor says exactly what DuckDB says about a type, every width
 * and parameter and child, and nothing else: rendering and comparing types never consult a parser. Each
 * child of a nested type carries its own nullability, because a NULL list, a NULL element and a list of
 * NULLs are different states; a MAP's key has none, because DuckDB refuses a NULL key.
 *
 * The parameterized constructors check DuckDB's own limits and return a named issue for each one a request
 * breaks, so no descriptor holds a type the engine would refuse.
 */
import type { Nullability } from './axes.ts';
import type { ScalarKind } from './catalog.generated.ts';
import { failed, gather, itemsOf, ok, type NonEmpty, type Result } from './result.ts';

export interface ScalarType<K extends ScalarKind> {
  readonly type: 'scalar';
  readonly kind: K;
}

export interface DecimalType {
  readonly type: 'decimal';
  readonly precision: number;
  readonly scale: number;
}

/** An ENUM's members, in the order that is their sort order. */
export interface EnumType {
  readonly type: 'enum';
  readonly members: NonEmpty<string>;
}

/** DuckDB's JSON: a VARCHAR the engine names `JSON` and binds JSON functions to. */
export interface JsonType {
  readonly type: 'json';
}

/** The coordinate reference system a GEOMETRY type names, or none. */
export type Crs = { readonly crs: 'none' } | { readonly crs: 'named'; readonly name: string };

export interface GeometryType {
  readonly type: 'geometry';
  readonly crs: Crs;
}

/** A child of a nested type: its type, and whether it can be NULL apart from its parent. */
export interface Child {
  readonly type: DuckType;
  readonly nullability: Nullability;
}

export interface ListType {
  readonly type: 'list';
  readonly element: Child;
}

export interface ArrayType {
  readonly type: 'array';
  readonly element: Child;
  readonly length: number;
}

export interface Field {
  readonly name: string;
  readonly child: Child;
}

/** A STRUCT's fields, in order. DuckDB 2.0 has a STRUCT of no fields (`{}`). */
export interface StructType {
  readonly type: 'struct';
  readonly fields: readonly Field[];
}

export interface MapType {
  readonly type: 'map';
  readonly key: DuckType;
  readonly value: Child;
}

/** A UNION member: its tag, and its value, which can be NULL while the union is not. */
export interface Member {
  readonly tag: string;
  readonly child: Child;
}

export interface UnionType {
  readonly type: 'union';
  readonly members: NonEmpty<Member>;
}

/** DuckDB 2.0's unnamed struct, `row(1, 'a')`: its items have no names, only their order. */
export interface TupleType {
  readonly type: 'tuple';
  readonly items: readonly Child[];
}

export type DuckType =
  | ScalarType<ScalarKind>
  | DecimalType
  | EnumType
  | JsonType
  | GeometryType
  | ListType
  | ArrayType
  | StructType
  | MapType
  | UnionType
  | TupleType;

/** Why a type DuckDB would refuse was not made. */
export type TypeIssue =
  | { readonly issue: 'decimal-precision'; readonly precision: number }
  | { readonly issue: 'decimal-scale'; readonly precision: number; readonly scale: number }
  | { readonly issue: 'array-length'; readonly length: number }
  | { readonly issue: 'empty-name'; readonly of: 'STRUCT' | 'UNION' }
  | { readonly issue: 'duplicate-name'; readonly of: 'STRUCT' | 'UNION' | 'ENUM'; readonly names: string }
  | { readonly issue: 'union-members'; readonly count: number };

/** DuckDB's limits (`types.hpp`, `decimal.hpp`, v2.0.0). */
export const DECIMAL_MAX_WIDTH = 38;
export const ARRAY_MAX_SIZE = 100_000;
export const UNION_MAX_MEMBERS = 255;

/**
 * A name as DuckDB compares it: identifiers match without regard to the case of ASCII letters, and of
 * nothing else (`StringUtil::CIEquals` folds through `ASCII_TO_LOWER_MAP`).
 */
export const foldedName = (name: string): string => name.replace(/[A-Z]/gu, (letter) => letter.toLowerCase());

/** Each set of names that fold to the same key, as the names joined, once per set. */
export const collisions = (names: readonly string[], key: (name: string) => string): readonly string[] =>
  Map.groupBy(names, key)
    .values()
    .filter((group) => group.length > 1)
    .map((group) => group.join(', '))
    .toArray();

export const scalar = <K extends ScalarKind>(kind: K): ScalarType<K> => ({ type: 'scalar', kind });

export const JSON_TYPE: JsonType = { type: 'json' };

export const child = (type: DuckType, nullability: Nullability): Child => ({ type, nullability });

export const decimal = (precision: number, scale: number): Result<DecimalType, TypeIssue> =>
  !Number.isInteger(precision) || precision < 1 || precision > DECIMAL_MAX_WIDTH
    ? failed({ issue: 'decimal-precision', precision })
    : !Number.isInteger(scale) || scale < 0 || scale > precision
      ? failed({ issue: 'decimal-scale', precision, scale })
      : ok({ type: 'decimal', precision, scale });

/** The result of a constructor that checks several things: the type, or every issue it found. */
const checked = <T>(type: T, issues: readonly TypeIssue[]): Result<T, TypeIssue> => {
  const gathered = gather(issues);
  switch (gathered.gathered) {
    case 'none':
      return ok(type);
    case 'some':
      return { result: 'failed', issues: gathered.items };
  }
};

export const enumOf = (members: NonEmpty<string>): Result<EnumType, TypeIssue> =>
  checked(
    { type: 'enum', members },
    collisions(itemsOf(members), (member) => member).map((names): TypeIssue => ({ issue: 'duplicate-name', of: 'ENUM', names })),
  );

export const geometry = (crs: Crs): GeometryType => ({ type: 'geometry', crs });

export const list = (element: Child): ListType => ({ type: 'list', element });

export const array = (element: Child, length: number): Result<ArrayType, TypeIssue> =>
  Number.isInteger(length) && length >= 1 && length <= ARRAY_MAX_SIZE ? ok({ type: 'array', element, length }) : failed({ issue: 'array-length', length });

/** Names a STRUCT or UNION can't take: an empty one, or two that DuckDB folds to the same name. */
const nameIssues = (of: 'STRUCT' | 'UNION', names: readonly string[]): readonly TypeIssue[] => [
  ...names.filter((name) => name === '').map((): TypeIssue => ({ issue: 'empty-name', of })),
  ...collisions(names, foldedName).map((collided): TypeIssue => ({ issue: 'duplicate-name', of, names: collided })),
];

export const struct = (fields: readonly Field[]): Result<StructType, TypeIssue> =>
  checked({ type: 'struct', fields }, nameIssues('STRUCT', fields.map((field) => field.name)));

export const map = (key: DuckType, value: Child): MapType => ({ type: 'map', key, value });

export const union = (members: NonEmpty<Member>): Result<UnionType, TypeIssue> => {
  const tags = itemsOf(members).map((member) => member.tag);
  return checked({ type: 'union', members }, [
    ...(tags.length > UNION_MAX_MEMBERS ? [{ issue: 'union-members', count: tags.length } satisfies TypeIssue] : []),
    ...nameIssues('UNION', tags),
  ]);
};

export const tuple = (items: readonly Child[]): TupleType => ({ type: 'tuple', items });

const crsKey = (crs: Crs): string => {
  switch (crs.crs) {
    case 'none':
      return '';
    case 'named':
      return `(${JSON.stringify(crs.name)})`;
  }
};

const childKey = (of: Child): string => `${typeKey(of.type)} ${of.nullability}`;

/**
 * A text that names a type exactly: two types have the same key if and only if they are the same type, the
 * same children NULL in the same way. Names are written as JSON strings, so no name can be read as syntax.
 */
export const typeKey = (type: DuckType): string => {
  switch (type.type) {
    case 'scalar':
      return type.kind;
    case 'decimal':
      return `DECIMAL(${type.precision},${type.scale})`;
    case 'enum':
      return `ENUM(${itemsOf(type.members).map((member) => JSON.stringify(member)).join(',')})`;
    case 'json':
      return 'JSON';
    case 'geometry':
      return `GEOMETRY${crsKey(type.crs)}`;
    case 'list':
      return `LIST(${childKey(type.element)})`;
    case 'array':
      return `ARRAY(${childKey(type.element)},${type.length})`;
    case 'struct':
      return `STRUCT(${type.fields.map((field) => `${JSON.stringify(field.name)} ${childKey(field.child)}`).join(',')})`;
    case 'map':
      return `MAP(${typeKey(type.key)},${childKey(type.value)})`;
    case 'union':
      return `UNION(${itemsOf(type.members).map((member) => `${JSON.stringify(member.tag)} ${childKey(member.child)}`).join(',')})`;
    case 'tuple':
      return `TUPLE(${type.items.map(childKey).join(',')})`;
  }
};

/** Whether two types are the same DuckDB type, with the same children NULL in the same way. */
export const sameType = (a: DuckType, b: DuckType): boolean => typeKey(a) === typeKey(b);

const reportedChild = (of: Child): Child => child(reportedForm(of.type), 'nullable');

/**
 * A type as DuckDB reports it: the same type, with every child nullable, because the engine does not track
 * whether a child can be NULL. Two types the engine cannot tell apart have the same reported form.
 */
export const reportedForm = (type: DuckType): DuckType => {
  switch (type.type) {
    case 'scalar':
    case 'decimal':
    case 'enum':
    case 'json':
    case 'geometry':
      return type;
    case 'list':
      return list(reportedChild(type.element));
    case 'array':
      return { type: 'array', element: reportedChild(type.element), length: type.length };
    case 'struct':
      return { type: 'struct', fields: type.fields.map((field) => ({ name: field.name, child: reportedChild(field.child) })) };
    case 'map':
      return map(reportedForm(type.key), reportedChild(type.value));
    case 'union':
      return { type: 'union', members: { first: { tag: type.members.first.tag, child: reportedChild(type.members.first.child) }, rest: type.members.rest.map((member) => ({ tag: member.tag, child: reportedChild(member.child) })) } };
    case 'tuple':
      return tuple(type.items.map(reportedChild));
  }
};
