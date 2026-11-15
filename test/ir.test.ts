/**
 * Reification puts a query's DAG in A-normal form: one binding per relation and per expression that is not an
 * atom, read as often as the DAG shares it, with what each binding computes and how it can fail. The verifier
 * finds nothing wrong with what reification makes, and names the law a malformed program breaks.
 */
import { describe, expect, it } from 'vitest';
import { Group, Scope } from '../src/ast/expr.ts';
import { add, double, isNotNull, multiply } from '../src/ast/ops.ts';
import { ascending, groupBy, letCte, limit, orderBy, select, table, unordered, where, type Relation } from '../src/ast/relation.ts';
import type { ExpressionBinding, NamedAtom, Program, RelationBinding } from '../src/ir/ir.ts';
import { reify } from '../src/ir/reify.ts';
import { verify } from '../src/ir/verify.ts';
import { column, type ScalarColumnType } from '../src/types/column.ts';
import { map } from '../src/types/result.ts';
import { doubling, growthOf, growthText, PAN_CANCER_WIDTH, perColumnProgram, QUARTER_WIDTH, sharedChain } from './harness/scale.ts';

const observations = table(
  { first: 'main', rest: ['observations'] },
  {
    id: column('INTEGER', 'not-null'),
    region: column('VARCHAR', 'nullable'),
    x: column('DOUBLE', 'nullable'),
  },
);

const relationFacts = (binding: RelationBinding) => ({
  name: binding.name,
  op: binding.operation.op,
  uses: binding.uses,
  purity: binding.purity,
  determinism: binding.determinism,
  effects: binding.effects,
  columns: binding.columns.map((output) => output.name),
});

const expressionFacts = (binding: ExpressionBinding) => ({ name: binding.name, op: binding.operation.op, uses: binding.uses, level: binding.level, purity: binding.purity, effects: binding.effects });

const factsOf = (program: Program) => ({
  relations: program.relations.map(relationFacts),
  expressions: program.expressions.map(expressionFacts),
  body: program.body.body,
  issues: verify(program),
});

const SOURCE = { name: 'r1', op: 'source', uses: 1, purity: 'pure', determinism: 'deterministic', effects: [], columns: ['id', 'region', 'x'] } as const;

describe('reification', () => {
  it('binds each relation once and each expression that is not an atom once, in the order they read each other', () => {
    const query = orderBy(
      select(
        where(observations, (c) => isNotNull(c('region'))),
        (c) => ({ id: c('id'), twice: multiply(c('x'), double(2)) }),
      ),
      (c) => ({ first: ascending(c('id'), 'nulls-last'), rest: [] }),
    );
    expect(factsOf(reify(query))).toEqual({
      relations: [
        SOURCE,
        { name: 'r2', op: 'where', uses: 1, purity: 'pure', determinism: 'deterministic', effects: [], columns: ['id', 'region', 'x'] },
        { name: 'r3', op: 'select', uses: 1, purity: 'pure', determinism: 'deterministic', effects: [], columns: ['id', 'twice'] },
      ],
      expressions: [
        { name: 'e1', op: 'is-not-null', uses: 1, level: 'row', purity: 'pure', effects: [] },
        { name: 'e2', op: 'binary', uses: 1, level: 'row', purity: 'pure', effects: [] },
      ],
      body: 'ordered',
      issues: [],
    });
  });

  it('reads one expression object as one binding, however many times it is read', () => {
    const query = select(observations, (c) => {
      const sum = add(c('id'), c('id'));
      return { sum, again: add(sum, sum) };
    });
    expect(factsOf(reify(query)).expressions).toEqual([
      { name: 'e1', op: 'binary', uses: 3, level: 'row', purity: 'pure', effects: ['overflow'] },
      { name: 'e2', op: 'binary', uses: 1, level: 'row', purity: 'pure', effects: ['overflow'] },
    ]);
  });

  it('binds two pure expressions with the same operation over the same atoms once', () => {
    const two = double(2);
    const query = select(observations, (c) => ({ a: multiply(c('x'), two), b: multiply(c('x'), two) }));
    expect(factsOf(reify(query)).expressions).toEqual([{ name: 'e1', op: 'binary', uses: 2, level: 'row', purity: 'pure', effects: [] }]);
  });

  it('binds keys, aggregates, and the first rows of an order, which ties leave undetermined', () => {
    const grouped = groupBy(
      observations,
      (c) => ({ region: c('region') }),
      (g) => ({ region: g.key('region'), n: g.count(), total: g.sum(g.rows('id')) }),
    );
    const firstTwo = map(limit(orderBy(grouped, (c) => ({ first: ascending(c('n'), 'nulls-last'), rest: [] })), 2n), (limited) =>
      factsOf(reify(select(unordered(limited), (c) => ({ region: c('region'), total: c('total') })))),
    );
    expect(firstTwo).toEqual({
      result: 'ok',
      value: {
        relations: [
          SOURCE,
          { name: 'r2', op: 'group', uses: 1, purity: 'pure', determinism: 'deterministic', effects: ['overflow'], columns: ['region', 'n', 'total'] },
          { name: 'r3', op: 'first-rows', uses: 1, purity: 'pure', determinism: 'nondeterministic', effects: ['overflow'], columns: ['region', 'n', 'total'] },
          { name: 'r4', op: 'select', uses: 1, purity: 'pure', determinism: 'nondeterministic', effects: ['overflow'], columns: ['region', 'total'] },
        ],
        expressions: [
          { name: 'e1', op: 'count-rows', uses: 1, level: 'group', purity: 'pure', effects: [] },
          { name: 'e2', op: 'aggregate', uses: 1, level: 'group', purity: 'pure', effects: ['overflow'] },
        ],
        body: 'rows',
        issues: [],
      },
    });
  });

  it('binds a CTE handle read outside its CTE as the closed relation it is', async () => {
    const shared = Symbol('shared');
    const escaped = Promise.withResolvers<Relation<{ readonly id: ScalarColumnType<'INTEGER', 'not-null'> }, typeof shared>>();
    letCte(
      shared,
      select(observations, (c) => ({ id: c('id') })),
      (all) => {
        escaped.resolve(all);
        return select(all, (c) => ({ id: c('id') }));
      },
      'auto',
    );
    const leaked = await escaped.promise;
    const query = letCte(shared, select(observations, (c) => ({ id: c('region') })), () => select(leaked, (c) => ({ id: c('id') })), 'auto');
    expect(factsOf(reify(query)).relations).toEqual([
      SOURCE,
      { name: 'r2', op: 'select', uses: 1, purity: 'pure', determinism: 'deterministic', effects: [], columns: ['id'] },
      { name: 'r3', op: 'select', uses: 1, purity: 'pure', determinism: 'deterministic', effects: [], columns: ['id'] },
    ]);
  });
});

/** A program by hand: a source with one column, and a select over it that outputs the items given. */
const scope = new Scope();

const source: RelationBinding = {
  name: 'r1',
  operation: { op: 'source', source: { origin: { origin: 'table', name: { first: 'main', rest: ['t'] } }, columns: [{ name: 'id', column: column('INTEGER', 'not-null') }] } },
  columns: [{ name: 'id', column: column('INTEGER', 'not-null') }],
  purity: 'pure',
  determinism: 'deterministic',
  effects: [],
  uses: 1,
};

const selecting = (items: readonly NamedAtom[]): RelationBinding => ({
  name: 'r2',
  operation: { op: 'select', from: 'r1', scope, items },
  columns: items.map((item) => ({ name: item.name, column: column('INTEGER', 'not-null') })),
  purity: 'pure',
  determinism: 'deterministic',
  effects: [],
  uses: 1,
});

const programOf = (relations: readonly RelationBinding[], expressions: readonly ExpressionBinding[]): Program => ({ relations, expressions, body: { body: 'rows', relation: 'r2' } });

const idOf = (owner: Scope, name: string): NamedAtom => ({ name: 'id', value: { atom: 'column', scope: owner, name } });

describe('the verifier', () => {
  it('verifies each binding once, so a chain of forty, each read twice by the next, takes well under a second', () => {
    const query = select(observations, (c) => ({ y: doubling(c('x'), 40) }));
    const started = performance.now();
    const issues = verify(reify(query));
    expect({ issues, fast: performance.now() - started < 500 }).toEqual({ issues: [], fast: true });
  });

  it('verifies a select of one expression per column in time linear in its width, up to the pan-cancer width', () => {
    const growth = growthOf(perColumnProgram(QUARTER_WIDTH), perColumnProgram(PAN_CANCER_WIDTH), (program) => verify(program));
    expect(growth.ratio, growthText(growth, '5,133 columns', '20,532')).toBeLessThanOrEqual(5);
  });

  it('verifies a chain of shared expressions in time linear in its depth, up to forty', () => {
    const growth = growthOf(reify(sharedChain(10)), reify(sharedChain(40)), (program) => verify(program));
    expect(growth.ratio, growthText(growth, 'depth 10', 'depth 40')).toBeLessThanOrEqual(5);
  });

  it('finds nothing wrong with a well-formed program', () => {
    expect(verify(programOf([source, selecting([idOf(scope, 'id')])], []))).toEqual([]);
  });

  it('names a column read from another scope, and one its input does not have', () => {
    expect([verify(programOf([source, selecting([idOf(new Scope(), 'id')])], [])), verify(programOf([source, selecting([idOf(scope, 'nope')])], []))]).toEqual([
      [{ issue: 'foreign-column', at: 'r2', column: 'id' }],
      [{ issue: 'missing-column', at: 'r2', column: 'nope' }],
    ]);
  });

  it('names an output with no columns, and two columns DuckDB would read as one', () => {
    expect([
      verify(programOf([source, selecting([])], [])),
      verify(programOf([source, selecting([idOf(scope, 'id'), { name: 'ID', value: { atom: 'column', scope, name: 'id' } }])], [])),
    ]).toEqual([[{ issue: 'empty-output', at: 'r2' }], [{ issue: 'duplicate-column', at: 'r2', names: 'id, ID' }]]);
  });

  it('names a relation read before it is bound, a binding nothing reads, and a use count that is not the count of reads', () => {
    const early: RelationBinding = { ...selecting([idOf(scope, 'id')]), operation: { op: 'select', from: 'r3', scope, items: [idOf(scope, 'id')] } };
    expect([verify(programOf([source, early], [])), verify(programOf([{ ...source, uses: 2 }, selecting([idOf(scope, 'id')])], []))]).toEqual([
      [
        { issue: 'unbound-relation', at: 'r2', name: 'r3' },
        { issue: 'unused', name: 'r1' },
        { issue: 'uses', name: 'r1', stated: 1, counted: 0 },
      ],
      [{ issue: 'uses', name: 'r1', stated: 2, counted: 1 }],
    ]);
  });

  it('names a grouping that reads rows outside an aggregate, and an aggregate of another grouping', () => {
    const group = new Group();
    const grouping = (items: readonly NamedAtom[], expressions: readonly ExpressionBinding[]): Program =>
      programOf(
        [
          source,
          {
            name: 'r2',
            operation: { op: 'group', from: 'r1', scope, group, keys: [idOf(scope, 'id')], items },
            columns: items.map((item) => ({ name: item.name, column: column('BIGINT', 'not-null') })),
            purity: 'pure',
            determinism: 'deterministic',
            effects: [],
            uses: 1,
          },
        ],
        expressions,
      );
    const count = (owner: Group): ExpressionBinding => ({ name: 'e1', operation: { op: 'count-rows', group: owner }, column: column('BIGINT', 'not-null'), level: 'group', purity: 'pure', effects: [], uses: 1 });
    const counted: NamedAtom = { name: 'n', value: { atom: 'expression', name: 'e1' } };
    expect([verify(grouping([counted], [count(group)])), verify(grouping([idOf(scope, 'id')], [])), verify(grouping([counted], [count(new Group())]))]).toEqual([
      [],
      [{ issue: 'ungrouped-column', at: 'r2', column: 'id' }],
      [{ issue: 'foreign-aggregate', at: 'r2' }],
    ]);
  });

  it('names a binding that claims to be purer, or to raise less, than what it reads', () => {
    const sum: ExpressionBinding = {
      name: 'e1',
      operation: { op: 'binary', operator: '+', left: { atom: 'column', scope, name: 'id' }, right: { atom: 'column', scope, name: 'id' } },
      column: column('INTEGER', 'not-null'),
      level: 'row',
      purity: 'volatile',
      effects: ['overflow'],
      uses: 1,
    };
    const again: ExpressionBinding = { ...sum, name: 'e2', operation: { op: 'not', operand: { atom: 'expression', name: 'e1' } }, purity: 'pure', effects: [] };
    const reading: NamedAtom = { name: 'again', value: { atom: 'expression', name: 'e2' } };
    expect(verify(programOf([source, selecting([reading])], [sum, again]))).toEqual([
      { issue: 'purer-than-reads', name: 'e2', stated: 'pure', reads: 'volatile' },
      { issue: 'undeclared-effect', name: 'e2', effect: 'overflow' },
    ]);
  });
});
