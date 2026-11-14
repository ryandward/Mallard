/**
 * Lowers a query to A-normal form: every intermediate relation is bound by name, in order, as a CTE
 * (`"r0"`, `"r1"`, …), and the last step is the statement's body, so an ordered query's ORDER BY and LIMIT
 * are the statement's own. The compiler names every relation; no SQL name comes from the caller.
 *
 * Lowering also validates scope, because a type can be widened or skipped by plain JavaScript: a column
 * must belong to the row scope of the SELECT that reads it, a key or aggregate to its grouping, a column of a
 * grouped SELECT must sit inside an aggregate, and a CTE reference must be inside the CTE's body. Each
 * violation is a named issue, and a query with any does not compile.
 */
import { concat, join, param, parens, text, type Doc } from '../emit/doc.ts';
import { identifier } from '../emit/quote.ts';
import { typeSql } from '../emit/type_sql.ts';
import type { Effect } from '../types/axes.ts';
import { collisions, foldedName } from '../types/duck_type.ts';
import { gather, itemsOf, ok, type NonEmpty, type Result } from '../types/result.ts';
import type { ExprNode, Group, Output, Schema, Scope } from '../ast/expr.ts';
import type { Item, LetFrame, Materialization, OrderNode, OrderedPlan, Order, Origin, PlanOf, Query, RelNode } from '../ast/relation.ts';

/** Why a query does not compile. */
export type CompileIssue =
  | { readonly issue: 'free-binder'; readonly binder: string }
  | { readonly issue: 'foreign-column'; readonly column: string }
  | { readonly issue: 'foreign-key'; readonly key: string }
  | { readonly issue: 'foreign-aggregate'; readonly aggregate: string }
  | { readonly issue: 'ungrouped-column'; readonly column: string }
  | { readonly issue: 'aggregate-outside-grouping'; readonly aggregate: string }
  | { readonly issue: 'duplicate-column'; readonly names: string };

/** A compiled query: the statement, the columns it returns, and the effects it can fail with. */
export interface Compiled<R extends Schema, E extends Effect> {
  readonly statement: Doc;
  readonly output: Output<R>;
  readonly effects: readonly E[];
}

/** A rendered piece of SQL, and the scope issues found rendering it. */
interface Written {
  readonly doc: Doc;
  readonly issues: readonly CompileIssue[];
}

const written = (doc: Doc): Written => ({ doc, issues: [] });

const wrote = (parts: readonly Written[], make: (docs: readonly Doc[]) => Doc): Written => ({ doc: make(parts.map((part) => part.doc)), issues: parts.flatMap((part) => part.issues) });

/** Where an expression is rendered: a row scope, or a grouping over a row scope. */
type Context = { readonly at: 'rows'; readonly scope: Scope } | { readonly at: 'groups'; readonly scope: Scope; readonly group: Group };

/** The alias every SELECT gives the one relation it reads. */
const ROW_ALIAS = identifier('t');

/** Whether a node renders as one token or call, which an operator may take without parentheses. */
const isAtomic = (node: ExprNode): boolean => {
  switch (node.node) {
    case 'column':
    case 'param':
    case 'cast':
    case 'try-cast':
    case 'coalesce':
    case 'count-rows':
    case 'aggregate':
      return true;
    case 'key':
      return isAtomic(node.key);
    case 'binary':
    case 'not':
    case 'is-null':
    case 'is-not-null':
      return false;
  }
};

const operand = (node: ExprNode, context: Context): Written => {
  const inner = expression(node, context);
  return isAtomic(node) ? inner : { doc: parens(inner.doc), issues: inner.issues };
};

/** A row's context, for the arguments of an aggregate and the keys of a grouping. */
const rowsOf = (context: Context): Context => ({ at: 'rows', scope: context.scope });

const expression = (node: ExprNode, context: Context): Written => {
  switch (node.node) {
    case 'column':
      return {
        doc: text(`${ROW_ALIAS}.${identifier(node.name)}`),
        issues: [
          ...(node.scope === context.scope ? [] : [{ issue: 'foreign-column', column: node.name } satisfies CompileIssue]),
          ...(context.at === 'groups' ? [{ issue: 'ungrouped-column', column: node.name } satisfies CompileIssue] : []),
        ],
      };
    case 'key': {
      const key = expression(node.key, rowsOf(context));
      return { doc: key.doc, issues: [...key.issues, ...(context.at === 'groups' && context.group === node.group ? [] : [{ issue: 'foreign-key', key: node.name } satisfies CompileIssue])] };
    }
    case 'param':
      return written(param(node.param));
    case 'binary':
      return wrote([operand(node.left, context), operand(node.right, context)], (docs) => join(docs, ` ${node.operator} `));
    case 'not':
      return wrote([operand(node.operand, context)], (docs) => concat(text('NOT '), ...docs));
    case 'is-null':
      return wrote([operand(node.operand, context)], (docs) => concat(...docs, text(' IS NULL')));
    case 'is-not-null':
      return wrote([operand(node.operand, context)], (docs) => concat(...docs, text(' IS NOT NULL')));
    case 'cast':
      return wrote([expression(node.operand, context)], (docs) => concat(text('CAST('), ...docs, text(` AS ${typeSql(node.type)})`)));
    case 'try-cast':
      return wrote([expression(node.operand, context)], (docs) => concat(text('TRY_CAST('), ...docs, text(` AS ${typeSql(node.type)})`)));
    case 'coalesce':
      return wrote(itemsOf(node.operands).map((each) => expression(each, context)), (docs) => concat(text('coalesce('), join(docs, ', '), text(')')));
    case 'count-rows':
      return { doc: text('count(*)'), issues: groupIssues(node.group, 'count', context) };
    case 'aggregate': {
      const argument = expression(node.argument, rowsOf(context));
      return { doc: concat(text(`${node.function}(`), argument.doc, text(')')), issues: [...argument.issues, ...groupIssues(node.group, node.function, context)] };
    }
  }
};

/** An aggregate belongs to its grouping, and is read only in that grouping's projection. */
const groupIssues = (group: Group, aggregate: string, context: Context): readonly CompileIssue[] => {
  switch (context.at) {
    case 'rows':
      return [{ issue: 'aggregate-outside-grouping', aggregate }];
    case 'groups':
      return context.group === group ? [] : [{ issue: 'foreign-aggregate', aggregate }];
  }
};

/** A projection's items, `expression AS "name"`, refusing two names DuckDB would read as one. */
const projectionOf = (listed: readonly Item[], context: Context): Written => {
  const each = wrote(
    listed.map((item) => wrote([expression(item.node, context)], (docs) => concat(...docs, text(` AS ${identifier(item.name)}`)))),
    (docs) => join(docs, ', '),
  );
  const duplicates = collisions(
    listed.map((item) => item.name),
    foldedName,
  ).map((names): CompileIssue => ({ issue: 'duplicate-column', names }));
  return { doc: each.doc, issues: [...each.issues, ...duplicates] };
};

const orderKeys = (keys: NonEmpty<OrderNode>, context: Context): Written =>
  wrote(
    itemsOf(keys).map((key) => wrote([expression(key.node, context)], (docs) => concat(...docs, text(` ${key.direction} ${key.nulls}`)))),
    (docs) => join(docs, ', '),
  );

/** A binding of A-normal form: a name, the SELECT it binds, and its materialization. */
interface Binding {
  readonly name: string;
  readonly select: Doc;
  readonly materialization: Materialization;
}

/** A relation lowered: the bindings it needs, in order, what a SELECT writes in FROM to read it, its issues, and the next free name. */
interface Lowered {
  readonly bindings: readonly Binding[];
  readonly from: Doc;
  readonly issues: readonly CompileIssue[];
  readonly next: number;
}

/** The CTE binders in scope, by binder, with the name each is bound to. */
type Environment = ReadonlyMap<symbol, string>;

/** Where a CTE reference points: a binder in scope, under its name, or one no enclosing `letCte` binds. */
type Bound = { readonly bound: 'in-scope'; readonly name: string } | { readonly bound: 'free' };

const boundIn = (environment: Environment, binder: symbol): Bound => {
  const name = environment.get(binder);
  return name === undefined ? { bound: 'free' } : { bound: 'in-scope', name };
};

/** Where a source's rows come from, as SQL: a quoted table name, or `read_csv` of its path, bound as a parameter. */
export const originDoc = (origin: Origin): Doc => {
  switch (origin.origin) {
    case 'table':
      return text(itemsOf(origin.name).map(identifier).join('.'));
    case 'read-csv':
      return concat(text('read_csv('), param(origin.path), text(')'));
    case 'unverified':
      return parens(text(origin.sql));
  }
};

/** Binds a SELECT under the next name, for the relation that reads it. */
const bind = (before: Lowered, select: Written): Lowered => {
  const name = `r${before.next}`;
  return {
    bindings: [...before.bindings, { name, select: select.doc, materialization: 'auto' }],
    from: text(identifier(name)),
    issues: [...before.issues, ...select.issues],
    next: before.next + 1,
  };
};

const lower = (node: RelNode, environment: Environment, next: number): Lowered => {
  switch (node.rel) {
    case 'source': {
      const columns = node.source.columns.map((name) => `${ROW_ALIAS}.${identifier(name)} AS ${identifier(name)}`).join(', ');
      return bind({ bindings: [], from: originDoc(node.source.origin), issues: [], next }, written(concat(text(`SELECT ${columns} FROM `), originDoc(node.source.origin), text(` AS ${ROW_ALIAS}`))));
    }
    case 'cte': {
      const bound = boundIn(environment, node.binder);
      switch (bound.bound) {
        case 'in-scope':
          return { bindings: [], from: text(identifier(bound.name)), issues: [], next };
        case 'free':
          return { bindings: [], from: text(identifier(node.binder.toString())), issues: [], next };
      }
    }
    case 'where': {
      const from = lower(node.from, environment, next);
      const predicate = expression(node.predicate, { at: 'rows', scope: node.scope });
      return bind(from, { doc: concat(text('SELECT * FROM '), from.from, text(` AS ${ROW_ALIAS} WHERE `), predicate.doc), issues: predicate.issues });
    }
    case 'select': {
      const from = lower(node.from, environment, next);
      const listed = projectionOf(node.items, { at: 'rows', scope: node.scope });
      return bind(from, { doc: concat(text('SELECT '), listed.doc, text(' FROM '), from.from, text(` AS ${ROW_ALIAS}`)), issues: listed.issues });
    }
    case 'group': {
      const from = lower(node.from, environment, next);
      const listed = projectionOf(node.items, { at: 'groups', scope: node.scope, group: node.group });
      const keys = wrote(node.keys.map((key) => expression(key.node, { at: 'rows', scope: node.scope })), (docs) => join(docs, ', '));
      const grouped = node.keys.length === 0 ? text('') : concat(text(' GROUP BY '), keys.doc);
      return bind(from, { doc: concat(text('SELECT '), listed.doc, text(' FROM '), from.from, text(` AS ${ROW_ALIAS}`), grouped), issues: [...listed.issues, ...keys.issues] });
    }
    case 'first-rows': {
      const ordered = lowerOrdered(node.plan, environment, next);
      return bind(ordered.lowered, { doc: ordered.select, issues: [] });
    }
    case 'let': {
      const scoped = letScope(node.frame, environment, next);
      const body = lower(node.body, scoped.environment, scoped.lowered.next);
      return { bindings: [...scoped.lowered.bindings, ...body.bindings], from: body.from, issues: [...scoped.lowered.issues, ...body.issues], next: body.next };
    }
  }
};

/** A CTE's own binding, named next, with its materialization, and the environment its body sees. */
const letScope = (frame: LetFrame, environment: Environment, next: number): { readonly lowered: Lowered; readonly environment: Environment } => {
  const definition = lower(frame.definition, environment, next);
  const name = `r${definition.next}`;
  return {
    lowered: {
      bindings: [...definition.bindings, { name, select: concat(text('SELECT * FROM '), definition.from), materialization: frame.materialization }],
      from: text(identifier(name)),
      issues: definition.issues,
      next: definition.next + 1,
    },
    environment: new Map([...environment, [frame.binder, name]]),
  };
};

/** An ordered step's bindings, and its SELECT with ORDER BY and LIMIT, written last so its order is kept. */
const lowerOrdered = (plan: OrderedPlan, environment: Environment, next: number): { readonly lowered: Lowered; readonly select: Doc } => {
  const scoped = plan.lets.reduce<{ readonly lowered: Lowered; readonly environment: Environment }>(
    (sofar, frame) => {
      const inner = letScope(frame, sofar.environment, sofar.lowered.next);
      return { lowered: { ...inner.lowered, bindings: [...sofar.lowered.bindings, ...inner.lowered.bindings], issues: [...sofar.lowered.issues, ...inner.lowered.issues] }, environment: inner.environment };
    },
    { lowered: { bindings: [], from: text(''), issues: [], next }, environment },
  );
  const from = lower(plan.from, scoped.environment, scoped.lowered.next);
  const keys = orderKeys(plan.keys, { at: 'rows', scope: plan.scope });
  const limited = plan.limit.limit === 'none' ? text('') : concat(text(' LIMIT '), param(plan.limit.count));
  return {
    lowered: { bindings: [...scoped.lowered.bindings, ...from.bindings], from: from.from, issues: [...scoped.lowered.issues, ...from.issues, ...keys.issues], next: from.next },
    select: concat(text('SELECT * FROM '), from.from, text(` AS ${ROW_ALIAS} ORDER BY `), keys.doc, limited),
  };
};

const MATERIALIZATION: { readonly [M in Materialization]: string } = {
  auto: '',
  materialized: 'MATERIALIZED ',
  'not-materialized': 'NOT MATERIALIZED ',
};

/** The statement: the bindings as one WITH clause, then the body. */
const statement = (bindings: readonly Binding[], body: Doc): Doc =>
  bindings.length === 0
    ? body
    : concat(
        text('WITH '),
        join(
          bindings.map((binding) => concat(text(`${identifier(binding.name)} AS ${MATERIALIZATION[binding.materialization]}`), parens(binding.select))),
          ', ',
        ),
        text(' '),
        body,
      );

/** How a plan of each order state becomes a statement and its issues. */
const LOWER_PLAN: { readonly [K in Order]: (plan: PlanOf[K]) => Written } = {
  unordered: (plan) => {
    const lowered = lower(plan, new Map(), 0);
    return { doc: statement(lowered.bindings, concat(text('SELECT * FROM '), lowered.from)), issues: lowered.issues };
  },
  ordered: (plan) => {
    const ordered = lowerOrdered(plan, new Map(), 0);
    return { doc: statement(ordered.lowered.bindings, ordered.select), issues: ordered.lowered.issues };
  },
  limited: (plan) => {
    const ordered = lowerOrdered(plan, new Map(), 0);
    return { doc: statement(ordered.lowered.bindings, ordered.select), issues: ordered.lowered.issues };
  },
};

const NONE: ReadonlySet<symbol> = new Set();

/** The binders a CTE frame's body refers to, less the one the frame binds, joined with those its definition refers to. */
const freeAround = (frame: LetFrame, body: ReadonlySet<symbol>): ReadonlySet<symbol> => freeIn(frame.definition).union(body.difference(new Set([frame.binder])));

/** The CTE binders a relation refers to and does not bind. */
const freeIn = (node: RelNode): ReadonlySet<symbol> => {
  switch (node.rel) {
    case 'source':
      return NONE;
    case 'cte':
      return new Set([node.binder]);
    case 'where':
    case 'select':
    case 'group':
      return freeIn(node.from);
    case 'first-rows':
      return freeInPlan(node.plan);
    case 'let':
      return freeAround(node.frame, freeIn(node.body));
  }
};

const freeInPlan = (plan: OrderedPlan): ReadonlySet<symbol> => plan.lets.reduceRight((inner, frame) => freeAround(frame, inner), freeIn(plan.from));

/** How a plan of each order state reports the binders it leaves free. */
const FREE_IN_PLAN: { readonly [K in Order]: (plan: PlanOf[K]) => ReadonlySet<symbol> } = {
  unordered: freeIn,
  ordered: freeInPlan,
  limited: freeInPlan,
};

/** Compiles a query with no free CTE binders. */
export const compile = <R extends Schema, O extends Order, E extends Effect>(query: Query<R, never, O, E>): Result<Compiled<R, E>, CompileIssue> => {
  const lowered = LOWER_PLAN[query.order](query.plan);
  const free = FREE_IN_PLAN[query.order](query.plan)
    .values()
    .map((binder): CompileIssue => ({ issue: 'free-binder', binder: binder.toString() }))
    .toArray();
  const issues = gather([...free, ...lowered.issues]);
  switch (issues.gathered) {
    case 'none':
      return ok({ statement: lowered.doc, output: query.output, effects: query.effects });
    case 'some':
      return { result: 'failed', issues: issues.items };
  }
};
