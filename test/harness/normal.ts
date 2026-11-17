/**
 * The normal form of ARCHITECTURE.md, section 7, checked on a compiled query: what the pipeline made of it (the
 * program reification built, the tree the lowering built, and the text the printer wrote), clause by clause, apart
 * from the code meant to meet each clause. The block algebra's rules are applied again here, to the tree, and DuckDB
 * parses the text.
 *
 * - Every binding of the program is read.
 * - Every WITH entry is read at least twice.
 * - An entry is MATERIALIZED exactly where its relation is not determined, and never NOT MATERIALIZED.
 * - No SELECT reads, as its subquery, a SELECT it could have fused with under the block algebra.
 * - No expression is computed twice in one SELECT, unless every copy of it is behind a guard: an operand of
 *   COALESCE after the first, or a branch of CASE. The check sees no types, so it cannot tell whether such an
 *   expression can fail, which alone lets it stay; `lower.test.ts` pins that one which cannot fail is computed once
 *   even there.
 * - The text parses, under `json_serialize_sql(sql, skip_default := true)`, to exactly the tree the lowering built,
 *   each parameter as its number and `named_param_map` as a set. A tree that reads SQL a caller wrote prints that
 *   SQL in place of a table's name, so its text is not held to its tree.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { ALIASES, FUNCTIONS } from '../../src/ast/aggregate_functions.generated.ts';
import type { Schema } from '../../src/ast/expr.ts';
import type { Order, Query } from '../../src/ast/relation.ts';
import { print } from '../../src/emit/print.ts';
import {
  writeParsedExpression,
  type ColumnRefExpression,
  type CommonTableExpressionInfo,
  type CTEMaterialize,
  type Entry,
  type Nullable,
  type ParsedExpression,
  type QueryNode,
  type ResultModifier,
  type SelectNode,
  type SelectStatement,
  type SubqueryExpression,
  type TableRef,
} from '../../src/emit/sql_ast.generated.ts';
import type { Determinism, Program, RelationBinding } from '../../src/ir/ir.ts';
import { lower } from '../../src/ir/lower.ts';
import { reify } from '../../src/ir/reify.ts';
import type { Effect } from '../../src/types/axes.ts';
import { gather } from '../../src/types/result.ts';
import { answer, comparable, PARSED, statements } from './sql_ast_corpus.ts';

/** A clause of the normal form a compiled query breaks, and where. */
export type NormalIssue =
  | { readonly clause: 'unlowered'; readonly issues: string }
  | { readonly clause: 'unprinted'; readonly reasons: readonly string[] }
  | { readonly clause: 'unread-binding'; readonly binding: string }
  | { readonly clause: 'entry-read-once'; readonly entry: string; readonly reads: number }
  | { readonly clause: 'entry-without-relation'; readonly entry: string }
  | { readonly clause: 'materialized'; readonly entry: string; readonly materialized: CTEMaterialize; readonly determinism: Determinism }
  | { readonly clause: 'would-fuse'; readonly select: string }
  | { readonly clause: 'computed-twice'; readonly expression: string; readonly select: string }
  | { readonly clause: 'parses-otherwise'; readonly built: string; readonly parsed: string };

type Seen<V> = { readonly seen: 'yes'; readonly value: V } | { readonly seen: 'no' };

const seenIn = <K, V>(map: ReadonlyMap<K, V>, key: K): Seen<V> => {
  const value = map.get(key);
  return value === undefined ? { seen: 'no' } : { seen: 'yes', value };
};

const presentIn = <T>(member: Nullable<T>): readonly T[] => {
  switch (member.present) {
    case 'no':
      return [];
    case 'yes':
      return [member.value];
  }
};

/** An expression's key: the JSON DuckDB writes for it under no alias, which every copy of one computation shares. */
const keyOf = (expression: ParsedExpression): string => writeParsedExpression({ ...expression, alias: '' });

/** The left operand of an ANY subquery, the one expression a subquery expression holds. */
const subqueryChildOf = (expression: SubqueryExpression): readonly ParsedExpression[] => {
  switch (expression.subquery_type) {
    case 'ANY':
      return [expression.child];
    case 'SCALAR':
    case 'EXISTS':
    case 'NOT_EXISTS':
      return [];
  }
};

/** The expressions an expression is computed from. */
const childrenOf = (expression: ParsedExpression): readonly ParsedExpression[] => {
  switch (expression.class) {
    case 'BETWEEN':
      return [expression.input, expression.lower, expression.upper];
    case 'CASE':
      return [...expression.case_checks.flatMap((check) => [check.when_expr, check.then_expr]), expression.else_expr];
    case 'CAST':
      return [expression.child, expression.type_expr];
    case 'COLLATE':
      return [expression.child];
    case 'COMPARISON':
      return [expression.left, expression.right];
    case 'CONJUNCTION':
    case 'OPERATOR':
      return expression.children;
    case 'FUNCTION':
      return [...expression.arguments.map((argument) => argument.expression), ...presentIn(expression.filter), ...expression.order_bys.orders.map((order) => order.expression)];
    case 'LAMBDA':
      return [expression.lhs, expression.expr];
    case 'STAR':
      return presentIn(expression.expr);
    case 'SUBQUERY':
      return subqueryChildOf(expression);
    case 'TYPE':
      return expression.children;
    case 'WINDOW':
      return [
        ...expression.arguments.map((argument) => argument.expression),
        ...expression.partitions,
        ...expression.orders.map((order) => order.expression),
        ...expression.arg_orders.map((order) => order.expression),
        ...presentIn(expression.start_expr),
        ...presentIn(expression.end_expr),
        ...presentIn(expression.filter_expr),
      ];
    case 'COLUMN_REF':
    case 'CONSTANT':
    case 'DEFAULT':
    case 'PARAMETER':
    case 'POSITIONAL_REFERENCE':
      return [];
  }
};

/** Whether an expression computes nothing: a column, a value, a parameter, a `*`, or a type. */
const isTrivial = (expression: ParsedExpression): boolean => {
  switch (expression.class) {
    case 'COLUMN_REF':
    case 'CONSTANT':
    case 'DEFAULT':
    case 'PARAMETER':
    case 'POSITIONAL_REFERENCE':
    case 'STAR':
    case 'TYPE':
      return true;
    case 'BETWEEN':
    case 'CASE':
    case 'CAST':
    case 'COLLATE':
    case 'COMPARISON':
    case 'CONJUNCTION':
    case 'FUNCTION':
    case 'LAMBDA':
    case 'OPERATOR':
    case 'SUBQUERY':
    case 'WINDOW':
      return false;
  }
};

const modifierExpressionsOf = (modifier: ResultModifier): readonly ParsedExpression[] => {
  switch (modifier.type) {
    case 'ORDER_MODIFIER':
      return modifier.orders.map((order) => order.expression);
    case 'LIMIT_MODIFIER':
      return [...presentIn(modifier.limit), ...presentIn(modifier.offset)];
    case 'DISTINCT_MODIFIER':
      return modifier.distinct_on_targets;
  }
};

/** Every expression of a SELECT's clauses. */
const clausesOf = (node: SelectNode): readonly ParsedExpression[] => [
  ...node.select_list,
  ...presentIn(node.where_clause),
  ...node.group_expressions,
  ...presentIn(node.having),
  ...presentIn(node.qualify),
  ...node.modifiers.flatMap(modifierExpressionsOf),
];

/** What a statement holds, found in one walk: its SELECTs, its WITH entries, and each table it reads by name, as the JSON of its path. */
interface Held {
  readonly selects: readonly SelectNode[];
  readonly entries: readonly Entry<CommonTableExpressionInfo>[];
  readonly tables: readonly string[];
}

const heldIn = (statement: SelectStatement): Held => {
  const selects: SelectNode[] = [];
  const entries: Entry<CommonTableExpressionInfo>[] = [];
  const tables: string[] = [];
  const queryNode = (node: QueryNode): void => {
    for (const entry of node.cte_map.map) {
      entries.push(entry);
      queryNode(entry.value.query_node);
    }
    switch (node.type) {
      case 'SELECT_NODE':
        selects.push(node);
        tableRef(node.from_table);
        for (const each of clausesOf(node)) {
          expression(each);
        }
        break;
      case 'SET_OPERATION_NODE':
        for (const child of node.children) {
          queryNode(child);
        }
        break;
      case 'RECURSIVE_CTE_NODE':
        queryNode(node.left);
        queryNode(node.right);
        break;
    }
  };
  const tableRef = (ref: TableRef): void => {
    switch (ref.type) {
      case 'BASE_TABLE':
        tables.push(JSON.stringify(ref.qualified_name.path));
        break;
      case 'SUBQUERY':
        queryNode(ref.subquery.node);
        break;
      case 'JOIN':
        tableRef(ref.left);
        tableRef(ref.right);
        for (const each of presentIn(ref.condition)) {
          expression(each);
        }
        break;
      case 'TABLE_FUNCTION':
        expression(ref.function);
        break;
      case 'EXPRESSION_LIST':
        for (const each of ref.values.flat()) {
          expression(each);
        }
        break;
      case 'EMPTY':
        break;
    }
  };
  const expression = (each: ParsedExpression): void => {
    if (each.class === 'SUBQUERY') {
      queryNode(each.subquery.node);
    }
    for (const child of childrenOf(each)) {
      expression(child);
    }
  };
  queryNode(statement.node);
  return { selects, entries, tables };
};

/** A SELECT, as text, to say where an issue is. */
const textOf = (node: SelectNode): string => {
  const printed = print({ node, named_param_map: [] }, new Map());
  switch (printed.printed) {
    case 'sql':
      return printed.sql;
    case 'no-sql':
      return printed.reasons.join('; ');
  }
};

const unreadIn = (program: Program): readonly NormalIssue[] =>
  [...program.relations, ...program.expressions].filter((binding) => binding.uses === 0).map((binding): NormalIssue => ({ clause: 'unread-binding', binding: binding.name }));

/** Whether an entry is MATERIALIZED exactly where its relation is not determined. */
const materializedRight = (materialized: CTEMaterialize, determinism: Determinism): boolean => {
  switch (materialized) {
    case 'CTE_MATERIALIZE_ALWAYS':
      return determinism === 'nondeterministic';
    case 'CTE_MATERIALIZE_DEFAULT':
      return determinism === 'deterministic';
    case 'CTE_MATERIALIZE_NEVER':
      return false;
  }
};

const materializedIssues = (entry: Entry<CommonTableExpressionInfo>, relations: ReadonlyMap<string, RelationBinding>): readonly NormalIssue[] => {
  const relation = seenIn(relations, entry.key);
  switch (relation.seen) {
    case 'no':
      return [{ clause: 'entry-without-relation', entry: entry.key }];
    case 'yes':
      return materializedRight(entry.value.materialized, relation.value.determinism)
        ? []
        : [{ clause: 'materialized', entry: entry.key, materialized: entry.value.materialized, determinism: relation.value.determinism }];
  }
};

/** How many times a statement reads an entry, by the JSON of the one-part name it reads it by. */
const readsOfEntry = (reads: ReadonlyMap<string, readonly string[]>, entry: string): number => {
  const read = seenIn(reads, JSON.stringify([entry]));
  switch (read.seen) {
    case 'yes':
      return read.value.length;
    case 'no':
      return 0;
  }
};

const entryIssues = (held: Held, program: Program): readonly NormalIssue[] => {
  const relations = new Map(program.relations.map((binding): readonly [string, RelationBinding] => [binding.name, binding]));
  const reads = Map.groupBy(held.tables, (table) => table);
  return held.entries.flatMap((entry): readonly NormalIssue[] => {
    const count = readsOfEntry(reads, entry.key);
    return [...(count < 2 ? [{ clause: 'entry-read-once', entry: entry.key, reads: count } satisfies NormalIssue] : []), ...materializedIssues(entry, relations)];
  });
};

/** What copying a SELECT's output column costs: nothing for a column, a parameter or a value, or in a grouped SELECT a key or an aggregate, which DuckDB binds each copy of to its one value; a computation otherwise. */
type Kind = 'column' | 'parameter' | 'bound' | 'computed';

/** An output column of a SELECT: its name, and what copying it costs. */
interface Output {
  readonly name: string;
  readonly kind: Kind;
}

const AGGREGATE_NAMES: ReadonlySet<string> = new Set([...Object.keys(FUNCTIONS), ...Object.keys(ALIASES)]);

const isAggregate = (expression: ParsedExpression): boolean =>
  expression.class === 'FUNCTION' && expression.qualified_name.path.length === 1 && expression.qualified_name.path.every((name) => AGGREGATE_NAMES.has(name));

const isGrouped = (node: SelectNode): boolean => node.group_sets.length > 0 || node.group_expressions.length > 0;

const hasModifier = (node: SelectNode, type: ResultModifier['type']): boolean => node.modifiers.some((modifier) => modifier.type === type);

const holdsWindow = (expression: ParsedExpression): boolean => expression.class === 'WINDOW' || childrenOf(expression).some(holdsWindow);

const kindOf = (grouped: boolean, keys: ReadonlySet<string>, item: ParsedExpression): Kind =>
  item.class === 'COLUMN_REF' ? 'column' : item.class === 'PARAMETER' || item.class === 'CONSTANT' ? 'parameter' : grouped && (keys.has(keyOf(item)) || isAggregate(item)) ? 'bound' : 'computed';

/** The SELECT a table reference reads as its subquery, where it reads one. */
const subqueryOf = (ref: TableRef): readonly SelectNode[] => {
  switch (ref.type) {
    case 'SUBQUERY':
      return selectOf(ref.subquery.node);
    case 'BASE_TABLE':
    case 'EMPTY':
    case 'EXPRESSION_LIST':
    case 'JOIN':
    case 'TABLE_FUNCTION':
      return [];
  }
};

const selectOf = (node: QueryNode): readonly SelectNode[] => {
  switch (node.type) {
    case 'SELECT_NODE':
      return [node];
    case 'SET_OPERATION_NODE':
    case 'RECURSIVE_CTE_NODE':
      return [];
  }
};

/** A SELECT's output columns, in order: a `*` passes on each output of its subquery as a copy. */
const outputsOf = (node: SelectNode): readonly Output[] => {
  const grouped = isGrouped(node);
  const keys = new Set(node.group_expressions.map(keyOf));
  return node.select_list.flatMap((item): readonly Output[] =>
    item.class === 'STAR' ? subqueryOf(node.from_table).flatMap((below) => outputsOf(below).map((output): Output => ({ name: output.name, kind: 'column' }))) : [{ name: item.alias, kind: kindOf(grouped, keys, item) }],
  );
};

/** What copying a name from the subquery costs, where the subquery outputs it; a name it does not output is not below. */
const kindIn = (kinds: ReadonlyMap<string, Kind>, name: string): Kind | 'not-below' => {
  const kind = seenIn(kinds, name);
  switch (kind.seen) {
    case 'yes':
      return kind.value;
    case 'no':
      return 'not-below';
  }
};

/** The name a column reference reads from the subquery read as `alias`: qualified by the alias, or alone. */
const namesReadBy = (reference: ColumnRefExpression, alias: string): readonly string[] => {
  const parts = gather(reference.column_names);
  switch (parts.gathered) {
    case 'none':
      return [];
    case 'some': {
      const rest = gather(parts.items.rest);
      switch (rest.gathered) {
        case 'none':
          return [parts.items.first];
        case 'some':
          return parts.items.first === alias && rest.items.rest.length === 0 ? [rest.items.first] : [];
      }
    }
  }
};

/**
 * The outputs of the subquery read as `alias` that some expressions copy, once for each copy: by a column reference,
 * or all of them by `*`. Copies of the keys and aggregates `bound` holds are DuckDB's own, and copy nothing again.
 */
const readsOf = (expressions: readonly ParsedExpression[], alias: string, below: readonly Output[], bound: ReadonlySet<string>): readonly string[] => {
  const reads: string[] = [];
  const walk = (expression: ParsedExpression): void => {
    if (bound.size > 0 && bound.has(keyOf(expression))) {
      return;
    }
    if (expression.class === 'COLUMN_REF') {
      reads.push(...namesReadBy(expression, alias));
    } else if (expression.class === 'STAR') {
      reads.push(...below.map((output) => output.name));
    } else {
      for (const child of childrenOf(expression)) {
        walk(child);
      }
    }
  };
  for (const expression of expressions) {
    walk(expression);
  }
  return reads;
};

const NONE: ReadonlySet<string> = new Set();

/** The keys of an ORDER BY, and none of LIMIT or DISTINCT. */
const orderKeysOf = (modifier: ResultModifier): readonly ParsedExpression[] => {
  switch (modifier.type) {
    case 'ORDER_MODIFIER':
      return modifier.orders.map((order) => order.expression);
    case 'LIMIT_MODIFIER':
    case 'DISTINCT_MODIFIER':
      return [];
  }
};

/** The keys of a SELECT's ORDER BY, but those that name one of its own output columns, which copy nothing. */
const orderReadsOf = (node: SelectNode): readonly ParsedExpression[] => {
  const own = new Set(outputsOf(node).map((output) => output.name));
  return node.modifiers.flatMap(orderKeysOf).filter((key) => !(key.class === 'COLUMN_REF' && key.column_names.length === 1 && key.column_names.every((name) => own.has(name))));
};

/** The aggregates of some expressions, each once, outside one another. */
const aggregatesIn = (expressions: readonly ParsedExpression[]): readonly ParsedExpression[] => {
  const found = new Map<string, ParsedExpression>();
  const walk = (expression: ParsedExpression): void => {
    if (isAggregate(expression)) {
      found.set(keyOf(expression), expression);
    } else {
      for (const child of childrenOf(expression)) {
        walk(child);
      }
    }
  };
  for (const expression of expressions) {
    walk(expression);
  }
  return [...found.values()];
};

/** What a grouping copies of the subquery below it: its keys, its aggregates' arguments once each, and anything else outside its keys and aggregates. */
const groupingReadsOf = (outer: SelectNode, alias: string, below: readonly Output[]): readonly string[] => {
  const others = [...outer.select_list, ...presentIn(outer.having), ...presentIn(outer.qualify), ...orderReadsOf(outer)];
  const aggregates = aggregatesIn(others);
  const bound = new Set([...outer.group_expressions.map(keyOf), ...aggregates.map(keyOf)]);
  return [...readsOf(outer.group_expressions, alias, below, NONE), ...readsOf(aggregates.flatMap(childrenOf), alias, below, NONE), ...readsOf(others, alias, below, bound)];
};

/** Whether some reads copy a computed output twice. */
const copiesTwice = (reads: readonly string[], kinds: ReadonlyMap<string, Kind>): boolean =>
  [...Map.groupBy(reads, (name) => name)].some(([name, copies]) => copies.length > 1 && kindIn(kinds, name) === 'computed');

const copiesComputed = (reads: readonly string[], kinds: ReadonlyMap<string, Kind>): boolean => reads.some((name) => kindIn(kinds, name) === 'computed');

/** Whether a SELECT's outputs are exactly those of the subquery it reads, each copied under its own name. */
const passesThrough = (outer: SelectNode, alias: string, below: readonly Output[]): boolean =>
  JSON.stringify(outputsOf(outer).map((output) => output.name)) === JSON.stringify(below.map((output) => output.name)) &&
  outer.select_list.every((item) => item.class === 'STAR' || (item.class === 'COLUMN_REF' && JSON.stringify(namesReadBy(item, alias)) === JSON.stringify([item.alias])));

/** Whether a grouping's key would be a bare parameter or value once the SELECT below were fused into it, which GROUP BY refuses or reads as a position. */
const keyBecomesBare = (outer: SelectNode, alias: string, kinds: ReadonlyMap<string, Kind>): boolean =>
  outer.group_expressions.some((key) => key.class === 'COLUMN_REF' && namesReadBy(key, alias).some((name) => kindIn(kinds, name) === 'parameter'));

/**
 * Whether a SELECT could have been fused whole with the SELECT it reads as its subquery, by the block algebra: each
 * operator its clauses hold, in clause order, where the subquery allows it. Where one of them could not, the two
 * stay apart wherever the boundary falls between them.
 */
const fuses = (outer: SelectNode, inner: SelectNode, alias: string): boolean => {
  const below = outputsOf(inner);
  const kinds = new Map(below.map((output): readonly [string, Kind] => [output.name, output.kind]));
  const limited = hasModifier(inner, 'LIMIT_MODIFIER');
  const closed = limited || hasModifier(inner, 'DISTINCT_MODIFIER') || inner.select_list.some(holdsWindow);
  const filter = outer.where_clause.present === 'no' || (!closed && !copiesComputed(readsOf(presentIn(outer.where_clause), alias, below, NONE), kinds));
  const grouping = !isGrouped(outer) || (!closed && !isGrouped(inner) && !copiesTwice(groupingReadsOf(outer, alias, below), kinds) && !keyBecomesBare(outer, alias, kinds));
  const projection = isGrouped(outer) || passesThrough(outer, alias, below) || (!limited && !copiesTwice(readsOf([...outer.select_list, ...orderReadsOf(outer)], alias, below, NONE), kinds));
  const order = outer.modifiers.length === 0 || (!limited && !copiesComputed(readsOf(orderReadsOf(outer), alias, below, NONE), kinds));
  return filter && grouping && projection && order;
};

const fusionIssues = (selects: readonly SelectNode[]): readonly NormalIssue[] =>
  selects.flatMap((outer) => subqueryOf(outer.from_table).flatMap((inner): readonly NormalIssue[] => (fuses(outer, inner, outer.from_table.alias) ? [{ clause: 'would-fuse', select: textOf(outer) }] : [])));

/** One place a SELECT computes an expression, and whether it is behind a guard there. */
interface Copy {
  readonly key: string;
  readonly guarded: boolean;
}

/**
 * Each place a SELECT computes something. A grouped SELECT computes each key once, in GROUP BY, and each aggregate
 * once whatever copies of it its clauses hold, so a copy of either computes nothing and is not walked into.
 */
const copiesIn = (node: SelectNode): readonly Copy[] => {
  const copies: Copy[] = [];
  const grouped = isGrouped(node);
  const others = [...node.select_list, ...presentIn(node.having), ...presentIn(node.qualify), ...node.modifiers.flatMap(modifierExpressionsOf)];
  const aggregates = grouped ? aggregatesIn(others) : [];
  const bound = new Set([...node.group_expressions.map(keyOf), ...aggregates.map(keyOf)]);
  const walk = (expression: ParsedExpression, guarded: boolean, stops: ReadonlySet<string>): void => {
    if (stops.size > 0 && stops.has(keyOf(expression))) {
      return;
    }
    if (!isTrivial(expression)) {
      copies.push({ key: keyOf(expression), guarded });
    }
    if (expression.class === 'OPERATOR' && expression.type === 'OPERATOR_COALESCE') {
      const operands = gather(expression.children);
      switch (operands.gathered) {
        case 'none':
          break;
        case 'some':
          walk(operands.items.first, guarded, stops);
          for (const operand of operands.items.rest) {
            walk(operand, true, stops);
          }
          break;
      }
    } else if (expression.class === 'CASE') {
      for (const check of expression.case_checks) {
        walk(check.when_expr, guarded, stops);
        walk(check.then_expr, true, stops);
      }
      walk(expression.else_expr, true, stops);
    } else {
      for (const child of childrenOf(expression)) {
        walk(child, guarded, stops);
      }
    }
  };
  for (const each of [...presentIn(node.where_clause), ...node.group_expressions]) {
    walk(each, false, NONE);
  }
  for (const aggregate of aggregates) {
    for (const argument of childrenOf(aggregate)) {
      walk(argument, false, NONE);
    }
  }
  for (const each of others) {
    walk(each, false, grouped ? bound : NONE);
  }
  return copies;
};

const twiceIssues = (selects: readonly SelectNode[]): readonly NormalIssue[] =>
  selects.flatMap((node) =>
    [...Map.groupBy(copiesIn(node), (copy) => copy.key)].flatMap(([key, copies]): readonly NormalIssue[] =>
      copies.length > 1 && copies.some((copy) => !copy.guarded) ? [{ clause: 'computed-twice', expression: key, select: textOf(node) }] : [],
    ),
  );

const IDENTIFIER = /"identifier":"((?:[^"\\]|\\.)*)"/gu;

/** Whether the text parses to the tree the lowering built, its parameters numbered as the printer numbered them. */
const parsesIssues = async (connection: DuckDBConnection, statement: SelectStatement, parameters: readonly string[], sql: string): Promise<readonly NormalIssue[]> => {
  const numbers = new Map<string, number>();
  for (const identifier of parameters) {
    numbers.set(identifier, numbers.size + 1);
  }
  const numbered = (written: string, identifier: string): string => {
    const number = seenIn(numbers, identifier);
    switch (number.seen) {
      case 'yes':
        return `"identifier":"${number.value}"`;
      case 'no':
        return written;
    }
  };
  const built = comparable(
    statements({ node: statement.node, named_param_map: [...numbers.values()].map((number): Entry<number> => ({ key: `${number}`, value: number })) }).replaceAll(IDENTIFIER, numbered),
  );
  const parsed = comparable(await answer(connection, PARSED, sql));
  return built === parsed ? [] : [{ clause: 'parses-otherwise', built, parsed }];
};

/** Each clause of the normal form a query's compiled form breaks: none, for a query in normal form. */
export const normalIssues = async <S extends Schema, O extends Order, E extends Effect>(connection: DuckDBConnection, query: Query<S, never, O, E>): Promise<readonly NormalIssue[]> => {
  const program = reify(query);
  const lowered = lower(program);
  switch (lowered.result) {
    case 'failed':
      return [{ clause: 'unlowered', issues: JSON.stringify(lowered.issues) }];
    case 'ok': {
      const printed = print(lowered.value.statement, lowered.value.raw);
      switch (printed.printed) {
        case 'no-sql':
          return [{ clause: 'unprinted', reasons: printed.reasons }];
        case 'sql': {
          const held = heldIn(lowered.value.statement);
          const parses = lowered.value.raw.size === 0 ? await parsesIssues(connection, lowered.value.statement, printed.parameters, printed.sql) : [];
          return [...unreadIn(program), ...entryIssues(held, program), ...fusionIssues(held.selects), ...twiceIssues(held.selects), ...parses];
        }
      }
    }
  }
};
