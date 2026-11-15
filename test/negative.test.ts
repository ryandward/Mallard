/**
 * What Mallard's types refuse, compiled as a caller would write it: each snippet imports `mallard` by name,
 * and the TypeScript compiler's own diagnostic is what the test asserts. The positive snippets show that
 * what the negative ones refuse is the misuse, not the feature.
 */
import { describe, expect, it } from 'vitest';
import { typecheck, type Snippet } from './harness/typecheck.ts';

const PREAMBLE = `
import {
  add, ascending, column, compile, double, eq, gt, groupBy, isNotNull, letCte, limit, orderBy, run, select, table, where,
  type ColumnIssue, type Expr, type Null, type Ran, type Relation, type Result, type ScalarColumnType,
} from 'mallard';

const t = table({ first: 'main', rest: ['t'] }, {
  id: column('INTEGER', 'not-null'),
  name: column('VARCHAR', 'nullable'),
  x: column('DOUBLE', 'nullable'),
});
`;

const snippet = (name: string, body: string): Snippet => ({ name, source: `${PREAMBLE}\n${body}\nexport {};\n` });

const NEGATIVE: readonly (Snippet & { readonly expected: readonly number[]; readonly mentions: string })[] = [
  {
    ...snippet(
      'forged-expr',
      `const real = double(1);\nexport const forged: Expr<ScalarColumnType<'DOUBLE', 'not-null'>, 'const', never, never> = { node: real.node, column: real.column, level: real.level, owners: real.owners, effects: real.effects, handle: real.handle };`,
    ),
    expected: [2741],
    mentions: '#expr',
  },
  { ...snippet('constructed-expr', `import { Expr as Made } from 'mallard';\nexport const made: unknown = Made;`), expected: [1362, 1485], mentions: 'export type' },
  { ...snippet('missing-column', `export const q = select(t, (c) => ({ y: c('nope') }));`), expected: [2345], mentions: '"nope"' },
  {
    ...snippet('foreign-scope', `export const q = select(t, (outer) => { select(t, () => ({ z: outer('x') })); return { y: outer('x') }; });`),
    expected: [2322],
    mentions: 'could be instantiated with',
  },
  { ...snippet('ungrouped-column', `export const q = groupBy(t, (c) => ({ name: c('name') }), (g) => ({ x: g.rows('x') }));`), expected: [2322], mentions: '"row"' },
  { ...snippet('nested-aggregate', `export const q = groupBy(t, (c) => ({ name: c('name') }), (g) => ({ s: g.sum(g.count()) }));`), expected: [2345], mentions: '"group"' },
  {
    ...snippet('foreign-group-key', `export const q = groupBy(t, (c) => ({ name: c('name') }), (outer) => { groupBy(t, (c) => ({ id: c('id') }), () => ({ k: outer.key('name') })); return { n: outer.count() }; });`),
    expected: [2322],
    mentions: 'could be instantiated with',
  },
  {
    ...snippet('cte-escape', `const b = Symbol('b');\ndeclare const leaked: Relation<{ id: ScalarColumnType<'INTEGER', 'not-null'> }, typeof b>;\nexport const compiled = compile(select(leaked, (c) => ({ id: c('id') })));`),
    expected: [2345],
    mentions: 'never',
  },
  { ...snippet('limit-unordered', `export const q = limit(select(t, (c) => ({ id: c('id') })), 1n);`), expected: [2345], mentions: '"ordered"' },
  {
    ...snippet('order-dropped', `export const q = select(orderBy(t, (c) => ({ first: ascending(c('id'), 'nulls-last'), rest: [] })), (c) => ({ id: c('id') }));`),
    expected: [2345],
    mentions: '"unordered"',
  },
  { ...snippet('compare-varchar-integer', `export const q = where(t, (c) => eq(c('name'), c('id')));`), expected: [2345], mentions: 'INTEGER' },
  { ...snippet('add-varchar', `export const q = select(t, (c) => ({ y: add(c('name'), c('id')) }));`), expected: [2345], mentions: 'VARCHAR' },
  {
    ...snippet('null-is-not-a-string', `declare const ran: Ran<{ name: ScalarColumnType<'VARCHAR', 'nullable'> }, never>;\nexport const names: Result<readonly string[], ColumnIssue> | 'other' = ran.ran === 'ok' ? ran.result.column('name') : 'other';`),
    expected: [2322],
    mentions: 'unique symbol',
  },
  {
    ...snippet('unknown-result-column', `declare const ran: Ran<{ name: ScalarColumnType<'VARCHAR', 'nullable'> }, never>;\nexport const nope = ran.ran === 'ok' ? ran.result.column('nope') : 'other';`),
    expected: [2345],
    mentions: '"nope"',
  },
  { ...snippet('raw-sql-not-in-core', `import { unverified } from 'mallard';\nexport const raw = unverified('SELECT 1', 'because');`), expected: [2305], mentions: 'unverified' },
  {
    ...snippet(
      'forged-raw-sql',
      `import { describe } from 'mallard';\nimport type { DuckDBConnection } from '@duckdb/node-api';\ndeclare const connection: DuckDBConnection;\nexport const forged = describe(connection, { origin: 'unverified', text: { sql: 'DROP TABLE t', reason: 'forged' } });`,
    ),
    expected: [2739],
    mentions: '#unverified',
  },
  { ...snippet('unknown-kind', `export const c = column('VARCHAR2', 'nullable');`), expected: [2345], mentions: 'VARCHAR2' },
  { ...snippet('constant-group-key', `export const q = groupBy(t, () => ({ k: double(2) }), (g) => ({ k: g.key('k') }));`), expected: [2322], mentions: '"const"' },
  { ...snippet('constant-order-key', `export const q = orderBy(t, () => ({ first: ascending(double(2), 'nulls-last'), rest: [] }));`), expected: [2345], mentions: '"const"' },
];

const POSITIVE: readonly Snippet[] = [
  snippet(
    'full-query',
    `const means = Symbol('means');
export const query = limit(
  letCte(
    means,
    groupBy(where(t, (c) => isNotNull(c('name'))), (c) => ({ name: c('name') }), (g) => ({ name: g.key('name'), n: g.count(), mean: g.avg(g.rows('x')) })),
    (rows) => orderBy(rows, (c) => ({ first: ascending(c('n'), 'nulls-last'), rest: [] })),
    'auto',
  ),
  10n,
);
declare const ran: Ran<{ mean: ScalarColumnType<'DOUBLE', 'nullable'> }, never>;
export const means_: Result<readonly (number | Null)[], ColumnIssue> | 'other' = ran.ran === 'ok' ? ran.result.column('mean') : 'other';`,
  ),
  snippet(
    'cte-nesting',
    `const outer = Symbol('outer');
const inner = Symbol('inner');
export const nested = compile(letCte(outer, t, (o) => letCte(inner, select(o, (c) => ({ id: c('id') })), (i) => select(i, (c) => ({ id: c('id') })), 'auto'), 'auto'));
export const crossing = compile(letCte(outer, t, (o) => letCte(inner, t, () => select(o, (c) => ({ id: c('id') })), 'auto'), 'auto'));`,
  ),
  snippet(
    'keys-reading-the-row',
    `export const grouped = groupBy(t, (c) => ({ k: add(c('x'), double(1)) }), (g) => ({ k: g.key('k'), n: g.count() }));
export const ordered = orderBy(t, (c) => ({ first: ascending(add(c('x'), double(1)), 'nulls-last'), rest: [] }));`,
  ),
  snippet(
    'precise-effects',
    `export const exact: readonly 'overflow'[] = where(t, (c) => gt(add(c('id'), c('id')), c('id'))).effects;
export const float: readonly never[] = where(t, (c) => gt(add(c('x'), c('x')), c('x'))).effects;`,
  ),
];

describe('the types', () => {
  it('refuse each misuse with the diagnostic TypeScript gives it, and accept the uses they stand in for', () => {
    const checked = typecheck([...NEGATIVE, ...POSITIVE]);
    const report =
      checked.checked === 'ok'
        ? checked.snippets.map((diagnosed) => ({
            name: diagnosed.name,
            codes: diagnosed.codes,
            mentioned: NEGATIVE.filter((negative) => negative.name === diagnosed.name).map((negative) => diagnosed.messages.some((message) => message.includes(negative.mentions))),
          }))
        : checked.issues;
    expect(report).toEqual([
      ...NEGATIVE.map((negative) => ({ name: negative.name, codes: negative.expected, mentioned: [true] })),
      ...POSITIVE.map((positive) => ({ name: positive.name, codes: [], mentioned: [] })),
    ]);
  });
});
