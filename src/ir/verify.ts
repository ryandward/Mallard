/**
 * The IR verifier. It checks a program against the laws the front end's types state, and against the facts
 * each binding claims, after reification and after every pass. A typed caller cannot fail it: an issue here is
 * a Mallard bug, or a caller in plain JavaScript.
 *
 * Structure comes first: every name is bound before it is read, every binding is read, and every use count is
 * the count of its reads; the rest is judged only on a program sound in structure. Each binding is verified
 * once, in one pass over the bindings in order: what it reads that the laws judge is recorded for it, from its
 * own atoms and what was recorded for the bindings it reads, and a read of it is judged by that record, never
 * by reading its expression again. A binding read twice is not checked twice, so sharing costs nothing; a
 * binding that reads itself, or one bound later, finds no record, and is unbound. Then the laws: a row-level atom reads its own scope's columns,
 * and only ones its input has; a group-level atom reads its own grouping's keys and aggregates, and reads rows
 * only inside an aggregate; an output has columns, no two of which DuckDB would read as one. Then the facts:
 * no binding claims to be purer, or to raise less, than what it reads, and a relation that breaks ties,
 * computes something volatile or reads a relation that is not determined does not claim to be determined.
 */
import type { Group, Scope } from '../ast/expr.ts';
import type { Effect } from '../types/axes.ts';
import { collisions, foldedName } from '../types/duck_type.ts';
import {
  atomsOfBody,
  atomsOfOperation,
  atomsOfRelation,
  countedIn,
  expressionsIn,
  inputsOfRelation,
  readsIn,
  type Atom,
  type ExpressionBinding,
  type ExpressionName,
  type Program,
  type Purity,
  type RelationBinding,
  type RelationName,
  type RelationOperation,
} from './ir.ts';

export type VerifyIssue =
  | { readonly issue: 'unbound-relation'; readonly at: string; readonly name: string }
  | { readonly issue: 'unbound-expression'; readonly at: string; readonly name: string }
  | { readonly issue: 'unused'; readonly name: string }
  | { readonly issue: 'uses'; readonly name: string; readonly stated: number; readonly counted: number }
  | { readonly issue: 'foreign-column'; readonly at: string; readonly column: string }
  | { readonly issue: 'missing-column'; readonly at: string; readonly column: string }
  | { readonly issue: 'ungrouped-column'; readonly at: string; readonly column: string }
  | { readonly issue: 'foreign-key'; readonly at: string; readonly key: string }
  | { readonly issue: 'missing-key'; readonly at: string; readonly key: string }
  | { readonly issue: 'foreign-aggregate'; readonly at: string }
  | { readonly issue: 'empty-output'; readonly at: string }
  | { readonly issue: 'duplicate-column'; readonly at: string; readonly names: string }
  | { readonly issue: 'purer-than-reads'; readonly name: string; readonly stated: Purity; readonly reads: Purity }
  | { readonly issue: 'undeclared-effect'; readonly name: string; readonly effect: Effect }
  | { readonly issue: 'claims-determined'; readonly name: string };

/** How pure each purity is, the purest least. */
const IMPURITY = { pure: 0, stable: 1, volatile: 2 } as const satisfies { readonly [P in Purity]: number };

const impurest = (purities: readonly Purity[]): Purity => purities.reduce<Purity>((worst, purity) => (IMPURITY[purity] > IMPURITY[worst] ? purity : worst), 'pure');

/** A name already bound, or not. */
type Seen<B> = { readonly seen: 'yes'; readonly binding: B } | { readonly seen: 'no' };

const seenIn = <K, B>(bindings: ReadonlyMap<K, B>, key: K): Seen<B> => {
  const binding = bindings.get(key);
  return binding === undefined ? { seen: 'no' } : { seen: 'yes', binding };
};

/** Each relation reads only relations bound before it: one pass, holding the names bound so far. */
const relationOrderIssues = (relations: readonly RelationBinding[]): readonly VerifyIssue[] => {
  const bound = new Set<RelationName>();
  const issues: VerifyIssue[] = [];
  for (const binding of relations) {
    for (const input of inputsOfRelation(binding.operation)) {
      if (!bound.has(input)) {
        issues.push({ issue: 'unbound-relation', at: binding.name, name: input });
      }
    }
    bound.add(binding.name);
  }
  return issues;
};

/** Each expression reads only expressions bound before it: one pass, holding the names bound so far. */
const expressionOrderIssues = (expressions: readonly ExpressionBinding[]): readonly VerifyIssue[] => {
  const bound = new Set<ExpressionName>();
  const issues: VerifyIssue[] = [];
  for (const binding of expressions) {
    for (const read of atomsOfOperation(binding.operation).flatMap(expressionsIn)) {
      if (!bound.has(read)) {
        issues.push({ issue: 'unbound-expression', at: binding.name, name: read });
      }
    }
    bound.add(binding.name);
  }
  return issues;
};

/** What relations and the body read of the expressions, each read naming a bound one. */
const readExpressionIssues = (program: Program, names: ReadonlySet<ExpressionName>): readonly VerifyIssue[] => [
  ...program.relations.flatMap((binding) =>
    atomsOfRelation(binding.operation)
      .flatMap(expressionsIn)
      .filter((read) => !names.has(read))
      .map((read): VerifyIssue => ({ issue: 'unbound-expression', at: binding.name, name: read })),
  ),
  ...atomsOfBody(program.body)
    .flatMap(expressionsIn)
    .filter((read) => !names.has(read))
    .map((read): VerifyIssue => ({ issue: 'unbound-expression', at: 'body', name: read })),
];

/** A binding's stated use count against the count of its reads; one nothing reads is dead. */
const useIssues = (name: string, stated: number, counted: number): readonly VerifyIssue[] => [
  ...(counted === 0 ? [{ issue: 'unused', name } satisfies VerifyIssue] : []),
  ...(counted === stated ? [] : [{ issue: 'uses', name, stated, counted } satisfies VerifyIssue]),
];

const structureIssues = (program: Program): readonly VerifyIssue[] => {
  const reads = readsIn(program.relations, program.expressions, program.body);
  const relationNames = new Set(program.relations.map((binding) => binding.name));
  return [
    ...relationOrderIssues(program.relations),
    ...(relationNames.has(program.body.relation) ? [] : [{ issue: 'unbound-relation', at: 'body', name: program.body.relation } satisfies VerifyIssue]),
    ...expressionOrderIssues(program.expressions),
    ...readExpressionIssues(program, new Set(program.expressions.map((binding) => binding.name))),
    ...countedIn(program.relations, reads.relations).flatMap((each) => useIssues(each.binding.name, each.binding.uses, each.reads)),
    ...countedIn(program.expressions, reads.expressions).flatMap((each) => useIssues(each.binding.name, each.binding.uses, each.reads)),
  ];
};

/** Where an atom is read: over the rows of a scope, or over the groups of a grouping of them. Its columns and keys are sets, built once for each relation, so a read of one costs the same however many there are. */
type Context =
  | { readonly at: 'rows'; readonly scope: Scope; readonly columns: ReadonlySet<string> }
  | { readonly at: 'groups'; readonly scope: Scope; readonly group: Group; readonly columns: ReadonlySet<string>; readonly keys: ReadonlySet<string> };

const rowsOf = (context: Context): Context => ({ at: 'rows', scope: context.scope, columns: context.columns });

/**
 * Where a binding reads a column, a key or an aggregate: in the context the binding is read in, or inside an
 * aggregate's argument, which is read over the rows of that context's scope.
 */
type Under = 'context' | 'aggregate';

/**
 * What a binding reads that the scope laws judge: each column, key and aggregate its expression reads, through
 * every binding below it, each once, in the order a depth-first reading first meets it. Recorded once for each
 * binding, so a read of it is judged by these, and the expression is never read again.
 */
type Need =
  | { readonly need: 'column'; readonly scope: Scope; readonly name: string; readonly under: Under }
  | { readonly need: 'key'; readonly group: Group; readonly name: string; readonly under: Under }
  | { readonly need: 'aggregate'; readonly group: Group; readonly under: Under }
  | { readonly need: 'unbound'; readonly name: ExpressionName };

/** What a need names by identity: the scope of a column, the group of a key or an aggregate; an unbound name names none. */
const ownerOf = (need: Need): Scope | Group | 'unbound' => {
  switch (need.need) {
    case 'column':
      return need.scope;
    case 'key':
    case 'aggregate':
      return need.group;
    case 'unbound':
      return 'unbound';
  }
};

/** The rest of what a need is: two needs are the same when they name the same owner and this is equal. */
const restOf = (need: Need): readonly string[] => {
  switch (need.need) {
    case 'column':
    case 'key':
      return [need.need, need.name, need.under];
    case 'aggregate':
      return [need.need, need.under];
    case 'unbound':
      return [need.need, need.name];
  }
};

/**
 * Each need once, where it is first met, in one pass: each owner is numbered where it is first met, so a need's
 * key is its owner's number and the rest of what it is, and a need is kept only when its key is new.
 */
const distinct = (needs: readonly Need[]): readonly Need[] => {
  const owners = new Map<Scope | Group | 'unbound', number>();
  const kept = new Map<string, Need>();
  for (const need of needs) {
    const key = JSON.stringify([owners.getOrInsert(ownerOf(need), owners.size), ...restOf(need)]);
    if (!kept.has(key)) {
      kept.set(key, need);
    }
  }
  return [...kept.values()];
};

/** A need as an aggregate's argument has it: read over the rows of the context's scope. */
const insideAggregate = (need: Need): Need => {
  switch (need.need) {
    case 'column':
    case 'key':
    case 'aggregate':
      return { ...need, under: 'aggregate' };
    case 'unbound':
      return need;
  }
};

/** The needs recorded for each binding. */
type Needs = ReadonlyMap<ExpressionName, readonly Need[]>;

const atomNeeds = (atom: Atom, needs: Needs): readonly Need[] => {
  switch (atom.atom) {
    case 'param':
      return [];
    case 'column':
      return [{ need: 'column', scope: atom.scope, name: atom.name, under: 'context' }];
    case 'key':
      return [{ need: 'key', group: atom.group, name: atom.name, under: 'context' }];
    case 'expression': {
      const seen = seenIn(needs, atom.name);
      switch (seen.seen) {
        case 'yes':
          return seen.binding;
        case 'no':
          return [{ need: 'unbound', name: atom.name }];
      }
    }
  }
};

/** A binding's needs: its own atoms', with those of the bindings it reads as they were recorded. */
const bindingNeeds = (binding: ExpressionBinding, needs: Needs): readonly Need[] => {
  const operation = binding.operation;
  switch (operation.op) {
    case 'count-rows':
      return [{ need: 'aggregate', group: operation.group, under: 'context' }];
    case 'aggregate':
      return distinct([{ need: 'aggregate', group: operation.group, under: 'context' }, ...atomNeeds(operation.argument, needs).map(insideAggregate)]);
    case 'binary':
    case 'not':
    case 'is-null':
    case 'is-not-null':
    case 'cast':
    case 'try-cast':
    case 'coalesce':
      return distinct(atomsOfOperation(operation).flatMap((atom) => atomNeeds(atom, needs)));
  }
};

/** Every binding's needs, each made once, in one pass over the bindings in order: each reads only earlier ones. */
const needsOf = (expressions: readonly ExpressionBinding[]): Needs => {
  const needs = new Map<ExpressionName, readonly Need[]>();
  for (const binding of expressions) {
    needs.set(binding.name, bindingNeeds(binding, needs));
  }
  return needs;
};

/** The needs recorded for each binding, and the binding being checked. */
interface Reader {
  readonly needs: Needs;
  readonly at: string;
}

const columnIssues = (scope: Scope, column: string, context: Context, reader: Reader): readonly VerifyIssue[] => {
  switch (context.at) {
    case 'groups':
      return [{ issue: 'ungrouped-column', at: reader.at, column }];
    case 'rows':
      return [
        ...(scope === context.scope ? [] : [{ issue: 'foreign-column', at: reader.at, column } satisfies VerifyIssue]),
        ...(context.columns.has(column) ? [] : [{ issue: 'missing-column', at: reader.at, column } satisfies VerifyIssue]),
      ];
  }
};

const keyIssues = (group: Group, key: string, context: Context, reader: Reader): readonly VerifyIssue[] => {
  switch (context.at) {
    case 'rows':
      return [{ issue: 'foreign-key', at: reader.at, key }];
    case 'groups':
      return [
        ...(group === context.group ? [] : [{ issue: 'foreign-key', at: reader.at, key } satisfies VerifyIssue]),
        ...(context.keys.has(key) ? [] : [{ issue: 'missing-key', at: reader.at, key } satisfies VerifyIssue]),
      ];
  }
};

/** An aggregate belongs to the grouping it is read in, and is read nowhere else. */
const aggregateIssues = (group: Group, context: Context, reader: Reader): readonly VerifyIssue[] => {
  switch (context.at) {
    case 'rows':
      return [{ issue: 'foreign-aggregate', at: reader.at }];
    case 'groups':
      return group === context.group ? [] : [{ issue: 'foreign-aggregate', at: reader.at }];
  }
};

/** The context a need is judged in: the reader's own, or the rows of its scope inside an aggregate. */
const contextUnder = (under: Under, context: Context): Context => {
  switch (under) {
    case 'context':
      return context;
    case 'aggregate':
      return rowsOf(context);
  }
};

const needIssues = (need: Need, context: Context, reader: Reader): readonly VerifyIssue[] => {
  switch (need.need) {
    case 'column':
      return columnIssues(need.scope, need.name, contextUnder(need.under, context), reader);
    case 'key':
      return keyIssues(need.group, need.name, contextUnder(need.under, context), reader);
    case 'aggregate':
      return aggregateIssues(need.group, contextUnder(need.under, context), reader);
    case 'unbound':
      return [{ issue: 'unbound-expression', at: reader.at, name: need.name }];
  }
};

/** An atom read in a context: its needs, judged there; a bound expression's are the ones recorded for it. */
const atomIssues = (atom: Atom, context: Context, reader: Reader): readonly VerifyIssue[] => atomNeeds(atom, reader.needs).flatMap((need) => needIssues(need, context, reader));

/** An output has columns, and no two names DuckDB reads as one. */
const outputIssues = (at: string, names: readonly string[]): readonly VerifyIssue[] => [
  ...(names.length === 0 ? [{ issue: 'empty-output', at } satisfies VerifyIssue] : []),
  ...collisions(names, foldedName).map((colliding): VerifyIssue => ({ issue: 'duplicate-column', at, names: colliding })),
];

/** The column names of the relation an operation reads, as a set built once. */
type Input = { readonly input: 'bound'; readonly columns: ReadonlySet<string> } | { readonly input: 'unbound'; readonly issue: VerifyIssue };

const inputOf = (relations: ReadonlyMap<RelationName, RelationBinding>, name: RelationName, at: string): Input => {
  const seen = seenIn(relations, name);
  switch (seen.seen) {
    case 'yes':
      return { input: 'bound', columns: new Set(seen.binding.columns.map((column) => column.name)) };
    case 'no':
      return { input: 'unbound', issue: { issue: 'unbound-relation', at, name } };
  }
};

/** The laws of one relation's operation, over the columns of what it reads. */
const operationLawIssues = (operation: Exclude<RelationOperation, { readonly op: 'source' }>, columns: ReadonlySet<string>, reader: Reader): readonly VerifyIssue[] => {
  const rows: Context = { at: 'rows', scope: operation.scope, columns };
  switch (operation.op) {
    case 'where':
      return atomIssues(operation.predicate, rows, reader);
    case 'select':
      return [...operation.items.flatMap((item) => atomIssues(item.value, rows, reader)), ...outputIssues(reader.at, operation.items.map((item) => item.name))];
    case 'group': {
      const groups: Context = { at: 'groups', scope: operation.scope, group: operation.group, columns, keys: new Set(operation.keys.map((key) => key.name)) };
      return [
        ...operation.keys.flatMap((key) => atomIssues(key.value, rows, reader)),
        ...operation.items.flatMap((item) => atomIssues(item.value, groups, reader)),
        ...outputIssues(reader.at, operation.items.map((item) => item.name)),
      ];
    }
    case 'first-rows':
      return [operation.keys.first, ...operation.keys.rest].flatMap((key) => atomIssues(key.value, rows, reader));
  }
};

const relationLawIssues = (binding: RelationBinding, relations: ReadonlyMap<RelationName, RelationBinding>, needs: Needs): readonly VerifyIssue[] => {
  const operation = binding.operation;
  const reader: Reader = { needs, at: binding.name };
  switch (operation.op) {
    case 'source':
      return outputIssues(binding.name, operation.source.columns.map((column) => column.name));
    case 'where':
    case 'select':
    case 'group':
    case 'first-rows': {
      const input = inputOf(relations, operation.from, binding.name);
      switch (input.input) {
        case 'unbound':
          return [input.issue];
        case 'bound':
          return operationLawIssues(operation, input.columns, reader);
      }
    }
  }
};

const bodyLawIssues = (program: Program, relations: ReadonlyMap<RelationName, RelationBinding>, needs: Needs): readonly VerifyIssue[] => {
  const body = program.body;
  switch (body.body) {
    case 'rows':
      return [];
    case 'ordered': {
      const input = inputOf(relations, body.relation, 'body');
      switch (input.input) {
        case 'unbound':
          return [input.issue];
        case 'bound':
          return [body.keys.first, ...body.keys.rest].flatMap((key) => atomIssues(key.value, { at: 'rows', scope: body.scope, columns: input.columns }, { needs, at: 'body' }));
      }
    }
  }
};

/** The purity and effects of what an atom reads. */
interface ReadFacts {
  readonly purity: Purity;
  readonly effects: readonly Effect[];
}

const factsOf = (atom: Atom, expressions: ReadonlyMap<ExpressionName, ExpressionBinding>): readonly ReadFacts[] =>
  expressionsIn(atom).flatMap((name) => {
    const seen = seenIn(expressions, name);
    switch (seen.seen) {
      case 'yes':
        return [{ purity: seen.binding.purity, effects: seen.binding.effects }];
      case 'no':
        return [];
    }
  });

/** A binding claims no purer a purity, and no fewer effects, than what it reads. */
const claimIssues = (name: string, purity: Purity, effects: readonly Effect[], reads: readonly ReadFacts[]): readonly VerifyIssue[] => {
  const readPurity = impurest(reads.map((read) => read.purity));
  return [
    ...(IMPURITY[purity] < IMPURITY[readPurity] ? [{ issue: 'purer-than-reads', name, stated: purity, reads: readPurity } satisfies VerifyIssue] : []),
    ...[...new Set(reads.flatMap((read) => read.effects))].filter((effect) => !effects.includes(effect)).map((effect): VerifyIssue => ({ issue: 'undeclared-effect', name, effect })),
  ];
};

/** Whether a relation's operation breaks ties: the first rows of an order whose keys are not known to be total. */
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

const relationClaimIssues = (binding: RelationBinding, relations: ReadonlyMap<RelationName, RelationBinding>, expressions: ReadonlyMap<ExpressionName, ExpressionBinding>): readonly VerifyIssue[] => {
  const inputs = inputsOfRelation(binding.operation).flatMap((name) => {
    const seen = seenIn(relations, name);
    switch (seen.seen) {
      case 'yes':
        return [seen.binding];
      case 'no':
        return [];
    }
  });
  const reads = [...atomsOfRelation(binding.operation).flatMap((atom) => factsOf(atom, expressions)), ...inputs.map((input) => ({ purity: input.purity, effects: input.effects }))];
  const undetermined = breaksTies(binding.operation) || impurest(reads.map((read) => read.purity)) === 'volatile' || inputs.some((input) => input.determinism === 'nondeterministic');
  return [
    ...claimIssues(binding.name, binding.purity, binding.effects, reads),
    ...(undetermined && binding.determinism === 'deterministic' ? [{ issue: 'claims-determined', name: binding.name } satisfies VerifyIssue] : []),
  ];
};

/** Every issue a program has: its structure's, and, when that is sound, its laws' and its claims'. */
export const verify = (program: Program): readonly VerifyIssue[] => {
  const structure = structureIssues(program);
  const relations = new Map(program.relations.map((binding) => [binding.name, binding]));
  const expressions = new Map(program.expressions.map((binding) => [binding.name, binding]));
  const needs = needsOf(program.expressions);
  return structure.length > 0
    ? structure
    : [
        ...program.relations.flatMap((binding) => relationLawIssues(binding, relations, needs)),
        ...bodyLawIssues(program, relations, needs),
        ...program.expressions.flatMap((binding) => claimIssues(binding.name, binding.purity, binding.effects, atomsOfOperation(binding.operation).flatMap((atom) => factsOf(atom, expressions)))),
        ...program.relations.flatMap((binding) => relationClaimIssues(binding, relations, expressions)),
      ];
};
