/**
 * Lowering: a program in A-normal form, into DuckDB 2.0's own parse tree (`src/emit/sql_ast.generated.ts`), in as
 * few SELECTs as SQL allows without computing anything twice (ARCHITECTURE.md, section 7, passes 3 to 6).
 *
 * A relation read once fuses into the SELECT that reads it, where the order of a SELECT's clauses (FROM, WHERE,
 * GROUP BY, HAVING, SELECT, ORDER BY, LIMIT) allows: a filter becomes a WHERE conjunct, or a HAVING conjunct after
 * a grouping; a projection replaces the SELECT list; a grouping becomes GROUP BY on a SELECT not yet grouped; an
 * order and a limit close the SELECT. Fusing is substitution: an operator's expressions read the columns of the
 * SELECT below as that SELECT computes them.
 *
 * Substitution never computes an item twice. An item the SELECT below computes is substituted where it is read
 * once; an operator that keeps the SELECT list, a filter or an order, already has the item there, so reading it at
 * all would compute it again. Copying a column, a parameter, or in a grouped SELECT a key or an aggregate, computes
 * nothing: DuckDB binds each copy of a key or an aggregate to the one value it equals. Without this rule, a chain
 * of projections that each read a column twice would double the text at every step. An order names a column by its
 * alias, which DuckDB binds to that item before anything else (`OrderBinder::TryGetProjectionReference`), so it
 * copies nothing. A key written as a bare parameter is grouped by name over a subquery instead, since DuckDB refuses
 * a parameter in GROUP BY (`GroupBinder`). Where the clause order or these rules forbid fusing, the SELECT below
 * becomes a subquery the next one reads by name.
 *
 * An expression an operator reads twice is computed once, as a hidden column of a SELECT under the operator, which
 * the operator reads by name and leaves out of its output. An expression read twice by another shared expression is
 * computed one SELECT further down, so the text grows linearly however deep the sharing goes. Computing an
 * expression under its readers evaluates it on every row, so it moves only where that changes nothing: where it
 * cannot fail, or where one of its reads already runs on every row. A read behind a COALESCE operand after the
 * first runs only where the operands before it are NULL; an expression that can fail and is read only there stays
 * at each read, and a volatile one read there cannot be both evaluated once and guarded, and is an issue. A filter
 * guards nothing: what an earlier filter rejected is gone from the SELECT a shared expression is computed in, and
 * DuckDB evaluates the conjuncts of one filter in an order its adaptive filter changes as it runs
 * (`execute_conjunction.cpp`), so no conjunct is sure to run only where another held.
 * A grouping whose items share an expression of its keys and aggregates becomes a SELECT of those keys and
 * aggregates, with a projection above it that shares the expression like any other.
 *
 * A relation read twice is a WITH entry, MATERIALIZED when its rows are not determined: DuckDB 2.0 may inline any
 * other (`cte_inlining.cpp`), and inlined, it would be evaluated again for each read. A parameter is DuckDB's
 * PARAMETER, its identifier naming the parameter it binds. A raw source (`mallard/unsafe`) is a one-part
 * BASE_TABLE named for the binding that reads it, which the printer writes as the raw text in parentheses. Nested
 * ANDs and ORs are merged, as DuckDB's parser merges them. A name the program reads without binding it is an issue,
 * never a guess.
 */
import type { BinaryOperator } from '../ast/expr.ts';
import type { Limit, Origin, UnverifiedSql } from '../ast/relation.ts';
import type { AnyParam } from '../emit/param.ts';
import {
  writeParsedExpression,
  type CommonTableExpressionInfo,
  type CTEMaterialize,
  type Entry,
  type FunctionExpression,
  type Nullable,
  type OrderByNode,
  type ParsedExpression,
  type ResultModifier,
  type SelectNode,
  type SelectStatement,
  type TableRef,
  type TypeExpression,
} from '../emit/sql_ast.generated.ts';
import type { Level } from '../types/axes.ts';
import { SCALAR_SQL } from '../types/catalog.generated.ts';
import type { DuckType } from '../types/duck_type.ts';
import { all, andThen, failed, gather, itemsOf, map, ok, type NonEmpty, type Result } from '../types/result.ts';
import {
  atomsOfBody,
  atomsOfOperation,
  atomsOfRelation,
  type Atom,
  type ExpressionBinding,
  type ExpressionName,
  type NamedAtom,
  type Operation,
  type OrderAtom,
  type Program,
  type RelationBinding,
  type RelationName,
  type RelationOperation,
} from './ir.ts';

/**
 * Why a program has no tree: a name it reads without binding it, which the verifier would refuse; or a volatile
 * expression shared across a guard, which cannot be both evaluated once and evaluated only where the guard holds.
 */
export type LowerIssue =
  | { readonly issue: 'unbound-relation'; readonly name: RelationName }
  | { readonly issue: 'unbound-expression'; readonly name: ExpressionName }
  | { readonly issue: 'unbound-column'; readonly column: string }
  | { readonly issue: 'unbound-key'; readonly key: string }
  | { readonly issue: 'unbound-parameter' }
  | { readonly issue: 'empty-output'; readonly at: RelationName }
  | { readonly issue: 'shared-across-guard'; readonly name: ExpressionName };

/** A program lowered: DuckDB's tree, the parameter each identifier binds, and the raw sources it reads. */
export interface Lowered {
  readonly statement: SelectStatement;
  readonly params: ReadonlyMap<string, AnyParam>;
  readonly raw: ReadonlyMap<string, UnverifiedSql>;
}

/** An atom an operation reads, and whether the operation evaluates it only on some rows. */
interface Operand {
  readonly atom: Atom;
  readonly guarded: boolean;
}

/** A read of a bound expression by another. */
interface Edge {
  readonly child: ExpressionName;
  readonly reader: ExpressionName;
  /** Whether the reader evaluates it only on some rows. */
  readonly guarded: boolean;
  /** Whether the reader is an aggregate, which reads it on the rows below its grouping. */
  readonly aggregated: boolean;
}

/** Who reads each bound expression, and the bindings in the program's order and with readers first. */
interface Readers {
  readonly edges: ReadonlyMap<ExpressionName, readonly Edge[]>;
  readonly ordered: readonly ExpressionBinding[];
  readonly readersFirst: readonly ExpressionBinding[];
}

/** What lowering reads by name: expressions, each parameter's identifier, who reads what, and the hidden column each shared expression is computed in under the block being written. */
interface Lowering {
  readonly expressions: ReadonlyMap<ExpressionName, ExpressionBinding>;
  readonly identifiers: ReadonlyMap<AnyParam, string>;
  readonly readers: Readers;
  readonly hoisted: ReadonlyMap<ExpressionName, string>;
}

/** A name already bound, or not. */
type Seen<B> = { readonly seen: 'yes'; readonly binding: B } | { readonly seen: 'no' };

const seenIn = <K, B>(bindings: ReadonlyMap<K, B>, key: K): Seen<B> => {
  const binding = bindings.get(key);
  return binding === undefined ? { seen: 'no' } : { seen: 'yes', binding };
};

/** Every SELECT reads what it reads as this alias. */
const ROW = 't';

const columnOf = (name: string): ParsedExpression => ({ class: 'COLUMN_REF', alias: '', column_names: [ROW, name] });

/** A name alone, which DuckDB reads in ORDER BY as the item of that alias. */
const aliasOf = (name: string): ParsedExpression => ({ class: 'COLUMN_REF', alias: '', column_names: [name] });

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

type Junction = 'CONJUNCTION_AND' | 'CONJUNCTION_OR';

/** The operands of a conjunction, its nested conjunctions of the same kind merged, as DuckDB's parser merges them. */
const junctionOperands = (kind: Junction, expression: ParsedExpression): readonly ParsedExpression[] =>
  expression.class === 'CONJUNCTION' && expression.type === kind ? expression.children.flatMap((child) => junctionOperands(kind, child)) : [expression];

const junctionOf = (kind: Junction, first: ParsedExpression, rest: readonly ParsedExpression[]): ParsedExpression => {
  const merged = gather([first, ...rest].flatMap((operand) => junctionOperands(kind, operand)));
  switch (merged.gathered) {
    case 'none':
      return first;
    case 'some':
      return merged.items.rest.length === 0 ? merged.items.first : { class: 'CONJUNCTION', type: kind, alias: '', children: [merged.items.first, ...merged.items.rest] };
  }
};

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
      return junctionOf('CONJUNCTION_AND', left, [right]);
    case 'OR':
      return junctionOf('CONJUNCTION_OR', left, [right]);
  }
};

const operatorOf = (type: 'OPERATOR_NOT' | 'OPERATOR_IS_NULL' | 'OPERATOR_IS_NOT_NULL', operand: ParsedExpression): ParsedExpression => ({ class: 'OPERATOR', type, alias: '', children: [operand] });

/**
 * What copying an expression costs. A column of what the SELECT reads costs nothing, nor does a parameter, which
 * is written apart because DuckDB refuses one in GROUP BY. In a grouped SELECT, a key or an aggregate is bound:
 * DuckDB binds each copy to the one group value or aggregate it equals. Anything else is computed again wherever it
 * is copied.
 */
type Shape = 'column' | 'parameter' | 'bound' | 'computed';

/**
 * A read of a computed item of the SELECT below: on the row, which computes the item again each time it is written;
 * or inside an aggregate, which computes it again only once for the aggregate, however many copies of the aggregate
 * are written, since DuckDB computes each aggregate of a grouping once.
 */
type Read = { readonly read: 'row'; readonly item: string } | { readonly read: 'aggregate'; readonly aggregate: ExpressionName; readonly item: string };

/** An expression written for a SELECT: its shape, and each computed item of the SELECT below that it reads, once per read. */
interface Written {
  readonly expression: ParsedExpression;
  readonly shape: Shape;
  readonly reads: readonly Read[];
}

/** A read inside the aggregate `aggregate`. */
const insideAggregate = (read: Read, aggregate: ExpressionName): Read => ({ read: 'aggregate', aggregate, item: read.item });

const rowItem = (read: Read): readonly string[] => {
  switch (read.read) {
    case 'row':
      return [read.item];
    case 'aggregate':
      return [];
  }
};

const aggregateRead = (read: Read): readonly { readonly aggregate: ExpressionName; readonly item: string }[] => {
  switch (read.read) {
    case 'row':
      return [];
    case 'aggregate':
      return [{ aggregate: read.aggregate, item: read.item }];
  }
};

/** The items some reads compute again, once for each time: a read on the row each time, and a read inside an aggregate once for the aggregate. */
const itemsComputed = (reads: readonly Read[]): readonly string[] => [
  ...reads.flatMap(rowItem),
  ...Map.groupBy(reads.flatMap(aggregateRead), (read) => read.aggregate)
    .values()
    .flatMap((inside) => new Set(inside.map((read) => read.item))),
];

/** An expression computed from written operands, which reads what they read. */
const computed = (operands: readonly Written[], expression: ParsedExpression): Written => ({ expression, shape: 'computed', reads: operands.flatMap((operand) => operand.reads) });

/** How a SELECT's expressions read: each column of what it reads, and each key of its grouping, by name. */
interface Resolve {
  readonly column: (name: string) => Result<Written, LowerIssue>;
  readonly key: (name: string) => Result<Written, LowerIssue>;
}

const parameterOf = (param: AnyParam, lowering: Lowering): Result<ParsedExpression, LowerIssue> => {
  const seen = seenIn(lowering.identifiers, param);
  switch (seen.seen) {
    case 'no':
      return failed({ issue: 'unbound-parameter' });
    case 'yes':
      return ok({ class: 'PARAMETER', alias: '', identifier: seen.binding });
  }
};

/** An atom, written: a bound expression computed under the block is read by its hidden column, and any other is written where it is read. */
const atomWritten = (atom: Atom, resolve: Resolve, lowering: Lowering): Result<Written, LowerIssue> => {
  switch (atom.atom) {
    case 'column':
      return resolve.column(atom.name);
    case 'key':
      return resolve.key(atom.name);
    case 'param':
      return map(parameterOf(atom.param, lowering), (expression): Written => ({ expression, shape: 'parameter', reads: [] }));
    case 'expression': {
      const hidden = seenIn(lowering.hoisted, atom.name);
      switch (hidden.seen) {
        case 'yes':
          return resolve.column(hidden.binding);
        case 'no': {
          const seen = seenIn(lowering.expressions, atom.name);
          switch (seen.seen) {
            case 'no':
              return failed({ issue: 'unbound-expression', name: atom.name });
            case 'yes':
              return isAggregate(seen.binding.operation)
                ? map(operationWritten(seen.binding.operation, resolve, lowering), (written): Written => ({ ...written, reads: written.reads.map((read) => insideAggregate(read, atom.name)) }))
                : operationWritten(seen.binding.operation, resolve, lowering);
          }
        }
      }
    }
  }
};

const operationWritten = (operation: Operation, resolve: Resolve, lowering: Lowering): Result<Written, LowerIssue> => {
  switch (operation.op) {
    case 'binary':
      return andThen(atomWritten(operation.left, resolve, lowering), (left) =>
        map(atomWritten(operation.right, resolve, lowering), (right) => computed([left, right], binaryExpression(operation.operator, left.expression, right.expression))),
      );
    case 'not':
      return map(atomWritten(operation.operand, resolve, lowering), (operand) => computed([operand], operatorOf('OPERATOR_NOT', operand.expression)));
    case 'is-null':
      return map(atomWritten(operation.operand, resolve, lowering), (operand) => computed([operand], operatorOf('OPERATOR_IS_NULL', operand.expression)));
    case 'is-not-null':
      return map(atomWritten(operation.operand, resolve, lowering), (operand) => computed([operand], operatorOf('OPERATOR_IS_NOT_NULL', operand.expression)));
    case 'cast':
      return map(atomWritten(operation.operand, resolve, lowering), (operand) =>
        computed([operand], { class: 'CAST', alias: '', child: operand.expression, try_cast: false, type_expr: typeExpression(operation.type, '') }),
      );
    case 'try-cast':
      return map(atomWritten(operation.operand, resolve, lowering), (operand) =>
        computed([operand], { class: 'CAST', alias: '', child: operand.expression, try_cast: true, type_expr: typeExpression(operation.type, '') }),
      );
    case 'coalesce':
      return andThen(atomWritten(operation.operands.first, resolve, lowering), (first) =>
        map(all(operation.operands.rest.map((atom) => atomWritten(atom, resolve, lowering))), (rest) =>
          computed([first, ...rest], { class: 'OPERATOR', type: 'OPERATOR_COALESCE', alias: '', children: [first.expression, ...rest.map((operand) => operand.expression)] }),
        ),
      );
    case 'count-rows':
      return ok({ expression: functionCall('count_star', [], false), shape: 'bound', reads: [] });
    case 'aggregate':
      return map(atomWritten(operation.argument, resolve, lowering), (argument): Written => ({ expression: functionCall(operation.function, [argument.expression], false), shape: 'bound', reads: argument.reads }));
  }
};

/** The atoms an operation reads, each marked where the operation evaluates it only on some rows: a COALESCE operand after the first, evaluated only where those before it are NULL. */
const operandsOf = (operation: Operation): readonly Operand[] => {
  switch (operation.op) {
    case 'binary':
      return [
        { atom: operation.left, guarded: false },
        { atom: operation.right, guarded: false },
      ];
    case 'not':
    case 'is-null':
    case 'is-not-null':
    case 'cast':
    case 'try-cast':
      return [{ atom: operation.operand, guarded: false }];
    case 'coalesce':
      return [{ atom: operation.operands.first, guarded: false }, ...operation.operands.rest.map((atom): Operand => ({ atom, guarded: true }))];
    case 'count-rows':
      return [];
    case 'aggregate':
      return [{ atom: operation.argument, guarded: false }];
  }
};

const isAggregate = (operation: Operation): boolean => {
  switch (operation.op) {
    case 'count-rows':
    case 'aggregate':
      return true;
    case 'binary':
    case 'not':
    case 'is-null':
    case 'is-not-null':
    case 'cast':
    case 'try-cast':
    case 'coalesce':
      return false;
  }
};

/** The bound expression an atom reads, where it reads one. */
const boundIn = (atom: Atom): readonly ExpressionName[] => {
  switch (atom.atom) {
    case 'expression':
      return [atom.name];
    case 'column':
    case 'key':
    case 'param':
      return [];
  }
};

const edgesOutOf = (binding: ExpressionBinding): readonly Edge[] =>
  operandsOf(binding.operation).flatMap((operand) => boundIn(operand.atom).map((child): Edge => ({ child, reader: binding.name, guarded: operand.guarded, aggregated: isAggregate(binding.operation) })));

const readersOf = (program: Program): Readers => ({
  edges: Map.groupBy(program.expressions.flatMap(edgesOutOf), (edge) => edge.child),
  ordered: program.expressions,
  readersFirst: program.expressions.toReversed(),
});

const edgesTo = (readers: Readers, name: ExpressionName): readonly Edge[] => {
  const seen = seenIn(readers.edges, name);
  switch (seen.seen) {
    case 'yes':
      return seen.binding;
    case 'no':
      return [];
  }
};

/**
 * Where an operator's expressions are evaluated: on rows, or on the groups of a grouping, where an aggregate is a
 * value of its group and what the aggregate reads is evaluated on the rows below.
 */
type Context = 'rows' | 'groups';

/** Whether sharing in this context follows an aggregate into what it reads. */
const followsAggregates = (context: Context): boolean => {
  switch (context) {
    case 'rows':
      return true;
    case 'groups':
      return false;
  }
};

/** An atom an operator writes, and whether the operator evaluates it only on some rows. */
interface Root {
  readonly atom: Atom;
  readonly guarded: boolean;
}

const everyRow = (atom: Atom): Root => ({ atom, guarded: false });

/** A root that reads a bound expression, by the expression's name. */
interface RootRead {
  readonly name: ExpressionName;
  readonly root: Root;
}

const rootsTo = (reads: ReadonlyMap<ExpressionName, readonly RootRead[]>, name: ExpressionName): readonly Root[] => {
  const seen = seenIn(reads, name);
  switch (seen.seen) {
    case 'yes':
      return seen.binding.map((read) => read.root);
    case 'no':
      return [];
  }
};

/** What sharing does with an expression an operator reaches: writes it at each read, computes it once under the operator, or can do neither. */
type Hoist = 'inline' | 'hoisted' | 'conflict';

/** How a read evaluates what it reads: whether on every row, and whether only on some. */
interface Evaluation {
  readonly everyRow: boolean;
  readonly someRows: boolean;
}

/** How an operator reaches a bound expression: not at all, or how many times it is read, how those reads evaluate it, and what sharing does with it. */
type Reach = { readonly reached: 'no' } | { readonly reached: 'yes'; readonly reads: number; readonly evaluation: Evaluation; readonly hoist: Hoist };

type Reaches = ReadonlyMap<ExpressionName, Reach>;

const UNREACHED: Reach = { reached: 'no' };

const reachIn = (reaches: Reaches, name: ExpressionName): Reach => {
  const seen = seenIn(reaches, name);
  switch (seen.seen) {
    case 'yes':
      return seen.binding;
    case 'no':
      return UNREACHED;
  }
};

const fromRoot = (root: Root): Evaluation => ({ everyRow: !root.guarded, someRows: root.guarded });

/** How a reader evaluates what it reads: a hoisted reader on every row of the SELECT it is computed in, and any other as it is itself reached. */
const evaluationsOf = (reach: Reach): readonly Evaluation[] => {
  switch (reach.reached) {
    case 'no':
      return [];
    case 'yes':
      switch (reach.hoist) {
        case 'hoisted':
          return [{ everyRow: true, someRows: false }];
        case 'inline':
        case 'conflict':
          return [reach.evaluation];
      }
  }
};

const GUARDED: Evaluation = { everyRow: false, someRows: true };

const fromEdge = (edge: Edge, context: Context, reaches: Reaches): readonly Evaluation[] =>
  edge.aggregated && !followsAggregates(context) ? [] : evaluationsOf(reachIn(reaches, edge.reader)).map((reader) => (edge.guarded ? GUARDED : reader));

/** Whether a binding of this level can be computed under an operator in this context: over a grouping, only an expression of its groups, which has a key or an aggregate under it for the SELECT beneath to compute. */
const sharedAt = (level: Level, context: Context): boolean => {
  switch (context) {
    case 'rows':
      return true;
    case 'groups':
      switch (level) {
        case 'group':
          return true;
        case 'const':
        case 'row':
        case 'window':
          return false;
      }
  }
};

/**
 * What sharing does with an expression read twice. One that cannot fail is computed once under its readers. One
 * that can fail is moved only when one of its reads already runs on every row, so that moving it raises nothing
 * new. A volatile one must be evaluated once, which a read that runs only on some rows forbids.
 */
const hoistByPurity = (binding: ExpressionBinding, evaluation: Evaluation): Hoist => {
  switch (binding.purity) {
    case 'volatile':
      return evaluation.someRows ? 'conflict' : 'hoisted';
    case 'pure':
    case 'stable':
      return binding.effects.length === 0 || evaluation.everyRow ? 'hoisted' : 'inline';
  }
};

const hoistOf = (binding: ExpressionBinding, context: Context, reads: number, evaluation: Evaluation): Hoist =>
  reads < 2 || isAggregate(binding.operation) || !sharedAt(binding.level, context) ? 'inline' : hoistByPurity(binding, evaluation);

/** How an operator reaches a binding, from its roots and from its readers, each of which is already known. */
const reachOf = (binding: ExpressionBinding, context: Context, roots: readonly Root[], reaches: Reaches, readers: Readers): Reach => {
  const evaluations = [...roots.map(fromRoot), ...edgesTo(readers, binding.name).flatMap((edge) => fromEdge(edge, context, reaches))];
  const evaluation: Evaluation = { everyRow: evaluations.some((each) => each.everyRow), someRows: evaluations.some((each) => each.someRows) };
  return evaluations.length === 0 ? UNREACHED : { reached: 'yes', reads: evaluations.length, evaluation, hoist: hoistOf(binding, context, evaluations.length, evaluation) };
};

const isReached = (reach: Reach): boolean => {
  switch (reach.reached) {
    case 'no':
      return false;
    case 'yes':
      return true;
  }
};

const isHoisted = (reach: Reach): boolean => {
  switch (reach.reached) {
    case 'no':
      return false;
    case 'yes':
      switch (reach.hoist) {
        case 'hoisted':
          return true;
        case 'inline':
        case 'conflict':
          return false;
      }
  }
};

type Depths = ReadonlyMap<ExpressionName, number>;

const depthIn = (depths: Depths, name: ExpressionName): number => {
  const seen = seenIn(depths, name);
  switch (seen.seen) {
    case 'yes':
      return seen.binding;
    case 'no':
      return 0;
  }
};

/** The layer a binding is computed in when it is hoisted; the deepest layer under it when it is written inline. */
const layerOf = (name: ExpressionName, reaches: Reaches, depths: Depths): number => depthIn(depths, name) + (isHoisted(reachIn(reaches, name)) ? 1 : 0);

/** The deepest layer among the hoisted expressions a binding is computed from, reading through those written inline: 0 when there are none. */
const depthOf = (binding: ExpressionBinding, context: Context, reaches: Reaches, depths: Depths): number =>
  isAggregate(binding.operation) && !followsAggregates(context)
    ? 0
    : operandsOf(binding.operation)
        .flatMap((operand) => boundIn(operand.atom))
        .reduce((deepest, child) => Math.max(deepest, layerOf(child, reaches, depths)), 0);

type Tops = ReadonlyMap<ExpressionName, number>;

const topIn = (tops: Tops, name: ExpressionName): number => {
  const seen = seenIn(tops, name);
  switch (seen.seen) {
    case 'yes':
      return seen.binding;
    case 'no':
      return 0;
  }
};

/** The highest layer a reader reads a binding from: its own when it is hoisted, the highest that reads it when it is written inline. */
const readerTop = (edge: Edge, context: Context, reaches: Reaches, depths: Depths, tops: Tops): readonly number[] =>
  edge.aggregated && !followsAggregates(context) ? [] : isReached(reachIn(reaches, edge.reader)) ? [isHoisted(reachIn(reaches, edge.reader)) ? depthIn(depths, edge.reader) + 1 : topIn(tops, edge.reader)] : [];

/** The highest layer that reads a binding, reading through those written inline: unbounded where the operator itself reads it. */
const topOf = (binding: ExpressionBinding, context: Context, roots: readonly Root[], reaches: Reaches, depths: Depths, tops: Tops, readers: Readers): number =>
  edgesTo(readers, binding.name)
    .flatMap((edge) => readerTop(edge, context, reaches, depths, tops))
    .reduce((highest, top) => Math.max(highest, top), roots.length === 0 ? 0 : Number.POSITIVE_INFINITY);

/**
 * A shared expression an operator reads, the layer under the operator it is computed in, the hidden column that
 * holds it, and the highest layer that reads it, which the column is carried up to and no further.
 */
interface Planned {
  readonly binding: ExpressionBinding;
  readonly layer: number;
  readonly column: string;
  readonly top: number;
}

/** An aggregate a grouping's items read, and the column that holds it when the grouping's items are a projection above it. */
interface Leaf {
  readonly binding: ExpressionBinding;
  readonly column: string;
}

/**
 * How an operator's shared expressions are computed under it; over a grouping, the aggregates its items read; and
 * the highest layer that reads each column of the block the layers are built over, which the column is carried up
 * to and no further.
 */
interface Plan {
  readonly hoisted: readonly Planned[];
  readonly aggregates: readonly Leaf[];
  readonly reads: ReadonlyMap<string, number>;
}

const UNSHARED: Plan = { hoisted: [], aggregates: [], reads: new Map() };

/** Above every layer: where the operator itself reads a column. */
const UNBOUNDED = Number.POSITIVE_INFINITY;

/** A column of the block under the layers, and a layer that reads it. */
interface ColumnRead {
  readonly name: string;
  readonly top: number;
}

/** The columns of the block under an operator that an atom names itself, rather than through a bound expression. */
const columnsNamedBy = (atom: Atom): readonly string[] => {
  switch (atom.atom) {
    case 'column':
    case 'key':
      return [atom.name];
    case 'param':
    case 'expression':
      return [];
  }
};

/**
 * The columns a reached binding names, each read in the layer that reads the binding: the layer it is computed in,
 * where it is hoisted, or the highest that reads it, where it is written inline. An aggregate over a grouping names
 * no column of the block under its items, since what it reads is evaluated on the rows below the grouping.
 */
const readsOfBinding = (binding: ExpressionBinding, context: Context, sharing: Sharing): readonly ColumnRead[] => {
  const reach = reachIn(sharing.reaches, binding.name);
  const top = isHoisted(reach) ? depthIn(sharing.depths, binding.name) + 1 : topIn(sharing.tops, binding.name);
  return !isReached(reach) || (isAggregate(binding.operation) && !followsAggregates(context))
    ? []
    : atomsOfOperation(binding.operation)
        .flatMap(columnsNamedBy)
        .map((name): ColumnRead => ({ name, top }));
};

/**
 * The highest layer that reads each column of the block an operator's layers are built over: unbounded where the
 * operator reads it itself, or through an expression it writes inline; the layer a hoisted expression is computed
 * in, where it reads it; and, for the column that holds an aggregate over a grouping, the highest layer that reads
 * the aggregate.
 */
const columnTopsOf = (roots: readonly Root[], context: Context, sharing: Sharing, readers: Readers, aggregates: readonly Leaf[]): ReadonlyMap<string, number> =>
  new Map(
    Map.groupBy(
      [
        ...roots.flatMap((root) => columnsNamedBy(root.atom).map((name): ColumnRead => ({ name, top: UNBOUNDED }))),
        ...readers.ordered.flatMap((binding) => readsOfBinding(binding, context, sharing)),
        ...aggregates.map((leaf): ColumnRead => ({ name: leaf.column, top: topIn(sharing.tops, leaf.binding.name) })),
      ],
      (read) => read.name,
    )
      .entries()
      .map(([name, reads]): readonly [string, number] => [name, reads.reduce((highest, read) => Math.max(highest, read.top), 0)]),
  );

/** A hidden column's name: its binding's, made longer than every name it could meet where one of them is the same. */
const hiddenName = (name: ExpressionName, taken: ReadonlySet<string>, padding: string): string => (taken.has(name) ? `${name}${padding}` : name);

const conflictsOf = (binding: ExpressionBinding, reaches: Reaches): readonly LowerIssue[] => {
  const reach = reachIn(reaches, binding.name);
  switch (reach.reached) {
    case 'no':
      return [];
    case 'yes':
      switch (reach.hoist) {
        case 'conflict':
          return [{ issue: 'shared-across-guard', name: binding.name }];
        case 'inline':
        case 'hoisted':
          return [];
      }
  }
};

/** How an operator reaches each expression, how deep each one's shared operands lie, and the highest layer that reads each. */
interface Sharing {
  readonly reaches: Reaches;
  readonly depths: Depths;
  readonly tops: Tops;
}

/**
 * Which expressions an operator shares, the layer each is computed in, and how far up each is read: in a pass with
 * readers first, how each expression is reached; in a pass in the program's order, how deep each one's shared
 * operands lie; and in a pass with readers first again, the highest layer that reads each.
 */
const sharedIn = (roots: readonly Root[], context: Context, readers: Readers): Sharing => {
  const reads: ReadonlyMap<ExpressionName, readonly RootRead[]> = Map.groupBy(
    roots.flatMap((root) => boundIn(root.atom).map((name): RootRead => ({ name, root }))),
    (read) => read.name,
  );
  const reaches = new Map<ExpressionName, Reach>();
  for (const binding of readers.readersFirst) {
    reaches.set(binding.name, reachOf(binding, context, rootsTo(reads, binding.name), reaches, readers));
  }
  const depths = new Map<ExpressionName, number>();
  for (const binding of readers.ordered) {
    depths.set(binding.name, depthOf(binding, context, reaches, depths));
  }
  const tops = new Map<ExpressionName, number>();
  for (const binding of readers.readersFirst) {
    tops.set(binding.name, topOf(binding, context, rootsTo(reads, binding.name), reaches, depths, tops, readers));
  }
  return { reaches, depths, tops };
};

/** An operator's plan for sharing: what it computes under itself, in which layer, in which hidden column, named apart from `taken`. */
const planOf = (roots: readonly Root[], context: Context, taken: ReadonlySet<string>, lowering: Lowering): Result<Plan, LowerIssue> => {
  const readers = lowering.readers;
  const sharing = sharedIn(roots, context, readers);
  const { reaches, depths, tops } = sharing;
  const padding = '_'.repeat(1 + [...taken].reduce((longest, name) => Math.max(longest, name.length), 0));
  const conflicts = gather(readers.ordered.flatMap((binding) => conflictsOf(binding, reaches)));
  switch (conflicts.gathered) {
    case 'some':
      return { result: 'failed', issues: conflicts.items };
    case 'none': {
      const aggregates = readers.ordered.flatMap((binding): readonly Leaf[] =>
        isAggregate(binding.operation) && isReached(reachIn(reaches, binding.name)) ? [{ binding, column: hiddenName(binding.name, taken, padding) }] : [],
      );
      return ok({
        hoisted: readers.ordered.flatMap((binding): readonly Planned[] =>
          isHoisted(reachIn(reaches, binding.name))
            ? [{ binding, layer: depthIn(depths, binding.name) + 1, column: hiddenName(binding.name, taken, padding), top: topIn(tops, binding.name) }]
            : [],
        ),
        aggregates,
        reads: columnTopsOf(roots, context, sharing, readers, aggregates),
      });
    }
  }
};

/** An output column of a SELECT: its name, the expression computing it, and what copying that expression costs. */
interface Item {
  readonly name: string;
  readonly expression: ParsedExpression;
  readonly shape: Shape;
}

/** An output column to write: its name, and how it is written over the block it is written over. */
interface Source {
  readonly name: string;
  readonly write: (resolve: Resolve) => Result<Written, LowerIssue>;
}

const sourceOf = (named: NamedAtom, lowering: Lowering): Source => ({ name: named.name, write: (resolve) => atomWritten(named.value, resolve, lowering) });

type Grouping = { readonly grouped: 'no' } | { readonly grouped: 'yes'; readonly keys: readonly ParsedExpression[] };

/** A SELECT's ORDER BY and LIMIT, which close it: nothing after them fuses into it. */
type Closing = { readonly closed: 'no' } | { readonly closed: 'yes'; readonly orders: readonly OrderByNode[]; readonly limit: Nullable<ParsedExpression> };

/**
 * A SELECT's output columns: its items, in order; or every column of the SELECT it reads as its subquery, written
 * `*`, then its items. A `*` passes on whatever the subquery outputs, read above it or not, and DuckDB drops a
 * column nothing reads when it plans the query: it is how a SELECT that passes on most of the columns below it
 * writes them without naming each one again.
 */
type SelectList = { readonly list: 'items'; readonly items: NonEmpty<Item> } | { readonly list: 'star'; readonly below: Block; readonly items: readonly Item[] };

/** A SELECT being built: what it reads, its clauses so far, its output columns, its own items by name, and how many columns it outputs. */
interface Block {
  readonly from: TableRef;
  readonly where: readonly ParsedExpression[];
  readonly grouping: Grouping;
  readonly having: readonly ParsedExpression[];
  readonly list: SelectList;
  readonly named: ReadonlyMap<string, Item>;
  readonly width: number;
  readonly closing: Closing;
}

const namedOf = (items: readonly Item[]): ReadonlyMap<string, Item> => new Map(items.map((item) => [item.name, item]));

/** A block whose output is `items`, in place of what it output before. */
const withItems = (block: Block, items: NonEmpty<Item>): Block => ({ ...block, list: { list: 'items', items }, named: namedOf(itemsOf(items)), width: 1 + items.rest.length });

/** A block that reads `below` as its subquery, outputting every column of it by `*`, then `items`. */
const withPassedOn = (block: Block, below: Block, items: readonly Item[]): Block => ({ ...block, list: { list: 'star', below, items }, named: namedOf(items), width: below.width + items.length });

/** The items a block writes itself, besides what its `*` passes on. */
const ownItems = (list: SelectList): readonly Item[] => {
  switch (list.list) {
    case 'items':
      return itemsOf(list.items);
    case 'star':
      return list.items;
  }
};

/** The blocks whose items a block outputs, through each `*` down to the first block that names its columns, deepest first. */
const passingOf = (block: Block): readonly Block[] => {
  switch (block.list.list) {
    case 'items':
      return [block];
    case 'star':
      return [...passingOf(block.list.below), block];
  }
};

/** Every column a block outputs, in order: what its `*` passes on, then its own items. */
const outputNames = (block: Block): readonly string[] => passingOf(block).flatMap((each) => ownItems(each.list).map((item) => item.name));

const tableNamed = (path: readonly string[]): TableRef => ({ type: 'BASE_TABLE', alias: ROW, column_name_alias: [], qualified_name: { path } });

const readItem = (name: string): Item => ({ name, expression: columnOf(name), shape: 'column' });

/** A block that reads `from` and outputs each of its columns as it is. */
const readThrough = (from: TableRef, names: NonEmpty<string>): Block => {
  const items = { first: readItem(names.first), rest: names.rest.map(readItem) };
  return { from, where: [], grouping: { grouped: 'no' }, having: [], list: { list: 'items', items }, named: namedOf(itemsOf(items)), width: 1 + items.rest.length, closing: { closed: 'no' } };
};

/** The reads a copy of an item counts: one for an item computed again wherever it is copied, none for any other. */
const readsOfCopy = (item: Item): readonly Read[] => {
  switch (item.shape) {
    case 'column':
    case 'parameter':
    case 'bound':
      return [];
    case 'computed':
      return [{ read: 'row', item: item.name }];
  }
};

/** A column of a block, as the block computes it: an item of its own, or a column its `*` passes on, read as it is. */
const itemNamed = (block: Block, name: string): Result<Item, LowerIssue> => {
  const seen = seenIn(block.named, name);
  switch (seen.seen) {
    case 'no':
      return passedOn(block.list, name);
    case 'yes':
      return ok(seen.binding);
  }
};

/** A column a block passes on from its subquery by `*`, which it reads as it is; none, where it names its columns. */
const passedOn = (list: SelectList, name: string): Result<Item, LowerIssue> => {
  switch (list.list) {
    case 'items':
      return failed({ issue: 'unbound-column', column: name });
    case 'star':
      return ok(readItem(name));
  }
};

/** A column of a block, copied: written as the block computes it. */
const copied = (block: Block, name: string): Result<Written, LowerIssue> => map(itemNamed(block, name), (item): Written => ({ expression: item.expression, shape: item.shape, reads: readsOfCopy(item) }));

/** How an operator over a block reads it, outside any grouping: each column as the block computes it. */
const rowsResolve = (block: Block): Resolve => ({
  column: (name) => copied(block, name),
  key: (name) => failed({ issue: 'unbound-key', key: name }),
});

/** How expressions over a grouping's keys and aggregates read them where they are columns of the SELECT below: each key by its own name. */
const leafResolve = (block: Block): Resolve => ({
  column: (name) => copied(block, name),
  key: (name) => copied(block, name),
});

/** A grouping's key, written. */
interface WrittenKey {
  readonly name: string;
  readonly written: Written;
}

/** How a grouping's items read: rows, inside aggregates, as the block computes them; keys as bound copies of the GROUP BY expression. */
const groupResolve = (block: Block, keys: readonly WrittenKey[]): Resolve => ({
  column: (name) => copied(block, name),
  key: (name) => {
    const named = gather(keys.filter((key) => key.name === name));
    switch (named.gathered) {
      case 'none':
        return failed({ issue: 'unbound-key', key: name });
      case 'some':
        return ok({ expression: named.items.first.written.expression, shape: 'bound', reads: [] });
    }
  },
});

/** A conjunction of conjuncts, absent when there are none. */
const conjunctionOfAll = (expressions: readonly ParsedExpression[]): Nullable<ParsedExpression> => {
  const gathered = gather(expressions);
  switch (gathered.gathered) {
    case 'none':
      return { present: 'no' };
    case 'some':
      return { present: 'yes', value: junctionOf('CONJUNCTION_AND', gathered.items.first, gathered.items.rest) };
  }
};

const limitModifiers = (limit: Nullable<ParsedExpression>): readonly ResultModifier[] => {
  switch (limit.present) {
    case 'no':
      return [];
    case 'yes':
      return [{ type: 'LIMIT_MODIFIER', limit, offset: { present: 'no' }, limit_type: 'ROW_COUNT' }];
  }
};

const modifiersOf = (closing: Closing): readonly ResultModifier[] => {
  switch (closing.closed) {
    case 'no':
      return [];
    case 'yes':
      return [...(closing.orders.length === 0 ? [] : [{ type: 'ORDER_MODIFIER', orders: closing.orders } satisfies ResultModifier]), ...limitModifiers(closing.limit)];
  }
};

/** GROUP BY's expressions, and its grouping sets as positions in them. */
interface GroupBy {
  readonly expressions: readonly ParsedExpression[];
  readonly sets: readonly (readonly number[])[];
}

/**
 * A grouping is one grouping set of all its keys. With no keys, that set is empty: `GROUP BY ()`, one group whatever
 * the select list holds. Leaving GROUP BY out instead would make the SELECT an aggregate only while its select list
 * holds one, and a projection fused into it later can drop them all.
 */
const groupByOf = (grouping: Grouping): GroupBy => {
  switch (grouping.grouped) {
    case 'no':
      return { expressions: [], sets: [] };
    case 'yes':
      return { expressions: grouping.keys, sets: [grouping.keys.reduce<readonly number[]>((positions) => [...positions, positions.length], [])] };
  }
};

/** `*` alone: every column of what a SELECT reads. */
const STAR: ParsedExpression = { class: 'STAR', alias: '', relation_name: '', columns: false, expr: { present: 'no' } };

const aliasedItem = (item: Item): ParsedExpression => aliased(item.expression, item.name);

const selectListOf = (list: SelectList): readonly [ParsedExpression, ...ParsedExpression[]] => {
  switch (list.list) {
    case 'items':
      return [aliasedItem(list.items.first), ...list.items.rest.map(aliasedItem)];
    case 'star':
      return [STAR, ...list.items.map(aliasedItem)];
  }
};

const selectNodeOf = (block: Block, entries: readonly Entry<CommonTableExpressionInfo>[]): SelectNode => {
  const groupBy = groupByOf(block.grouping);
  return {
    type: 'SELECT_NODE',
    modifiers: modifiersOf(block.closing),
    cte_map: { map: entries },
    select_list: selectListOf(block.list),
    from_table: block.from,
    where_clause: conjunctionOfAll(block.where),
    group_expressions: groupBy.expressions,
    group_sets: groupBy.sets,
    aggregate_handling: 'STANDARD_HANDLING',
    having: conjunctionOfAll(block.having),
    qualify: { present: 'no' },
  };
};

/** A block read by the next one as a subquery in FROM: the next block starts over its output columns, every one passed on by `*`. */
const wrapped = (block: Block): Block => ({
  from: { type: 'SUBQUERY', alias: ROW, subquery: { node: selectNodeOf(block, []), named_param_map: [] }, column_name_alias: [] },
  where: [],
  grouping: { grouped: 'no' },
  having: [],
  list: { list: 'star', below: block, items: [] },
  named: new Map(),
  width: block.width,
  closing: { closed: 'no' },
});

/** A block an operator may add a clause to: wrapped when ORDER BY or LIMIT closed it. */
const open = (block: Block): Block => {
  switch (block.closing.closed) {
    case 'no':
      return block;
    case 'yes':
      return wrapped(block);
  }
};

/** A block a grouping may add GROUP BY to: wrapped when it is closed or already grouped. */
const ungrouped = (block: Block): Block => {
  const opened = open(block);
  switch (opened.grouping.grouped) {
    case 'no':
      return opened;
    case 'yes':
      return wrapped(opened);
  }
};

const nonEmpty = <T>(items: readonly T[], at: RelationName): Result<NonEmpty<T>, LowerIssue> => {
  const gathered = gather(items);
  switch (gathered.gathered) {
    case 'none':
      return failed({ issue: 'empty-output', at });
    case 'some':
      return ok(gathered.items);
  }
};

/**
 * A block's output cut back to the columns its relation keeps, leaving out the hidden columns of the SELECTs under
 * it and every column nothing reads: named one by one, unless the block outputs exactly those already.
 */
const restricted = (block: Block, kept: ReadonlySet<string>, at: RelationName): Result<Block, LowerIssue> => {
  const names = outputNames(block);
  return names.every((name) => kept.has(name))
    ? ok(block)
    : andThen(all(names.filter((name) => kept.has(name)).map((name) => itemNamed(block, name))), (items) => map(nonEmpty(items, at), (listed) => withItems(block, listed)));
};

/** What an operator wrote over a block, and its written expressions, which decide whether it may fuse there. */
interface Attempt<T> {
  readonly value: T;
  readonly written: readonly Written[];
}

/** What an operator wrote, and the block it wrote it over. */
interface Placed<T> {
  readonly block: Block;
  readonly value: T;
}

/** An operator's expressions over a block, where they fuse into it; over the block wrapped, where they would not. */
const writtenOver = <T>(block: Block, write: (over: Block) => Result<Attempt<T>, LowerIssue>, fuses: (attempt: Attempt<T>) => boolean): Result<Placed<T>, LowerIssue> =>
  andThen(write(block), (attempt) => (fuses(attempt) ? ok({ block, value: attempt.value }) : placedOver(wrapped(block), write)));

/** An operator's expressions written over `over`, and `over` with them: where they do not fuse, the block below wrapped as a subquery. */
const placedOver = <T>(over: Block, write: (over: Block) => Result<Attempt<T>, LowerIssue>): Result<Placed<T>, LowerIssue> =>
  map(write(over), (attempt): Placed<T> => ({ block: over, value: attempt.value }));

/** Whether expressions written for an operator that keeps the SELECT list read none of its computed items. */
const readsNone = <T>(attempt: Attempt<T>): boolean => attempt.written.every((each) => each.reads.length === 0);

/** Whether expressions written for an operator that replaces the SELECT list compute each computed item again at most once. */
const readsOnce = <T>(attempt: Attempt<T>): boolean => {
  const items = itemsComputed(attempt.written.flatMap((each) => each.reads));
  return new Set(items).size === items.length;
};

const itemsAttempt = (sources: readonly Source[], resolve: Resolve): Result<Attempt<readonly Item[]>, LowerIssue> =>
  map(
    all(sources.map((source) => map(source.write(resolve), (written) => ({ item: { name: source.name, expression: written.expression, shape: written.shape } satisfies Item, written })))),
    (made) => ({ value: made.map((each) => each.item), written: made.map((each) => each.written) }),
  );

/** A block with an operator's shared expressions computed under it, and the hidden column that holds each. */
interface Layered {
  readonly block: Block;
  readonly hoisted: ReadonlyMap<ExpressionName, string>;
}

/** Whether a column of the layer below is carried through this layer: while a higher layer, or the operator, still reads it; a column nothing reads is not carried at all. */
const carried = (name: string, layer: number, tops: ReadonlyMap<string, number>): boolean => {
  const seen = seenIn(tops, name);
  switch (seen.seen) {
    case 'no':
      return false;
    case 'yes':
      return seen.binding > layer;
  }
};

/** What an operator passes on of the block its shared expressions are computed over: every column, as a filter and an order do; or only what it reads, as a projection and a grouping do, whose own items replace the rest. */
type Passes = 'every-column' | 'what-it-reads';

/** The highest layer that reads each column of the block under the layers, the operator above them reading every column it passes on. */
const baseTopsOf = (block: Block, plan: Plan, passes: Passes): ReadonlyMap<string, number> => {
  switch (passes) {
    case 'every-column':
      return new Map([...plan.reads, ...outputNames(block).map((name): readonly [string, number] => [name, UNBOUNDED])]);
    case 'what-it-reads':
      return plan.reads;
  }
};

/** A column of the SELECT below that a layer carries, read through as it is. */
const passedThrough = (name: string): Source => ({ name, write: (resolve) => resolve.column(name) });

/** One layer of a plan: its number, its shared expressions, and how many columns of the SELECT below it carries up. */
interface Layer {
  readonly layer: number;
  readonly members: readonly Planned[];
  readonly carries: number;
}

/** How many columns a layer drops: those whose readers stop at it. */
const droppedBy = (stopping: Seen<readonly number[]>): number => {
  switch (stopping.seen) {
    case 'yes':
      return stopping.binding.length;
    case 'no':
      return 0;
  }
};

/**
 * The layers of a plan, lowest first, each with how many columns of the SELECT below it it carries up: of those
 * below it, every one some layer above it, or the operator, still reads. A column is below a layer from where it is
 * made, the block under the layers or a lower layer, until the highest layer that reads it, so the count follows
 * from what each layer makes and where each column's readers stop, without reading the columns themselves: the
 * first layer drops what nothing reads or only it reads, and each later one what only it reads.
 */
const layersOf = (plan: Plan, base: Block, tops: ReadonlyMap<string, number>): readonly Layer[] => {
  const stops = Map.groupBy(tops.values(), (top) => top);
  const droppedFirst = outputNames(base).filter((name) => !carried(name, 1, tops)).length;
  return Array.from(Map.groupBy(plan.hoisted, (each) => each.layer), ([layer, members]) => ({ layer, members }))
    .toSorted((lower, higher) => lower.layer - higher.layer)
    .reduce<{ readonly below: number; readonly layers: readonly Layer[] }>(
      (sofar, each) => {
        const carries = sofar.below - (each.layer === 1 ? droppedFirst : droppedBy(seenIn(stops, each.layer)));
        return { below: carries + each.members.length, layers: [...sofar.layers, { ...each, carries }] };
      },
      { below: base.width, layers: [] },
    ).layers;
};

/**
 * A layer that fuses into the SELECT below it: what that SELECT computes and a layer above still reads, carried, and
 * the layer's shared expressions, written over it; where that SELECT passes columns on by `*`, it still does.
 */
const fusedLayer = (opened: Block, items: readonly Item[], at: RelationName): Result<Block, LowerIssue> => {
  switch (opened.list.list) {
    case 'items':
      return map(nonEmpty(items, at), (listed) => withItems(opened, listed));
    case 'star':
      return ok(withPassedOn(opened, opened.list.below, items));
  }
};

/**
 * A layer over the SELECT below it as a subquery. It writes `*` where the columns `*` would carry that nothing above
 * reads are fewer than those it would name, and names the columns it carries otherwise: so a layer under an
 * operator that passes on every column of a wide table writes its own expressions alone, and one under an operator
 * that reads a few of them carries no more than those.
 */
const wrappedLayer = (opened: Block, layer: Layer, members: readonly Source[], tops: ReadonlyMap<string, number>, resolveOf: (block: Block) => Resolve, at: RelationName): Result<Block, LowerIssue> => {
  const over = wrapped(opened);
  return opened.width - layer.carries < layer.carries
    ? map(itemsAttempt(members, resolveOf(over)), (attempt) => withPassedOn(over, opened, attempt.value))
    : andThen(
        itemsAttempt(
          [
            ...outputNames(opened)
              .filter((name) => carried(name, layer.layer, tops))
              .map(passedThrough),
            ...members,
          ],
          resolveOf(over),
        ),
        (attempt) => map(nonEmpty(attempt.value, at), (listed) => withItems(over, listed)),
      );
};

/**
 * One layer: what the layers above still read, carried through, and this layer's shared expressions, each written
 * over the layers below it, fused into the SELECT below where nothing is computed twice.
 */
const layerOver = (below: Block, layer: Layer, tops: ReadonlyMap<string, number>, resolveOf: (block: Block) => Resolve, reading: Lowering, at: RelationName): Result<Block, LowerIssue> => {
  const opened = open(below);
  const members = layer.members.map((member): Source => ({ name: member.column, write: (resolve) => operationWritten(member.binding.operation, resolve, reading) }));
  const kept = ownItems(opened.list)
    .filter((item) => carried(item.name, layer.layer, tops))
    .map((item) => passedThrough(item.name));
  return andThen(itemsAttempt([...kept, ...members], resolveOf(opened)), (fused) =>
    readsOnce(fused) ? fusedLayer(opened, fused.value, at) : wrappedLayer(opened, layer, members, tops, resolveOf, at),
  );
};

/**
 * A block with each layer of a plan built over it, lowest first. A shared expression's layer is one above the
 * deepest shared expression it reads, so whatever a layer's members read through a hidden column lies in a layer
 * below theirs, and one map of every hidden column, made once, serves each layer.
 */
const layered = (base: Layered, plan: Plan, passes: Passes, resolveOf: (block: Block) => Resolve, lowering: Lowering, at: RelationName): Result<Layered, LowerIssue> => {
  const hoisted = new Map([...base.hoisted, ...plan.hoisted.map((member): readonly [ExpressionName, string] => [member.binding.name, member.column])]);
  const reading: Lowering = { ...lowering, hoisted };
  const tops = new Map([...baseTopsOf(base.block, plan, passes), ...plan.hoisted.map((each): readonly [string, number] => [each.column, each.top])]);
  return map(
    layersOf(plan, base.block, tops).reduce<Result<Block, LowerIssue>>((built, layer) => andThen(built, (below) => layerOver(below, layer, tops, resolveOf, reading, at)), ok(base.block)),
    (block): Layered => ({ block, hoisted }),
  );
};

/** An operator's shared expressions, computed in layers over its input, which it reads row by row. */
const sharedUnder = (input: Block, roots: readonly Root[], passes: Passes, lowering: Lowering, at: RelationName): Result<Layered, LowerIssue> =>
  andThen(roots.length === 0 ? ok(UNSHARED) : planOf(roots, 'rows', new Set(outputNames(input)), lowering), (plan) => layered({ block: input, hoisted: new Map() }, plan, passes, rowsResolve, lowering, at));

/**
 * A clause's conjuncts with a predicate added, unless the clause already holds it and evaluating it again gives the
 * same answer: a predicate ANDed with itself is the predicate, TRUE, FALSE or NULL alike. Two filters with one pure
 * predicate read one expression, since reification shares it, and would otherwise compute it twice.
 */
const withConjunct = (conjuncts: readonly ParsedExpression[], predicate: ParsedExpression, repeatable: boolean): readonly ParsedExpression[] => {
  const key = writeParsedExpression(predicate);
  return repeatable && conjuncts.some((conjunct) => writeParsedExpression(conjunct) === key) ? conjuncts : [...conjuncts, predicate];
};

const conjoined = (block: Block, predicate: ParsedExpression, repeatable: boolean): Block => {
  switch (block.grouping.grouped) {
    case 'no':
      return { ...block, where: withConjunct(block.where, predicate, repeatable) };
    case 'yes':
      return { ...block, having: withConjunct(block.having, predicate, repeatable) };
  }
};

/** Whether an atom gives the same value on a row however many times it is evaluated there: any but a volatile expression. */
const repeatableAtom = (atom: Atom, lowering: Lowering): boolean => {
  switch (atom.atom) {
    case 'expression': {
      const binding = seenIn(lowering.expressions, atom.name);
      switch (binding.seen) {
        case 'yes':
          return binding.binding.purity !== 'volatile';
        case 'no':
          return false;
      }
    }
    case 'column':
    case 'key':
    case 'param':
      return true;
  }
};

/** A filter's predicate runs on every row of its input: earlier filters have already removed theirs, and its own conjuncts run in no order DuckDB promises. */
const filtered = (input: Block, predicate: Atom, kept: ReadonlySet<string>, at: RelationName, lowering: Lowering): Result<Block, LowerIssue> =>
  andThen(sharedUnder(input, [everyRow(predicate)], 'every-column', lowering, at), (shared) => {
    const reading: Lowering = { ...lowering, hoisted: shared.hoisted };
    return andThen(
      writtenOver(open(shared.block), (over) => map(atomWritten(predicate, rowsResolve(over), reading), (written) => ({ value: written.expression, written: [written] })), readsNone),
      ({ block, value }) => restricted(conjoined(block, value, repeatableAtom(predicate, lowering)), kept, at),
    );
  });

const projected = (input: Block, items: readonly NamedAtom[], at: RelationName, lowering: Lowering): Result<Block, LowerIssue> =>
  andThen(
    sharedUnder(
      input,
      items.map((named) => everyRow(named.value)),
      'what-it-reads',
      lowering,
      at,
    ),
    (shared) => {
      const reading: Lowering = { ...lowering, hoisted: shared.hoisted };
      return andThen(
        writtenOver(
          open(shared.block),
          (over) =>
            itemsAttempt(
              items.map((named) => sourceOf(named, reading)),
              rowsResolve(over),
            ),
          readsOnce,
        ),
        ({ block, value }) => map(nonEmpty(value, at), (outputs) => withItems(block, outputs)),
      );
    },
  );

const keyWritten = (named: NamedAtom, resolve: Resolve, lowering: Lowering): Result<WrittenKey, LowerIssue> => map(atomWritten(named.value, resolve, lowering), (written) => ({ name: named.name, written }));

/** A grouping written over a block: its keys over the block's rows, its items over those keys and the block's rows. */
interface Grouped {
  readonly keys: readonly WrittenKey[];
  readonly items: readonly Item[];
}

const groupAttempt = (over: Block, keys: readonly NamedAtom[], items: readonly Source[], lowering: Lowering): Result<Attempt<Grouped>, LowerIssue> =>
  andThen(all(keys.map((key) => keyWritten(key, rowsResolve(over), lowering))), (written) =>
    map(itemsAttempt(items, groupResolve(over, written)), (outputs) => ({
      value: { keys: written, items: outputs.value },
      written: [...written.map((key) => key.written), ...outputs.written],
    })),
  );

/** Whether DuckDB groups by a key as written: it refuses a parameter in GROUP BY. */
const groupable = (key: WrittenKey): boolean => {
  switch (key.written.shape) {
    case 'parameter':
      return false;
    case 'column':
    case 'bound':
    case 'computed':
      return true;
  }
};

/** GROUP BY over a block: fused into it where it is open and ungrouped and nothing is computed twice, over it as a subquery otherwise. */
const groupedOver = (input: Block, keys: readonly NamedAtom[], items: readonly Source[], at: RelationName, lowering: Lowering): Result<Block, LowerIssue> =>
  andThen(
    writtenOver(ungrouped(input), (over) => groupAttempt(over, keys, items, lowering), (attempt) => readsOnce(attempt) && attempt.value.keys.every(groupable)),
    ({ block, value }) => map(nonEmpty(value.items, at), (outputs): Block => withItems({ ...block, grouping: { grouped: 'yes', keys: value.keys.map((key) => key.written.expression) } }, outputs)),
  );

/** What an aggregate reads, evaluated on every row below its grouping. */
const argumentRoots = (leaf: Leaf): readonly Root[] => operandsOf(leaf.binding.operation).map((operand) => everyRow(operand.atom));

/** The SELECT of a grouping whose items share an expression: each key, and each aggregate the items read, as columns. */
const leavesOf = (keys: readonly NamedAtom[], groups: Plan, lowering: Lowering): readonly Source[] => [
  ...keys.map((key): Source => ({ name: key.name, write: (resolve) => resolve.key(key.name) })),
  ...groups.aggregates.map((leaf): Source => ({ name: leaf.column, write: (resolve) => operationWritten(leaf.binding.operation, resolve, lowering) })),
];

/** A grouping's items as a projection over its keys and aggregates, which shares what they share like any other. */
const projectedOverGroups = (leaves: Block, items: readonly NamedAtom[], groups: Plan, at: RelationName, lowering: Lowering): Result<Block, LowerIssue> =>
  andThen(
    layered({ block: leaves, hoisted: new Map(groups.aggregates.map((leaf): readonly [ExpressionName, string] => [leaf.binding.name, leaf.column])) }, groups, 'what-it-reads', leafResolve, lowering, at),
    (shared) => {
      const reading: Lowering = { ...lowering, hoisted: shared.hoisted };
      return andThen(
        writtenOver(
          open(shared.block),
          (over) =>
            itemsAttempt(
              items.map((named) => sourceOf(named, reading)),
              leafResolve(over),
            ),
          readsOnce,
        ),
        ({ block, value }) => map(nonEmpty(value, at), (outputs) => withItems(block, outputs)),
      );
    },
  );

/**
 * A grouping shares what its keys and its aggregates' arguments read twice in layers under it, on the rows. Where its
 * items share an expression of its groups, it groups into a SELECT of its keys and aggregates, and its items are a
 * projection above that.
 */
/** The one column of a grouping none of whose items is read: a count of its rows, which reads nothing. */
const rowsCounted = (name: string): Source => ({ name, write: () => ok({ expression: functionCall('count_star', [], false), shape: 'bound', reads: [] }) });

const grouped = (input: Block, keys: readonly NamedAtom[], items: readonly NamedAtom[], unread: string, at: RelationName, lowering: Lowering): Result<Block, LowerIssue> =>
  andThen(
    planOf(
      items.map((named) => everyRow(named.value)),
      'groups',
      new Set(keys.map((key) => key.name)),
      lowering,
    ),
    (groups) =>
      andThen(sharedUnder(input, [...keys.map((key) => everyRow(key.value)), ...groups.aggregates.flatMap(argumentRoots)], 'what-it-reads', lowering, at), (rows) => {
        const reading: Lowering = { ...lowering, hoisted: rows.hoisted };
        return groups.hoisted.length === 0
          ? groupedOver(
              rows.block,
              keys,
              items.length === 0 ? [rowsCounted(unread)] : items.map((named) => sourceOf(named, reading)),
              at,
              reading,
            )
          : andThen(groupedOver(rows.block, keys, leavesOf(keys, groups, reading), at, reading), (leaves) => projectedOverGroups(leaves, items, groups, at, lowering));
      }),
  );

const DIRECTIONS = { ASC: 'ASCENDING', DESC: 'DESCENDING' } as const;

/** An order's key: a column named by its alias, which copies nothing; anything else written over the block. */
const orderKeyWritten = (block: Block, key: OrderAtom, lowering: Lowering): Result<Written, LowerIssue> => {
  const atom = key.value;
  switch (atom.atom) {
    case 'column':
      return map(itemNamed(block, atom.name), (item): Written => ({ expression: aliasOf(item.name), shape: 'column', reads: [] }));
    case 'key':
    case 'param':
    case 'expression':
      return atomWritten(atom, rowsResolve(block), lowering);
  }
};

/** What an order key reads: nothing for a column, which the key names by its alias. */
const orderRoots = (key: OrderAtom): readonly Root[] => {
  const atom = key.value;
  switch (atom.atom) {
    case 'column':
      return [];
    case 'key':
    case 'param':
    case 'expression':
      return [everyRow(atom)];
  }
};

const ordersAttempt = (block: Block, keys: readonly OrderAtom[], lowering: Lowering): Result<Attempt<readonly OrderByNode[]>, LowerIssue> =>
  map(
    all(keys.map((key) => map(orderKeyWritten(block, key, lowering), (written) => ({ order: { type: DIRECTIONS[key.direction], null_order: key.nulls, expression: written.expression } satisfies OrderByNode, written })))),
    (made) => ({ value: made.map((each) => each.order), written: made.map((each) => each.written) }),
  );

const limitOf = (count: Limit, lowering: Lowering): Result<Nullable<ParsedExpression>, LowerIssue> => {
  switch (count.limit) {
    case 'none':
      return ok({ present: 'no' });
    case 'first':
      return map(parameterOf(count.count, lowering), (value): Nullable<ParsedExpression> => ({ present: 'yes', value }));
  }
};

/** ORDER BY and LIMIT, which close a block. */
const closedBy = (input: Block, keys: readonly OrderAtom[], count: Limit, kept: ReadonlySet<string>, at: RelationName, lowering: Lowering): Result<Block, LowerIssue> =>
  andThen(sharedUnder(input, keys.flatMap(orderRoots), 'every-column', lowering, at), (shared) => {
    const reading: Lowering = { ...lowering, hoisted: shared.hoisted };
    return andThen(writtenOver(open(shared.block), (over) => ordersAttempt(over, keys, reading), readsNone), ({ block, value }) =>
      andThen(limitOf(count, lowering), (limit) => restricted({ ...block, closing: { closed: 'yes', orders: value, limit } }, kept, at)),
    );
  });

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

/** A relation lowered: a block the one relation reading it fuses into, or a WITH entry the relations reading it read by name. */
type Form =
  | { readonly form: 'block'; readonly block: Block }
  | { readonly form: 'shared'; readonly name: RelationName; readonly block: Block; readonly materialized: CTEMaterialize };

/** The block a relation reading a lowered relation starts from. */
const blockToRead = (form: Form): Result<Block, LowerIssue> => {
  switch (form.form) {
    case 'block':
      return ok(form.block);
    case 'shared':
      return map(nonEmpty(outputNames(form.block), form.name), (names) => readThrough(tableNamed([form.name]), names));
  }
};

type Forms = ReadonlyMap<RelationName, Result<Form, LowerIssue>>;

const inputOf = (forms: Forms, name: RelationName): Result<Block, LowerIssue> => {
  const seen = seenIn(forms, name);
  switch (seen.seen) {
    case 'no':
      return failed({ issue: 'unbound-relation', name });
    case 'yes':
      return andThen(seen.binding, blockToRead);
  }
};

/** The columns of each relation that something reads. */
type Live = ReadonlyMap<RelationName, ReadonlySet<string>>;

const NOTHING_READ: ReadonlySet<string> = new Set();

/** The input columns some atoms read, through the expressions they are computed from, each expression walked once. */
const columnsReadIn = (atoms: readonly Atom[], expressions: ReadonlyMap<ExpressionName, ExpressionBinding>): readonly string[] => {
  const columns = new Set<string>();
  const walked = new Set<ExpressionName>();
  const walk = (atom: Atom): void => {
    switch (atom.atom) {
      case 'column':
        columns.add(atom.name);
        break;
      case 'key':
      case 'param':
        break;
      case 'expression': {
        const binding = seenIn(expressions, atom.name);
        switch (binding.seen) {
          case 'yes':
            if (!walked.has(atom.name)) {
              walked.add(atom.name);
              for (const operand of atomsOfOperation(binding.binding.operation)) {
                walk(operand);
              }
            }
            break;
          case 'no':
            break;
        }
        break;
      }
    }
  };
  for (const atom of atoms) {
    walk(atom);
  }
  return [...columns];
};

/**
 * What a relation none of whose columns is read keeps: a projection, nothing, since its readers read its input in
 * its place; a grouping, nothing, since it outputs a count of its rows (`grouped`); any other relation, its first
 * column, since a SELECT outputs one at least.
 */
const keptUnread = (binding: RelationBinding): ReadonlySet<string> => {
  switch (binding.operation.op) {
    case 'select':
    case 'group':
      return NOTHING_READ;
    case 'source':
    case 'where':
    case 'first-rows': {
      const columns = gather(binding.columns);
      switch (columns.gathered) {
        case 'none':
          return NOTHING_READ;
        case 'some':
          return new Set([columns.items.first.name]);
      }
    }
  }
};

/** The columns an order keeps in its own output whether or not anything reads them: those its keys read, which ORDER BY names by alias. */
const orderedBy = (operation: RelationOperation, expressions: ReadonlyMap<ExpressionName, ExpressionBinding>): readonly string[] => {
  switch (operation.op) {
    case 'first-rows':
      return columnsReadIn(
        itemsOf(operation.keys).map((key) => key.value),
        expressions,
      );
    case 'source':
    case 'where':
    case 'select':
    case 'group':
      return [];
  }
};

/** The columns a relation reads of the relation it reads. */
interface Wanted {
  readonly from: RelationName;
  readonly names: readonly string[];
}

/** What a relation that keeps `kept` reads of its input: a filter and an order, what they pass on and what they test; a projection, what its live items read; a grouping, what its keys read, and what its live items read inside their aggregates. */
const wantedBy = (operation: RelationOperation, kept: ReadonlySet<string>, expressions: ReadonlyMap<ExpressionName, ExpressionBinding>): readonly Wanted[] => {
  switch (operation.op) {
    case 'source':
      return [];
    case 'where':
      return [{ from: operation.from, names: [...kept, ...columnsReadIn([operation.predicate], expressions)] }];
    case 'first-rows':
      return [{ from: operation.from, names: [...kept, ...columnsReadIn(itemsOf(operation.keys).map((key) => key.value), expressions)] }];
    case 'select':
      return [{ from: operation.from, names: columnsReadIn(operation.items.filter((item) => kept.has(item.name)).map((item) => item.value), expressions) }];
    case 'group':
      return [{ from: operation.from, names: columnsReadIn([...operation.keys, ...operation.items.filter((item) => kept.has(item.name))].map((each) => each.value), expressions) }];
  }
};

/**
 * The columns of each relation that something reads, in one pass with readers first: every column of the relation
 * the statement returns, and of each other relation, what its readers' live parts read (`wantedBy`). An item no one
 * reads is dead: it is never lowered, and the sharing only it needed never happens.
 */
const liveOf = (program: Program, expressions: ReadonlyMap<ExpressionName, ExpressionBinding>): Live => {
  const wanted = new Map(
    program.relations.filter((binding) => binding.name === program.body.relation).map((binding): readonly [RelationName, ReadonlySet<string>] => [binding.name, new Set(binding.columns.map((column) => column.name))]),
  );
  const live = new Map<RelationName, ReadonlySet<string>>();
  const wantedOf = (relation: RelationName): ReadonlySet<string> => {
    const seen = seenIn(wanted, relation);
    switch (seen.seen) {
      case 'yes':
        return seen.binding;
      case 'no':
        return NOTHING_READ;
    }
  };
  for (const binding of program.relations.toReversed()) {
    const needed = wantedOf(binding.name);
    const kept = new Set([...(needed.size > 0 ? needed : keptUnread(binding)), ...orderedBy(binding.operation, expressions)]);
    live.set(binding.name, kept);
    for (const each of wantedBy(binding.operation, kept, expressions)) {
      wanted.set(each.from, new Set([...wantedOf(each.from), ...each.names]));
    }
  }
  return live;
};

/** The columns a relation keeps, none where `live` holds none for it. */
const liveIn = (live: Live, name: RelationName): ReadonlySet<string> => {
  const seen = seenIn(live, name);
  switch (seen.seen) {
    case 'yes':
      return seen.binding;
    case 'no':
      return NOTHING_READ;
  }
};

/** A relation lowered with only its live columns: a projection none of whose columns is read is the block it reads. */
const blockOf = (binding: RelationBinding, forms: Forms, lowering: Lowering, live: Live): Result<Block, LowerIssue> => {
  const operation = binding.operation;
  const kept = liveIn(live, binding.name);
  switch (operation.op) {
    case 'source':
      return map(nonEmpty(binding.columns.map((column) => column.name).filter((name) => kept.has(name)), binding.name), (names) => readThrough(originTable(operation.source.origin, binding.name), names));
    case 'where':
      return andThen(inputOf(forms, operation.from), (input) => filtered(input, operation.predicate, kept, binding.name, lowering));
    case 'select': {
      const items = operation.items.filter((item) => kept.has(item.name));
      return items.length === 0 ? inputOf(forms, operation.from) : andThen(inputOf(forms, operation.from), (input) => projected(input, items, binding.name, lowering));
    }
    case 'group':
      return andThen(inputOf(forms, operation.from), (input) => grouped(input, operation.keys, operation.items.filter((item) => kept.has(item.name)), unreadName(binding), binding.name, lowering));
    case 'first-rows':
      return andThen(inputOf(forms, operation.from), (input) => closedBy(input, itemsOf(operation.keys), operation.count, kept, binding.name, lowering));
  }
};

/** The name a relation none of whose columns is read outputs its one column under: its first column's, or its own. */
const unreadName = (binding: RelationBinding): string => {
  const columns = gather(binding.columns);
  switch (columns.gathered) {
    case 'none':
      return binding.name;
    case 'some':
      return columns.items.first.name;
  }
};

/**
 * A shared relation is MATERIALIZED when its rows are not determined, which includes every relation that computes
 * something volatile: DuckDB 2.0 may inline any other WITH entry (`cte_inlining.cpp`), and inlined, it would be
 * evaluated again for each read.
 */
const materializedOf = (binding: RelationBinding): CTEMaterialize => {
  switch (binding.determinism) {
    case 'nondeterministic':
      return 'CTE_MATERIALIZE_ALWAYS';
    case 'deterministic':
      return 'CTE_MATERIALIZE_DEFAULT';
  }
};

/** A relation read more than once is shared; any other fuses into the one relation that reads it. */
const formOf = (binding: RelationBinding, block: Block): Form => (binding.uses > 1 ? { form: 'shared', name: binding.name, block, materialized: materializedOf(binding) } : { form: 'block', block });

/** Every relation's form, made once, in one pass over the relations in order: each reads only earlier ones. */
const formsOf = (program: Program, lowering: Lowering, live: Live): Forms => {
  const forms = new Map<RelationName, Result<Form, LowerIssue>>();
  for (const binding of program.relations) {
    forms.set(binding.name, map(blockOf(binding, forms, lowering, live), (block) => formOf(binding, block)));
  }
  return forms;
};

const entryOf = (form: Form): readonly Entry<CommonTableExpressionInfo>[] => {
  switch (form.form) {
    case 'block':
      return [];
    case 'shared':
      return [{ key: form.name, value: { aliases: [], materialized: form.materialized, key_targets: [], payload_aggregates: [], query_node: selectNodeOf(form.block, []) } }];
  }
};

/** The WITH entries: every shared relation, in the program's order. */
const entriesOf = (program: Program, forms: Forms): Result<readonly Entry<CommonTableExpressionInfo>[], LowerIssue> =>
  map(
    all(
      program.relations.map((binding) => {
        const seen = seenIn(forms, binding.name);
        switch (seen.seen) {
          case 'no':
            return failed({ issue: 'unbound-relation', name: binding.name });
          case 'yes':
            return map(seen.binding, entryOf);
        }
      }),
    ),
    (entries) => entries.flat(),
  );

/** The statement's own SELECT: the relation it returns, ordered and limited where the body says so. */
const bodyBlock = (program: Program, forms: Forms, lowering: Lowering): Result<Block, LowerIssue> => {
  const body = program.body;
  switch (body.body) {
    case 'rows':
      return inputOf(forms, body.relation);
    case 'ordered':
      return andThen(inputOf(forms, body.relation), (input) => closedBy(input, itemsOf(body.keys), body.count, new Set(outputNames(input)), body.relation, lowering));
  }
};

/** Every parameter a program reads, in the order its bindings read them. */
const paramsIn = (program: Program): readonly AnyParam[] => {
  const atoms = [...program.expressions.flatMap((binding) => atomsOfOperation(binding.operation)), ...program.relations.flatMap((binding) => atomsOfRelation(binding.operation)), ...atomsOfBody(program.body)];
  const limits = [...program.relations.flatMap(limitOfRelation), ...limitOfBody(program)];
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

/** A verified program, as DuckDB's tree: shared relations as WITH entries, everything else fused into as few SELECTs as it can be. */
export const lower = (program: Program): Result<Lowered, LowerIssue> => {
  const lowering: Lowering = {
    expressions: new Map(program.expressions.map((binding) => [binding.name, binding])),
    identifiers: identifiersOf(program),
    readers: readersOf(program),
    hoisted: new Map(),
  };
  const forms = formsOf(program, lowering, liveOf(program, lowering.expressions));
  return andThen(entriesOf(program, forms), (entries) =>
    map(bodyBlock(program, forms, lowering), (block) => ({
      statement: { node: selectNodeOf(block, entries), named_param_map: [] },
      params: new Map([...lowering.identifiers].map(([param, identifier]) => [identifier, param])),
      raw: rawSourcesOf(program),
    })),
  );
};
