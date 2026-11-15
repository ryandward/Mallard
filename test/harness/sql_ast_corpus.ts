/**
 * The SQL AST corpus: trees built from the generated types, each with the SQL text DuckDB parses to it, and what the
 * tests that read it share. `sql_ast.test.ts` holds the generated writer to each tree, and `print.test.ts` prints each
 * tree and holds DuckDB's parse of the printed text to the same JSON.
 */
import type { DuckDBConnection } from '@duckdb/node-api';
import { answerColumn } from '../../scripts/catalog.ts';
import {
  writeSelectStatement,
  type BaseTableRef,
  type CaseExpression,
  type CastExpression,
  type ColumnRefExpression,
  type CommonTableExpressionInfo,
  type ComparisonExpression,
  type ConjunctionExpression,
  type ConstantExpression,
  type CTEMaterialize,
  type EmptyTableRef,
  type FunctionArgument,
  type FunctionExpression,
  type JoinRef,
  type LambdaExpression,
  type LimitModifier,
  type LiteralKind,
  type Nullable,
  type OperatorExpression,
  type OrderByNode,
  type OrderByNullType,
  type OrderModifier,
  type OrderType,
  type ParameterExpression,
  type ParsedExpression,
  type QueryNode,
  type RecursiveCTENode,
  type SelectNode,
  type SelectStatement,
  type SetOperationNode,
  type SetOperationType,
  type StarExpression,
  type SubqueryExpression,
  type SubqueryRef,
  type TableRef,
  type TypeExpression,
  type WindowExpression,
} from '../../src/emit/sql_ast.generated.ts';

const absent = { present: 'no' } as const;
export const present = <T>(value: T): Nullable<T> => ({ present: 'yes', value });

export const constant = (kind: LiteralKind, text: string): ConstantExpression => ({ class: 'CONSTANT', alias: '', literal: { kind, text } });
export const integer = (text: string): ConstantExpression => constant('INTEGER', text);
const varchar = (text: string): ConstantExpression => constant('STRING', text);
export const column = (first: string, ...rest: readonly string[]): ColumnRefExpression => ({ class: 'COLUMN_REF', alias: '', column_names: [first, ...rest] });
export const parameter = (identifier: string): ParameterExpression => ({ class: 'PARAMETER', alias: '', identifier });
export const named = (alias: string, expression: ParsedExpression): ParsedExpression => ({ ...expression, alias });
const compare = (type: ComparisonExpression['type'], left: ParsedExpression, right: ParsedExpression): ComparisonExpression => ({ class: 'COMPARISON', type, alias: '', left, right });
export const conjunction = (type: ConjunctionExpression['type'], first: ParsedExpression, ...rest: readonly ParsedExpression[]): ConjunctionExpression => ({
  class: 'CONJUNCTION',
  type,
  alias: '',
  children: [first, ...rest],
});
export const not = (operand: ParsedExpression): OperatorExpression => ({ class: 'OPERATOR', type: 'OPERATOR_NOT', alias: '', children: [operand] });
const isNull = (operand: ParsedExpression): OperatorExpression => ({ class: 'OPERATOR', type: 'OPERATOR_IS_NULL', alias: '', children: [operand] });
const isNotNull = (operand: ParsedExpression): OperatorExpression => ({ class: 'OPERATOR', type: 'OPERATOR_IS_NOT_NULL', alias: '', children: [operand] });
const argument = (expression: ParsedExpression): FunctionArgument => ({ name: '', expression });
const call = (name: string, ...parts: readonly ParsedExpression[]): FunctionExpression => ({
  class: 'FUNCTION',
  alias: '',
  filter: absent,
  order_bys: { type: 'ORDER_MODIFIER', orders: [] },
  distinct: false,
  is_operator: false,
  export_state: false,
  arguments: parts.map(argument),
  qualified_name: { path: [name] },
});
const operator = (name: string, left: ParsedExpression, right: ParsedExpression): FunctionExpression => ({ ...call(name, left, right), is_operator: true });
/** An operator written before its operand: `-a`, `+a`, `~a`, `@a`. */
export const prefix = (name: string, operand: ParsedExpression): FunctionExpression => ({ ...call(name, operand), is_operator: true });
const order = (type: OrderType, null_order: OrderByNullType, expression: ParsedExpression): OrderByNode => ({ type, null_order, expression });
export const unordered = (expression: ParsedExpression): OrderByNode => order('ORDER_DEFAULT', 'ORDER_DEFAULT', expression);
export const ordered = (...orders: readonly OrderByNode[]): OrderModifier => ({ type: 'ORDER_MODIFIER', orders });
export const limit = (count: ParsedExpression): LimitModifier => ({ type: 'LIMIT_MODIFIER', limit: present(count), offset: absent, limit_type: 'ROW_COUNT' });
const over = (name: string, ...parts: readonly ParsedExpression[]): WindowExpression => ({
  class: 'WINDOW',
  alias: '',
  partitions: [],
  orders: [],
  start: 'UNBOUNDED_PRECEDING',
  end: 'CURRENT_ROW_RANGE',
  start_expr: absent,
  end_expr: absent,
  ignore_nulls: false,
  filter_expr: absent,
  exclude_clause: 'NO_OTHER',
  distinct: false,
  arg_orders: [],
  has_ignore_nulls: false,
  arguments: parts.map(argument),
  qualified_name: { path: [name] },
});
const typed = (...path: readonly string[]): TypeExpression => ({ class: 'TYPE', alias: '', children: [], qualified_name: { path } });
const cast = (child: ParsedExpression, type_expr: TypeExpression): CastExpression => ({ class: 'CAST', alias: '', child, try_cast: false, type_expr });
const lambda = (lhs: ParsedExpression, expr: ParsedExpression, syntax_type: LambdaExpression['syntax_type']): LambdaExpression => ({ class: 'LAMBDA', alias: '', lhs, expr, syntax_type });
export const star: StarExpression = { class: 'STAR', alias: '', relation_name: '', columns: false, expr: absent };
const checks = (case_checks: CaseExpression['case_checks'], else_expr: ParsedExpression): CaseExpression => ({ class: 'CASE', alias: '', case_checks, else_expr });
/** What the parser makes of an omitted slice bound (`OperatorExpression::EmptySliceBound`): an empty list. */
const OMITTED = call('list_value');

export const table = (...path: readonly string[]): BaseTableRef => ({ type: 'BASE_TABLE', alias: '', column_name_alias: [], qualified_name: { path } });
export const EMPTY: EmptyTableRef = { type: 'EMPTY', alias: '' };
export const join = (left: TableRef, right: TableRef): JoinRef => ({
  type: 'JOIN',
  alias: '',
  left,
  right,
  condition: absent,
  join_type: 'INNER',
  ref_type: 'REGULAR',
  using_columns: [],
  is_implicit: false,
  ranking_expression: absent,
  nearest_count: 1,
  nearest_order_type: 'ASCENDING',
  nearest_approx: false,
});
/** A comma between two tables in FROM. */
export const comma = (left: TableRef, right: TableRef): JoinRef => ({ ...join(left, right), ref_type: 'CROSS', is_implicit: true });

export const select = (select_list: SelectNode['select_list'], from_table: TableRef): SelectNode => ({
  type: 'SELECT_NODE',
  modifiers: [],
  cte_map: { map: [] },
  select_list,
  from_table,
  where_clause: absent,
  group_expressions: [],
  group_sets: [],
  aggregate_handling: 'STANDARD_HANDLING',
  having: absent,
  qualify: absent,
});
export const setop = (setop_type: SetOperationType, setop_all: boolean, children: readonly QueryNode[]): SetOperationNode => ({
  type: 'SET_OPERATION_NODE',
  modifiers: [],
  cte_map: { map: [] },
  setop_type,
  setop_all,
  children,
});
export const statement = (node: QueryNode): SelectStatement => ({ node, named_param_map: [] });
/** A subquery in FROM, under an alias. */
export const subquery = (alias: string, node: QueryNode): SubqueryRef => ({ type: 'SUBQUERY', alias, subquery: statement(node), column_name_alias: [] });
const cte = (materialized: CTEMaterialize, aliases: readonly string[], query_node: QueryNode): CommonTableExpressionInfo => ({ aliases, materialized, key_targets: [], payload_aggregates: [], query_node });
export const scalar = (node: QueryNode): SubqueryExpression => ({ class: 'SUBQUERY', alias: '', subquery_type: 'SCALAR', subquery: statement(node), comparison_type: 'INVALID' });
const any = (child: ParsedExpression, comparison_type: ComparisonExpression['type'], node: QueryNode): SubqueryExpression => ({
  class: 'SUBQUERY',
  alias: '',
  subquery_type: 'ANY',
  subquery: statement(node),
  child,
  comparison_type,
});
export const one = select([integer('1')], EMPTY);

/** What `json_deserialize_sql` makes of a case's JSON: text that parses to the same tree, or, where DuckDB's `ToString` changes it, another tree. */
type Reprint = { readonly reprint: 'same' } | { readonly reprint: 'differs'; readonly why: string };
const SAME: Reprint = { reprint: 'same' };

export interface Case {
  readonly name: string;
  readonly sql: string;
  readonly statement: SelectStatement;
  readonly reprint: Reprint;
}

/** The recursive CTE `WITH RECURSIVE <name>(<column>) AS (SELECT 1 UNION [ALL] SELECT <column> + 1 FROM <name> WHERE <column> < 3)`. */
const counting = (name: string, counter: string, union_all: boolean): RecursiveCTENode => ({
  type: 'RECURSIVE_CTE_NODE',
  modifiers: [],
  cte_map: { map: [] },
  cte_name: name,
  union_all,
  left: one,
  right: { ...select([operator('+', column(counter), integer('1'))], table(name)), where_clause: present(compare('COMPARE_LESSTHAN', column(counter), integer('3'))) },
  aliases: [counter],
  key_targets: [],
});

export const CASES: readonly Case[] = [
  {
    name: 'literals of each kind, and aliases',
    sql: `SELECT 1, 1.5 AS "we""ird", 'it''s', true, NULL, -1, 1e5, X'ff', B'101'`,
    statement: statement(
      select(
        [
          integer('1'),
          named('we"ird', constant('NUMERIC', '1.5')),
          varchar("it's"),
          constant('BOOLEAN', 'true'),
          constant('NULL_LITERAL', ''),
          integer('-1'),
          constant('NUMERIC', '1e5'),
          constant('HEX', 'ff'),
          constant('BIT', '101'),
        ],
        EMPTY,
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'a string with every kind of character JSON escapes',
    sql: `SELECT 'tab\there\nnew "q" back\\slash \u001f unit é ✓'`,
    statement: statement(select([varchar('tab\there\nnew "q" back\\slash \u001f unit é ✓')], EMPTY)),
    reprint: SAME,
  },
  {
    name: 'qualified columns, tables and functions',
    sql: 'SELECT x.a AS b, c, s.f(c) FROM cat.sch.tab AS x',
    statement: statement(select([named('b', column('x', 'a')), column('c'), { ...call('f', column('c')), qualified_name: { path: ['s', 'f'] } }], { ...table('cat', 'sch', 'tab'), alias: 'x' })),
    reprint: SAME,
  },
  {
    name: 'comparisons and conjunctions in WHERE',
    sql: 'SELECT a FROM t WHERE a = 1 AND (b <> 2 OR c < 3) AND d > 4 AND e <= 5 AND f >= 6 AND g IS DISTINCT FROM h AND i IS NOT DISTINCT FROM j',
    statement: statement({
      ...select([column('a')], table('t')),
      where_clause: present(
        conjunction(
          'CONJUNCTION_AND',
          compare('COMPARE_EQUAL', column('a'), integer('1')),
          conjunction('CONJUNCTION_OR', compare('COMPARE_NOTEQUAL', column('b'), integer('2')), compare('COMPARE_LESSTHAN', column('c'), integer('3'))),
          compare('COMPARE_GREATERTHAN', column('d'), integer('4')),
          compare('COMPARE_LESSTHANOREQUALTO', column('e'), integer('5')),
          compare('COMPARE_GREATERTHANOREQUALTO', column('f'), integer('6')),
          compare('COMPARE_DISTINCT_FROM', column('g'), column('h')),
          compare('COMPARE_NOT_DISTINCT_FROM', column('i'), column('j')),
        ),
      ),
    }),
    reprint: SAME,
  },
  {
    name: 'operators, by the children each takes',
    sql: 'SELECT NOT a, a IS NULL, a IS NOT NULL, a IN (1, 2), a NOT IN (1, 2), coalesce(a, b), TRY(a), l[1], l[1:2], l[1:2:3], (s).f, ARRAY[1, 2], coalesce(*COLUMNS(*)) FROM t',
    statement: statement(
      select(
        [
          not(column('a')),
          isNull(column('a')),
          isNotNull(column('a')),
          { class: 'OPERATOR', type: 'COMPARE_IN', alias: '', children: [column('a'), integer('1'), integer('2')] },
          not({ class: 'OPERATOR', type: 'COMPARE_IN', alias: '', children: [column('a'), integer('1'), integer('2')] }),
          { class: 'OPERATOR', type: 'OPERATOR_COALESCE', alias: '', children: [column('a'), column('b')] },
          { class: 'OPERATOR', type: 'OPERATOR_TRY', alias: '', children: [column('a')] },
          { class: 'OPERATOR', type: 'ARRAY_EXTRACT', alias: '', children: [column('l'), integer('1')] },
          { class: 'OPERATOR', type: 'ARRAY_SLICE', alias: '', children: [column('l'), integer('1'), integer('2')] },
          { class: 'OPERATOR', type: 'ARRAY_SLICE', alias: '', children: [column('l'), integer('1'), integer('2'), integer('3')] },
          { class: 'OPERATOR', type: 'STRUCT_EXTRACT', alias: '', children: [column('s'), varchar('f')] },
          { class: 'OPERATOR', type: 'ARRAY_CONSTRUCTOR', alias: '', children: [integer('1'), integer('2')] },
          { class: 'OPERATOR', type: 'OPERATOR_COALESCE', alias: '', children: [{ class: 'OPERATOR', type: 'OPERATOR_UNPACK', alias: '', children: [{ ...star, columns: true }] }] },
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'BETWEEN and CASE',
    sql: "SELECT a BETWEEN 1 AND 2, a NOT BETWEEN 1 AND 2, CASE WHEN a THEN 1 END, CASE a WHEN 1 THEN 'x' WHEN 2 THEN 'y' ELSE 'z' END FROM t",
    statement: statement(
      select(
        [
          { class: 'BETWEEN', alias: '', input: column('a'), lower: integer('1'), upper: integer('2') },
          not({ class: 'BETWEEN', alias: '', input: column('a'), lower: integer('1'), upper: integer('2') }),
          checks([{ when_expr: column('a'), then_expr: integer('1') }], constant('NULL_LITERAL', '')),
          checks(
            [
              { when_expr: compare('COMPARE_EQUAL', column('a'), integer('1')), then_expr: varchar('x') },
              { when_expr: compare('COMPARE_EQUAL', column('a'), integer('2')), then_expr: varchar('y') },
            ],
            varchar('z'),
          ),
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'CAST, TRY_CAST and the type expressions they cast to',
    sql: 'SELECT CAST(a AS INTEGER), TRY_CAST(a AS VARCHAR), CAST(a AS DECIMAL(10, 2)), CAST(a AS INTEGER[]), CAST(a AS main.my_type), CAST(a AS STRUCT(x INTEGER, "Y z" VARCHAR)) FROM t',
    statement: statement(
      select(
        [
          cast(column('a'), typed('INTEGER')),
          { ...cast(column('a'), typed('VARCHAR')), try_cast: true },
          cast(column('a'), { ...typed('DECIMAL'), children: [integer('10'), integer('2')] }),
          cast(column('a'), { ...typed('list'), children: [typed('INTEGER')] }),
          cast(column('a'), typed('main', 'my_type')),
          cast(column('a'), { ...typed('STRUCT'), children: [named('x', typed('INTEGER')), named('Y z', typed('VARCHAR'))] }),
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'aggregates and the other forms of a function call',
    sql: "SELECT sum(DISTINCT a ORDER BY b DESC) FILTER (WHERE a > 0), count(*), sum(a) EXPORT_STATE, a + 1, {'x': 1}, [1, 2] FROM t",
    statement: statement(
      select(
        [
          {
            ...call('sum', column('a')),
            filter: present(compare('COMPARE_GREATERTHAN', column('a'), integer('0'))),
            order_bys: ordered(order('DESCENDING', 'ORDER_DEFAULT', column('b'))),
            distinct: true,
          },
          call('count_star'),
          { ...call('sum', column('a')), export_state: true },
          operator('+', column('a'), integer('1')),
          { ...call('struct_pack'), arguments: [{ name: 'x', expression: named('x', integer('1')) }] },
          call('list_value', integer('1'), integer('2')),
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'parameters',
    sql: 'SELECT ? AS p, a FROM t WHERE a = ?',
    statement: {
      node: { ...select([named('p', parameter('1')), column('a')], table('t')), where_clause: present(compare('COMPARE_EQUAL', column('a'), parameter('2'))) },
      named_param_map: [
        { key: '1', value: 1 },
        { key: '2', value: 2 },
      ],
    },
    reprint: SAME,
  },
  {
    name: 'window functions: partitions, orders, frames, exclusion, filters and null handling',
    sql: [
      'SELECT row_number() OVER (PARTITION BY a ORDER BY b DESC NULLS LAST ROWS BETWEEN 1 PRECEDING AND CURRENT ROW),',
      'sum(a) OVER (ORDER BY b RANGE BETWEEN UNBOUNDED PRECEDING AND 2 FOLLOWING EXCLUDE TIES),',
      'count(a) OVER (GROUPS BETWEEN CURRENT ROW AND UNBOUNDED FOLLOWING),',
      'first_value(a IGNORE NULLS) OVER (ORDER BY b), first_value(a ORDER BY b) OVER (),',
      'sum(a) FILTER (WHERE a > 1) OVER (), count(DISTINCT a) OVER (), lag(a, 2, 0) OVER (PARTITION BY c), dense_rank() OVER (ORDER BY a)',
      'FROM t',
    ].join(' '),
    statement: statement(
      select(
        [
          {
            ...over('row_number'),
            partitions: [column('a')],
            orders: [order('DESCENDING', 'NULLS LAST', column('b'))],
            start: 'EXPR_PRECEDING_ROWS',
            end: 'CURRENT_ROW_ROWS',
            start_expr: present(integer('1')),
          },
          { ...over('sum', column('a')), orders: [unordered(column('b'))], end: 'EXPR_FOLLOWING_RANGE', end_expr: present(integer('2')), exclude_clause: 'TIES' },
          { ...over('count', column('a')), start: 'CURRENT_ROW_GROUPS', end: 'UNBOUNDED_FOLLOWING' },
          { ...over('first_value', column('a')), orders: [unordered(column('b'))], ignore_nulls: true, has_ignore_nulls: true },
          { ...over('first_value', column('a')), arg_orders: [unordered(column('b'))] },
          { ...over('sum', column('a')), filter_expr: present(compare('COMPARE_GREATERTHAN', column('a'), integer('1'))) },
          { ...over('count', column('a')), distinct: true },
          { ...over('lag', column('a'), integer('2'), integer('0')), partitions: [column('c')] },
          { ...over('dense_rank'), orders: [unordered(column('a'))] },
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'a window function with RESPECT NULLS',
    sql: 'SELECT last_value(a RESPECT NULLS) OVER () FROM t',
    statement: statement(select([{ ...over('last_value', column('a')), has_ignore_nulls: true }], table('t'))),
    reprint: { reprint: 'differs', why: "`WindowExpression::ToString` drops RESPECT NULLS, so its text parses without has_ignore_nulls" },
  },
  {
    name: 'GROUP BY, HAVING and GROUPING',
    sql: 'SELECT a, GROUPING(a), count(*) FROM t GROUP BY a HAVING count(*) > 1',
    statement: statement({
      ...select([column('a'), { class: 'OPERATOR', type: 'GROUPING_FUNCTION', alias: '', children: [column('a')] }, call('count_star')], table('t')),
      group_expressions: [column('a')],
      group_sets: [[0]],
      having: present(compare('COMPARE_GREATERTHAN', call('count_star'), integer('1'))),
    }),
    reprint: SAME,
  },
  {
    name: 'grouping sets, written as a set: each group once, in ascending order',
    sql: 'SELECT a, b, sum(c) FROM t GROUP BY GROUPING SETS ((a, b), (b), ())',
    statement: statement({ ...select([column('a'), column('b'), call('sum', column('c'))], table('t')), group_expressions: [column('a'), column('b')], group_sets: [[1, 0, 1], [1], []] }),
    reprint: SAME,
  },
  {
    name: 'GROUP BY ALL',
    sql: 'SELECT a, count(*) FROM t GROUP BY ALL',
    statement: statement({ ...select([column('a'), call('count_star')], table('t')), aggregate_handling: 'FORCE_AGGREGATES' }),
    reprint: SAME,
  },
  {
    name: 'QUALIFY',
    sql: 'SELECT a FROM t QUALIFY row_number() OVER (ORDER BY a) = 1',
    statement: statement({ ...select([column('a')], table('t')), qualify: present(compare('COMPARE_EQUAL', { ...over('row_number'), orders: [unordered(column('a'))] }, integer('1'))) }),
    reprint: SAME,
  },
  {
    name: 'DISTINCT ON, ORDER BY, LIMIT and OFFSET',
    sql: 'SELECT DISTINCT ON (a) a, b FROM t ORDER BY a ASC NULLS FIRST, b DESC NULLS LAST LIMIT 10 OFFSET 5',
    statement: statement({
      ...select([column('a'), column('b')], table('t')),
      modifiers: [
        { type: 'DISTINCT_MODIFIER', distinct_on_targets: [column('a')] },
        ordered(order('ASCENDING', 'NULLS FIRST', column('a')), order('DESCENDING', 'NULLS LAST', column('b'))),
        { type: 'LIMIT_MODIFIER', limit: present(integer('10')), offset: present(integer('5')), limit_type: 'ROW_COUNT' },
      ],
    }),
    reprint: SAME,
  },
  {
    name: 'DISTINCT and a LIMIT by percentage',
    sql: 'SELECT DISTINCT a FROM t LIMIT 10%',
    statement: statement({
      ...select([column('a')], table('t')),
      modifiers: [
        { type: 'DISTINCT_MODIFIER', distinct_on_targets: [] },
        { type: 'LIMIT_MODIFIER', limit: present(integer('10')), offset: absent, limit_type: 'PERCENTAGE' },
      ],
    }),
    reprint: SAME,
  },
  {
    name: 'OFFSET without LIMIT',
    sql: 'SELECT a FROM t OFFSET 3',
    statement: statement({ ...select([column('a')], table('t')), modifiers: [{ type: 'LIMIT_MODIFIER', limit: absent, offset: present(integer('3')), limit_type: 'ROW_COUNT' }] }),
    reprint: SAME,
  },
  {
    name: 'CTEs with each materialization',
    sql: 'WITH x AS MATERIALIZED (SELECT 1 AS a), y(b) AS NOT MATERIALIZED (SELECT 2), z AS (SELECT 3) SELECT * FROM x, y, z',
    statement: statement({
      ...select([star], comma(comma(table('x'), table('y')), table('z'))),
      cte_map: {
        map: [
          { key: 'x', value: cte('CTE_MATERIALIZE_ALWAYS', [], select([named('a', integer('1'))], EMPTY)) },
          { key: 'y', value: cte('CTE_MATERIALIZE_NEVER', ['b'], select([integer('2')], EMPTY)) },
          { key: 'z', value: cte('CTE_MATERIALIZE_DEFAULT', [], select([integer('3')], EMPTY)) },
        ],
      },
    }),
    reprint: SAME,
  },
  {
    name: 'recursive CTEs, by UNION ALL and by UNION',
    sql: 'WITH RECURSIVE r(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM r WHERE n < 3), s(m) AS (SELECT 1 UNION SELECT m + 1 FROM s WHERE m < 3) SELECT n, m FROM r, s',
    statement: statement({
      ...select([column('n'), column('m')], comma(table('r'), table('s'))),
      cte_map: {
        map: [
          { key: 'r', value: cte('CTE_MATERIALIZE_DEFAULT', ['n'], counting('r', 'n', true)) },
          { key: 's', value: cte('CTE_MATERIALIZE_DEFAULT', ['m'], counting('s', 'm', false)) },
        ],
      },
    }),
    reprint: SAME,
  },
  {
    name: 'UNION and UNION ALL, nested',
    sql: 'SELECT 1 UNION SELECT 2 UNION ALL SELECT 3',
    statement: statement(setop('UNION', true, [setop('UNION', false, [one, select([integer('2')], EMPTY)]), select([integer('3')], EMPTY)])),
    reprint: SAME,
  },
  {
    name: 'INTERSECT and EXCEPT ALL',
    sql: 'SELECT 1 INTERSECT SELECT 2 EXCEPT ALL SELECT 3',
    statement: statement(setop('EXCEPT', true, [setop('INTERSECT', false, [one, select([integer('2')], EMPTY)]), select([integer('3')], EMPTY)])),
    reprint: SAME,
  },
  {
    name: 'UNION BY NAME',
    sql: 'SELECT a FROM t UNION BY NAME SELECT a FROM u',
    statement: statement(setop('UNION_BY_NAME', false, [select([column('a')], table('t')), select([column('a')], table('u'))])),
    reprint: SAME,
  },
  {
    name: 'ORDER BY and LIMIT on a set operation',
    sql: '(SELECT 1 AS a UNION SELECT 2) ORDER BY a LIMIT 1',
    statement: statement({
      ...setop('UNION', false, [select([named('a', integer('1'))], EMPTY), select([integer('2')], EMPTY)]),
      modifiers: [ordered(unordered(column('a'))), limit(integer('1'))],
    }),
    reprint: SAME,
  },
  {
    name: 'joins: ON, USING, CROSS and NATURAL',
    sql: 'SELECT * FROM a JOIN b ON a.x = b.x LEFT JOIN c USING (y) CROSS JOIN d NATURAL JOIN e',
    statement: statement(
      select(
        [star],
        {
          ...join(
            {
              ...join(
                { ...join({ ...join(table('a'), table('b')), condition: present(compare('COMPARE_EQUAL', column('a', 'x'), column('b', 'x'))) }, table('c')), join_type: 'LEFT', using_columns: ['y'] },
                table('d'),
              ),
              ref_type: 'CROSS',
            },
            table('e'),
          ),
          ref_type: 'NATURAL',
        },
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'joins: SEMI, ANTI, ASOF and POSITIONAL',
    sql: 'SELECT * FROM a SEMI JOIN b ON a.x = b.x ANTI JOIN c ON a.x = c.x ASOF JOIN d ON a.t >= d.t POSITIONAL JOIN e',
    statement: statement(
      select(
        [star],
        {
          ...join(
            {
              ...join(
                {
                  ...join({ ...join(table('a'), table('b')), join_type: 'SEMI', condition: present(compare('COMPARE_EQUAL', column('a', 'x'), column('b', 'x'))) }, table('c')),
                  join_type: 'ANTI',
                  condition: present(compare('COMPARE_EQUAL', column('a', 'x'), column('c', 'x'))),
                },
                table('d'),
              ),
              ref_type: 'ASOF',
              condition: present(compare('COMPARE_GREATERTHANOREQUALTO', column('a', 't'), column('d', 't'))),
            },
            table('e'),
          ),
          ref_type: 'POSITIONAL',
        },
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'joins: FULL, RIGHT and a comma',
    sql: 'SELECT * FROM a FULL OUTER JOIN b ON a.x = b.x RIGHT JOIN c ON true, d',
    statement: statement(
      select(
        [star],
        comma(
          {
            ...join({ ...join(table('a'), table('b')), join_type: 'FULL', condition: present(compare('COMPARE_EQUAL', column('a', 'x'), column('b', 'x'))) }, table('c')),
            join_type: 'RIGHT',
            condition: present(constant('BOOLEAN', 'true')),
          },
          table('d'),
        ),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'NEAREST joins, with and without their defaults',
    sql: 'SELECT * FROM a LEFT JOIN b APPROX NEAREST 3 BY SIMILARITY a.x JOIN c NEAREST BY DISTANCE a.y',
    statement: statement(
      select(
        [star],
        {
          ...join(
            {
              ...join(table('a'), table('b')),
              join_type: 'LEFT',
              ref_type: 'NEAREST',
              ranking_expression: present(column('a', 'x')),
              nearest_count: 3,
              nearest_order_type: 'DESCENDING',
              nearest_approx: true,
            },
            table('c'),
          ),
          ref_type: 'NEAREST',
          ranking_expression: present(column('a', 'y')),
        },
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'a subquery and a table function WITH ORDINALITY in FROM',
    sql: 'SELECT * FROM (SELECT 1) AS s(a), range(3) WITH ORDINALITY AS r(i, o)',
    statement: statement(
      select(
        [star],
        comma(
          { type: 'SUBQUERY', alias: 's', subquery: statement(one), column_name_alias: ['a'] },
          { type: 'TABLE_FUNCTION', alias: 'r', function: call('range', integer('3')), column_name_alias: ['i', 'o'], with_ordinality: 'WITH_ORDINALITY' },
        ),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'VALUES in FROM',
    sql: "SELECT * FROM (VALUES (1, 'x'), (2, 'y')) AS v(i, s)",
    statement: statement(
      select([star], {
        type: 'SUBQUERY',
        alias: 'v',
        subquery: statement(
          select([star], {
            type: 'EXPRESSION_LIST',
            alias: 'valueslist',
            expected_names: [],
            values: [
              [integer('1'), varchar('x')],
              [integer('2'), varchar('y')],
            ],
          }),
        ),
        column_name_alias: ['i', 's'],
      }),
    ),
    reprint: { reprint: 'differs', why: '`ExpressionListRef::ToString` writes `(VALUES ...) AS valueslist`, which parses with one more subquery around it' },
  },
  {
    name: 'subqueries as expressions: scalar, EXISTS, IN, ANY and ALL',
    sql: 'SELECT (SELECT 1), EXISTS (SELECT 1), NOT EXISTS (SELECT 1), a IN (SELECT 1), a > ANY (SELECT 1), a = ALL (SELECT 1) FROM t',
    statement: statement(
      select(
        [
          scalar(one),
          { ...scalar(one), subquery_type: 'EXISTS' },
          not({ ...scalar(one), subquery_type: 'EXISTS' }),
          any(column('a'), 'COMPARE_EQUAL', one),
          any(column('a'), 'COMPARE_GREATERTHAN', one),
          not(any(column('a'), 'COMPARE_NOTEQUAL', one)),
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'COLLATE, positional references, stars, lambdas and DEFAULT',
    sql: "SELECT a COLLATE nocase, #1, *, t.*, COLUMNS('a.*'), list_transform(l, x -> x + 1), list_transform(l, lambda x: x), DEFAULT FROM t",
    statement: statement(
      select(
        [
          { class: 'COLLATE', alias: '', child: column('a'), collation: 'nocase' },
          { class: 'POSITIONAL_REFERENCE', alias: '', index: 1 },
          star,
          { ...star, relation_name: 't' },
          { ...star, columns: true, expr: present(varchar('a.*')) },
          call('list_transform', column('l'), lambda(column('x'), operator('+', column('x'), integer('1')), 'SINGLE_ARROW')),
          call('list_transform', column('l'), lambda(column('x'), column('x'), 'LAMBDA_KEYWORD')),
          { class: 'DEFAULT', alias: '' },
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'a CTE read by name, and subqueries nested in FROM',
    sql: 'WITH base AS (SELECT a, b FROM t WHERE b > 0) SELECT x.a, x.n FROM (SELECT y.a, count(*) AS n FROM (SELECT a FROM base) AS y GROUP BY y.a) AS x',
    statement: statement({
      ...select(
        [column('x', 'a'), column('x', 'n')],
        subquery('x', {
          ...select([column('y', 'a'), named('n', call('count_star'))], subquery('y', select([column('a')], table('base')))),
          group_expressions: [column('y', 'a')],
          group_sets: [[0]],
        }),
      ),
      cte_map: {
        map: [{ key: 'base', value: cte('CTE_MATERIALIZE_DEFAULT', [], { ...select([column('a'), column('b')], table('t')), where_clause: present(compare('COMPARE_GREATERTHAN', column('b'), integer('0'))) }) }],
      },
    }),
    reprint: SAME,
  },
  {
    name: 'ORDER BY with NULLS FIRST and NULLS LAST, and LIMIT and OFFSET by parameter',
    sql: 'SELECT ? AS p, a FROM t ORDER BY a ASC NULLS FIRST, b DESC NULLS LAST LIMIT ? OFFSET ?',
    statement: {
      node: {
        ...select([named('p', parameter('1')), column('a')], table('t')),
        modifiers: [
          ordered(order('ASCENDING', 'NULLS FIRST', column('a')), order('DESCENDING', 'NULLS LAST', column('b'))),
          { type: 'LIMIT_MODIFIER', limit: present(parameter('2')), offset: present(parameter('3')), limit_type: 'ROW_COUNT' },
        ],
      },
      named_param_map: [
        { key: '1', value: 1 },
        { key: '2', value: 2 },
        { key: '3', value: 3 },
      ],
    },
    reprint: SAME,
  },
  {
    name: 'casts to scalar types, by each name the type grammar gives them',
    sql: [
      'SELECT CAST(a AS BIGINT), TRY_CAST(a AS DOUBLE), CAST(a AS BOOLEAN), CAST(a AS DATE), CAST(a AS TIMESTAMP), TRY_CAST(a AS DECIMAL(18, 3)),',
      'CAST(a AS HUGEINT), CAST(a AS UBIGINT), CAST(a AS FLOAT), CAST(a AS TIMESTAMP WITH TIME ZONE), CAST(a AS SMALLINT), CAST(a AS TINYINT),',
      'CAST(a AS UUID), CAST(a AS BLOB), CAST(a AS INTERVAL), CAST(a AS TIME), CAST(a AS INT), CAST(a AS REAL), CAST(a AS DOUBLE PRECISION) FROM t',
    ].join(' '),
    statement: statement(
      select(
        [
          cast(column('a'), typed('BIGINT')),
          { ...cast(column('a'), typed('DOUBLE')), try_cast: true },
          cast(column('a'), typed('BOOLEAN')),
          cast(column('a'), typed('DATE')),
          cast(column('a'), typed('TIMESTAMP')),
          { ...cast(column('a'), { ...typed('DECIMAL'), children: [integer('18'), integer('3')] }), try_cast: true },
          cast(column('a'), typed('HUGEINT')),
          cast(column('a'), typed('UBIGINT')),
          cast(column('a'), typed('FLOAT')),
          cast(column('a'), typed('TIMESTAMP WITH TIME ZONE')),
          cast(column('a'), typed('SMALLINT')),
          cast(column('a'), typed('TINYINT')),
          cast(column('a'), typed('UUID')),
          cast(column('a'), typed('BLOB')),
          cast(column('a'), typed('INTERVAL')),
          cast(column('a'), typed('TIME')),
          cast(column('a'), typed('INTEGER')),
          cast(column('a'), typed('FLOAT')),
          cast(column('a'), typed('DOUBLE')),
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'arithmetic, comparisons and logic that need parentheses',
    sql: [
      'SELECT a - (b - c), (a + b) * c, a - b - c, a / (b * c), a ^ b ^ c, a ^ (b ^ c), -(a + b), (-1)[1], -1 ^ 2, 2 ^ -1, a - -1, a || (b || c), (~a) + b, ~(a + b)',
      'FROM t WHERE NOT (a AND b) AND (a = b) = c AND (NOT a) = b AND a = (NOT b) AND NOT a = b AND ((a OR b) AND c OR d)',
      'AND (a IS DISTINCT FROM b) IS DISTINCT FROM c AND (a IS NULL) IS NULL AND a BETWEEN (b AND c) AND d',
    ].join(' '),
    statement: statement({
      ...select(
        [
          operator('-', column('a'), operator('-', column('b'), column('c'))),
          operator('*', operator('+', column('a'), column('b')), column('c')),
          operator('-', operator('-', column('a'), column('b')), column('c')),
          operator('/', column('a'), operator('*', column('b'), column('c'))),
          operator('^', operator('^', column('a'), column('b')), column('c')),
          operator('^', column('a'), operator('^', column('b'), column('c'))),
          prefix('-', operator('+', column('a'), column('b'))),
          { class: 'OPERATOR', type: 'ARRAY_EXTRACT', alias: '', children: [integer('-1'), integer('1')] },
          operator('^', integer('-1'), integer('2')),
          operator('^', integer('2'), integer('-1')),
          operator('-', column('a'), integer('-1')),
          operator('||', column('a'), operator('||', column('b'), column('c'))),
          operator('+', prefix('~', column('a')), column('b')),
          prefix('~', operator('+', column('a'), column('b'))),
        ],
        table('t'),
      ),
      where_clause: present(
        conjunction(
          'CONJUNCTION_AND',
          not(conjunction('CONJUNCTION_AND', column('a'), column('b'))),
          compare('COMPARE_EQUAL', compare('COMPARE_EQUAL', column('a'), column('b')), column('c')),
          compare('COMPARE_EQUAL', not(column('a')), column('b')),
          compare('COMPARE_EQUAL', column('a'), not(column('b'))),
          not(compare('COMPARE_EQUAL', column('a'), column('b'))),
          conjunction('CONJUNCTION_OR', conjunction('CONJUNCTION_AND', conjunction('CONJUNCTION_OR', column('a'), column('b')), column('c')), column('d')),
          compare('COMPARE_DISTINCT_FROM', compare('COMPARE_DISTINCT_FROM', column('a'), column('b')), column('c')),
          isNull(isNull(column('a'))),
          { class: 'BETWEEN', alias: '', input: column('a'), lower: conjunction('CONJUNCTION_AND', column('b'), column('c')), upper: column('d') },
        ),
      ),
    }),
    reprint: { reprint: 'differs', why: '`OperatorExpression::ToString` writes the element of the constant -1 as `-1[1]`, which parses as a minus applied to `1[1]`' },
  },
  {
    name: 'aggregates with GROUP BY, HAVING and ORDER BY',
    sql: 'SELECT a, count(*) AS n, sum(b) AS total, avg(b), min(b), max(b), count(DISTINCT b) FROM t GROUP BY a HAVING count(*) > 1 AND sum(b) < 10 ORDER BY n DESC NULLS LAST',
    statement: statement({
      ...select(
        [
          column('a'),
          named('n', call('count_star')),
          named('total', call('sum', column('b'))),
          call('avg', column('b')),
          call('min', column('b')),
          call('max', column('b')),
          { ...call('count', column('b')), distinct: true },
        ],
        table('t'),
      ),
      group_expressions: [column('a')],
      group_sets: [[0]],
      having: present(conjunction('CONJUNCTION_AND', compare('COMPARE_GREATERTHAN', call('count_star'), integer('1')), compare('COMPARE_LESSTHAN', call('sum', column('b')), integer('10')))),
      modifiers: [ordered(order('DESCENDING', 'NULLS LAST', column('n')))],
    }),
    reprint: SAME,
  },
  {
    name: 'COALESCE, IS NULL, IS NOT NULL and NOT',
    sql: 'SELECT COALESCE(a, b, 0) AS c, a IS NULL, a IS NOT NULL, NOT a, NOT (a IS NULL) FROM t WHERE NOT (a IS NULL OR b IS NOT NULL)',
    statement: statement({
      ...select(
        [
          named('c', { class: 'OPERATOR', type: 'OPERATOR_COALESCE', alias: '', children: [column('a'), column('b'), integer('0')] }),
          isNull(column('a')),
          isNotNull(column('a')),
          not(column('a')),
          not(isNull(column('a'))),
        ],
        table('t'),
      ),
      where_clause: present(not(conjunction('CONJUNCTION_OR', isNull(column('a')), isNotNull(column('b'))))),
    }),
    reprint: SAME,
  },
  {
    name: 'LIKE, ILIKE and GLOB, with and without ESCAPE, and other operators',
    sql: [
      'SELECT a LIKE b, a NOT LIKE b, a ILIKE b, a NOT ILIKE b, a GLOB b, a LIKE b ESCAPE c, a ILIKE b ESCAPE c, a NOT LIKE b ESCAPE c, a !~~ b ESCAPE c,',
      'a GLOB b ESCAPE c, a SIMILAR TO b, a ->> b, a @> b, a OPERATOR(pg_catalog.+) b, @a, +a FROM t',
    ].join(' '),
    statement: statement(
      select(
        [
          operator('~~', column('a'), column('b')),
          operator('!~~', column('a'), column('b')),
          operator('~~*', column('a'), column('b')),
          operator('!~~*', column('a'), column('b')),
          operator('~~~', column('a'), column('b')),
          { ...call('like_escape', column('a'), column('b'), column('c')), is_operator: true },
          { ...call('ilike_escape', column('a'), column('b'), column('c')), is_operator: true },
          not({ ...call('like_escape', column('a'), column('b'), column('c')), is_operator: true }),
          { ...call('!~~', column('a'), column('b'), column('c')), is_operator: true },
          { ...call('~~~', column('a'), column('b'), column('c')), is_operator: true },
          call('regexp_full_match', column('a'), column('b')),
          operator('->>', column('a'), column('b')),
          operator('@>', column('a'), column('b')),
          { ...operator('+', column('a'), column('b')), qualified_name: { path: ['pg_catalog', '+'] } },
          prefix('@', column('a')),
          prefix('+', column('a')),
        ],
        table('t'),
      ),
    ),
    reprint: {
      reprint: 'differs',
      why: '`FunctionExpression::ToString` writes an operator of three operands, such as `like_escape`, as a call, which parses as no operator, and `OPERATOR(pg_catalog.+)` as `+`, which drops its schema',
    },
  },
  {
    name: 'ORDER BY and LIMIT in layers, each statement adding its own to the query it holds',
    sql: '((SELECT a FROM t LIMIT 3) ORDER BY a) LIMIT 1',
    statement: statement({ ...select([column('a')], table('t')), modifiers: [limit(integer('3')), ordered(unordered(column('a'))), limit(integer('1'))] }),
    reprint: { reprint: 'differs', why: '`SelectNode::ToString` writes every layer\'s modifiers after one query, `LIMIT 3 ORDER BY a LIMIT 1`, which DuckDB refuses to parse' },
  },
  {
    name: 'a UNION ALL of three, merged into one node, whose first query has a LIMIT',
    sql: '(SELECT 1 LIMIT 1) UNION ALL SELECT 2 UNION ALL SELECT 3',
    statement: statement(setop('UNION', true, [{ ...one, modifiers: [limit(integer('1'))] }, select([integer('2')], EMPTY), select([integer('3')], EMPTY)])),
    reprint: SAME,
  },
  {
    name: 'window frames in each unit, and frames whose boundaries keep no unit',
    sql: [
      'SELECT sum(a) OVER (ROWS BETWEEN UNBOUNDED PRECEDING AND UNBOUNDED FOLLOWING),',
      'sum(a) OVER (ORDER BY b RANGE BETWEEN UNBOUNDED PRECEDING AND CURRENT ROW EXCLUDE CURRENT ROW),',
      'sum(a) OVER (ORDER BY b GROUPS BETWEEN 1 PRECEDING AND 1 FOLLOWING EXCLUDE GROUP), count(*) OVER (PARTITION BY c) FROM t',
    ].join(' '),
    statement: statement(
      select(
        [
          { ...over('sum', column('a')), end: 'UNBOUNDED_FOLLOWING' },
          { ...over('sum', column('a')), orders: [unordered(column('b'))], exclude_clause: 'CURRENT_ROW' },
          {
            ...over('sum', column('a')),
            orders: [unordered(column('b'))],
            start: 'EXPR_PRECEDING_GROUPS',
            end: 'EXPR_FOLLOWING_GROUPS',
            start_expr: present(integer('1')),
            end_expr: present(integer('1')),
            exclude_clause: 'GROUP',
          },
          { ...over('count'), partitions: [column('c')] },
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'types inside types',
    sql: 'SELECT CAST(a AS STRUCT(x INTEGER[], "y z" MAP(VARCHAR, INTEGER))[2]), CAST(a AS UNION(n INTEGER, s VARCHAR)), CAST(a AS TUPLE(INTEGER, VARCHAR)), CAST(a AS INTEGER[][]), CAST(a AS VARCHAR(10)), CAST(a AS TIMESTAMP(3)), CAST(a AS "My Type") FROM t',
    statement: statement(
      select(
        [
          cast(column('a'), {
            ...typed('array'),
            children: [
              {
                ...typed('STRUCT'),
                children: [named('x', { ...typed('list'), children: [typed('INTEGER')] }), named('y z', { ...typed('MAP'), children: [typed('VARCHAR'), typed('INTEGER')] })],
              },
              integer('2'),
            ],
          }),
          cast(column('a'), { ...typed('UNION'), children: [named('n', typed('INTEGER')), named('s', typed('VARCHAR'))] }),
          cast(column('a'), { ...typed('TUPLE'), children: [typed('INTEGER'), typed('VARCHAR')] }),
          cast(column('a'), { ...typed('list'), children: [{ ...typed('list'), children: [typed('INTEGER')] }] }),
          cast(column('a'), { ...typed('VARCHAR'), children: [integer('10')] }),
          cast(column('a'), typed('TIMESTAMP_MS')),
          cast(column('a'), typed('My Type')),
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'struct fields of struct fields, and slices with omitted bounds',
    sql: 'SELECT (s).f.g, l[:2], l[1:], l[:], l[:-1:2] FROM t',
    statement: statement(
      select(
        [
          { class: 'OPERATOR', type: 'STRUCT_EXTRACT', alias: '', children: [{ class: 'OPERATOR', type: 'STRUCT_EXTRACT', alias: '', children: [column('s'), varchar('f')] }, varchar('g')] },
          { class: 'OPERATOR', type: 'ARRAY_SLICE', alias: '', children: [column('l'), OMITTED, integer('2')] },
          { class: 'OPERATOR', type: 'ARRAY_SLICE', alias: '', children: [column('l'), integer('1'), OMITTED] },
          { class: 'OPERATOR', type: 'ARRAY_SLICE', alias: '', children: [column('l'), OMITTED, OMITTED] },
          { class: 'OPERATOR', type: 'ARRAY_SLICE', alias: '', children: [column('l'), OMITTED, integer('-1'), integer('2')] },
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'joins written right after a table name, and a join named by its type',
    sql: 'SELECT * FROM a ASOF LEFT JOIN b ON a.t >= b.t NATURAL LEFT JOIN c POSITIONAL JOIN d CROSS JOIN e, f JOIN g USING (k) SEMI JOIN h ON true JOIN BY (TYPE mark) i ON true',
    statement: statement(
      select(
        [star],
        comma(
          {
            ...join(
              {
                ...join(
                  {
                    ...join({ ...join(table('a'), table('b')), ref_type: 'ASOF', join_type: 'LEFT', condition: present(compare('COMPARE_GREATERTHANOREQUALTO', column('a', 't'), column('b', 't'))) }, table('c')),
                    ref_type: 'NATURAL',
                    join_type: 'LEFT',
                  },
                  table('d'),
                ),
                ref_type: 'POSITIONAL',
              },
              table('e'),
            ),
            ref_type: 'CROSS',
          },
          {
            ...join({ ...join({ ...join(table('f'), table('g')), using_columns: ['k'] }, table('h')), join_type: 'SEMI', condition: present(constant('BOOLEAN', 'true')) }, table('i')),
            join_type: 'MARK',
            condition: present(constant('BOOLEAN', 'true')),
          },
        ),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'a recursive CTE with USING KEY and a WITH of its own',
    sql: 'WITH RECURSIVE r(n) USING KEY (n) AS (WITH s AS (SELECT 1 AS one) SELECT one FROM s UNION SELECT n + 1 FROM r WHERE n < 3) SELECT n FROM r',
    statement: statement({
      ...select([column('n')], table('r')),
      cte_map: {
        map: [
          {
            key: 'r',
            value: {
              aliases: ['n'],
              materialized: 'CTE_MATERIALIZE_DEFAULT',
              key_targets: [column('n')],
              payload_aggregates: [],
              query_node: {
                type: 'RECURSIVE_CTE_NODE',
                modifiers: [],
                cte_map: { map: [{ key: 's', value: cte('CTE_MATERIALIZE_DEFAULT', [], select([named('one', integer('1'))], EMPTY)) }] },
                cte_name: 'r',
                union_all: false,
                left: select([column('one')], table('s')),
                right: { ...select([operator('+', column('n'), integer('1'))], table('r')), where_clause: present(compare('COMPARE_LESSTHAN', column('n'), integer('3'))) },
                aliases: ['n'],
                key_targets: [column('n')],
              },
            },
          },
        ],
      },
    }),
    reprint: SAME,
  },
  {
    name: 'subqueries as values: IN among other values, and ANY and ALL by each comparison',
    sql: 'SELECT a IN ((SELECT 1), 2), a <> ANY (SELECT 1), a <= ANY (SELECT 1), a >= ALL (SELECT 1), a < ANY (SELECT 1) FROM t',
    statement: statement(
      select(
        [
          { class: 'OPERATOR', type: 'COMPARE_IN', alias: '', children: [column('a'), scalar(one), integer('2')] },
          any(column('a'), 'COMPARE_NOTEQUAL', one),
          any(column('a'), 'COMPARE_LESSTHANOREQUALTO', one),
          not(any(column('a'), 'COMPARE_LESSTHAN', one)),
          any(column('a'), 'COMPARE_LESSTHAN', one),
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'a grand total, by GROUP BY ()',
    sql: 'SELECT count(*) FROM t GROUP BY ()',
    statement: statement({ ...select([call('count_star')], table('t')), group_sets: [[]] }),
    reprint: SAME,
  },
  {
    name: 'lambdas of two parameters, by keyword and by arrow',
    sql: 'SELECT list_reduce(l, lambda x, y: x + y), list_transform(l, (x, y) -> x) FROM t',
    statement: statement(
      select(
        [
          call('list_reduce', column('l'), lambda(call('row', column('x'), column('y')), operator('+', column('x'), column('y')), 'LAMBDA_KEYWORD')),
          call('list_transform', column('l'), lambda(call('row', column('x'), column('y')), column('x'), 'SINGLE_ARROW')),
        ],
        table('t'),
      ),
    ),
    reprint: SAME,
  },
  {
    name: 'VALUES alone',
    sql: "VALUES (1, 'a'), (2, 'b')",
    statement: statement(
      select([star], {
        type: 'EXPRESSION_LIST',
        alias: 'valueslist',
        expected_names: [],
        values: [
          [integer('1'), varchar('a')],
          [integer('2'), varchar('b')],
        ],
      }),
    ),
    reprint: { reprint: 'differs', why: '`ExpressionListRef::ToString` writes `(VALUES ...) AS valueslist`, which parses with one more subquery around it' },
  },
];

const POSITIONS = /,"query_location(?:_length)?":\d+/gu;
const PARAMETER_MAP = /"named_param_map":\[(?:\{"key":"(?:[^"\\]|\\.)*","value":\d+\},?)*\]/gu;
const PARAMETER_ENTRY = /\{"key":"(?:[^"\\]|\\.)*","value":\d+\}/gu;

/**
 * JSON in a form two texts of one tree share: without positions, which Mallard's AST does not carry, and with
 * each `named_param_map`'s entries in one order, since DuckDB writes them in its hash map's iteration order.
 */
export const comparable = (json: string): string =>
  json
    .replaceAll(POSITIONS, '')
    .replaceAll(PARAMETER_MAP, (entries) => `"named_param_map":[${[...entries.matchAll(PARAMETER_ENTRY)].map((entry) => entry.toString()).toSorted().join(',')}]`);

/** A statement as `json_serialize_sql` wraps the statements it writes, and `json_deserialize_sql` reads them. */
export const statements = (each: SelectStatement): string => `{"error":false,"statements":[${writeSelectStatement(each)}]}`;

export const PARSED = 'SELECT json_serialize_sql($1, skip_default := true) AS answer';

export const answer = async (connection: DuckDBConnection, sql: string, value: string): Promise<string> => answerColumn(await connection.runAndReadAll(sql, [value]));
