/**
 * Mallard's A-normal form. Every relation, and every expression that is not an atom, is bound once by name,
 * after everything it reads. Each binding carries what the passes decide by: how many times it is read, its
 * purity, its effects and its type, and, for a relation, whether its rows are determined. Atoms are what an
 * operation reads without a binding: a column of the scope it runs in, a key of its grouping, a parameter, or
 * a bound expression's name.
 */
import type { AggregateFunction, BinaryOperator, Group, Scope } from '../ast/expr.ts';
import type { Limit, Source, SourceColumn } from '../ast/relation.ts';
import type { AnyParam } from '../emit/param.ts';
import type { Effect, Level } from '../types/axes.ts';
import type { AnyColumnType, Column } from '../types/column.ts';
import type { DuckType } from '../types/duck_type.ts';
import { itemsOf, type NonEmpty } from '../types/result.ts';

/** A relation's name in the IR. */
export type RelationName = `r${number}`;

/** An expression's name in the IR. */
export type ExpressionName = `e${number}`;

/**
 * How a value relates to its inputs: the same for the same inputs (pure), the same throughout one query
 * (stable), or new at each evaluation (volatile, which includes any side effect).
 */
export type Purity = 'pure' | 'stable' | 'volatile';

/**
 * Whether a relation's rows are fixed by its inputs. The first rows of an order whose keys are not known to be
 * total are not: ties make the choice DuckDB's.
 */
export type Determinism = 'deterministic' | 'nondeterministic';

/** What an operation reads without a binding. */
export type Atom =
  | { readonly atom: 'column'; readonly scope: Scope; readonly name: string }
  | { readonly atom: 'key'; readonly group: Group; readonly name: string }
  | { readonly atom: 'param'; readonly param: AnyParam }
  | { readonly atom: 'expression'; readonly name: ExpressionName };

/** What a bound expression computes from its atoms. */
export type Operation =
  | { readonly op: 'binary'; readonly operator: BinaryOperator; readonly left: Atom; readonly right: Atom }
  | { readonly op: 'not'; readonly operand: Atom }
  | { readonly op: 'is-null'; readonly operand: Atom }
  | { readonly op: 'is-not-null'; readonly operand: Atom }
  | { readonly op: 'cast'; readonly operand: Atom; readonly type: DuckType }
  | { readonly op: 'try-cast'; readonly operand: Atom; readonly type: DuckType }
  | { readonly op: 'coalesce'; readonly operands: NonEmpty<Atom> }
  | { readonly op: 'count-rows'; readonly group: Group }
  | { readonly op: 'aggregate'; readonly group: Group; readonly function: AggregateFunction; readonly argument: Atom };

export interface ExpressionBinding {
  readonly name: ExpressionName;
  readonly operation: Operation;
  readonly column: Column<AnyColumnType>;
  readonly level: Level;
  readonly purity: Purity;
  readonly effects: readonly Effect[];
  readonly uses: number;
}

/** An output column of an operation: its name, and the atom that computes it. */
export interface NamedAtom {
  readonly name: string;
  readonly value: Atom;
}

/** An ordering key: the atom it orders by, its direction, and where NULLs go. */
export interface OrderAtom {
  readonly value: Atom;
  readonly direction: 'ASC' | 'DESC';
  readonly nulls: 'NULLS FIRST' | 'NULLS LAST';
}

/** What a bound relation computes from the relations it reads. */
export type RelationOperation =
  | { readonly op: 'source'; readonly source: Source }
  | { readonly op: 'where'; readonly from: RelationName; readonly scope: Scope; readonly predicate: Atom }
  | { readonly op: 'select'; readonly from: RelationName; readonly scope: Scope; readonly items: readonly NamedAtom[] }
  | { readonly op: 'group'; readonly from: RelationName; readonly scope: Scope; readonly group: Group; readonly keys: readonly NamedAtom[]; readonly items: readonly NamedAtom[] }
  | { readonly op: 'first-rows'; readonly from: RelationName; readonly scope: Scope; readonly keys: NonEmpty<OrderAtom>; readonly count: Limit };

export interface RelationBinding {
  readonly name: RelationName;
  readonly operation: RelationOperation;
  readonly columns: readonly SourceColumn[];
  readonly purity: Purity;
  readonly determinism: Determinism;
  readonly effects: readonly Effect[];
  readonly uses: number;
}

/** What the statement returns: a relation's rows, or its rows in an order, and perhaps only the first of them. */
export type Body =
  | { readonly body: 'rows'; readonly relation: RelationName }
  | { readonly body: 'ordered'; readonly relation: RelationName; readonly scope: Scope; readonly keys: NonEmpty<OrderAtom>; readonly count: Limit };

/** A query in A-normal form: its relations and expressions, each after what it reads, and what it returns. */
export interface Program {
  readonly relations: readonly RelationBinding[];
  readonly expressions: readonly ExpressionBinding[];
  readonly body: Body;
}

/** The atoms an expression's operation reads. */
export const atomsOfOperation = (operation: Operation): readonly Atom[] => {
  switch (operation.op) {
    case 'binary':
      return [operation.left, operation.right];
    case 'not':
    case 'is-null':
    case 'is-not-null':
    case 'cast':
    case 'try-cast':
      return [operation.operand];
    case 'coalesce':
      return itemsOf(operation.operands);
    case 'count-rows':
      return [];
    case 'aggregate':
      return [operation.argument];
  }
};

/** The relations a relation's operation reads. */
export const inputsOfRelation = (operation: RelationOperation): readonly RelationName[] => {
  switch (operation.op) {
    case 'source':
      return [];
    case 'where':
    case 'select':
    case 'group':
    case 'first-rows':
      return [operation.from];
  }
};

/** The atoms a relation's operation reads. */
export const atomsOfRelation = (operation: RelationOperation): readonly Atom[] => {
  switch (operation.op) {
    case 'source':
      return [];
    case 'where':
      return [operation.predicate];
    case 'select':
      return operation.items.map((item) => item.value);
    case 'group':
      return [...operation.keys, ...operation.items].map((item) => item.value);
    case 'first-rows':
      return itemsOf(operation.keys).map((key) => key.value);
  }
};

/** The atoms a statement's body reads: its ordering keys. */
export const atomsOfBody = (body: Body): readonly Atom[] => {
  switch (body.body) {
    case 'rows':
      return [];
    case 'ordered':
      return itemsOf(body.keys).map((key) => key.value);
  }
};

/** The expression an atom names, as a list of one, or none. */
export const expressionsIn = (atom: Atom): readonly ExpressionName[] => {
  switch (atom.atom) {
    case 'expression':
      return [atom.name];
    case 'column':
    case 'key':
    case 'param':
      return [];
  }
};

/** How many times each binding is read: by the operations of every binding, and by the body. */
export interface Reads {
  readonly relations: readonly RelationName[];
  readonly expressions: readonly ExpressionName[];
}

export const readsIn = (relations: readonly RelationBinding[], expressions: readonly ExpressionBinding[], body: Body): Reads => ({
  relations: [...relations.flatMap((binding) => inputsOfRelation(binding.operation)), body.relation],
  expressions: [
    ...expressions.flatMap((binding) => atomsOfOperation(binding.operation)),
    ...relations.flatMap((binding) => atomsOfRelation(binding.operation)),
    ...atomsOfBody(body),
  ].flatMap(expressionsIn),
});

/** How many of some reads name one binding. */
export const countIn = (reads: readonly string[], name: string): number => reads.filter((read) => read === name).length;

/** A binding, and how many reads name it. */
export interface Counted<B> {
  readonly binding: B;
  readonly reads: number;
}

/** How many of the reads name each binding, in the bindings' order: the reads counted in one pass, then each binding's count read once. */
export const countedIn = <B extends { readonly name: string }>(bindings: readonly B[], reads: readonly string[]): readonly Counted<B>[] => {
  const counts = new Map<string, number>();
  for (const read of reads) {
    counts.set(read, counts.getOrInsert(read, 0) + 1);
  }
  const counted: Counted<B>[] = [];
  for (const binding of bindings) {
    counted.push({ binding, reads: counts.getOrInsert(binding.name, 0) });
  }
  return counted;
};
