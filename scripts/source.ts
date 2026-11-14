/**
 * Facts DuckDB's source at v2.0.0 writes down as data. `enum_util.cpp`, which DuckDB generates from its
 * enums, gives the string each enum value is written as, with the number of values each table states for
 * itself; `cast_rules.cpp` gives the cost the binder charges for an implicit cast to each type. Each reader
 * returns what it read, or every part it could not read, so a change in DuckDB's source fails loudly.
 */
import { all, andThen, failed, map, ok, valuesOf, type Result } from '../src/types/result.ts';
import { sourceAt } from './exceptions.ts';

export const ENUM_SOURCE = 'src/common/enum_util.cpp';
export const CAST_RULES_SOURCE = 'src/function/cast_rules.cpp';

/** A part of DuckDB's source that did not read as its pattern says, by the pattern's name. */
export interface Unread {
  readonly pattern: string;
  readonly text: string;
}

export const unread = (pattern: string, text: string): Unread => ({ pattern, text });

/** A named group a match must have: its text, or the match, unread. */
type Group = { readonly group: 'found'; readonly text: string } | { readonly group: 'missing'; readonly unread: Unread };

const groupIn = (groups: Readonly<Record<string, string>>, name: string, missing: Unread): Group => {
  const text = groups[name];
  return text === undefined ? { group: 'missing', unread: missing } : { group: 'found', text };
};

const groupOf = (match: RegExpMatchArray, pattern: string, name: string): Group => {
  const groups = match.groups;
  const missing = unread(`${pattern}.${name}`, match.toString());
  return groups === undefined ? { group: 'missing', unread: missing } : groupIn(groups, name, missing);
};

/** A named group's text, or why it could not be read. */
export const textOf = (match: RegExpMatchArray, pattern: string, name: string): Result<string, Unread> => {
  const group = groupOf(match, pattern, name);
  switch (group.group) {
    case 'found':
      return ok(group.text);
    case 'missing':
      return failed(group.unread);
  }
};

/** Where a pattern matches a text once: the match, or nowhere. */
export type Found = { readonly found: 'yes'; readonly match: RegExpMatchArray } | { readonly found: 'no' };

export const findIn = (text: string, pattern: RegExp): Found => {
  const match = text.match(pattern);
  return match === null ? { found: 'no' } : { found: 'yes', match };
};

/** One value of a DuckDB enum: its C++ enumerator, and the string DuckDB writes for it. */
export interface EnumValue {
  readonly member: string;
  readonly text: string;
}

/** One enum's values, in the order `enum_util.cpp` lists them. */
export interface EnumTable {
  readonly name: string;
  readonly values: readonly EnumValue[];
}

const TABLE =
  /const StringUtil::EnumStringLiteral \*Get(?<name>\w+)Values\(\) \{\n\tstatic constexpr StringUtil::EnumStringLiteral values\[\] \{\n(?<body>(?:\t\t\{ static_cast<uint32_t>\([\w:]+\), "[^"\\]*" \},?\n)*)\t\};/gu;
const VALUE = /\{ static_cast<uint32_t>\((?:[\w:]+::)?(?<member>\w+)\), "(?<text>[^"\\]*)" \}/gu;
const COUNT = /StringUtil::EnumToString\(Get(?<name>\w+)Values\(\), (?<count>\d+|static_cast<uint32_t>\(\w+::ENUM_SIZE\)), "/gu;

const valueOf = (match: RegExpMatchArray): Result<EnumValue, Unread> =>
  andThen(textOf(match, 'value', 'member'), (member) => map(textOf(match, 'value', 'text'), (text) => ({ member, text })));

/** The size a table states for itself: a number, or its enum's own `ENUM_SIZE`, which the source gives no number for. */
type Size = { readonly size: 'count'; readonly count: number } | { readonly size: 'enum-size' };

const sizeOf = (count: string): Size => (/^\d+$/u.test(count) ? { size: 'count', count: Number(count) } : { size: 'enum-size' });

/** Each table's stated size, by the table's name. */
const statedSizes = (source: string): Result<ReadonlyMap<string, Size>, Unread> =>
  map(
    all([...source.matchAll(COUNT)].map((match) => andThen(textOf(match, 'count', 'name'), (name) => map(textOf(match, 'count', 'count'), (count) => [name, sizeOf(count)] as const)))),
    (entries) => new Map(entries),
  );

/** The size `enum_util.cpp` states for a table, or none. */
type Stated = { readonly stated: 'yes'; readonly size: Size } | { readonly stated: 'no' };

const statedFor = (sizes: ReadonlyMap<string, Size>, name: string): Stated => {
  const size = sizes.get(name);
  return size === undefined ? { stated: 'no' } : { stated: 'yes', size };
};

/** A table whose stated count matches the values it lists; one sized by its enum is taken as listed. */
const sizedTable = (name: string, values: readonly EnumValue[], size: Size): Result<EnumTable, Unread> => {
  switch (size.size) {
    case 'enum-size':
      return ok({ name, values });
    case 'count':
      return size.count === values.length ? ok({ name, values }) : failed(unread('table.count', `${name} states ${size.count} values and lists ${values.length}`));
  }
};

const checkedTable = (name: string, values: readonly EnumValue[], stated: Stated): Result<EnumTable, Unread> => {
  switch (stated.stated) {
    case 'no':
      return failed(unread('table.count', `${name} states no size`));
    case 'yes':
      return sizedTable(name, values, stated.size);
  }
};

const tableOf = (match: RegExpMatchArray, counts: ReadonlyMap<string, Size>): Result<EnumTable, Unread> =>
  andThen(textOf(match, 'table', 'name'), (name) =>
    andThen(textOf(match, 'table', 'body'), (body) => andThen(all([...body.matchAll(VALUE)].map(valueOf)), (values) => checkedTable(name, values, statedFor(counts, name)))),
  );

/** Every enum string table in `enum_util.cpp`, each checked against the count it states, and none missed. */
export const readEnumTables = (): Result<readonly EnumTable[], Unread> => {
  const source = sourceAt(ENUM_SOURCE);
  return andThen(statedSizes(source), (counts) =>
    andThen(all([...source.matchAll(TABLE)].map((match) => tableOf(match, counts))), (tables) =>
      tables.length === counts.size ? ok(tables) : failed(unread('tables', `${counts.size} tables state a count and ${tables.length} read`)),
    ),
  );
};

/** What a `TargetTypeCost` arm returns: a fixed cost, or one the engine computes (an `ANY` type's score). */
export type ArmCost = { readonly cost: 'fixed'; readonly value: number } | { readonly cost: 'computed'; readonly expression: string };

/** One arm of the switch: the type ids it covers, and what it returns. */
export interface CostArm {
  readonly members: readonly string[];
  readonly cost: ArmCost;
}

/** `TargetTypeCost`: its arms, and what its `default` returns for every other type. */
export interface TargetCosts {
  readonly arms: readonly CostArm[];
  readonly fallback: number;
}

const TARGET_TYPE_COST =
  /static int64_t TargetTypeCost\(const LogicalType &type\) \{\n\tswitch \(type\.id\(\)\) \{\n(?<arms>[\s\S]*?)\tdefault:\n\t\treturn (?<fallback>\d+);\n\t\}\n\}/u;
const ARM = /(?<cases>(?:\tcase LogicalTypeId::\w+:\n)+)(?:\t\t\/\/[^\n]*\n)*\t\treturn (?<cost>[^;\n]+);\n/gu;
const CASE = /LogicalTypeId::(?<member>\w+):/gu;

const armOf = (match: RegExpMatchArray): Result<CostArm, Unread> =>
  andThen(textOf(match, 'arm', 'cases'), (cases) =>
    andThen(all([...cases.matchAll(CASE)].map((each) => textOf(each, 'case', 'member'))), (members) =>
      map(textOf(match, 'arm', 'cost'), (cost): CostArm => ({
        members,
        cost: /^\d+$/u.test(cost) ? { cost: 'fixed', value: Number(cost) } : { cost: 'computed', expression: cost },
      })),
    ),
  );

/** The arms of the switch, when nothing between its first line and its `default` reads as anything but an arm. */
const armsOf = (text: string, fallback: number): Result<TargetCosts, Unread> => {
  const rest = text.replaceAll(ARM, '');
  return andThen(all([...text.matchAll(ARM)].map(armOf)), (arms) => (rest === '' ? ok({ arms, fallback }) : failed(unread('arms', rest))));
};

/** `TargetTypeCost` in `cast_rules.cpp`: the cost of an implicit cast to each type. */
export const readTargetCosts = (): Result<TargetCosts, Unread> => {
  const found = findIn(sourceAt(CAST_RULES_SOURCE), TARGET_TYPE_COST);
  switch (found.found) {
    case 'no':
      return failed(unread('TargetTypeCost', CAST_RULES_SOURCE));
    case 'yes':
      return andThen(textOf(found.match, 'TargetTypeCost', 'arms'), (arms) =>
        andThen(textOf(found.match, 'TargetTypeCost', 'fallback'), (fallback) => armsOf(arms, Number(fallback))),
      );
  }
};

const SOURCE_RULE = /static int64_t ImplicitCast(?<source>\w+)\(const LogicalType &to\) \{\n(?<body>[\s\S]*?)\n\}/gu;
const RETURN = /return (?<value>[^;]+);/gu;

/** A return other than `TargetTypeCost(to)` or `-1`, as unread. */
const otherReturn = (rule: string, match: RegExpMatchArray): readonly Unread[] =>
  valuesOf(textOf(match, 'return', 'value')).flatMap((value) => (value === 'TargetTypeCost(to)' || value === '-1' ? [] : [unread(`ImplicitCast${rule}`, value)]));

/**
 * Every return of the per-source rules (`ImplicitCastTinyint`, ...) other than `TargetTypeCost(to)` or `-1`,
 * and every rule that did not read. Mallard takes the cost of an implicit cast between two different scalar
 * types to be the target's `TargetTypeCost`, which holds exactly when this list is empty.
 */
export const readOtherSourceReturns = (): Result<readonly Unread[], Unread> =>
  map(
    all(
      [...sourceAt(CAST_RULES_SOURCE).matchAll(SOURCE_RULE)].map((rule) =>
        andThen(textOf(rule, 'rule', 'source'), (name) => map(textOf(rule, 'rule', 'body'), (body) => [...body.matchAll(RETURN)].flatMap((each) => otherReturn(name, each)))),
      ),
    ),
    (others) => others.flat(),
  );
