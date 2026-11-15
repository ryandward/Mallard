/**
 * The SQL printer, held to the live engine. Every tree of the AST corpus (`harness/sql_ast_corpus.ts`) prints as text
 * that DuckDB parses back to exactly the JSON the generated writer writes for the tree, positions aside and each
 * `named_param_map` taken as a set, with each parameter written `$n` and listed once, n-th. That holds for VALUES
 * and RESPECT NULLS too, which DuckDB's own printing (`json_deserialize_sql`) changes. A tree the
 * parser never makes prints as text DuckDB reads as the tree it does make, where that tree means the same, and as no
 * SQL, with what has none and why, where no tree does.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import { UnverifiedSql } from '../src/ast/relation.ts';
import { print, type RawSources } from '../src/emit/print.ts';
import type { SelectStatement } from '../src/emit/sql_ast.generated.ts';
import { inOrder, withEngine } from './harness/engine.ts';
import {
  answer,
  CASES,
  column,
  comma,
  comparable,
  conjunction,
  constant,
  EMPTY,
  integer,
  join,
  limit,
  named,
  not,
  one,
  ordered,
  parameter,
  PARSED,
  prefix,
  present,
  scalar,
  select,
  setop,
  star,
  statement,
  statements,
  subquery,
  table,
  unordered,
  type Case,
} from './harness/sql_ast_corpus.ts';

const NO_SOURCES: RawSources = new Map();

/** The JSON DuckDB writes for SQL text, in the form two texts of one tree share. */
const parsedOf = async (connection: DuckDBConnection, sql: string): Promise<string> => comparable(await answer(connection, PARSED, sql));

/** What printing a tree comes to: the JSON DuckDB writes for the printed text, and the parameters listed; or no SQL, and why. */
type Outcome =
  | { readonly name: string; readonly printed: 'sql'; readonly parsed: string; readonly parameters: readonly string[] }
  | { readonly name: string; readonly printed: 'no-sql'; readonly reasons: readonly string[] };

const outcomeOf = async (connection: DuckDBConnection, name: string, tree: SelectStatement, sources: RawSources): Promise<Outcome> => {
  const printed = print(tree, sources);
  switch (printed.printed) {
    case 'sql':
      return { name, printed: 'sql', parsed: await parsedOf(connection, printed.sql), parameters: printed.parameters };
    case 'no-sql':
      return { name, printed: 'no-sql', reasons: printed.reasons };
  }
};

const PARAMETER = /"class":"PARAMETER"/gu;

/**
 * The identifiers `print` lists for a tree DuckDB made of text with a `?` for each parameter: 1, 2 and on, one for each
 * parameter of the tree. DuckDB numbered the `?`s in the order the text writes them, and `print` numbers each
 * parameter by where its text first writes it, so the numbers come back as they were.
 */
const numbered = (json: string): readonly string[] => [...json.matchAll(PARAMETER)].reduce<readonly string[]>((sofar) => [...sofar, `${sofar.length + 1}`], []);

/** What printing a tree must come to: the JSON the writer writes for `parses`, the tree DuckDB makes of the text. */
const expectedOf = (name: string, parses: SelectStatement): Outcome => {
  const written = statements(parses);
  return { name, printed: 'sql', parsed: comparable(written), parameters: numbered(written) };
};

/** A tree the parser never makes, the tree DuckDB makes of its printed text, which means the same, and the identifiers `print` lists, the tree's own. */
interface Normalized {
  readonly name: string;
  readonly tree: SelectStatement;
  readonly parses: SelectStatement;
  readonly parameters: readonly string[];
}

const two = select([integer('2')], EMPTY);
const three = select([integer('3')], EMPTY);
const TRUE = constant('BOOLEAN', 'true');
const IN_LIST = { class: 'OPERATOR', type: 'COMPARE_IN', alias: '', children: [column('a'), integer('1'), integer('2')] } as const;

const NORMALIZED: readonly Normalized[] = [
  {
    name: 'AND inside AND comes back as one AND (`ConjunctionExpression::AddExpression` merges it)',
    tree: statement(select([conjunction('CONJUNCTION_AND', column('a'), conjunction('CONJUNCTION_AND', column('b'), column('c')))], table('t'))),
    parses: statement(select([conjunction('CONJUNCTION_AND', column('a'), column('b'), column('c'))], table('t'))),
    parameters: [],
  },
  {
    name: 'a UNION first inside the same UNION comes back as one UNION (`TransformSelectSetOpChain` merges it)',
    tree: statement(setop('UNION', false, [setop('UNION', false, [one, two]), three])),
    parses: statement(setop('UNION', false, [one, two, three])),
    parameters: [],
  },
  {
    name: 'NOT EXISTS comes back as NOT around EXISTS',
    tree: statement(select([{ ...scalar(one), subquery_type: 'NOT_EXISTS' }], EMPTY)),
    parses: statement(select([not({ ...scalar(one), subquery_type: 'EXISTS' })], EMPTY)),
    parameters: [],
  },
  {
    name: 'NOT IN comes back as NOT around IN',
    tree: statement(select([{ ...IN_LIST, type: 'COMPARE_NOT_IN' }], table('t'))),
    parses: statement(select([not(IN_LIST)], table('t'))),
    parameters: [],
  },
  {
    name: 'a comma join before an explicit join comes back as CROSS JOIN, which only `JoinRef::ToString` tells apart',
    tree: statement(select([star], { ...join(comma(table('a'), table('b')), table('c')), condition: present(TRUE) })),
    parses: statement(select([star], { ...join({ ...join(table('a'), table('b')), ref_type: 'CROSS' }, table('c')), condition: present(TRUE) })),
    parameters: [],
  },
  {
    name: "parameters come back numbered from 1 in the order the text first writes them, and print lists the tree's identifiers in that order, which the caller binds by",
    tree: { node: select([parameter('9'), parameter('4')], EMPTY), named_param_map: [] },
    parses: {
      node: select([parameter('1'), parameter('2')], EMPTY),
      named_param_map: [
        { key: '1', value: 1 },
        { key: '2', value: 2 },
      ],
    },
    parameters: ['9', '4'],
  },
  {
    name: 'a parameter the tree holds twice comes back as one parameter, written with one number, and print lists it once',
    tree: { node: select([parameter('x'), parameter('y'), parameter('x')], EMPTY), named_param_map: [] },
    parses: {
      node: select([parameter('1'), parameter('2'), parameter('1')], EMPTY),
      named_param_map: [
        { key: '1', value: 1 },
        { key: '2', value: 2 },
      ],
    },
    parameters: ['x', 'y'],
  },
  {
    name: 'an alias where SQL has no place for one comes back without it',
    tree: statement({ ...select([column('a')], table('t')), where_clause: present(named('x', column('a'))) }),
    parses: statement({ ...select([column('a')], table('t')), where_clause: present(column('a')) }),
    parameters: [],
  },
];

/** A tree no SQL text parses to, and what `print` says has none. */
interface Unprintable {
  readonly name: string;
  readonly tree: SelectStatement;
  readonly reasons: readonly string[];
}

const UNPRINTABLE: readonly Unprintable[] = [
  {
    name: 'AND of one operand',
    tree: statement(select([conjunction('CONJUNCTION_AND', column('a'))], table('t'))),
    reasons: ["CONJUNCTION_AND of one operand, which DuckDB's parser never makes and which casts its operand to BOOLEAN"],
  },
  {
    name: 'a minus applied to a number',
    tree: statement(select([prefix('-', integer('5'))], EMPTY)),
    reasons: ["a minus applied to a number literal, which DuckDB's parser folds into the literal: write the negative number"],
  },
  {
    name: 'DISTINCT after ORDER BY',
    tree: statement({ ...select([column('a')], table('t')), modifiers: [ordered(unordered(column('a'))), { type: 'DISTINCT_MODIFIER', distinct_on_targets: [] }] }),
    reasons: ['a DISTINCT modifier after ORDER BY or LIMIT, or on a set operation: SQL writes DISTINCT only in a SELECT clause'],
  },
  {
    name: 'an IN list of one subquery',
    tree: statement(select([{ class: 'OPERATOR', type: 'COMPARE_IN', alias: '', children: [column('a'), scalar(one)] }], table('t'))),
    reasons: ["an IN list of one subquery, which DuckDB's parser reads as an ANY subquery"],
  },
];

/** SQL a caller wrote, ending in a line comment, which must not comment out the parenthesis that closes it. */
const RAW = new UnverifiedSql('SELECT 1 AS a -- the caller ends with a comment', 'the printer test');

/** The tree DuckDB makes of the caller's SQL, under an alias: a subquery, which is what the raw source prints as. */
const rawUnder = (alias: string) => subquery(alias, select([named('a', integer('1'))], EMPTY));

describe('the SQL printer', () => {
  it('prints every tree of the corpus as text DuckDB parses back to the same tree, listing each parameter once, by its number', async () => {
    const outcomes = await withEngine((connection) => inOrder(CASES, (each: Case) => outcomeOf(connection, each.name, each.statement, NO_SOURCES)));
    expect(outcomes).toEqual(CASES.map((each) => expectedOf(each.name, each.statement)));
  });

  it('numbers each parameter by where the text first writes it, whatever the identifiers say', () => {
    // The writer writes LIMIT before the select list, so the order of the text is not the order of the JSON.
    const tree: SelectStatement = { node: { ...select([named('p', parameter('second'))], table('t')), modifiers: [limit(parameter('first'))] }, named_param_map: [] };
    expect(print(tree, NO_SOURCES)).toEqual({ printed: 'sql', sql: 'SELECT $1 AS "p" FROM "t" LIMIT $2', parameters: ['second', 'first'] });
  });

  it('prints a tree the parser never makes as text DuckDB reads as the tree it does make, which means the same', async () => {
    const outcomes = await withEngine((connection) => inOrder(NORMALIZED, (each) => outcomeOf(connection, each.name, each.tree, NO_SOURCES)));
    expect(outcomes).toEqual(NORMALIZED.map((each) => ({ ...expectedOf(each.name, each.parses), parameters: each.parameters })));
  });

  it('prints no SQL for what no SQL text parses to, and says what has none', () => {
    expect(UNPRINTABLE.map((each) => ({ name: each.name, printed: print(each.tree, NO_SOURCES) }))).toEqual(
      UNPRINTABLE.map((each) => ({ name: each.name, printed: { printed: 'no-sql', reasons: each.reasons } })),
    );
  });

  it("prints a table read under a raw source's one-part name as the caller's SQL in parentheses, under the table's alias or name", async () => {
    // DuckDB cannot parse the printed text to our tree, which holds a placeholder table where the text holds the
    // caller's SQL. It must parse it to our tree with each placeholder replaced by the subquery DuckDB makes of
    // the caller's SQL, under the placeholder's alias, or its name when it has none.
    const tree = statement(select([column('raw_source', 'a'), column('x', 'a')], comma(table('raw_source'), { ...table('raw_source'), alias: 'x' })));
    const replaced = statement(select([column('raw_source', 'a'), column('x', 'a')], comma(rawUnder('raw_source'), rawUnder('x'))));
    const outcome = await withEngine((connection) => outcomeOf(connection, 'a raw source', tree, new Map([['raw_source', RAW]])));
    expect(outcome).toEqual(expectedOf('a raw source', replaced));
  });
});
