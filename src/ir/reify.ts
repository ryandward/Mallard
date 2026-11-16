/**
 * Reification: a query's DAG of immutable nodes, into A-normal form. A node read in several places is one
 * object, so it becomes one binding, read as many times as it is referenced. A pure expression built twice
 * with the same operation over the same atoms is one binding (hash-consing). A CTE frame is the relation it
 * defines, bound once wherever it is read: that relation reads nothing from outside itself, so binding it is
 * always in scope. Bindings are made after everything they read, and carry their purity, determinism,
 * effects and type; use counts are counted once every binding is made.
 *
 * Reification numbers values. Before binding an operation, it looks up whether a pure binding of the same
 * operation over the same atoms exists, by a key that says what the operation computes from which atoms; and it
 * names each binding from the count of those before it. What it has bound is a lookup local to one call, filled
 * by its own walk over the DAG and returned whole when the walk finishes, so each binding costs the same however
 * many came before it.
 */
import type { AnyExpr, ExprNode, Schema } from '../ast/expr.ts';
import { insideLets, type Item, type OrderNode, type OrderedPlan, type Order, type PlanOf, type Query, type RelNode, type SourceColumn } from '../ast/relation.ts';
import type { Effect } from '../types/axes.ts';
import { gather, type NonEmpty } from '../types/result.ts';
import {
  countedIn,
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

const readOfBinding = (binding: ExpressionBinding): Read => ({ atom: { atom: 'expression', name: binding.name }, purity: binding.purity, effects: binding.effects });

/** An operation over the reads of an expression's operands. */
interface Operated {
  readonly operation: Operation;
  readonly reads: readonly Read[];
}

/** An expression node that is not an atom: the ones that get a binding. */
type BoundNode = Exclude<ExprNode, { readonly node: 'column' | 'key' | 'param' }>;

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

/** An output column's expression, read, with the column it outputs. */
interface NamedRead {
  readonly name: string;
  readonly column: SourceColumn;
  readonly read: Read;
}

const namedAtomsOf = (reads: readonly NamedRead[]): readonly NamedAtom[] => reads.map((each) => ({ name: each.name, value: each.read.atom }));

/** An ordering key, read. */
interface OrderRead {
  readonly key: OrderAtom;
  readonly read: Read;
}

/** An ordered plan: the relation it orders, its keys, and what they read. */
interface Ordered {
  readonly from: RelationBinding;
  readonly keys: NonEmpty<OrderAtom>;
  readonly reads: readonly Read[];
}

/** A query in A-normal form. */
export const reify = <S extends Schema, F extends symbol, O extends Order, E extends Effect>(query: Query<S, F, O, E>): Program => {
  /** The relations and expressions bound so far, in the order they were bound. */
  const relations: RelationBinding[] = [];
  const expressions: ExpressionBinding[] = [];
  /** The binding each DAG node became. */
  const relationOf = new Map<RelNode, RelationBinding>();
  const expressionOf = new Map<AnyExpr, ExpressionBinding>();
  /** The first pure binding of each operation over its atoms, by the key of what it computes from which atoms. */
  const numbered = new Map<string, ExpressionBinding>();
  /** A number for each scope, group, parameter and type an operation reads: an atom is the same atom only when these are the same objects. */
  const identities = new Map<object, number>();

  const identityOf = (object: object): number => identities.getOrInsert(object, identities.size);

  const atomKey = (atom: Atom): string => {
    switch (atom.atom) {
      case 'column':
        return JSON.stringify(['column', identityOf(atom.scope), atom.name]);
      case 'key':
        return JSON.stringify(['key', identityOf(atom.group), atom.name]);
      case 'param':
        return JSON.stringify(['param', identityOf(atom.param)]);
      case 'expression':
        return JSON.stringify(['expression', atom.name]);
    }
  };

  /**
   * What an operation computes from which atoms, as a key: none for a `coalesce`, which is shared by identity only,
   * since its operands are ordered and comparing two of them in order would pair two lists by position.
   */
  const keysOf = (operation: Operation): readonly string[] => {
    switch (operation.op) {
      case 'binary':
        return [JSON.stringify(['binary', operation.operator, atomKey(operation.left), atomKey(operation.right)])];
      case 'not':
      case 'is-null':
      case 'is-not-null':
        return [JSON.stringify([operation.op, atomKey(operation.operand)])];
      case 'cast':
      case 'try-cast':
        return [JSON.stringify([operation.op, identityOf(operation.type), atomKey(operation.operand)])];
      case 'coalesce':
        return [];
      case 'count-rows':
        return [JSON.stringify(['count-rows', identityOf(operation.group)])];
      case 'aggregate':
        return [JSON.stringify(['aggregate', identityOf(operation.group), operation.function, atomKey(operation.argument)])];
    }
  };

  /** The keys a new binding is numbered under: only a pure one is shared by value. */
  const numberingKeys = (operation: Operation, purity: Purity): readonly string[] => {
    switch (purity) {
      case 'pure':
        return keysOf(operation);
      case 'stable':
      case 'volatile':
        return [];
    }
  };

  /** The binding that already computes a pure operation over the same atoms, or a new one under the next name. */
  const sameOrNew = (expr: AnyExpr, operation: Operation, purity: Purity): ExpressionBinding => {
    const keys = numberingKeys(operation, purity);
    const same = gather(
      keys.flatMap((key): readonly ExpressionBinding[] => {
        const seen = seenIn(numbered, key);
        switch (seen.seen) {
          case 'yes':
            return [seen.binding];
          case 'no':
            return [];
        }
      }),
    );
    switch (same.gathered) {
      case 'some':
        return same.items.first;
      case 'none': {
        const binding: ExpressionBinding = { name: `e${expressions.length + 1}`, operation, column: expr.column, level: expr.level, purity, effects: effectsOf(expr.effects), uses: 0 };
        expressions.push(binding);
        for (const key of keys) {
          numbered.set(key, binding);
        }
        return binding;
      }
    }
  };

  /** Reads one expression: an atom as it is, any other expression through its binding, made now if it is new. */
  const readOf = (expr: AnyExpr): Read => {
    const node = expr.node;
    switch (node.node) {
      case 'column':
        return { atom: { atom: 'column', scope: node.scope, name: node.name }, purity: 'pure', effects: [] };
      case 'key':
        return { atom: { atom: 'key', group: node.group, name: node.name }, purity: 'pure', effects: [] };
      case 'param':
        return { atom: { atom: 'param', param: node.param }, purity: 'pure', effects: [] };
      case 'binary':
      case 'not':
      case 'is-null':
      case 'is-not-null':
      case 'cast':
      case 'try-cast':
      case 'coalesce':
      case 'count-rows':
      case 'aggregate': {
        const seen = seenIn(expressionOf, expr);
        switch (seen.seen) {
          case 'yes':
            return readOfBinding(seen.binding);
          case 'no':
            return boundExpression(expr, node);
        }
      }
    }
  };

  const operatedOf = (node: BoundNode): Operated => {
    switch (node.node) {
      case 'count-rows':
        return { operation: { op: 'count-rows', group: node.group }, reads: [] };
      case 'binary': {
        const left = readOf(node.left);
        const right = readOf(node.right);
        return { operation: { op: 'binary', operator: node.operator, left: left.atom, right: right.atom }, reads: [left, right] };
      }
      case 'not':
      case 'is-null':
      case 'is-not-null': {
        const operand = readOf(node.operand);
        return { operation: { op: node.node, operand: operand.atom }, reads: [operand] };
      }
      case 'cast':
      case 'try-cast': {
        const operand = readOf(node.operand);
        return { operation: { op: node.node, operand: operand.atom, type: node.type }, reads: [operand] };
      }
      case 'coalesce': {
        const first = readOf(node.operands.first);
        const rest = node.operands.rest.map((operand) => readOf(operand));
        return { operation: { op: 'coalesce', operands: { first: first.atom, rest: rest.map((read) => read.atom) } }, reads: [first, ...rest] };
      }
      case 'aggregate': {
        const argument = readOf(node.argument);
        return { operation: { op: 'aggregate', group: node.group, function: node.function, argument: argument.atom }, reads: [argument] };
      }
    }
  };

  /**
   * Binds an expression not bound yet: its operands first, then its operation under the next name, unless a pure
   * binding already computes the same operation over the same atoms, which it then is.
   */
  const boundExpression = (expr: AnyExpr, node: BoundNode): Read => {
    const operated = operatedOf(node);
    const binding = sameOrNew(expr, operated.operation, purityOf(operated.reads.map((read) => read.purity)));
    expressionOf.set(expr, binding);
    return readOfBinding(binding);
  };

  /** Binds a relation operation under the next name, and remembers the node it came from. */
  const boundRelation = (node: RelNode, operation: RelationOperation, operands: Operands): RelationBinding => {
    const purity = purityOf([...operands.reads.map((read) => read.purity), ...operands.from.map((input) => input.purity)]);
    const binding: RelationBinding = {
      name: `r${relations.length + 1}`,
      operation,
      columns: operands.columns,
      purity,
      determinism: determinismOf(operation, purity, operands.from),
      effects: effectsOf([...operands.reads.flatMap((read) => read.effects), ...operands.from.flatMap((input) => input.effects)]),
      uses: 0,
    };
    relations.push(binding);
    relationOf.set(node, binding);
    return binding;
  };

  const namedReadOf = (item: Item): NamedRead => ({ name: item.name, column: { name: item.name, column: item.expr.column }, read: readOf(item.expr) });

  const orderReadOf = (key: OrderNode): OrderRead => {
    const read = readOf(key.expr);
    return { key: { value: read.atom, direction: key.direction, nulls: key.nulls }, read };
  };

  const orderedOf = (plan: OrderedPlan): Ordered => {
    const from = relationFor(insideLets(plan.lets, plan.from));
    const first = orderReadOf(plan.keys.first);
    const rest = plan.keys.rest.map((key) => orderReadOf(key));
    return { from, keys: { first: first.key, rest: rest.map((each) => each.key) }, reads: [first.read, ...rest.map((each) => each.read)] };
  };

  /** A relation's binding: the one it already has, or a new one. */
  const relationFor = (node: RelNode): RelationBinding => {
    const seen = seenIn(relationOf, node);
    switch (seen.seen) {
      case 'yes':
        return seen.binding;
      case 'no':
        return newRelation(node);
    }
  };

  const newRelation = (node: RelNode): RelationBinding => {
    switch (node.rel) {
      case 'source':
        return boundRelation(node, { op: 'source', source: node.source }, { reads: [], from: [], columns: node.source.columns });
      case 'cte':
        return relationFor(node.frame.definition);
      case 'let':
        return relationFor(node.body);
      case 'where': {
        const from = relationFor(node.from);
        const predicate = readOf(node.predicate);
        return boundRelation(node, { op: 'where', from: from.name, scope: node.scope, predicate: predicate.atom }, { reads: [predicate], from: [from], columns: from.columns });
      }
      case 'select': {
        const from = relationFor(node.from);
        const items = node.items.map((item) => namedReadOf(item));
        return boundRelation(
          node,
          { op: 'select', from: from.name, scope: node.scope, items: namedAtomsOf(items) },
          { reads: items.map((each) => each.read), from: [from], columns: items.map((each) => each.column) },
        );
      }
      case 'group': {
        const from = relationFor(node.from);
        const keys = node.keys.map((key) => namedReadOf(key));
        const items = node.items.map((item) => namedReadOf(item));
        return boundRelation(
          node,
          { op: 'group', from: from.name, scope: node.scope, group: node.group, keys: namedAtomsOf(keys), items: namedAtomsOf(items) },
          { reads: [...keys, ...items].map((each) => each.read), from: [from], columns: items.map((each) => each.column) },
        );
      }
      case 'first-rows': {
        const ordered = orderedOf(node.plan);
        return boundRelation(
          node,
          { op: 'first-rows', from: ordered.from.name, scope: node.plan.scope, keys: ordered.keys, count: node.plan.limit },
          { reads: ordered.reads, from: [ordered.from], columns: ordered.from.columns },
        );
      }
    }
  };

  /** The program, with every binding's count of the times it is read. */
  const programOf = (body: Body): Program => {
    const reads = readsIn(relations, expressions, body);
    return {
      relations: countedIn(relations, reads.relations).map((each) => ({ ...each.binding, uses: each.reads })),
      expressions: countedIn(expressions, reads.expressions).map((each) => ({ ...each.binding, uses: each.reads })),
      body,
    };
  };

  const orderedProgram = (plan: OrderedPlan): Program => {
    const ordered = orderedOf(plan);
    return programOf({ body: 'ordered', relation: ordered.from.name, scope: plan.scope, keys: ordered.keys, count: plan.limit });
  };

  /** How a plan of each order state becomes a program. */
  const programs: { readonly [K in Order]: (plan: PlanOf[K]) => Program } = {
    unordered: (plan) => programOf({ body: 'rows', relation: relationFor(plan).name }),
    ordered: orderedProgram,
    limited: orderedProgram,
  };

  return programs[query.order](query.plan);
};
