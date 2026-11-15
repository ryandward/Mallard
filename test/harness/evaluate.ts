/**
 * The reference semantics `compile` is tested against: a query's DAG evaluated over rows held in memory, apart from
 * reification, lowering and DuckDB. It evaluates what the tests' queries use (arithmetic on DOUBLE and INTEGER,
 * comparison, AND, OR, NOT, the NULL tests, COALESCE, a cast to the operand's own type, and count, sum, avg, min
 * and max) and refuses anything else by name, so a query that strays outside it fails its test rather than
 * agreeing by accident. NULL is SQL's: arithmetic and comparison give NULL for a NULL operand, AND and OR are
 * three-valued, a filter keeps a row only where its predicate is true, COALESCE evaluates an operand only where
 * those before it are NULL, and an aggregate skips NULLs. An INTEGER outside its range fails as an overflow.
 *
 * Rows come out as DuckDB's client writes them as JSON (`getRowsJson`), each row as `JSON.stringify` writes that,
 * so the two compare as text: a BIGINT or HUGEINT as a string of its digits, a DOUBLE or an INTEGER as a number,
 * NULL as `null`.
 */
import type { AggregateFunction, AnyExpr, BinaryOperator, Schema } from '../../src/ast/expr.ts';
import { insideLets, type Item, type Limit, type OrderNode, type OrderedPlan, type Order, type PlanOf, type Query, type RelNode, type SourceColumn } from '../../src/ast/relation.ts';
import type { AnyParam } from '../../src/emit/param.ts';
import type { Effect } from '../../src/types/axes.ts';
import { typeKey, type DuckType } from '../../src/types/duck_type.ts';
import { NULL, type Null } from '../../src/types/null.ts';
import { all, andThen, failed, gather, itemsOf, map, ok, type Result } from '../../src/types/result.ts';

/** A value the evaluator computes: a number, a 64- or 128-bit integer, text, a truth value, or SQL NULL. */
export type Value = number | bigint | string | boolean | Null;

/** A row, by column name, its columns in the order its relation outputs them. */
export type Row = ReadonlyMap<string, Value>;

/** A table, by the qualified name a query reads it under (`main.observations`), and its rows. */
export interface Table {
  readonly name: string;
  readonly rows: readonly Row[];
}

/** A row from a record of its values, in the record's order. */
export const rowOf = (values: { readonly [column: string]: Value }): Row => new Map(Object.entries(values));

/** A value as a SQL literal, to load a table's rows: a number or an integer as its digits, text quoted, NULL. */
const literalOf = (value: Value): string => {
  switch (typeof value) {
    case 'number':
    case 'bigint':
    case 'boolean':
      return String(value);
    case 'string':
      return `'${value.replaceAll("'", "''")}'`;
    case 'symbol':
      return 'NULL';
  }
};

/** A table's rows as the rows of a VALUES list, each in its columns' order. */
export const valuesOf = (rows: readonly Row[]): string => rows.map((row) => `(${[...row.values()].map(literalOf).join(', ')})`).join(', ');

/**
 * Why the evaluator has no rows: the query failed with an effect; reads a column its row does not have, which a
 * verified query never does; or reads something the evaluator does not evaluate.
 */
export type Unevaluated =
  | { readonly unevaluated: 'failed'; readonly effect: Effect }
  | { readonly unevaluated: 'unbound'; readonly column: string }
  | { readonly unevaluated: 'unsupported'; readonly what: string };

type Evaluated<T> = Result<T, Unevaluated>;

const unsupported = <T>(what: string): Evaluated<T> => failed({ unevaluated: 'unsupported', what });

/** A column a row has, or not. */
type Cell = { readonly cell: 'yes'; readonly value: Value } | { readonly cell: 'no' };

const seenIn = (row: Row, column: string): Cell => {
  const value = row.get(column);
  return value === undefined ? { cell: 'no' } : { cell: 'yes', value };
};

const cellOf = (row: Row, column: string): Evaluated<Value> => {
  const cell = seenIn(row, column);
  switch (cell.cell) {
    case 'yes':
      return ok(cell.value);
    case 'no':
      return failed({ unevaluated: 'unbound', column });
  }
};

/** Where an expression is evaluated: on one row, or on one group of rows, with the values of its keys. */
type At = { readonly at: 'row'; readonly row: Row } | { readonly at: 'group'; readonly rows: readonly Row[]; readonly keys: Row };

const paramOf = (param: AnyParam): Evaluated<Value> => {
  const value = param.value;
  switch (typeof value) {
    case 'number':
    case 'bigint':
    case 'string':
    case 'boolean':
      return ok(value);
    default:
      return unsupported(`a ${param.kind} parameter`);
  }
};

const INTEGER_RANGE = { least: -(2 ** 31), most: 2 ** 31 - 1 } as const;

const ARITHMETIC = {
  '+': (left: number, right: number): number => left + right,
  '-': (left: number, right: number): number => left - right,
  '*': (left: number, right: number): number => left * right,
} as const;

/** Arithmetic of a result type: a DOUBLE as JavaScript computes it, an INTEGER held to its range. */
const arithmetic = (operator: '+' | '-' | '*', left: Value, right: Value, type: DuckType): Evaluated<Value> => {
  if (left === NULL || right === NULL) {
    return ok(NULL);
  }
  if (typeof left !== 'number' || typeof right !== 'number') {
    return unsupported(`${operator} over ${typeof left} and ${typeof right}`);
  }
  const result = ARITHMETIC[operator](left, right);
  switch (typeKey(type)) {
    case 'DOUBLE':
      return ok(result);
    case 'INTEGER':
      return result < INTEGER_RANGE.least || result > INTEGER_RANGE.most ? failed({ unevaluated: 'failed', effect: 'overflow' }) : ok(result);
    default:
      return unsupported(`${operator} giving ${typeKey(type)}`);
  }
};

/** How two non-NULL values compare: below zero when the left comes first. Values of different kinds do not meet. */
const compared = (left: Exclude<Value, Null>, right: Exclude<Value, Null>): number => {
  if (typeof left === 'number' && typeof right === 'number') {
    return left - right;
  }
  if (typeof left === 'bigint' && typeof right === 'bigint') {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (typeof left === 'string' && typeof right === 'string') {
    return left < right ? -1 : left > right ? 1 : 0;
  }
  if (typeof left === 'boolean' && typeof right === 'boolean') {
    return Number(left) - Number(right);
  }
  return 0;
};

const COMPARISON = {
  '=': (order: number): boolean => order === 0,
  '<>': (order: number): boolean => order !== 0,
  '<': (order: number): boolean => order < 0,
  '<=': (order: number): boolean => order <= 0,
  '>': (order: number): boolean => order > 0,
  '>=': (order: number): boolean => order >= 0,
} as const;

const comparison = (operator: keyof typeof COMPARISON, left: Value, right: Value): Value => (left === NULL || right === NULL ? NULL : COMPARISON[operator](compared(left, right)));

/** AND and OR, three-valued: a false for AND, or a true for OR, decides; otherwise NULL is unknown. */
const logical = (operator: 'AND' | 'OR', left: Value, right: Value): Value => {
  const deciding = operator === 'OR';
  if (left === deciding || right === deciding) {
    return deciding;
  }
  return left === NULL || right === NULL ? NULL : !deciding;
};

/** NOT, three-valued: NULL stays unknown. */
const negated = (operand: Value): Evaluated<Value> => {
  switch (typeof operand) {
    case 'boolean':
      return ok(!operand);
    case 'symbol':
      return ok(NULL);
    case 'number':
    case 'bigint':
    case 'string':
      return unsupported(`NOT of a ${typeof operand}`);
  }
};

const binaryOf = (operator: BinaryOperator, left: Value, right: Value, type: DuckType): Evaluated<Value> => {
  switch (operator) {
    case '+':
    case '-':
    case '*':
      return arithmetic(operator, left, right, type);
    case '/':
    case '//':
    case '%':
      return unsupported(`the operator ${operator}`);
    case '=':
    case '<>':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return ok(comparison(operator, left, right));
    case 'AND':
    case 'OR':
      return ok(logical(operator, left, right));
  }
};

/** The values an aggregate reads, NULLs skipped. */
const nonNull = (values: readonly Value[]): readonly Exclude<Value, Null>[] => values.flatMap((value) => (value === NULL ? [] : [value]));

/** A sum, in the rows' order: a DOUBLE as JavaScript adds, a HUGEINT exactly. */
const sumOf = (values: readonly Exclude<Value, Null>[], type: DuckType): Evaluated<Value> => {
  switch (typeKey(type)) {
    case 'DOUBLE':
      return ok(values.reduce<number>((total, value) => total + Number(value), 0));
    case 'HUGEINT':
      return ok(values.reduce<bigint>((total, value) => total + BigInt(Number(value)), 0n));
    default:
      return unsupported(`a sum giving ${typeKey(type)}`);
  }
};

const aggregateOf = (aggregate: AggregateFunction, values: readonly Value[], type: DuckType): Evaluated<Value> => {
  const present = nonNull(values);
  const gathered = gather(present);
  switch (gathered.gathered) {
    case 'none':
      switch (aggregate) {
        case 'count':
          return ok(0n);
        case 'sum':
        case 'avg':
        case 'min':
        case 'max':
          return ok(NULL);
      }
    case 'some':
      switch (aggregate) {
        case 'count':
          return ok(BigInt(present.length));
        case 'sum':
          return sumOf(present, type);
        case 'avg':
          return map(sumOf(present, { type: 'scalar', kind: 'DOUBLE' }), (total) => Number(total) / present.length);
        case 'min':
          return ok(gathered.items.rest.reduce((least, value) => (compared(value, least) < 0 ? value : least), gathered.items.first));
        case 'max':
          return ok(gathered.items.rest.reduce((most, value) => (compared(value, most) > 0 ? value : most), gathered.items.first));
      }
  }
};

/** An expression's value where it is evaluated. */
const valueOf = (expr: AnyExpr, at: At): Evaluated<Value> => {
  const node = expr.node;
  switch (node.node) {
    case 'column':
      switch (at.at) {
        case 'row':
          return cellOf(at.row, node.name);
        case 'group':
          return unsupported(`the column ${node.name} outside an aggregate`);
      }
    case 'key':
      switch (at.at) {
        case 'row':
          return unsupported(`the key ${node.name} outside its grouping`);
        case 'group':
          return cellOf(at.keys, node.name);
      }
    case 'param':
      return paramOf(node.param);
    case 'binary':
      return andThen(valueOf(node.left, at), (left) => andThen(valueOf(node.right, at), (right) => binaryOf(node.operator, left, right, expr.column.type)));
    case 'not':
      return andThen(valueOf(node.operand, at), negated);
    case 'is-null':
      return map(valueOf(node.operand, at), (operand) => operand === NULL);
    case 'is-not-null':
      return map(valueOf(node.operand, at), (operand) => operand !== NULL);
    case 'cast':
    case 'try-cast':
      return typeKey(node.operand.column.type) === typeKey(node.type) ? valueOf(node.operand, at) : unsupported(`a cast from ${typeKey(node.operand.column.type)} to ${typeKey(node.type)}`);
    case 'coalesce':
      return node.operands.rest.reduce<Evaluated<Value>>((sofar, operand) => andThen(sofar, (value) => (value === NULL ? valueOf(operand, at) : ok(value))), valueOf(node.operands.first, at));
    case 'count-rows':
      switch (at.at) {
        case 'row':
          return unsupported('count(*) outside its grouping');
        case 'group':
          return ok(BigInt(at.rows.length));
      }
    case 'aggregate':
      switch (at.at) {
        case 'row':
          return unsupported(`${node.function} outside its grouping`);
        case 'group':
          return andThen(all(at.rows.map((row) => valueOf(node.argument, { at: 'row', row }))), (values) => aggregateOf(node.function, values, expr.column.type));
      }
  }
};

/** A value, by the name of the column it is in. */
interface Named {
  readonly name: string;
  readonly value: Value;
}

const rowOfNamed = (cells: readonly Named[]): Row => new Map(cells.map((cell) => [cell.name, cell.value]));

/** A row of named values, in the order of the items that compute them. */
const rowFrom = (items: readonly Item[], at: At): Evaluated<Row> => map(all(items.map((item) => map(valueOf(item.expr, at), (value): Named => ({ name: item.name, value })))), rowOfNamed);

/** A table's row as its source declares it: the declared columns, in the declared order. */
const sourceRow = (row: Row, columns: readonly SourceColumn[]): Evaluated<Row> =>
  map(all(columns.map((column) => map(cellOf(row, column.name), (value): Named => ({ name: column.name, value })))), rowOfNamed);

/** A value as `JSON.stringify` writes DuckDB's JSON for it: an integer of 64 or 128 bits as a string of its digits. */
const valueText = (value: Value): string => {
  switch (typeof value) {
    case 'number':
    case 'string':
      return JSON.stringify(value);
    case 'bigint':
      return JSON.stringify(String(value));
    case 'boolean':
      return String(value);
    case 'symbol':
      return 'null';
  }
};

/** A row as text, as `JSON.stringify` writes DuckDB's JSON for it; rows with equal values have equal text. */
const rowText = (row: Row): string => `[${[...row.values()].map(valueText).join(',')}]`;

/** One group of rows, and the values of its keys. */
interface Grouped {
  readonly rows: readonly Row[];
  readonly keys: Row;
}

/** A row, with the values of a grouping's keys on it. */
interface Keyed {
  readonly row: Row;
  readonly keys: Row;
}

/** The groups of keyed rows: with no keys, one group of every row, even of none; otherwise one for each distinct row of key values. */
const groupsOf = (keyed: readonly Keyed[], keyless: boolean): readonly Grouped[] =>
  keyless
    ? [{ rows: keyed.map((each) => each.row), keys: new Map() }]
    : [...Map.groupBy(keyed, (each) => rowText(each.keys)).values()].flatMap((members): readonly Grouped[] => {
        const gathered = gather(members);
        switch (gathered.gathered) {
          case 'none':
            return [];
          case 'some':
            return [{ rows: members.map((each) => each.row), keys: gathered.items.first.keys }];
        }
      });

const grouping = (rows: readonly Row[], keys: readonly Item[], items: readonly Item[]): Evaluated<readonly Row[]> =>
  andThen(all(rows.map((row) => map(rowFrom(keys, { at: 'row', row }), (values): Keyed => ({ row, keys: values })))), (keyed) =>
    all(groupsOf(keyed, keys.length === 0).map((group) => rowFrom(items, { at: 'group', rows: group.rows, keys: group.keys }))),
  );

/** How two values of one key compare in its order: its direction, and where its NULLs go. */
const orderOf = (key: OrderNode, left: Value, right: Value): number => {
  const nullsFirst = key.nulls === 'NULLS FIRST';
  if (left === NULL || right === NULL) {
    return left === right ? 0 : (left === NULL) === nullsFirst ? -1 : 1;
  }
  return compared(left, right) * (key.direction === 'DESC' ? -1 : 1);
};

/** A row, and its value of one key or one predicate. */
interface Valued {
  readonly row: Row;
  readonly value: Value;
}

/** Each row with an expression's value on it. */
const valuedRows = (rows: readonly Row[], expr: AnyExpr): Evaluated<readonly Valued[]> => all(rows.map((row) => map(valueOf(expr, { at: 'row', row }), (value): Valued => ({ row, value }))));

/** Rows sorted by one key, stably, so that sorting by each key from the last to the first sorts by them all. */
const sortedByKey = (rows: readonly Row[], key: OrderNode): Evaluated<readonly Row[]> =>
  map(valuedRows(rows, key.expr), (valued) => valued.toSorted((left, right) => orderOf(key, left.value, right.value)).map((each) => each.row));

/** The first rows a limit keeps, counted off in a fold. */
interface Counted {
  readonly kept: readonly Row[];
  readonly left: bigint;
}

const limited = (rows: readonly Row[], limit: Limit): readonly Row[] => {
  switch (limit.limit) {
    case 'none':
      return rows;
    case 'first':
      return rows.reduce<Counted>((sofar, row) => (sofar.left > 0n ? { kept: [...sofar.kept, row], left: sofar.left - 1n } : sofar), { kept: [], left: limit.count.value }).kept;
  }
};

const orderedRows = (plan: OrderedPlan, tables: readonly Table[]): Evaluated<readonly Row[]> =>
  andThen(relationRows(insideLets(plan.lets, plan.from), tables), (rows) =>
    map(
      itemsOf(plan.keys)
        .toReversed()
        .reduce<Evaluated<readonly Row[]>>((sorted, key) => andThen(sorted, (each) => sortedByKey(each, key)), ok(rows)),
      (sorted) => limited(sorted, plan.limit),
    ),
  );

const tableRows = (name: string, columns: readonly SourceColumn[], tables: readonly Table[]): Evaluated<readonly Row[]> => {
  const table = gather(tables.filter((each) => each.name === name));
  switch (table.gathered) {
    case 'none':
      return unsupported(`the table ${name}`);
    case 'some':
      return all(table.items.first.rows.map((row) => sourceRow(row, columns)));
  }
};

const relationRows = (node: RelNode, tables: readonly Table[]): Evaluated<readonly Row[]> => {
  switch (node.rel) {
    case 'source': {
      const origin = node.source.origin;
      switch (origin.origin) {
        case 'table':
          return tableRows(itemsOf(origin.name).join('.'), node.source.columns, tables);
        case 'unverified':
          return unsupported('a raw source');
      }
    }
    case 'cte':
      return relationRows(node.frame.definition, tables);
    case 'let':
      return relationRows(node.body, tables);
    case 'where':
      return andThen(relationRows(node.from, tables), (rows) => map(valuedRows(rows, node.predicate), (tested) => tested.filter((each) => each.value === true).map((each) => each.row)));
    case 'select':
      return andThen(relationRows(node.from, tables), (rows) => all(rows.map((row) => rowFrom(node.items, { at: 'row', row }))));
    case 'group':
      return andThen(relationRows(node.from, tables), (rows) => grouping(rows, node.keys, node.items));
    case 'first-rows':
      return orderedRows(node.plan, tables);
  }
};

/** A query's rows, each as text, in its order where it has one; or why there are none. */
export const evaluate = <S extends Schema, O extends Order, E extends Effect>(query: Query<S, never, O, E>, tables: readonly Table[]): Evaluated<readonly string[]> => {
  const plans: { readonly [K in Order]: (plan: PlanOf[K]) => Evaluated<readonly Row[]> } = {
    unordered: (plan) => relationRows(plan, tables),
    ordered: (plan) => orderedRows(plan, tables),
    limited: (plan) => orderedRows(plan, tables),
  };
  return map(plans[query.order](query.plan), (rows) => rows.map(rowText));
};
