/**
 * Reification: a query's DAG of immutable nodes, into A-normal form. A node read in several places is one
 * object, so it becomes one binding, read as many times as it is referenced. A pure expression built twice
 * with the same operation over the same atoms is one binding (hash-consing). A CTE frame is the relation it
 * defines, bound once wherever it is read: that relation reads nothing from outside itself, so binding it is
 * always in scope. Bindings are made after everything they read, and carry their purity, determinism,
 * effects and type; use counts are counted once every binding is made.
 */
import type { AnyExpr, ExprNode, Schema } from '../ast/expr.ts';
import { insideLets, type Item, type OrderNode, type OrderedPlan, type Order, type PlanOf, type Query, type RelNode, type SourceColumn } from '../ast/relation.ts';
import type { Effect } from '../types/axes.ts';
import { gather, type NonEmpty } from '../types/result.ts';
import {
  countIn,
  readsIn,
  type Atom,
  type Body,
  type Determinism,
  type ExpressionBinding,
  type NamedAtom,
  type Operation,
  type OrderAtom,
  type Program,
  type Purity,
  type RelationBinding,
  type RelationOperation,
} from './ir.ts';

/** The purity of a value computed from two others: the less pure of them. */
const PURITY_JOIN = {
  pure: { pure: 'pure', stable: 'stable', volatile: 'volatile' },
  stable: { pure: 'stable', stable: 'stable', volatile: 'volatile' },
  volatile: { pure: 'volatile', stable: 'volatile', volatile: 'volatile' },
} as const satisfies { readonly [A in Purity]: { readonly [B in Purity]: Purity } };

const purityOf = (purities: readonly Purity[]): Purity => purities.reduce<Purity>((joined, purity) => PURITY_JOIN[joined][purity], 'pure');

const effectsOf = (effects: readonly Effect[]): readonly Effect[] => [...new Set(effects)].toSorted();

/** What reification has bound so far, and the binding each DAG node became. */
interface Bound {
  readonly relations: readonly RelationBinding[];
  readonly expressions: readonly ExpressionBinding[];
  readonly relationOf: ReadonlyMap<RelNode, RelationBinding>;
  readonly expressionOf: ReadonlyMap<AnyExpr, ExpressionBinding>;
}

/** A value reification made, and everything bound by then. */
interface Reified<T> {
  readonly bound: Bound;
  readonly value: T;
}

/** An atom an operation reads, with the purity and effects of what it reads. */
interface Read {
  readonly atom: Atom;
  readonly purity: Purity;
  readonly effects: readonly Effect[];
}

/** A node already bound, or not yet. */
type Seen<B> = { readonly seen: 'yes'; readonly binding: B } | { readonly seen: 'no' };

const seenIn = <K, B>(bindings: ReadonlyMap<K, B>, key: K): Seen<B> => {
  const binding = bindings.get(key);
  return binding === undefined ? { seen: 'no' } : { seen: 'yes', binding };
};

const sameAtom = (left: Atom, right: Atom): boolean => {
  switch (left.atom) {
    case 'column':
      return right.atom === 'column' && right.scope === left.scope && right.name === left.name;
    case 'key':
      return right.atom === 'key' && right.group === left.group && right.name === left.name;
    case 'param':
      return right.atom === 'param' && right.param === left.param;
    case 'expression':
      return right.atom === 'expression' && right.name === left.name;
  }
};

/**
 * Whether two operations compute the same value from the same atoms. A `coalesce` is shared by identity
 * only: its operands are ordered, and comparing two of them in order would pair two lists by position.
 */
const sameOperation = (left: Operation, right: Operation): boolean => {
  switch (left.op) {
    case 'binary':
      return right.op === 'binary' && right.operator === left.operator && sameAtom(right.left, left.left) && sameAtom(right.right, left.right);
    case 'not':
    case 'is-null':
    case 'is-not-null':
      return right.op === left.op && sameAtom(right.operand, left.operand);
    case 'cast':
    case 'try-cast':
      return right.op === left.op && right.type === left.type && sameAtom(right.operand, left.operand);
    case 'coalesce':
      return false;
    case 'count-rows':
      return right.op === 'count-rows' && right.group === left.group;
    case 'aggregate':
      return right.op === 'aggregate' && right.group === left.group && right.function === left.function && sameAtom(right.argument, left.argument);
  }
};

/** Reads one expression: an atom as it is, any other expression through its binding, made now if it is new. */
const readOf = (expr: AnyExpr, bound: Bound): Reified<Read> => {
  const node = expr.node;
  switch (node.node) {
    case 'column':
      return { bound, value: { atom: { atom: 'column', scope: node.scope, name: node.name }, purity: 'pure', effects: [] } };
    case 'key':
      return { bound, value: { atom: { atom: 'key', group: node.group, name: node.name }, purity: 'pure', effects: [] } };
    case 'param':
      return { bound, value: { atom: { atom: 'param', param: node.param }, purity: 'pure', effects: [] } };
    case 'binary':
    case 'not':
    case 'is-null':
    case 'is-not-null':
    case 'cast':
    case 'try-cast':
    case 'coalesce':
    case 'count-rows':
    case 'aggregate': {
      const seen = seenIn(bound.expressionOf, expr);
      switch (seen.seen) {
        case 'yes':
          return { bound, value: readOfBinding(seen.binding) };
        case 'no':
          return boundExpression(expr, node, bound);
      }
    }
  }
};

const readOfBinding = (binding: ExpressionBinding): Read => ({ atom: { atom: 'expression', name: binding.name }, purity: binding.purity, effects: binding.effects });

/** Reads a list of expressions in order, binding what each needs. */
const readsOf = (exprs: readonly AnyExpr[], bound: Bound): Reified<readonly Read[]> =>
  exprs.reduce<Reified<readonly Read[]>>(
    (sofar, expr) => {
      const read = readOf(expr, sofar.bound);
      return { bound: read.bound, value: [...sofar.value, read.value] };
    },
    { bound, value: [] },
  );

/** An operation over the reads of an expression's operands. */
interface Operated {
  readonly operation: Operation;
  readonly reads: readonly Read[];
}

/** An expression node that is not an atom: the ones that get a binding. */
type BoundNode = Exclude<ExprNode, { readonly node: 'column' | 'key' | 'param' }>;

const operatedOf = (node: BoundNode, bound: Bound): Reified<Operated> => {
  switch (node.node) {
    case 'count-rows':
      return { bound, value: { operation: { op: 'count-rows', group: node.group }, reads: [] } };
    case 'binary': {
      const left = readOf(node.left, bound);
      const right = readOf(node.right, left.bound);
      return { bound: right.bound, value: { operation: { op: 'binary', operator: node.operator, left: left.value.atom, right: right.value.atom }, reads: [left.value, right.value] } };
    }
    case 'not':
    case 'is-null':
    case 'is-not-null': {
      const operand = readOf(node.operand, bound);
      return { bound: operand.bound, value: { operation: { op: node.node, operand: operand.value.atom }, reads: [operand.value] } };
    }
    case 'cast':
    case 'try-cast': {
      const operand = readOf(node.operand, bound);
      return { bound: operand.bound, value: { operation: { op: node.node, operand: operand.value.atom, type: node.type }, reads: [operand.value] } };
    }
    case 'coalesce': {
      const first = readOf(node.operands.first, bound);
      const rest = readsOf(node.operands.rest, first.bound);
      return {
        bound: rest.bound,
        value: { operation: { op: 'coalesce', operands: { first: first.value.atom, rest: rest.value.map((read) => read.atom) } }, reads: [first.value, ...rest.value] },
      };
    }
    case 'aggregate': {
      const argument = readOf(node.argument, bound);
      return { bound: argument.bound, value: { operation: { op: 'aggregate', group: node.group, function: node.function, argument: argument.value.atom }, reads: [argument.value] } };
    }
  }
};

/** Remembers the binding an expression became, among the expressions bound by then. */
const remembered = (expr: AnyExpr, binding: ExpressionBinding, bound: Bound, expressions: readonly ExpressionBinding[]): Reified<Read> => ({
  bound: { ...bound, expressions, expressionOf: new Map([...bound.expressionOf, [expr, binding]]) },
  value: readOfBinding(binding),
});

/**
 * Binds an expression not bound yet: its operands first, then its operation under the next name, unless a
 * pure binding already computes the same operation over the same atoms, which it then is.
 */
const boundExpression = (expr: AnyExpr, node: BoundNode, bound: Bound): Reified<Read> => {
  const operated = operatedOf(node, bound);
  const purity = purityOf(operated.value.reads.map((read) => read.purity));
  const same = gather(purity === 'pure' ? operated.bound.expressions.filter((existing) => existing.purity === 'pure' && sameOperation(existing.operation, operated.value.operation)) : []);
  switch (same.gathered) {
    case 'some':
      return remembered(expr, same.items.first, operated.bound, operated.bound.expressions);
    case 'none': {
      const binding: ExpressionBinding = {
        name: `e${operated.bound.expressions.length + 1}`,
        operation: operated.value.operation,
        column: expr.column,
        level: expr.level,
        purity,
        effects: effectsOf(expr.effects),
        uses: 0,
      };
      return remembered(expr, binding, operated.bound, [...operated.bound.expressions, binding]);
    }
  }
};

/** Whether an operation picks rows by an order whose ties DuckDB breaks: the first rows of an order whose keys are not known to be total. */
const breaksTies = (operation: RelationOperation): boolean => {
  switch (operation.op) {
    case 'first-rows':
      return true;
    case 'source':
    case 'where':
    case 'select':
    case 'group':
      return false;
  }
};

/** A relation is determined when it breaks no ties, computes nothing volatile, and reads only determined relations. */
const determinismOf = (operation: RelationOperation, purity: Purity, from: readonly RelationBinding[]): Determinism =>
  breaksTies(operation) || purity === 'volatile' || from.some((input) => input.determinism === 'nondeterministic') ? 'nondeterministic' : 'deterministic';

/** What a relation's operation reads besides its input relations, and the columns it outputs. */
interface Operands {
  readonly reads: readonly Read[];
  readonly from: readonly RelationBinding[];
  readonly columns: readonly SourceColumn[];
}

/** Binds a relation operation under the next name, and remembers the node it came from. */
const boundRelation = (node: RelNode, operation: RelationOperation, operands: Operands, bound: Bound): Reified<RelationBinding> => {
  const purity = purityOf([...operands.reads.map((read) => read.purity), ...operands.from.map((input) => input.purity)]);
  const binding: RelationBinding = {
    name: `r${bound.relations.length + 1}`,
    operation,
    columns: operands.columns,
    purity,
    determinism: determinismOf(operation, purity, operands.from),
    effects: effectsOf([...operands.reads.flatMap((read) => read.effects), ...operands.from.flatMap((input) => input.effects)]),
    uses: 0,
  };
  return { bound: { ...bound, relations: [...bound.relations, binding], relationOf: new Map([...bound.relationOf, [node, binding]]) }, value: binding };
};

/** An output column's expression, read, with the column it outputs. */
interface NamedRead {
  readonly name: string;
  readonly column: SourceColumn;
  readonly read: Read;
}

const namedReadsOf = (items: readonly Item[], bound: Bound): Reified<readonly NamedRead[]> =>
  items.reduce<Reified<readonly NamedRead[]>>(
    (sofar, item) => {
      const read = readOf(item.expr, sofar.bound);
      return { bound: read.bound, value: [...sofar.value, { name: item.name, column: { name: item.name, column: item.expr.column }, read: read.value }] };
    },
    { bound, value: [] },
  );

const namedAtomsOf = (reads: readonly NamedRead[]): readonly NamedAtom[] => reads.map((each) => ({ name: each.name, value: each.read.atom }));

/** An ordering key, read. */
interface OrderRead {
  readonly key: OrderAtom;
  readonly read: Read;
}

const orderReadOf = (key: OrderNode, bound: Bound): Reified<OrderRead> => {
  const read = readOf(key.expr, bound);
  return { bound: read.bound, value: { key: { value: read.value.atom, direction: key.direction, nulls: key.nulls }, read: read.value } };
};

const orderReadsOf = (keys: readonly OrderNode[], bound: Bound): Reified<readonly OrderRead[]> =>
  keys.reduce<Reified<readonly OrderRead[]>>(
    (sofar, key) => {
      const read = orderReadOf(key, sofar.bound);
      return { bound: read.bound, value: [...sofar.value, read.value] };
    },
    { bound, value: [] },
  );

/** An ordered plan: the relation it orders, its keys, and what they read. */
interface Ordered {
  readonly from: RelationBinding;
  readonly keys: NonEmpty<OrderAtom>;
  readonly reads: readonly Read[];
}

const orderedOf = (plan: OrderedPlan, bound: Bound): Reified<Ordered> => {
  const from = relationOf(insideLets(plan.lets, plan.from), bound);
  const first = orderReadOf(plan.keys.first, from.bound);
  const rest = orderReadsOf(plan.keys.rest, first.bound);
  return {
    bound: rest.bound,
    value: { from: from.value, keys: { first: first.value.key, rest: rest.value.map((each) => each.key) }, reads: [first.value.read, ...rest.value.map((each) => each.read)] },
  };
};

/** A relation's binding: the one it already has, or a new one. */
const relationOf = (node: RelNode, bound: Bound): Reified<RelationBinding> => {
  const seen = seenIn(bound.relationOf, node);
  switch (seen.seen) {
    case 'yes':
      return { bound, value: seen.binding };
    case 'no':
      return newRelation(node, bound);
  }
};

const newRelation = (node: RelNode, bound: Bound): Reified<RelationBinding> => {
  switch (node.rel) {
    case 'source':
      return boundRelation(node, { op: 'source', source: node.source }, { reads: [], from: [], columns: node.source.columns }, bound);
    case 'cte':
      return relationOf(node.frame.definition, bound);
    case 'let':
      return relationOf(node.body, bound);
    case 'where': {
      const from = relationOf(node.from, bound);
      const predicate = readOf(node.predicate, from.bound);
      return boundRelation(
        node,
        { op: 'where', from: from.value.name, scope: node.scope, predicate: predicate.value.atom },
        { reads: [predicate.value], from: [from.value], columns: from.value.columns },
        predicate.bound,
      );
    }
    case 'select': {
      const from = relationOf(node.from, bound);
      const items = namedReadsOf(node.items, from.bound);
      return boundRelation(
        node,
        { op: 'select', from: from.value.name, scope: node.scope, items: namedAtomsOf(items.value) },
        { reads: items.value.map((each) => each.read), from: [from.value], columns: items.value.map((each) => each.column) },
        items.bound,
      );
    }
    case 'group': {
      const from = relationOf(node.from, bound);
      const keys = namedReadsOf(node.keys, from.bound);
      const items = namedReadsOf(node.items, keys.bound);
      return boundRelation(
        node,
        { op: 'group', from: from.value.name, scope: node.scope, group: node.group, keys: namedAtomsOf(keys.value), items: namedAtomsOf(items.value) },
        { reads: [...keys.value, ...items.value].map((each) => each.read), from: [from.value], columns: items.value.map((each) => each.column) },
        items.bound,
      );
    }
    case 'first-rows': {
      const ordered = orderedOf(node.plan, bound);
      return boundRelation(
        node,
        { op: 'first-rows', from: ordered.value.from.name, scope: node.plan.scope, keys: ordered.value.keys, count: node.plan.limit },
        { reads: ordered.value.reads, from: [ordered.value.from], columns: ordered.value.from.columns },
        ordered.bound,
      );
    }
  }
};

/** The program, with every binding's count of the times it is read. */
const programOf = (bound: Bound, body: Body): Program => {
  const reads = readsIn(bound.relations, bound.expressions, body);
  return {
    relations: bound.relations.map((binding) => ({ ...binding, uses: countIn(reads.relations, binding.name) })),
    expressions: bound.expressions.map((binding) => ({ ...binding, uses: countIn(reads.expressions, binding.name) })),
    body,
  };
};

const NOTHING_BOUND: Bound = { relations: [], expressions: [], relationOf: new Map<RelNode, RelationBinding>(), expressionOf: new Map<AnyExpr, ExpressionBinding>() };

const orderedProgram = (plan: OrderedPlan): Program => {
  const ordered = orderedOf(plan, NOTHING_BOUND);
  return programOf(ordered.bound, { body: 'ordered', relation: ordered.value.from.name, scope: plan.scope, keys: ordered.value.keys, count: plan.limit });
};

/** How a plan of each order state becomes a program. */
const REIFY_PLAN: { readonly [K in Order]: (plan: PlanOf[K]) => Program } = {
  unordered: (plan) => {
    const root = relationOf(plan, NOTHING_BOUND);
    return programOf(root.bound, { body: 'rows', relation: root.value.name });
  },
  ordered: orderedProgram,
  limited: orderedProgram,
};

/** A query in A-normal form. */
export const reify = <S extends Schema, F extends symbol, O extends Order, E extends Effect>(query: Query<S, F, O, E>): Program => REIFY_PLAN[query.order](query.plan);
