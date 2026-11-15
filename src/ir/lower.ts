/**
 * Lowering: a program in A-normal form, into DuckDB 2.0's own parse tree (`src/emit/sql_ast.generated.ts`).
 * This lowering rewrites nothing. It is the IR's counterpart of `src/anf/compile.ts`: each relation binding is
 * one SELECT, bound in a WITH entry under the binding's name and reading the binding before it as `t`, and an
 * expression is written out in full wherever it is read. The passes of ARCHITECTURE.md, section 7, decide what
 * to fuse, share and materialize; this lowering is the baseline they are tested against.
 *
 * A parameter is DuckDB's VALUE_PARAMETER, its identifier naming the parameter it binds. A raw source
 * (`mallard/unsafe`) is a one-part BASE_TABLE named for the binding that reads it, which the printer writes as
 * the raw text in parentheses. A name the program reads and does not bind is an issue, not a guess: lowering
 * runs on verified programs, and says so when it is handed another.
 */
import type { Group } from '../ast/expr.ts';
import type { Limit, Origin, UnverifiedSql } from '../ast/relation.ts';
import type { AnyParam } from '../emit/param.ts';
import type { CommonTableExpressionInfo, Entry, FunctionExpression, OrderByNode, ParsedExpression, ResultModifier, SelectNode, SelectStatement, TableRef, TypeExpression } from '../emit/sql_ast.generated.ts';
import type { BinaryOperator } from '../ast/expr.ts';
import { SCALAR_SQL } from '../types/catalog.generated.ts';
import type { DuckType } from '../types/duck_type.ts';
import { all, andThen, failed, gather, itemsOf, map, ok, type Result } from '../types/result.ts';
import { atomsOfBody, atomsOfOperation, atomsOfRelation, type Atom, type ExpressionBinding, type ExpressionName, type NamedAtom, type Operation, type OrderAtom, type Program, type RelationBinding, type RelationName } from './ir.ts';

/** A name the program reads without binding it: lowering met a program the verifier would refuse. */
export type LowerIssue =
  | { readonly issue: 'unbound-relation'; readonly name: RelationName }
  | { readonly issue: 'unbound-expression'; readonly name: ExpressionName }
  | { readonly issue: 'unbound-key'; readonly key: string }
  | { readonly issue: 'unbound-parameter' }
  | { readonly issue: 'empty-output'; readonly at: RelationName };

/** A program lowered: DuckDB's tree, the parameter each identifier binds, and the raw sources it reads. */
export interface Lowered {
  readonly statement: SelectStatement;
  readonly params: ReadonlyMap<string, AnyParam>;
  readonly raw: ReadonlyMap<string, UnverifiedSql>;
}

/** What lowering reads by name: expressions, each grouping's keys, and each parameter's identifier. */
interface Lowering {
  readonly expressions: ReadonlyMap<ExpressionName, ExpressionBinding>;
  readonly keys: ReadonlyMap<Group, readonly NamedAtom[]>;
  readonly identifiers: ReadonlyMap<AnyParam, string>;
}

/** A name already bound, or not. */
type Seen<B> = { readonly seen: 'yes'; readonly binding: B } | { readonly seen: 'no' };

const seenIn = <K, B>(bindings: ReadonlyMap<K, B>, key: K): Seen<B> => {
  const binding = bindings.get(key);
  return binding === undefined ? { seen: 'no' } : { seen: 'yes', binding };
};

/** Every SELECT reads its one input as this alias. */
const ROW = 't';

const columnOf = (name: string): ParsedExpression => ({ class: 'COLUMN_REF', alias: '', column_names: [ROW, name] });

const aliased = (expression: ParsedExpression, alias: string): ParsedExpression => ({ ...expression, alias });

const functionCall = (name: string, args: readonly ParsedExpression[], isOperator: boolean): FunctionExpression => ({
  class: 'FUNCTION',
  alias: '',
  filter: { present: 'no' },
  order_bys: { type: 'ORDER_MODIFIER', orders: [] },
  distinct: false,
  is_operator: isOperator,
  export_state: false,
  arguments: args.map((expression) => ({ name: '', expression })),
  qualified_name: { path: [name] },
});

const integerConstant = (value: number): ParsedExpression => ({ class: 'CONSTANT', alias: '', literal: { kind: 'INTEGER', text: String(value) } });

const stringConstant = (text: string): ParsedExpression => ({ class: 'CONSTANT', alias: '', literal: { kind: 'STRING', text } });

const typeNamed = (name: string, children: readonly ParsedExpression[], alias: string): TypeExpression => ({ class: 'TYPE', alias, children, qualified_name: { path: [name] } });

/** A type as DuckDB's parser writes it in a cast: nested types by their element, field and member types, each field and member named by its alias. */
const typeExpression = (type: DuckType, alias: string): TypeExpression => {
  switch (type.type) {
    case 'scalar':
      return typeNamed(SCALAR_SQL[type.kind], [], alias);
    case 'decimal':
      return typeNamed('DECIMAL', [integerConstant(type.precision), integerConstant(type.scale)], alias);
    case 'enum':
      return typeNamed('ENUM', itemsOf(type.members).map((member) => stringConstant(member)), alias);
    case 'json':
      return typeNamed('JSON', [], alias);
    case 'geometry': {
      const crs = type.crs;
      switch (crs.crs) {
        case 'none':
          return typeNamed('GEOMETRY', [], alias);
        case 'named':
          return typeNamed('GEOMETRY', [stringConstant(crs.name)], alias);
      }
    }
    case 'list':
      return typeNamed('list', [typeExpression(type.element.type, '')], alias);
    case 'array':
      return typeNamed('array', [typeExpression(type.element.type, ''), integerConstant(type.length)], alias);
    case 'struct':
      return typeNamed('STRUCT', type.fields.map((field) => typeExpression(field.child.type, field.name)), alias);
    case 'map':
      return typeNamed('MAP', [typeExpression(type.key, ''), typeExpression(type.value.type, '')], alias);
    case 'union':
      return typeNamed('UNION', itemsOf(type.members).map((member) => typeExpression(member.child.type, member.tag)), alias);
    case 'tuple':
      return typeNamed('TUPLE', type.items.map((item) => typeExpression(item.type, '')), alias);
  }
};

const COMPARISONS = {
  '=': 'COMPARE_EQUAL',
  '<>': 'COMPARE_NOTEQUAL',
  '<': 'COMPARE_LESSTHAN',
  '<=': 'COMPARE_LESSTHANOREQUALTO',
  '>': 'COMPARE_GREATERTHAN',
  '>=': 'COMPARE_GREATERTHANOREQUALTO',
} as const;

/** Arithmetic is a function DuckDB calls an operator; a comparison and a conjunction are their own classes. */
const binaryExpression = (operator: BinaryOperator, left: ParsedExpression, right: ParsedExpression): ParsedExpression => {
  switch (operator) {
    case '+':
    case '-':
    case '*':
    case '/':
    case '//':
    case '%':
      return functionCall(operator, [left, right], true);
    case '=':
    case '<>':
    case '<':
    case '<=':
    case '>':
    case '>=':
      return { class: 'COMPARISON', type: COMPARISONS[operator], alias: '', left, right };
    case 'AND':
      return { class: 'CONJUNCTION', type: 'CONJUNCTION_AND', alias: '', children: [left, right] };
    case 'OR':
      return { class: 'CONJUNCTION', type: 'CONJUNCTION_OR', alias: '', children: [left, right] };
  }
};

const parameterOf = (param: AnyParam, lowering: Lowering): Result<ParsedExpression, LowerIssue> => {
  const seen = seenIn(lowering.identifiers, param);
  switch (seen.seen) {
    case 'no':
      return failed({ issue: 'unbound-parameter' });
    case 'yes':
      return ok({ class: 'PARAMETER', alias: '', identifier: seen.binding });
  }
};

/** A group key, as the row expression that computes it. */
const keyOf = (group: Group, key: string, lowering: Lowering): Result<ParsedExpression, LowerIssue> => {
  const seen = seenIn(lowering.keys, group);
  switch (seen.seen) {
    case 'no':
      return failed({ issue: 'unbound-key', key });
    case 'yes': {
      const named = gather(seen.binding.filter((each) => each.name === key));
      switch (named.gathered) {
        case 'none':
          return failed({ issue: 'unbound-key', key });
        case 'some':
          return atomExpression(named.items.first.value, lowering);
      }
    }
  }
};

const atomExpression = (atom: Atom, lowering: Lowering): Result<ParsedExpression, LowerIssue> => {
  switch (atom.atom) {
    case 'column':
      return ok(columnOf(atom.name));
    case 'key':
      return keyOf(atom.group, atom.name, lowering);
    case 'param':
      return parameterOf(atom.param, lowering);
    case 'expression': {
      const seen = seenIn(lowering.expressions, atom.name);
      switch (seen.seen) {
        case 'no':
          return failed({ issue: 'unbound-expression', name: atom.name });
        case 'yes':
          return operationExpression(seen.binding.operation, lowering);
      }
    }
  }
};

const operatorOf = (type: 'OPERATOR_NOT' | 'OPERATOR_IS_NULL' | 'OPERATOR_IS_NOT_NULL', operand: ParsedExpression): ParsedExpression => ({ class: 'OPERATOR', type, alias: '', children: [operand] });

const operationExpression = (operation: Operation, lowering: Lowering): Result<ParsedExpression, LowerIssue> => {
  switch (operation.op) {
    case 'binary':
      return andThen(atomExpression(operation.left, lowering), (left) => map(atomExpression(operation.right, lowering), (right) => binaryExpression(operation.operator, left, right)));
    case 'not':
      return map(atomExpression(operation.operand, lowering), (operand) => operatorOf('OPERATOR_NOT', operand));
    case 'is-null':
      return map(atomExpression(operation.operand, lowering), (operand) => operatorOf('OPERATOR_IS_NULL', operand));
    case 'is-not-null':
      return map(atomExpression(operation.operand, lowering), (operand) => operatorOf('OPERATOR_IS_NOT_NULL', operand));
    case 'cast':
      return map(atomExpression(operation.operand, lowering), (child): ParsedExpression => ({ class: 'CAST', alias: '', child, try_cast: false, type_expr: typeExpression(operation.type, '') }));
    case 'try-cast':
      return map(atomExpression(operation.operand, lowering), (child): ParsedExpression => ({ class: 'CAST', alias: '', child, try_cast: true, type_expr: typeExpression(operation.type, '') }));
    case 'coalesce':
      return andThen(atomExpression(operation.operands.first, lowering), (first) =>
        map(all(operation.operands.rest.map((atom) => atomExpression(atom, lowering))), (rest): ParsedExpression => ({ class: 'OPERATOR', type: 'OPERATOR_COALESCE', alias: '', children: [first, ...rest] })),
      );
    case 'count-rows':
      return ok(functionCall('count_star', [], false));
    case 'aggregate':
      return map(atomExpression(operation.argument, lowering), (argument) => functionCall(operation.function, [argument], false));
  }
};

/** A SELECT's list: each output column, under its name; DuckDB refuses an empty one, and so does this. */
const selectListOf = (items: readonly Result<ParsedExpression, LowerIssue>[], at: RelationName): Result<SelectNode['select_list'], LowerIssue> =>
  andThen(all(items), (expressions) => {
    const gathered = gather(expressions);
    switch (gathered.gathered) {
      case 'none':
        return failed({ issue: 'empty-output', at });
      case 'some':
        return ok([gathered.items.first, ...gathered.items.rest]);
    }
  });

const namedItems = (items: readonly NamedAtom[], lowering: Lowering): readonly Result<ParsedExpression, LowerIssue>[] =>
  items.map((item) => map(atomExpression(item.value, lowering), (expression) => aliased(expression, item.name)));

/** Each column of a relation's input, read through under its own name. */
const passedThrough = (binding: RelationBinding): readonly Result<ParsedExpression, LowerIssue>[] => binding.columns.map((output) => ok(aliased(columnOf(output.name), output.name)));

const tableNamed = (path: readonly string[]): TableRef => ({ type: 'BASE_TABLE', alias: ROW, column_name_alias: [], qualified_name: { path } });

/** The raw sources' placeholder names, each the name of the binding that reads it. */
const rawName = (binding: RelationName): string => `${binding}_raw`;

const originTable = (origin: Origin, binding: RelationName): TableRef => {
  switch (origin.origin) {
    case 'table':
      return tableNamed(itemsOf(origin.name));
    case 'unverified':
      return tableNamed([rawName(binding)]);
  }
};

const orderByNode = (key: OrderAtom, lowering: Lowering): Result<OrderByNode, LowerIssue> =>
  map(atomExpression(key.value, lowering), (expression) => ({ type: key.direction === 'ASC' ? 'ASCENDING' : 'DESCENDING', null_order: key.nulls, expression }));

const limitModifiers = (count: Limit, lowering: Lowering): Result<readonly ResultModifier[], LowerIssue> => {
  switch (count.limit) {
    case 'none':
      return ok([]);
    case 'first':
      return map(parameterOf(count.count, lowering), (limit): readonly ResultModifier[] => [{ type: 'LIMIT_MODIFIER', limit: { present: 'yes', value: limit }, offset: { present: 'no' }, limit_type: 'ROW_COUNT' }]);
  }
};

/** ORDER BY its keys, then LIMIT if it has one: the modifiers that close a SELECT. */
const orderModifiers = (keys: readonly OrderAtom[], count: Limit, lowering: Lowering): Result<readonly ResultModifier[], LowerIssue> =>
  andThen(all(keys.map((key) => orderByNode(key, lowering))), (orders) => map(limitModifiers(count, lowering), (limits): readonly ResultModifier[] => [{ type: 'ORDER_MODIFIER', orders }, ...limits]));

/** The parts of a SELECT that vary; the rest are DuckDB's defaults. */
interface Parts {
  readonly selectList: SelectNode['select_list'];
  readonly from: TableRef;
  readonly where: SelectNode['where_clause'];
  readonly groups: readonly ParsedExpression[];
  readonly modifiers: readonly ResultModifier[];
}

const selectNode = (parts: Parts, cteMap: readonly Entry<CommonTableExpressionInfo>[]): SelectNode => ({
  type: 'SELECT_NODE',
  modifiers: parts.modifiers,
  cte_map: { map: cteMap },
  select_list: parts.selectList,
  from_table: parts.from,
  where_clause: parts.where,
  group_expressions: parts.groups,
  group_sets: parts.groups.length === 0 ? [] : [parts.groups.reduce<readonly number[]>((indices) => [...indices, indices.length], [])],
  aggregate_handling: 'STANDARD_HANDLING',
  having: { present: 'no' },
  qualify: { present: 'no' },
});

const plain = (selectList: SelectNode['select_list'], from: TableRef): Parts => ({ selectList, from, where: { present: 'no' }, groups: [], modifiers: [] });

/** One relation binding, as the SELECT that computes it from the binding it reads. */
const relationParts = (binding: RelationBinding, lowering: Lowering): Result<Parts, LowerIssue> => {
  const operation = binding.operation;
  switch (operation.op) {
    case 'source':
      return map(selectListOf(passedThrough(binding), binding.name), (selectList) => plain(selectList, originTable(operation.source.origin, binding.name)));
    case 'where':
      return andThen(selectListOf(passedThrough(binding), binding.name), (selectList) =>
        map(atomExpression(operation.predicate, lowering), (predicate): Parts => ({ ...plain(selectList, tableNamed([operation.from])), where: { present: 'yes', value: predicate } })),
      );
    case 'select':
      return map(selectListOf(namedItems(operation.items, lowering), binding.name), (selectList) => plain(selectList, tableNamed([operation.from])));
    case 'group':
      return andThen(selectListOf(namedItems(operation.items, lowering), binding.name), (selectList) =>
        map(all(operation.keys.map((key) => atomExpression(key.value, lowering))), (groups): Parts => ({ ...plain(selectList, tableNamed([operation.from])), groups })),
      );
    case 'first-rows':
      return andThen(selectListOf(passedThrough(binding), binding.name), (selectList) =>
        map(orderModifiers(itemsOf(operation.keys), operation.count, lowering), (modifiers): Parts => ({ ...plain(selectList, tableNamed([operation.from])), modifiers })),
      );
  }
};

const cteEntry = (binding: RelationBinding, lowering: Lowering): Result<Entry<CommonTableExpressionInfo>, LowerIssue> =>
  map(relationParts(binding, lowering), (parts) => ({
    key: binding.name,
    value: { aliases: [], materialized: 'CTE_MATERIALIZE_DEFAULT', key_targets: [], payload_aggregates: [], query_node: selectNode(parts, []) },
  }));

/** Every parameter a program reads, in the order its bindings read them. */
const paramsIn = (program: Program): readonly AnyParam[] => {
  const atoms = [...program.expressions.flatMap((binding) => atomsOfOperation(binding.operation)), ...program.relations.flatMap((binding) => atomsOfRelation(binding.operation)), ...atomsOfBody(program.body)];
  const limits = [...program.relations.flatMap((binding) => limitOfRelation(binding)), ...limitOfBody(program)];
  return [...atoms.flatMap(paramIn), ...limits.flatMap(paramOfLimit)];
};

const paramIn = (atom: Atom): readonly AnyParam[] => {
  switch (atom.atom) {
    case 'param':
      return [atom.param];
    case 'column':
    case 'key':
    case 'expression':
      return [];
  }
};

const limitOfRelation = (binding: RelationBinding): readonly Limit[] => {
  const operation = binding.operation;
  switch (operation.op) {
    case 'first-rows':
      return [operation.count];
    case 'source':
    case 'where':
    case 'select':
    case 'group':
      return [];
  }
};

const limitOfBody = (program: Program): readonly Limit[] => {
  const body = program.body;
  switch (body.body) {
    case 'ordered':
      return [body.count];
    case 'rows':
      return [];
  }
};

const paramOfLimit = (count: Limit): readonly AnyParam[] => {
  switch (count.limit) {
    case 'first':
      return [count.count];
    case 'none':
      return [];
  }
};

/** Each parameter's identifier, by the order a program first reads it: `p1`, `p2`, and so on. */
const identifiersOf = (program: Program): ReadonlyMap<AnyParam, string> => {
  const identifiers = new Map<AnyParam, string>();
  for (const param of paramsIn(program)) {
    if (!identifiers.has(param)) {
      identifiers.set(param, `p${identifiers.size + 1}`);
    }
  }
  return identifiers;
};

/** The raw sources a program reads, by their placeholder names. */
const rawSourcesOf = (program: Program): ReadonlyMap<string, UnverifiedSql> =>
  new Map(
    program.relations.flatMap((binding): readonly (readonly [string, UnverifiedSql])[] => {
      const operation = binding.operation;
      switch (operation.op) {
        case 'source': {
          const origin = operation.source.origin;
          switch (origin.origin) {
            case 'unverified':
              return [[rawName(binding.name), origin.text]];
            case 'table':
              return [];
          }
        }
        case 'where':
        case 'select':
        case 'group':
        case 'first-rows':
          return [];
      }
    }),
  );

const groupKeysOf = (binding: RelationBinding): readonly (readonly [Group, readonly NamedAtom[]])[] => {
  const operation = binding.operation;
  switch (operation.op) {
    case 'group':
      return [[operation.group, operation.keys]];
    case 'source':
    case 'where':
    case 'select':
    case 'first-rows':
      return [];
  }
};

/** The statement's own SELECT: the last relation's columns, in its order, and only its first rows if it says so. */
const bodyParts = (program: Program, result: RelationBinding, lowering: Lowering): Result<Parts, LowerIssue> => {
  const body = program.body;
  const read = selectListOf(passedThrough(result), result.name);
  switch (body.body) {
    case 'rows':
      return map(read, (selectList) => plain(selectList, tableNamed([body.relation])));
    case 'ordered':
      return andThen(read, (selectList) => map(orderModifiers(itemsOf(body.keys), body.count, lowering), (modifiers): Parts => ({ ...plain(selectList, tableNamed([body.relation])), modifiers })));
  }
};

/** A verified program, as DuckDB's tree: every relation binding a WITH entry, and the body reading the last. */
export const lower = (program: Program): Result<Lowered, LowerIssue> => {
  const lowering: Lowering = {
    expressions: new Map(program.expressions.map((binding) => [binding.name, binding])),
    keys: new Map(program.relations.flatMap(groupKeysOf)),
    identifiers: identifiersOf(program),
  };
  const results = gather(program.relations.filter((binding) => binding.name === program.body.relation));
  switch (results.gathered) {
    case 'none':
      return failed({ issue: 'unbound-relation', name: program.body.relation });
    case 'some':
      return andThen(all(program.relations.map((binding) => cteEntry(binding, lowering))), (entries) =>
        map(bodyParts(program, results.items.first, lowering), (parts) => ({
          statement: { node: selectNode(parts, entries), named_param_map: [] },
          params: new Map([...lowering.identifiers].map(([param, identifier]) => [identifier, param])),
          raw: rawSourcesOf(program),
        })),
      );
  }
};
