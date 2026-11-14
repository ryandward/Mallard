/**
 * Reads DuckDB v2.0.0's parse tree for SELECT statements from its source, and prints it as
 * `src/emit/sql_ast.generated.ts`: an interface per class, and a writer per class whose JSON is exactly what
 * `json_serialize_sql(sql, skip_default := true)` writes for the same tree, positions aside.
 *
 * The facts are read, not assumed. The classes, and each property's key, C++ type and the rule that leaves it
 * out, come from the `Serialize` methods that run: DuckDB's generated serializers, the four expression classes
 * it serializes by hand, and `QualifiedName`. The classes under each base, and the tag that tells them apart,
 * come from the base's `Deserialize` dispatch; the storage-version gates from `storage_info.hpp`; the text of
 * each enum value from `enum_util.cpp`; and the expression types each expression class takes from its
 * constructors, `ParsedExpression::VerifyDeserialized` and `WindowToExpressionType`. What is written here by
 * hand is what the source states only as C++ logic: which pointers may be null, which lists may not be empty,
 * which members depend on another's value, what a few serializer helpers return, and what Mallard's AST leaves
 * out, each with its reason.
 */
import { DUCKDB_TAG, sourceAt } from './exceptions.ts';
import { findIn, readEnumTables, textOf, unread, type EnumTable, type Unread } from './source.ts';
import { all, andThen, failed, gather, itemsOf, map, ok, type Result } from '../src/types/result.ts';

const MODULE_PATH = 'src/emit/sql_ast.generated.ts';

/** The files whose `Serialize` methods `json_serialize_sql` runs for a SELECT statement. */
const SERIALIZER_SOURCES = [
  'src/storage/serialization/serialize_statement.cpp',
  'src/storage/serialization/serialize_query_node.cpp',
  'src/storage/serialization/serialize_tableref.cpp',
  'src/storage/serialization/serialize_result_modifier.cpp',
  'src/storage/serialization/serialize_parsed_expression.cpp',
  'src/storage/serialization/serialize_nodes.cpp',
  'src/parser/expression/cast_expression.cpp',
  'src/parser/expression/function_expression.cpp',
  'src/parser/expression/operator_expression.cpp',
  'src/parser/expression/window_expression.cpp',
  'src/parser/qualified_name.cpp',
] as const;
const EXPRESSION_DIRECTORY = 'src/parser/expression';
const PARSED_EXPRESSION_SOURCE = 'src/parser/parsed_expression.cpp';
const WINDOW_SOURCE = 'src/parser/expression/window_expression.cpp';
const STORAGE_SOURCE = 'src/include/duckdb/storage/storage_info.hpp';

/** The class a SELECT statement's tree starts from. */
const ROOT = 'SelectStatement';

/** The base whose `type` property is each expression's `ExpressionType`, which the expression's class decides. */
const EXPRESSION_BASE = 'ParsedExpression';

/** A property of one class, by the class whose `Serialize` writes it. */
interface Named {
  readonly owner: string;
  readonly key: string;
}

/** Classes DuckDB dispatches to that this module leaves out, and why. */
const LEFT_OUT_CLASSES: readonly { readonly owner: string; readonly why: string }[] = [
  { owner: 'LambdaRefExpression', why: '`ParsedExpression::VerifyDeserialized` refuses it: lambda references cannot be deserialized' },
  {
    owner: 'CTENode',
    why: "the v2.0.0 parser keeps a query's CTEs in its `cte_map`; `QueryNode::Deserialize` replaces a CTE_NODE with its child, dropping the CTE it defines",
  },
  { owner: 'CopyQueryNode', why: 'a data-modifying CTE; Mallard only reads' },
  { owner: 'DeleteQueryNode', why: 'a data-modifying CTE; Mallard only reads' },
  { owner: 'InsertQueryNode', why: 'a data-modifying CTE; Mallard only reads' },
  { owner: 'MergeQueryNode', why: 'a data-modifying CTE; Mallard only reads' },
  { owner: 'UpdateQueryNode', why: 'a data-modifying CTE; Mallard only reads' },
  { owner: 'ColumnDataRef', why: 'rows the client holds in memory, which no SQL text writes' },
  { owner: 'PivotRef', why: 'PIVOT and UNPIVOT' },
  { owner: 'ShowRef', why: 'SHOW, DESCRIBE and SUMMARIZE' },
  {
    owner: 'LegacyLimitPercentModifier',
    why: 'the v2.0.0 parser writes `LIMIT n%` as a LIMIT_MODIFIER whose limit_type is PERCENTAGE, and DuckDB reads this older form into that',
  },
];

/** Properties of modeled classes that this module leaves out, each at the default the serializer omits, and why. */
const LEFT_OUT_MEMBERS: readonly (Named & { readonly why: string })[] = [
  { owner: 'ParsedExpression', key: 'query_location', why: 'where the expression starts in the SQL text' },
  { owner: 'ParsedExpression', key: 'query_location_length', why: 'how long the expression is in the SQL text' },
  { owner: 'TableRef', key: 'sample', why: 'TABLESAMPLE' },
  { owner: 'TableRef', key: 'query_location', why: 'where the table reference starts in the SQL text' },
  { owner: 'TableRef', key: 'query_location_length', why: 'how long the table reference is in the SQL text' },
  { owner: 'SelectNode', key: 'sample', why: 'USING SAMPLE' },
  { owner: 'BaseTableRef', key: 'at_clause', why: 'AT (...) time travel' },
  { owner: 'ExpressionListRef', key: 'expected_types', why: 'LogicalTypes the binder sets; the parser leaves the list empty' },
  { owner: 'StarExpression', key: 'exclude_list', why: 'an unordered set, which DuckDB writes in its hash order' },
  { owner: 'StarExpression', key: 'replace_list', why: 'an unordered map, which DuckDB writes in its hash order' },
  { owner: 'StarExpression', key: 'qualified_exclude_list', why: 'an unordered set, which DuckDB writes in its hash order' },
  { owner: 'StarExpression', key: 'rename_list', why: 'an unordered map, which DuckDB writes in its hash order' },
  { owner: 'JoinRef', key: 'delim_flipped', why: "set only by DuckDB's C++ relation API (`JoinRelation`), never by SQL text" },
  { owner: 'JoinRef', key: 'duplicate_eliminated_columns', why: "set only by DuckDB's C++ relation API (`JoinRelation`), never by SQL text" },
];

/**
 * The pointers that may be null in a tree the parser makes. The expression members are the ones
 * `parsed_expression.json` marks `nullable`; the rest are the clauses a query may leave out. Every other pointer
 * is always set: `VerifyDeserialized` refuses a null child expression, ORDER BY expression, subquery, join side,
 * recursive CTE side or CTE query, and `SelectNode`'s deserializer fills a missing FROM with an EMPTY one.
 */
const NULLABLE: readonly Named[] = [
  { owner: 'FunctionExpression', key: 'filter' },
  { owner: 'StarExpression', key: 'expr' },
  { owner: 'SubqueryExpression', key: 'child' },
  { owner: 'WindowExpression', key: 'start_expr' },
  { owner: 'WindowExpression', key: 'end_expr' },
  { owner: 'WindowExpression', key: 'filter_expr' },
  { owner: 'SelectNode', key: 'where_clause' },
  { owner: 'SelectNode', key: 'having' },
  { owner: 'SelectNode', key: 'qualify' },
  { owner: 'JoinRef', key: 'condition' },
  { owner: 'JoinRef', key: 'ranking_expression' },
  { owner: 'LimitModifier', key: 'limit' },
  { owner: 'LimitModifier', key: 'offset' },
];

/** The lists `VerifyDeserialized` refuses when empty: no column names, no children, no WHEN clauses, an empty select list. */
const NON_EMPTY: readonly Named[] = [
  { owner: 'ColumnRefExpression', key: 'column_names' },
  { owner: 'ConjunctionExpression', key: 'children' },
  { owner: 'CaseExpression', key: 'case_checks' },
  { owner: 'SelectNode', key: 'select_list' },
];

/** One value group of a split: the enumerators it covers, the nullable members it always holds, and those it never does. */
interface SplitCase {
  readonly members: readonly string[];
  readonly present: readonly string[];
  readonly absent: readonly string[];
}

/** A class whose members depend on the value of one of them: one interface per group of values, and the values refused. */
interface Split {
  readonly owner: string;
  readonly key: string;
  readonly cases: readonly SplitCase[];
  readonly refused: readonly string[];
  readonly why: string;
}

const SPLITS: readonly Split[] = [
  {
    owner: 'SubqueryExpression',
    key: 'subquery_type',
    cases: [
      { members: ['ANY'], present: ['child'], absent: [] },
      { members: ['SCALAR', 'EXISTS', 'NOT_EXISTS'], present: [], absent: ['child'] },
    ],
    refused: ['INVALID'],
    why: '`VerifyDeserialized` requires a child for, and only for, an ANY subquery, and refuses an INVALID one',
  },
];

/** What a class's interface says beyond its properties. */
const NOTES: readonly { readonly owner: string; readonly note: string }[] = [
  {
    owner: 'SelectStatement',
    note: "DuckDB holds `named_param_map` in an unordered map and writes it in that map's iteration order, which depends on the C++ library's hashing; this writer writes it in the order given",
  },
];

/** Which part of a `QualifiedName` a property writes. */
type Part = 'name' | 'schema' | 'catalog';

/** What a serializer helper returns, as v2.0.0 serializes: a member as it is, a part of the qualified name, or null. */
type Derivation = { readonly derivation: 'member' } | { readonly derivation: 'part'; readonly part: Part } | { readonly derivation: 'null' };

/**
 * The helpers a `Serialize` method writes through. `SerializedRefType`, `SerializableFunction` and
 * `GetMaterializedForSerialization` return their member (they only refuse older storage versions);
 * `SerializeChildNode` returns null from v1.5.0, which writes `children` instead; `SerializedOffset` and
 * `SerializedDefault` return null from v2.0.0, where LEAD and LAG keep them as arguments.
 */
const DERIVED: readonly { readonly expression: string; readonly derivation: Derivation }[] = [
  { expression: 'qualified_name.Name()', derivation: { derivation: 'part', part: 'name' } },
  { expression: 'qualified_name.Schema()', derivation: { derivation: 'part', part: 'schema' } },
  { expression: 'qualified_name.Catalog()', derivation: { derivation: 'part', part: 'catalog' } },
  { expression: 'SerializedRefType(serializer)', derivation: { derivation: 'member' } },
  { expression: 'SerializableFunction()', derivation: { derivation: 'member' } },
  { expression: 'GetMaterializedForSerialization(serializer)', derivation: { derivation: 'member' } },
  { expression: 'SerializeChildNode(serializer, 0)', derivation: { derivation: 'null' } },
  { expression: 'SerializeChildNode(serializer, 1)', derivation: { derivation: 'null' } },
  { expression: 'SerializedOffset(serializer)', derivation: { derivation: 'null' } },
  { expression: 'SerializedDefault(serializer)', derivation: { derivation: 'null' } },
];

const quoted = (text: string): string => `'${text.replaceAll('\\', '\\\\').replaceAll("'", "\\'")}'`;

const header = (what: string): readonly string[] => [
  '/**',
  ` * ${what}`,
  ' * Generated by `node scripts/generate.ts sql-ast`; `test/generated.test.ts` derives it again and compares.',
  ' * Do not edit.',
  ' */',
];

/** What kept the module from being derived, as the module's text shows it, so the drift test fails on it. */
const unreadModule = (issues: readonly Unread[]): string =>
  [`// ${MODULE_PATH} could not be derived:`, ...issues.map((issue) => `// ${issue.pattern}: ${JSON.stringify(issue.text)}`), ''].join('\n');

/** One item of a list, none, or several. */
type Single<T> = { readonly single: 'none' } | { readonly single: 'one'; readonly item: T } | { readonly single: 'many' };

const singleOf = <T>(items: readonly T[]): Single<T> => items.reduce<Single<T>>((sofar, item) => (sofar.single === 'none' ? { single: 'one', item } : { single: 'many' }), { single: 'none' });

/** The one item a list holds, or why it holds none or several. */
const onlyOne = <T>(items: readonly T[], pattern: string, what: string): Result<T, Unread> => {
  const found = singleOf(items);
  switch (found.single) {
    case 'one':
      return ok(found.item);
    case 'none':
      return failed(unread(pattern, `no ${what}`));
    case 'many':
      return failed(unread(pattern, `several ${what}`));
  }
};

/** The first item of a list, or why it has none. */
const firstOf = <T>(items: readonly T[], pattern: string, what: string): Result<T, Unread> => {
  const gathered = gather(items);
  switch (gathered.gathered) {
    case 'none':
      return failed(unread(pattern, `no ${what}`));
    case 'some':
      return ok(gathered.items.first);
  }
};

/** A value, if no issue was found on the way to it. */
const unlessIssues = <V>(value: V, issues: readonly Unread[]): Result<V, Unread> => {
  const gathered = gather(issues);
  switch (gathered.gathered) {
    case 'none':
      return ok(value);
    case 'some':
      return { result: 'failed', issues: gathered.items };
  }
};

/** The one match of a pattern in a text, or the pattern, unread. */
const matchIn = (text: string, pattern: RegExp, name: string): Result<RegExpMatchArray, Unread> => {
  const found = findIn(text, pattern);
  switch (found.found) {
    case 'yes':
      return ok(found.match);
    case 'no':
      return failed(unread(name, text));
  }
};

/** A named group of a pattern's one match in a text. */
const groupIn = (text: string, pattern: RegExp, name: string, group: string): Result<string, Unread> => andThen(matchIn(text, pattern, name), (match) => textOf(match, name, group));

const listed = (names: readonly Named[], owner: string, key: string): boolean => names.some((each) => each.owner === owner && each.key === key);

/** The text DuckDB writes for an enum value: `EnumUtil::ToChars` gives the first entry its table lists for it. */
const enumText = (tables: readonly EnumTable[], enumeration: string, member: string): Result<string, Unread> =>
  andThen(onlyOne(tables.filter((table) => table.name === enumeration), 'enum', `table ${enumeration}`), (table) =>
    firstOf(
      table.values.filter((value) => value.member === member).map((value) => value.text),
      'enum',
      `${enumeration}::${member}`,
    ),
  );

/** Every value of an enum, once each, by its enumerator, in the order the table first lists it. */
const enumMembers = (table: EnumTable): readonly string[] => [...new Set(table.values.map((value) => value.member))];

/** A storage version, by its enumerator, and the number DuckDB compares. */
interface Version {
  readonly name: string;
  readonly number: number;
}

/** The storage versions, and the one `json_serialize_sql` serializes for: a database's `storage_compatibility`, which defaults to `DEFAULT_STORAGE_VERSION_INFO`. */
interface Versions {
  readonly versions: readonly Version[];
  readonly serialized: number;
}

const STORAGE_VERSIONS = /enum class StorageVersion : uint64_t \{\n(?<body>[\s\S]*?)\n\};/u;
const STORAGE_VERSION = /^\s*(?<name>\w+) = (?<number>\d+),$/gmu;
const DEFAULT_VERSION = /static constexpr StorageVersion DEFAULT_STORAGE_VERSION_INFO = StorageVersion::(?<name>\w+);/u;

const numberOf = (versions: readonly Version[], name: string): Result<number, Unread> =>
  onlyOne(
    versions.filter((version) => version.name === name).map((version) => version.number),
    'StorageVersion',
    `version ${name}`,
  );

const readVersions = (): Result<Versions, Unread> => {
  const source = sourceAt(STORAGE_SOURCE);
  return andThen(groupIn(source, STORAGE_VERSIONS, 'StorageVersion', 'body'), (body) =>
    andThen(
      all([...body.matchAll(STORAGE_VERSION)].map((match) => andThen(textOf(match, 'version', 'name'), (name) => map(textOf(match, 'version', 'number'), (number) => ({ name, number: Number(number) }))))),
      (versions) => andThen(groupIn(source, DEFAULT_VERSION, 'DEFAULT_STORAGE_VERSION_INFO', 'name'), (name) => map(numberOf(versions, name), (serialized) => ({ versions, serialized }))),
    ),
  );
};

const CONDITION = /^(?<negated>!?)serializer\.ShouldSerialize\(StorageVersion::(?<version>\w+)\)(?<rest>[\s\S]*)$/u;

/** A version gate's value: its test alone, or with the rest of an `||` it makes true or an `&&` it makes false. */
const settled = (condition: string, gate: boolean, rest: string): Result<boolean, Unread> =>
  rest === '' ? ok(gate) : gate && rest.startsWith(' || ') ? ok(true) : !gate && rest.startsWith(' && ') ? ok(false) : failed(unread('condition', condition));

/** Whether code under an `if` runs when serializing for the version `json_serialize_sql` uses. */
const conditionOf = (versions: Versions, condition: string): Result<boolean, Unread> =>
  andThen(matchIn(condition, CONDITION, 'condition'), (match) =>
    andThen(textOf(match, 'condition', 'negated'), (negated) =>
      andThen(textOf(match, 'condition', 'version'), (version) =>
        andThen(textOf(match, 'condition', 'rest'), (rest) => andThen(numberOf(versions.versions, version), (number) => settled(condition, number <= versions.serialized !== (negated === '!'), rest))),
      ),
    ),
  );

/** How the serializer writes a property: always; unless it holds its type's default; or unless it equals the default stated with it. */
type Rule = { readonly rule: 'always' } | { readonly rule: 'default' } | { readonly rule: 'equal'; readonly fallback: string };

/** A property a `Serialize` method writes: its key, its C++ type, the expression written, and the rule. */
interface Write {
  readonly key: string;
  readonly type: string;
  readonly expression: string;
  readonly rule: Rule;
}

/** What a `Serialize` method does that reaches the JSON, in order: write a property, or run its base's `Serialize`. */
type Step = { readonly step: 'write'; readonly write: Write } | { readonly step: 'base'; readonly base: string };

/** The text of a class's `Serialize` method. */
interface Body {
  readonly owner: string;
  readonly body: string;
}

const SERIALIZE = /void (?<owner>\w+)::Serialize\(Serializer &serializer\) const \{\n(?<body>[\s\S]*?)\n\}/gu;
const TYPE_ARGUMENT = String.raw`(?:[^<>]|<(?:[^<>]|<(?:[^<>]|<[^<>]*>)*>)*>)+`;
const ARGUMENT = String.raw`(?:[^,()]|\((?:[^()]|\([^()]*\))*\))+`;

/** One statement or brace of a `Serialize` method, by what it is. */
const STEP = new RegExp(
  [
    String.raw`\s*(?:(?<open>if \((?<condition>[^{}]*)\) \{)`,
    String.raw`(?<otherwise>\} else \{)`,
    String.raw`(?<close>\}\)?;?)`,
    String.raw`(?<write>serializer\.(?<method>WritePropertyWithDefault|WriteProperty)<(?<type>${TYPE_ARGUMENT})>\(\d+, "(?<key>\w+)",\s*(?<expression>${ARGUMENT})(?:,\s*(?<fallback>${ARGUMENT}))?\);)`,
    String.raw`(?<base>(?<baseName>\w+)::Serialize\(serializer\);)`,
    String.raw`(?<stop>return;)`,
    String.raw`(?<comment>\/\/[^\n]*|\/\*[\s\S]*?\*\/)`,
    String.raw`(?<block>[^;{}]*\{)`,
    String.raw`(?<statement>[^;{}]+;))`,
  ].join('|'),
  'gu',
);

const STEP_KINDS = ['open', 'otherwise', 'close', 'write', 'base', 'stop', 'comment', 'block', 'statement'] as const;
type StepKind = (typeof STEP_KINDS)[number];

const kindOf = (match: RegExpMatchArray): Result<StepKind, Unread> =>
  STEP_KINDS.reduce<Result<StepKind, Unread>>((found, kind) => (found.result === 'failed' && textOf(match, 'step', kind).result === 'ok' ? ok(kind) : found), failed(unread('step', match.toString())));

const ruleOf = (method: string, fallback: Result<string, Unread>): Rule => {
  switch (fallback.result) {
    case 'ok':
      return method === 'WriteProperty' ? { rule: 'always' } : { rule: 'equal', fallback: fallback.value.trim() };
    case 'failed':
      return method === 'WriteProperty' ? { rule: 'always' } : { rule: 'default' };
  }
};

const writeOf = (match: RegExpMatchArray): Result<Write, Unread> =>
  andThen(textOf(match, 'write', 'method'), (method) =>
    andThen(textOf(match, 'write', 'type'), (type) =>
      andThen(textOf(match, 'write', 'key'), (key) => map(textOf(match, 'write', 'expression'), (expression) => ({ key, type, expression: expression.trim(), rule: ruleOf(method, textOf(match, 'write', 'fallback')) }))),
    ),
  );

/** The blocks open around a statement, innermost first: whether its code runs, and whether an `else` after it would. */
type Blocks = { readonly blocks: 'none' } | { readonly blocks: 'open'; readonly runs: boolean; readonly otherwise: boolean; readonly enclosing: Blocks };

/** A `Serialize` method read so far. */
interface Reading {
  readonly blocks: Blocks;
  readonly returned: boolean;
  readonly steps: readonly Step[];
  readonly issues: readonly Unread[];
}

const blockRuns = (blocks: Blocks): boolean => {
  switch (blocks.blocks) {
    case 'none':
      return true;
    case 'open':
      return blocks.runs;
  }
};

/** Whether the statement read next runs: no taken `return` before it, and every block around it taken. */
const runs = (reading: Reading): boolean => !reading.returned && blockRuns(reading.blocks);

const withIssues = (reading: Reading, issues: readonly Unread[]): Reading => ({ ...reading, issues: [...reading.issues, ...issues] });

/** A block whose code does not run: a branch not taken, or a loop or lambda, which this reader does not follow. */
const skipped = (reading: Reading): Reading => ({ ...reading, blocks: { blocks: 'open', runs: false, otherwise: false, enclosing: reading.blocks } });

const openedWith = (reading: Reading, condition: Result<boolean, Unread>): Reading => {
  switch (condition.result) {
    case 'ok':
      return { ...reading, blocks: { blocks: 'open', runs: condition.value, otherwise: !condition.value, enclosing: reading.blocks } };
    case 'failed':
      return withIssues(skipped(reading), itemsOf(condition.issues));
  }
};

const otherwise = (reading: Reading, text: string): Reading => {
  const blocks = reading.blocks;
  switch (blocks.blocks) {
    case 'none':
      return withIssues(reading, [unread('else', text)]);
    case 'open':
      return { ...reading, blocks: { ...blocks, runs: blocks.otherwise, otherwise: false } };
  }
};

const closed = (reading: Reading, text: string): Reading => {
  const blocks = reading.blocks;
  switch (blocks.blocks) {
    case 'none':
      return withIssues(reading, [unread('close', text)]);
    case 'open':
      return { ...reading, blocks: blocks.enclosing };
  }
};

const recorded = (reading: Reading, step: Result<Step, Unread>): Reading => {
  switch (step.result) {
    case 'ok':
      return { ...reading, steps: [...reading.steps, step.value] };
    case 'failed':
      return withIssues(reading, itemsOf(step.issues));
  }
};

const steppedBy = (versions: Versions, owner: string, reading: Reading, kind: StepKind, match: RegExpMatchArray): Reading => {
  const statement = match.toString().trim();
  switch (kind) {
    case 'open':
      return runs(reading) ? openedWith(reading, andThen(textOf(match, 'open', 'condition'), (condition) => conditionOf(versions, condition))) : skipped(reading);
    case 'otherwise':
      return otherwise(reading, statement);
    case 'close':
      return closed(reading, statement);
    case 'write':
      return runs(reading) ? recorded(reading, map(writeOf(match), (write): Step => ({ step: 'write', write }))) : reading;
    case 'base':
      return runs(reading) ? recorded(reading, map(textOf(match, 'base', 'baseName'), (base): Step => ({ step: 'base', base }))) : reading;
    case 'stop':
      return runs(reading) ? { ...reading, returned: true } : reading;
    case 'comment':
      return reading;
    case 'block':
      return skipped(runs(reading) ? withIssues(reading, [unread(`${owner}::Serialize`, statement)]) : reading);
    case 'statement':
      return runs(reading) ? withIssues(reading, [unread(`${owner}::Serialize`, statement)]) : reading;
  }
};

const stepped =
  (versions: Versions, owner: string) =>
  (reading: Reading, match: RegExpMatchArray): Reading => {
    const kind = kindOf(match);
    switch (kind.result) {
      case 'ok':
        return steppedBy(versions, owner, reading, kind.value, match);
      case 'failed':
        return withIssues(reading, itemsOf(kind.issues));
    }
  };

/** What a `Serialize` method writes for the version `json_serialize_sql` serializes, when every statement that runs reads as a write or a base call. */
const readBody = (versions: Versions, body: Body): Result<readonly Step[], Unread> => {
  const reading = [...body.body.matchAll(STEP)].reduce<Reading>(stepped(versions, body.owner), { blocks: { blocks: 'none' }, returned: false, steps: [], issues: [] });
  const rest = body.body.replaceAll(STEP, '').trim();
  return unlessIssues(reading.steps, [
    ...reading.issues,
    ...(reading.blocks.blocks === 'none' ? [] : [unread(`${body.owner}::Serialize`, 'a block is never closed')]),
    ...(rest === '' ? [] : [unread(`${body.owner}::Serialize`, rest)]),
  ]);
};

/** A base's `Deserialize`: the key its tag is read from, the enum of its tags, and the class each tag dispatches to. */
interface Dispatch {
  readonly base: string;
  readonly key: string;
  readonly enumeration: string;
  readonly cases: readonly { readonly tag: string; readonly owner: string }[];
}

const DESERIALIZE = /unique_ptr<(?<base>\w+)> \k<base>::Deserialize\(Deserializer &deserializer\) \{\n(?<body>[\s\S]*?)\n\}/gu;
const SWITCH = /\tswitch \((?<subject>\w+)\) \{\n(?<cases>[\s\S]*?)\tdefault:\n/u;
const READ = /auto (?<variable>\w+) = deserializer\.ReadProperty<(?<enumeration>\w+)>\(\d+, "(?<key>\w+)"\);/gu;
const CASE = /\tcase (?<enumeration>\w+)::(?<tag>\w+):\n\t\tresult = (?<owner>\w+)::Deserialize\(deserializer\);\n\t\tbreak;\n/gu;

const caseOf = (match: RegExpMatchArray): Result<{ readonly tag: string; readonly owner: string }, Unread> =>
  andThen(textOf(match, 'case', 'tag'), (tag) => map(textOf(match, 'case', 'owner'), (owner) => ({ tag, owner })));

const tagReadOf = (body: string, subject: string): Result<{ readonly key: string; readonly enumeration: string }, Unread> =>
  andThen(
    all([...body.matchAll(READ)].map((match) => andThen(textOf(match, 'read', 'variable'), (variable) => andThen(textOf(match, 'read', 'key'), (key) => map(textOf(match, 'read', 'enumeration'), (enumeration) => ({ variable, key, enumeration })))))),
    (reads) => map(onlyOne(reads.filter((read) => read.variable === subject), 'Deserialize', `read of ${subject}`), (read) => ({ key: read.key, enumeration: read.enumeration })),
  );

/** A base's dispatch, read from its `Deserialize`; a `Deserialize` without a `switch` dispatches nothing. */
const dispatchOf = (base: string, body: string): Result<readonly Dispatch[], Unread> => {
  const found = findIn(body, SWITCH);
  switch (found.found) {
    case 'no':
      return ok([]);
    case 'yes':
      return andThen(textOf(found.match, 'switch', 'subject'), (subject) =>
        andThen(textOf(found.match, 'switch', 'cases'), (cases) =>
          andThen(tagReadOf(body, subject), (read) =>
            andThen(all([...cases.matchAll(CASE)].map(caseOf)), (dispatched) =>
              unlessIssues([{ base, key: read.key, enumeration: read.enumeration, cases: dispatched }], cases.replaceAll(CASE, '') === '' ? [] : [unread(`${base}::Deserialize`, cases.replaceAll(CASE, ''))]),
            ),
          ),
        ),
      );
  }
};

const readDispatches = (texts: readonly string[]): Result<readonly Dispatch[], Unread> =>
  map(
    all(texts.flatMap((text) => [...text.matchAll(DESERIALIZE)].map((match) => andThen(textOf(match, 'Deserialize', 'base'), (base) => andThen(textOf(match, 'Deserialize', 'body'), (body) => dispatchOf(base, body)))))),
    (dispatches) => dispatches.flat(),
  );

const readBodies = (texts: readonly string[]): Result<readonly Body[], Unread> =>
  all(texts.flatMap((text) => [...text.matchAll(SERIALIZE)].map((match) => andThen(textOf(match, 'Serialize', 'owner'), (owner) => map(textOf(match, 'Serialize', 'body'), (body) => ({ owner, body }))))));

/** An OPERATOR's children by its type: the types that take one count of children, and the tuple type that says it. */
interface CountGroup {
  readonly texts: readonly string[];
  readonly children: string;
}

/** A window function DuckDB gives a type of its own, by name. */
interface WindowName {
  readonly name: string;
  readonly type: string;
}

/** The expression types the source states for the classes whose constructors do not fix one. */
interface ExpressionTypes {
  readonly constructed: readonly { readonly expressionClass: string; readonly type: string }[];
  readonly comparisons: readonly string[];
  readonly conjunctions: readonly string[];
  readonly operators: readonly CountGroup[];
  readonly windows: readonly WindowName[];
  readonly windowFallback: string;
}

const CONSTRUCTOR = /ParsedExpression\((?<type>[^,()]+(?:\([^()]*\))?), ExpressionClass::(?<expressionClass>\w+)\)/gu;
const LITERAL_TYPE = /^ExpressionType::(?<type>\w+)$/u;
const IS_COMPARISON =
  /static bool IsComparisonType\(ExpressionType type\) \{\n\tswitch \(type\) \{\n(?<cases>(?:\tcase ExpressionType::\w+:\n)+)\t\treturn true;\n\tdefault:\n\t\treturn false;\n\t\}\n\}/u;
const IS_VALID_OPERATOR =
  /static bool IsValidOperator\(ExpressionType type, idx_t child_count\) \{\n\tswitch \(type\) \{\n(?<arms>[\s\S]*?)\tdefault:\n\t\treturn IsComparisonType\(type\) && (?<comparisons>[^;\n]+);\n\t\}\n\}/u;
const OPERATOR_ARM = /(?<cases>(?:\tcase ExpressionType::\w+:\n)+)\t\treturn (?<count>[^;\n]+);\n/gu;
const CONJUNCTION_CHECK = /\tcase ExpressionClass::CONJUNCTION:\n\t\tif \((?<condition>[^{]*)\) \{\n\t\t\tthrow invalid\("invalid conjunction type/u;
const NOT_TYPE = /GetExpressionType\(\) != ExpressionType::(?<type>\w+)/gu;
const WINDOW_FUNCTIONS = /static const WindowFunctionDefinition internal_window_functions\[\] = \{\n(?<entries>[\s\S]*?)\{nullptr, ExpressionType::INVALID\}\};/u;
const WINDOW_FUNCTION = /\{"(?<name>\w+)", ExpressionType::(?<type>\w+)\},/gu;
const WINDOW_FALLBACK = /ExpressionType WindowExpression::WindowToExpressionType\(const string &fun_name\) \{\n[\s\S]*?\n\treturn ExpressionType::(?<fallback>\w+);\n\}/u;
const CASE_TYPE = /ExpressionType::(?<type>\w+)/gu;
const COUNT_TERM = /^child_count (?<relation>==|>=) (?<count>\d+)$/u;

/** The `ExpressionType` texts a list of enumerators names. */
const typeTexts = (tables: readonly EnumTable[], text: string): Result<readonly string[], Unread> =>
  all([...text.matchAll(CASE_TYPE)].map((match) => andThen(textOf(match, 'type', 'type'), (member) => enumText(tables, 'ExpressionType', member))));

/** A tuple of `count` children, closed or open at the end. */
const tupleOf = (count: number, relation: string): string =>
  `readonly [${[...Array.from({ length: count }, () => 'ParsedExpression'), ...(relation === '>=' ? ['...ParsedExpression[]'] : [])].join(', ')}]`;

const countTerm = (term: string): Result<string, Unread> =>
  andThen(matchIn(term, COUNT_TERM, 'child_count'), (match) => andThen(textOf(match, 'child_count', 'relation'), (relation) => map(textOf(match, 'child_count', 'count'), (count) => tupleOf(Number(count), relation))));

/** The children an OPERATOR of these types may have, from the condition `IsValidOperator` returns for them. */
const childrenOf = (condition: string): Result<string, Unread> => (condition === 'true' ? ok('readonly ParsedExpression[]') : map(all(condition.split(' || ').map(countTerm)), (terms) => terms.join(' | ')));

const countGroup = (tables: readonly EnumTable[], match: RegExpMatchArray): Result<CountGroup, Unread> =>
  andThen(textOf(match, 'arm', 'cases'), (cases) => andThen(typeTexts(tables, cases), (texts) => andThen(textOf(match, 'arm', 'count'), (count) => map(childrenOf(count), (children) => ({ texts, children })))));

const readOperators = (tables: readonly EnumTable[], source: string, comparisons: readonly string[]): Result<readonly CountGroup[], Unread> =>
  andThen(matchIn(source, IS_VALID_OPERATOR, 'IsValidOperator'), (match) =>
    andThen(textOf(match, 'IsValidOperator', 'arms'), (arms) =>
      andThen(textOf(match, 'IsValidOperator', 'comparisons'), (count) =>
        andThen(all([...arms.matchAll(OPERATOR_ARM)].map((arm) => countGroup(tables, arm))), (groups) =>
          andThen(childrenOf(count), (children) => unlessIssues([...groups, { texts: comparisons, children }], arms.replaceAll(OPERATOR_ARM, '') === '' ? [] : [unread('IsValidOperator', arms.replaceAll(OPERATOR_ARM, ''))])),
        ),
      ),
    ),
  );

const readConjunctions = (tables: readonly EnumTable[], source: string): Result<readonly string[], Unread> =>
  andThen(groupIn(source, CONJUNCTION_CHECK, 'VerifyDeserialized', 'condition'), (condition) =>
    condition.replaceAll(NOT_TYPE, '').replaceAll('&&', '').trim() === '' ? typeTexts(tables, condition) : failed(unread('VerifyDeserialized', condition)),
  );

const readWindows = (tables: readonly EnumTable[], source: string): Result<readonly WindowName[], Unread> =>
  andThen(groupIn(source, WINDOW_FUNCTIONS, 'internal_window_functions', 'entries'), (entries) =>
    andThen(
      all([...entries.matchAll(WINDOW_FUNCTION)].map((match) => andThen(textOf(match, 'window', 'name'), (name) => andThen(textOf(match, 'window', 'type'), (member) => map(enumText(tables, 'ExpressionType', member), (type) => ({ name, type })))))),
      (windows) => unlessIssues(windows, entries.replaceAll(WINDOW_FUNCTION, '').trim() === '' ? [] : [unread('internal_window_functions', entries.replaceAll(WINDOW_FUNCTION, ''))]),
    ),
  );

const readConstructors = (): Result<ExpressionTypes['constructed'], Unread> =>
  all(
    sourceAt(`${EXPRESSION_DIRECTORY}/`)
      .split('\n')
      .filter((file) => file.endsWith('.cpp'))
      .flatMap((file) =>
        [...sourceAt(`${EXPRESSION_DIRECTORY}/${file}`).matchAll(CONSTRUCTOR)].map((match) =>
          andThen(textOf(match, 'constructor', 'expressionClass'), (expressionClass) => map(textOf(match, 'constructor', 'type'), (type) => ({ expressionClass, type: type.trim() }))),
        ),
      ),
  );

const readExpressionTypes = (tables: readonly EnumTable[]): Result<ExpressionTypes, Unread> => {
  const parsed = sourceAt(PARSED_EXPRESSION_SOURCE);
  const window = sourceAt(WINDOW_SOURCE);
  return andThen(readConstructors(), (constructed) =>
    andThen(
      andThen(groupIn(parsed, IS_COMPARISON, 'IsComparisonType', 'cases'), (cases) => typeTexts(tables, cases)),
      (comparisons) =>
        andThen(readConjunctions(tables, parsed), (conjunctions) =>
          andThen(readOperators(tables, parsed, comparisons), (operators) =>
            andThen(readWindows(tables, window), (windows) =>
              andThen(
                andThen(groupIn(window, WINDOW_FALLBACK, 'WindowToExpressionType', 'fallback'), (member) => enumText(tables, 'ExpressionType', member)),
                (windowFallback) => ok({ constructed, comparisons, conjunctions, operators, windows, windowFallback }),
              ),
            ),
          ),
        ),
    ),
  );
};

/** How an expression class decides its `type`. */
type TypeFact =
  | { readonly fact: 'fixed'; readonly text: string }
  | { readonly fact: 'chosen'; readonly texts: readonly string[] }
  | { readonly fact: 'by-count'; readonly groups: readonly CountGroup[] }
  | { readonly fact: 'by-name' };

/** The one type every constructor of a class gives it, or why there is not one. */
const fixedTypeOf = (tables: readonly EnumTable[], types: ExpressionTypes, expressionClass: string): Result<string, Unread> =>
  andThen(onlyOne([...new Set(types.constructed.filter((each) => each.expressionClass === expressionClass).map((each) => each.type))], 'constructor', `single ExpressionType for ${expressionClass}`), (type) =>
    andThen(groupIn(type, LITERAL_TYPE, `constructor of ${expressionClass}`, 'type'), (member) => enumText(tables, 'ExpressionType', member)),
  );

/**
 * The types an expression class takes. A comparison takes `IsComparisonType`'s; a conjunction the two
 * `VerifyDeserialized` allows; an operator `IsValidOperator`'s, each with the children it allows; a window
 * expression the one `WindowToExpressionType` gives its function's name; every other class the one its
 * constructors fix.
 */
const typeFactOf = (tables: readonly EnumTable[], types: ExpressionTypes, tag: string): Result<TypeFact, Unread> => {
  switch (tag) {
    case 'COMPARISON':
      return ok({ fact: 'chosen', texts: types.comparisons });
    case 'CONJUNCTION':
      return ok({ fact: 'chosen', texts: types.conjunctions });
    case 'OPERATOR':
      return ok({ fact: 'by-count', groups: types.operators });
    case 'WINDOW':
      return ok({ fact: 'by-name' });
    default:
      return map(fixedTypeOf(tables, types, tag), (text): TypeFact => ({ fact: 'fixed', text }));
  }
};

/** What a C++ type is to the AST. */
type Shape =
  | { readonly shape: 'text' }
  | { readonly shape: 'texts' }
  | { readonly shape: 'flag' }
  | { readonly shape: 'count' }
  | { readonly shape: 'counts' }
  | { readonly shape: 'grouping-sets' }
  | { readonly shape: 'enum'; readonly name: string }
  | { readonly shape: 'node'; readonly of: string }
  | { readonly shape: 'nodes'; readonly of: string }
  | { readonly shape: 'rows'; readonly of: string }
  | { readonly shape: 'entries'; readonly of: string };

/** The C++ types the module writes, each by the pattern that recognizes it; the first that matches is the type's shape. */
const SHAPES: readonly { readonly pattern: RegExp; readonly shape: (of: string, enums: readonly string[]) => Shape }[] = [
  { pattern: /^(?<of>string|Identifier|duckdb::Identifier)$/u, shape: () => ({ shape: 'text' }) },
  { pattern: /^vector<(?<of>Identifier)>$/u, shape: () => ({ shape: 'texts' }) },
  { pattern: /^(?<of>bool)$/u, shape: () => ({ shape: 'flag' }) },
  { pattern: /^(?<of>idx_t)$/u, shape: () => ({ shape: 'count' }) },
  { pattern: /^identifier_map_t<(?<of>idx_t)>$/u, shape: () => ({ shape: 'counts' }) },
  { pattern: /^vector<(?<of>GroupingSet)>$/u, shape: () => ({ shape: 'grouping-sets' }) },
  { pattern: /^InsertionOrderPreservingMap<unique_ptr<(?<of>\w+)>, Identifier, identifier_map_t<idx_t>>$/u, shape: (of) => ({ shape: 'entries', of }) },
  { pattern: /^vector<vector<unique_ptr<(?<of>\w+)>>>$/u, shape: (of) => ({ shape: 'rows', of }) },
  { pattern: /^vector<unique_ptr<(?<of>\w+)>>$/u, shape: (of) => ({ shape: 'nodes', of }) },
  { pattern: /^vector<(?<of>\w+)>$/u, shape: (of) => ({ shape: 'nodes', of }) },
  { pattern: /^unique_ptr<(?<of>\w+)>$/u, shape: (of) => ({ shape: 'node', of }) },
  { pattern: /^(?<of>\w+)$/u, shape: (of, enums) => (enums.includes(of) ? { shape: 'enum', name: of } : { shape: 'node', of }) },
];

const shapeOf = (enums: readonly string[], type: string): Result<Shape, Unread> =>
  SHAPES.reduce<Result<Shape, Unread>>((found, candidate) => {
    const match = findIn(type, candidate.pattern);
    return found.result === 'ok' || match.found === 'no' ? found : map(textOf(match.match, 'type', 'of'), (of) => candidate.shape(of, enums));
  }, failed(unread('type', type)));

/** A property the AST holds, and how it is written. */
interface Field {
  readonly shape: Shape;
  readonly rule: Rule;
  readonly presence: 'required' | 'nullable';
  readonly extent: 'any' | 'non-empty';
}

/** A property a class writes, by where its value comes from. */
type Member =
  | { readonly member: 'tag'; readonly key: string; readonly text: string }
  | { readonly member: 'fixed'; readonly key: string; readonly text: string }
  | { readonly member: 'chosen'; readonly key: string; readonly texts: readonly string[] }
  | { readonly member: 'by-name'; readonly key: string }
  | { readonly member: 'part'; readonly key: string; readonly part: Part }
  | { readonly member: 'field'; readonly key: string; readonly field: Field };

/** A member's field, as a list of one, or none for a member the writer derives. */
const fieldsOf = (member: Member): readonly { readonly key: string; readonly field: Field }[] => {
  switch (member.member) {
    case 'field':
      return [{ key: member.key, field: member.field }];
    case 'tag':
    case 'fixed':
    case 'chosen':
    case 'by-name':
    case 'part':
      return [];
  }
};

const isTag = (member: Member): boolean => {
  switch (member.member) {
    case 'tag':
      return true;
    case 'fixed':
    case 'chosen':
    case 'by-name':
    case 'part':
    case 'field':
      return false;
  }
};

/** The type a member fixes for its class, as a list of one, or none. */
const fixedTextOf = (member: Member): readonly string[] => {
  switch (member.member) {
    case 'fixed':
      return [member.text];
    case 'tag':
    case 'chosen':
    case 'by-name':
    case 'part':
    case 'field':
      return [];
  }
};

/** The enum a shape holds a value of, as a list of one, or none. */
const enumsOf = (shape: Shape): readonly string[] => {
  switch (shape.shape) {
    case 'enum':
      return [shape.name];
    case 'text':
    case 'texts':
    case 'flag':
    case 'count':
    case 'counts':
    case 'grouping-sets':
    case 'node':
    case 'nodes':
    case 'rows':
    case 'entries':
      return [];
  }
};

/** A class's base and tag, or none for a class no base dispatches to. */
type Tagged =
  | { readonly tagged: 'no' }
  | { readonly tagged: 'yes'; readonly base: string; readonly key: string; readonly enumeration: string; readonly member: string; readonly text: string };

/** One group of a split's values, as the texts DuckDB writes for them, with the nullable members it holds and those it never does. */
interface ValueGroup {
  readonly texts: readonly string[];
  readonly present: readonly string[];
  readonly absent: readonly string[];
}

/** A class's interface: one object type; one per count of children its types allow (an OPERATOR); or one per group of a split's values. */
type Variants =
  | { readonly variants: 'one' }
  | { readonly variants: 'by-count'; readonly groups: readonly CountGroup[] }
  | { readonly variants: 'by-value'; readonly key: string; readonly groups: readonly ValueGroup[]; readonly why: string };

interface ClassModel {
  readonly owner: string;
  readonly tagged: Tagged;
  readonly members: readonly Member[];
  readonly variants: Variants;
  readonly written: readonly Named[];
}

/** A name the tree refers to: a base, whose classes a tag tells apart, or a class. */
type Entity =
  | { readonly entity: 'base'; readonly name: string; readonly key: string; readonly classes: readonly { readonly owner: string; readonly text: string }[]; readonly leftOut: readonly string[] }
  | { readonly entity: 'class'; readonly model: ClassModel };

/** Everything read from the source that the classes are modeled from. */
interface Context {
  readonly tables: readonly EnumTable[];
  readonly versions: Versions;
  readonly types: ExpressionTypes;
  readonly bodies: readonly Body[];
  readonly dispatches: readonly Dispatch[];
}

const isLeftOut = (owner: string): boolean => LEFT_OUT_CLASSES.some((each) => each.owner === owner);

const taggedOf = (context: Context, owner: string): Result<Tagged, Unread> => {
  const found = singleOf(context.dispatches.flatMap((dispatch) => dispatch.cases.filter((each) => each.owner === owner).map((each) => ({ dispatch, tag: each.tag }))));
  switch (found.single) {
    case 'none':
      return ok({ tagged: 'no' });
    case 'many':
      return failed(unread('Deserialize', `several dispatches to ${owner}`));
    case 'one':
      return map(enumText(context.tables, found.item.dispatch.enumeration, found.item.tag), (text) => ({
        tagged: 'yes',
        base: found.item.dispatch.base,
        key: found.item.dispatch.key,
        enumeration: found.item.dispatch.enumeration,
        member: found.item.tag,
        text,
      }));
  }
};

/** A property with the class whose `Serialize` writes it. */
interface Written {
  readonly origin: string;
  readonly write: Write;
}

/** Every property a class writes, in order, its base's included where its `Serialize` runs the base's. */
const writtenBy = (context: Context, owner: string): Result<readonly Written[], Unread> =>
  andThen(onlyOne(context.bodies.filter((body) => body.owner === owner), 'Serialize', `Serialize method of ${owner}`), (body) =>
    andThen(readBody(context.versions, body), (steps) =>
      map(
        all(
          steps.map((step): Result<readonly Written[], Unread> => {
            switch (step.step) {
              case 'write':
                return ok([{ origin: owner, write: step.write }]);
              case 'base':
                return writtenBy(context, step.base);
            }
          }),
        ),
        (lists) => lists.flat(),
      ),
    ),
  );

const PLAIN_MEMBER = /^[a-z_]\w*(?:\.[a-z_]\w*)*$/u;

const derivationOf = (expression: string): Result<Derivation, Unread> =>
  PLAIN_MEMBER.test(expression)
    ? ok({ derivation: 'member' })
    : onlyOne(
        DERIVED.filter((each) => each.expression === expression).map((each) => each.derivation),
        'Serialize',
        `known reading of ${expression}`,
      );

const fieldMember = (context: Context, written: Written): Result<readonly Member[], Unread> =>
  map(
    shapeOf(
      context.tables.map((table) => table.name),
      written.write.type,
    ),
    (shape) => [
      {
        member: 'field',
        key: written.write.key,
        field: {
          shape,
          rule: written.write.rule,
          presence: listed(NULLABLE, written.origin, written.write.key) ? 'nullable' : 'required',
          extent: listed(NON_EMPTY, written.origin, written.write.key) ? 'non-empty' : 'any',
        },
      },
    ],
  );

const derivedMembers = (context: Context, written: Written, derivation: Derivation): Result<readonly Member[], Unread> => {
  const where = `${written.origin}.${written.write.key}`;
  switch (derivation.derivation) {
    case 'member':
      return fieldMember(context, written);
    case 'null':
      return written.write.rule.rule === 'default' ? ok([]) : failed(unread('Serialize', `${where} writes a null it does not leave out`));
    case 'part':
      return written.write.rule.rule === 'default' && written.write.type === 'Identifier'
        ? ok([{ member: 'part', key: written.write.key, part: derivation.part }])
        : failed(unread('Serialize', `${where} writes a name part another way`));
  }
};

const typeMembers = (context: Context, tagged: Tagged, written: Written): Result<readonly Member[], Unread> => {
  switch (tagged.tagged) {
    case 'no':
      return failed(unread('ExpressionType', `${written.origin}.${written.write.key} of an untagged class`));
    case 'yes':
      return map(typeFactOf(context.tables, context.types, tagged.member), (fact): readonly Member[] => {
        switch (fact.fact) {
          case 'fixed':
            return [{ member: 'fixed', key: written.write.key, text: fact.text }];
          case 'chosen':
            return [{ member: 'chosen', key: written.write.key, texts: fact.texts }];
          case 'by-count':
            return [{ member: 'chosen', key: written.write.key, texts: fact.groups.flatMap((group) => group.texts) }];
          case 'by-name':
            return [{ member: 'by-name', key: written.write.key }];
        }
      });
  }
};

/** What a property is to the AST: left out, the tag, the expression type, a part of the qualified name, never written, or a field. */
const membersOf = (context: Context, tagged: Tagged, written: Written): Result<readonly Member[], Unread> => {
  const write = written.write;
  if (listed(LEFT_OUT_MEMBERS, written.origin, write.key)) {
    return write.rule.rule === 'always' ? failed(unread('left out', `${written.origin}.${write.key} is always written`)) : ok([]);
  }
  if (tagged.tagged === 'yes' && written.origin === tagged.base && write.key === tagged.key) {
    return ok([{ member: 'tag', key: write.key, text: tagged.text }]);
  }
  if (written.origin === EXPRESSION_BASE && write.key === 'type') {
    return typeMembers(context, tagged, written);
  }
  return andThen(derivationOf(write.expression), (derivation) => derivedMembers(context, written, derivation));
};

const variantsOfFact = (fact: TypeFact): Variants => {
  switch (fact.fact) {
    case 'by-count':
      return { variants: 'by-count', groups: fact.groups };
    case 'fixed':
    case 'chosen':
    case 'by-name':
      return { variants: 'one' };
  }
};

/** The enum a split's key holds, which must be a field the serializer always writes. */
const splitEnum = (owner: string, members: readonly Member[], key: string): Result<string, Unread> =>
  andThen(onlyOne(members.flatMap(fieldsOf).filter((each) => each.key === key), 'split', `field ${owner}.${key}`), (each) =>
    onlyOne(each.field.rule.rule === 'always' ? enumsOf(each.field.shape) : [], 'split', `enum ${owner}.${key} always written`),
  );

/** Whether a member a split names is a nullable field of its class. */
const isNullableField = (members: readonly Member[], key: string): boolean => members.flatMap(fieldsOf).some((each) => each.key === key && each.field.presence === 'nullable');

/** A split's groups as written, once every value of its enum is in exactly one group or refused, and every member it names is a nullable field. */
const splitVariants = (tables: readonly EnumTable[], members: readonly Member[], split: Split): Result<Variants, Unread> =>
  andThen(splitEnum(split.owner, members, split.key), (enumeration) =>
    andThen(onlyOne(tables.filter((table) => table.name === enumeration), 'split', `table ${enumeration}`), (table) => {
      const named = [...split.cases.flatMap((each) => each.members), ...split.refused];
      const issues = [
        ...enumMembers(table)
          .filter((member) => named.filter((each) => each === member).length !== 1)
          .map((member) => unread('split', `${split.owner}.${split.key}: ${member} is not in exactly one group`)),
        ...split.cases
          .flatMap((each) => [...each.present, ...each.absent])
          .filter((key) => !isNullableField(members, key))
          .map((key) => unread('split', `${split.owner}.${key} is not a nullable field`)),
      ];
      return andThen(
        all(split.cases.map((each) => map(all(each.members.map((member) => enumText(tables, enumeration, member))), (texts): ValueGroup => ({ texts, present: each.present, absent: each.absent })))),
        (groups) => unlessIssues<Variants>({ variants: 'by-value', key: split.key, groups, why: split.why }, issues),
      );
    }),
  );

const variantsOf = (context: Context, owner: string, tagged: Tagged, members: readonly Member[]): Result<Variants, Unread> => {
  const split = singleOf(SPLITS.filter((each) => each.owner === owner));
  switch (split.single) {
    case 'one':
      return splitVariants(context.tables, members, split.item);
    case 'many':
      return failed(unread('split', `several splits of ${owner}`));
    case 'none':
      switch (tagged.tagged) {
        case 'no':
          return ok({ variants: 'one' });
        case 'yes':
          return tagged.base === EXPRESSION_BASE ? map(typeFactOf(context.tables, context.types, tagged.member), variantsOfFact) : ok({ variants: 'one' });
      }
  }
};

/** A class a base dispatches to must write the base's tag, which it does by running the base's `Serialize`. */
const tagIssues = (owner: string, tagged: Tagged, members: readonly Member[]): readonly Unread[] => {
  switch (tagged.tagged) {
    case 'no':
      return [];
    case 'yes':
      return members.some(isTag) ? [] : [unread('Serialize', `${owner} writes no ${tagged.key}`)];
  }
};

const classModel = (context: Context, owner: string): Result<ClassModel, Unread> =>
  andThen(taggedOf(context, owner), (tagged) =>
    andThen(writtenBy(context, owner), (writes) =>
      andThen(
        map(all(writes.map((written) => membersOf(context, tagged, written))), (lists): readonly Member[] => lists.flat()),
        (members) =>
          andThen(variantsOf(context, owner, tagged, members), (variants) =>
            unlessIssues({ owner, tagged, members, variants, written: writes.map((written) => ({ owner: written.origin, key: written.write.key })) }, tagIssues(owner, tagged, members)),
          ),
      ),
    ),
  );

const baseEntity = (context: Context, dispatch: Dispatch): Result<Entity, Unread> =>
  map(
    all(dispatch.cases.filter((each) => !isLeftOut(each.owner)).map((each) => map(enumText(context.tables, dispatch.enumeration, each.tag), (text) => ({ owner: each.owner, text })))),
    (classes): Entity => ({ entity: 'base', name: dispatch.base, key: dispatch.key, classes, leftOut: dispatch.cases.filter((each) => isLeftOut(each.owner)).map((each) => each.owner) }),
  );

const entityOf = (context: Context, name: string): Result<Entity, Unread> => {
  const dispatch = singleOf(context.dispatches.filter((each) => each.base === name));
  switch (dispatch.single) {
    case 'one':
      return baseEntity(context, dispatch.item);
    case 'none':
      return map(classModel(context, name), (model): Entity => ({ entity: 'class', model }));
    case 'many':
      return failed(unread('Deserialize', `several dispatches for ${name}`));
  }
};

const nameOf = (entity: Entity): string => {
  switch (entity.entity) {
    case 'base':
      return entity.name;
    case 'class':
      return entity.model.owner;
  }
};

const shapeReferences = (shape: Shape): readonly string[] => {
  switch (shape.shape) {
    case 'node':
    case 'nodes':
    case 'rows':
    case 'entries':
      return [shape.of];
    case 'text':
    case 'texts':
    case 'flag':
    case 'count':
    case 'counts':
    case 'grouping-sets':
    case 'enum':
      return [];
  }
};

/** The bases and classes an entity refers to: a base's classes, or the types of a class's fields. */
const referencesOf = (entity: Entity): readonly string[] => {
  switch (entity.entity) {
    case 'base':
      return entity.classes.map((each) => each.owner);
    case 'class':
      return entity.model.members.flatMap(fieldsOf).flatMap((each) => shapeReferences(each.field.shape));
  }
};

/** Every base and class the tree reaches from its root, each once, in the order they are first reached. */
const reach = (context: Context, pending: readonly string[], reached: readonly Entity[]): Result<readonly Entity[], Unread> => {
  const next = gather(pending);
  switch (next.gathered) {
    case 'none':
      return ok(reached);
    case 'some':
      return reached.some((entity) => nameOf(entity) === next.items.first)
        ? reach(context, next.items.rest, reached)
        : andThen(entityOf(context, next.items.first), (entity) => reach(context, [...next.items.rest, ...referencesOf(entity)], [...reached, entity]));
  }
};

const modelsOf = (entity: Entity): readonly ClassModel[] => {
  switch (entity.entity) {
    case 'base':
      return [];
    case 'class':
      return [entity.model];
  }
};

/** The classes a base dispatches to that the module leaves out; none for a class. */
const leftOutOf = (entity: Entity): readonly string[] => {
  switch (entity.entity) {
    case 'base':
      return entity.leftOut;
    case 'class':
      return [];
  }
};

const classesOf = (entities: readonly Entity[]): readonly ClassModel[] => entities.flatMap(modelsOf);

/** The hand-written lists whose entries no reached class writes, which a change in DuckDB's source would leave stale. */
const staleEntries = (entities: readonly Entity[]): readonly Unread[] => {
  const written = classesOf(entities).flatMap((model) => model.written);
  const owners = entities.flatMap(leftOutOf);
  const modeled = classesOf(entities).map((model) => model.owner);
  return [
    ...[...LEFT_OUT_MEMBERS, ...NULLABLE, ...NON_EMPTY].filter((each) => !listed(written, each.owner, each.key)).map((each) => unread('stale', `${each.owner}.${each.key}`)),
    ...LEFT_OUT_CLASSES.filter((each) => !owners.includes(each.owner)).map((each) => unread('stale', each.owner)),
    ...[...NOTES, ...SPLITS].filter((each) => !modeled.includes(each.owner)).map((each) => unread('stale', each.owner)),
  ];
};

const wrapped = (item: string): string => (item.includes(' ') ? `(${item})` : item);

const listType = (item: string, extent: Field['extent']): string => {
  switch (extent) {
    case 'any':
      return `readonly ${wrapped(item)}[]`;
    case 'non-empty':
      return `readonly [${item}, ...${wrapped(item)}[]]`;
  }
};

const shapeType = (shape: Shape, extent: Field['extent']): string => {
  switch (shape.shape) {
    case 'text':
      return 'string';
    case 'texts':
      return listType('string', extent);
    case 'flag':
      return 'boolean';
    case 'count':
      return 'number';
    case 'counts':
      return listType('Entry<number>', extent);
    case 'grouping-sets':
      return listType('readonly number[]', extent);
    case 'enum':
      return shape.name;
    case 'node':
      return shape.of;
    case 'nodes':
      return listType(shape.of, extent);
    case 'rows':
      return listType(`readonly ${shape.of}[]`, extent);
    case 'entries':
      return listType(`Entry<${shape.of}>`, extent);
  }
};

const fieldType = (field: Field): string => {
  switch (field.presence) {
    case 'required':
      return shapeType(field.shape, field.extent);
    case 'nullable':
      return `Nullable<${shapeType(field.shape, field.extent)}>`;
  }
};

/**
 * How one variant of a class narrows its members: none for a class of one object type; an OPERATOR's types and
 * the children they allow; or a split's values and the nullable members they hold or never hold.
 */
type Narrowing = { readonly narrowing: 'none' } | { readonly narrowing: 'count'; readonly group: CountGroup } | { readonly narrowing: 'value'; readonly key: string; readonly group: ValueGroup };

/** The types a chosen `type` member takes in a variant. */
const narrowedTexts = (narrowing: Narrowing, texts: readonly string[]): readonly string[] => {
  switch (narrowing.narrowing) {
    case 'none':
    case 'value':
      return texts;
    case 'count':
      return narrowing.group.texts;
  }
};

/** A field's line in a variant, or none where the variant never holds it. */
const narrowedField = (narrowing: Narrowing, key: string, field: Field): readonly string[] => {
  switch (narrowing.narrowing) {
    case 'none':
      return [`readonly ${key}: ${fieldType(field)};`];
    case 'count':
      return [`readonly ${key}: ${key === 'children' ? narrowing.group.children : fieldType(field)};`];
    case 'value':
      return key === narrowing.key
        ? [`readonly ${key}: ${narrowing.group.texts.map(quoted).join(' | ')};`]
        : narrowing.group.absent.includes(key)
          ? []
          : [`readonly ${key}: ${narrowing.group.present.includes(key) ? shapeType(field.shape, field.extent) : fieldType(field)};`];
  }
};

/** A member's line in its class's interface; none for a member the writer derives. */
const fieldLine = (member: Member, narrowing: Narrowing): readonly string[] => {
  switch (member.member) {
    case 'tag':
      return [`readonly ${member.key}: ${quoted(member.text)};`];
    case 'chosen':
      return [`readonly ${member.key}: ${narrowedTexts(narrowing, member.texts).map(quoted).join(' | ')};`];
    case 'field':
      return narrowedField(narrowing, member.key, member.field);
    case 'fixed':
    case 'by-name':
    case 'part':
      return [];
  }
};

const classDoc = (model: ClassModel, more: string): string => {
  const fixed = model.members
    .flatMap(fixedTextOf)
    .map((text) => `, type ${text}`)
    .join('');
  const notes = NOTES.filter((each) => each.owner === model.owner)
    .map((each) => `. ${each.note}`)
    .join('');
  switch (model.tagged.tagged) {
    case 'no':
      return `/** DuckDB's \`${model.owner}\`${notes}.${more} */`;
    case 'yes':
      return `/** DuckDB's \`${model.owner}\`: ${model.tagged.key} ${model.tagged.text}${fixed}${notes}.${more} */`;
  }
};

/** A class's variants as one union, one object type per line. */
const unionLines = (model: ClassModel, more: string, narrowings: readonly Narrowing[]): readonly string[] => [
  classDoc(model, more),
  `export type ${model.owner} =\n  | ${narrowings.map((narrowing) => `{ ${model.members.flatMap((member) => fieldLine(member, narrowing)).join(' ')} }`).join('\n  | ')};`,
  '',
];

const classTypeLines = (model: ClassModel): readonly string[] => {
  const variants = model.variants;
  switch (variants.variants) {
    case 'one':
      return [classDoc(model, ''), `export interface ${model.owner} {`, ...model.members.flatMap((member) => fieldLine(member, { narrowing: 'none' })).map((line) => `  ${line}`), '}', ''];
    case 'by-count':
      return unionLines(
        model,
        ' Its children are as many as `IsValidOperator` allows its type.',
        variants.groups.map((group): Narrowing => ({ narrowing: 'count', group })),
      );
    case 'by-value':
      return unionLines(
        model,
        ` Its members follow its \`${variants.key}\`: ${variants.why}.`,
        variants.groups.map((group): Narrowing => ({ narrowing: 'value', key: variants.key, group })),
      );
  }
};

const typeLines = (entity: Entity): readonly string[] => {
  switch (entity.entity) {
    case 'base':
      return [`/** DuckDB's \`${entity.name}\`: its classes, told apart by \`${entity.key}\`. */`, `export type ${entity.name} = ${entity.classes.map((each) => each.owner).join(' | ')};`, ''];
    case 'class':
      return classTypeLines(entity.model);
  }
};

/** The function that writes one item of a list, or one whole value of any other shape, in the generated module. */
const itemWriter = (shape: Shape): string => {
  switch (shape.shape) {
    case 'text':
    case 'enum':
    case 'texts':
      return 'quote';
    case 'flag':
    case 'count':
      return 'literal';
    case 'counts':
      return 'entry(literal)';
    case 'grouping-sets':
      return 'groupingSet';
    case 'node':
    case 'nodes':
      return `write${shape.of}`;
    case 'rows':
      return `(row) => array(row.map(write${shape.of}))`;
    case 'entries':
      return `entry(write${shape.of})`;
  }
};

/** The JSON a whole value of a shape is written as, in the generated module. */
const valueWriter = (shape: Shape, value: string): string => {
  switch (shape.shape) {
    case 'text':
    case 'enum':
    case 'flag':
    case 'count':
    case 'node':
      return `${itemWriter(shape)}(${value})`;
    case 'texts':
    case 'counts':
    case 'grouping-sets':
    case 'nodes':
    case 'rows':
    case 'entries':
      return `array(${value}.map(${itemWriter(shape)}))`;
  }
};

/** A property `WritePropertyWithDefault` writes unless it holds its type's default. */
const defaultProperty = (owner: string, key: string, field: Field): Result<string, Unread> => {
  const value = `node.${key}`;
  switch (field.shape.shape) {
    case 'text':
      return ok(`text('${key}', ${value})`);
    case 'flag':
      return ok(`flag('${key}', ${value})`);
    case 'count':
      return ok(`count('${key}', ${value})`);
    case 'node':
      return ok(field.presence === 'nullable' ? `nullable('${key}', ${value}, write${field.shape.of})` : `always('${key}', ${valueWriter(field.shape, value)})`);
    case 'texts':
    case 'counts':
    case 'grouping-sets':
    case 'nodes':
    case 'rows':
    case 'entries':
      return ok(`list('${key}', ${value}, ${itemWriter(field.shape)})`);
    case 'enum':
      return failed(unread('default', `${owner}.${key}: an enum with no stated default`));
  }
};

const ENUM_VALUE = /^(?<enumeration>\w+)::(?<member>\w+)$/u;

/** The TypeScript literal for the default a property is stated with. */
const fallbackLiteral = (tables: readonly EnumTable[], owner: string, key: string, shape: Shape, fallback: string): Result<string, Unread> => {
  switch (shape.shape) {
    case 'flag':
      return fallback === 'true' || fallback === 'false' ? ok(fallback) : failed(unread('default', `${owner}.${key} = ${fallback}`));
    case 'count':
      return /^\d+$/u.test(fallback) ? ok(fallback) : failed(unread('default', `${owner}.${key} = ${fallback}`));
    case 'enum':
      return andThen(matchIn(fallback, ENUM_VALUE, 'default'), (match) =>
        andThen(textOf(match, 'default', 'enumeration'), (enumeration) =>
          andThen(textOf(match, 'default', 'member'), (member) =>
            enumeration === shape.name ? map(enumText(tables, enumeration, member), quoted) : failed(unread('default', `${owner}.${key} = ${fallback}`)),
          ),
        ),
      );
    case 'text':
    case 'texts':
    case 'counts':
    case 'grouping-sets':
    case 'node':
    case 'nodes':
    case 'rows':
    case 'entries':
      return failed(unread('default', `${owner}.${key} = ${fallback}`));
  }
};

/** A field's property, by its rule; a nullable pointer must be one the serializer leaves out when null. */
const fieldProperty = (tables: readonly EnumTable[], owner: string, key: string, field: Field): Result<string, Unread> => {
  const value = `node.${key}`;
  const nullable = field.presence === 'nullable' && !(field.rule.rule === 'default' && field.shape.shape === 'node');
  switch (field.rule.rule) {
    case 'always':
      return nullable ? failed(unread('nullable', `${owner}.${key} is always written`)) : ok(`always('${key}', ${valueWriter(field.shape, value)})`);
    case 'default':
      return nullable ? failed(unread('nullable', `${owner}.${key} is not a pointer`)) : defaultProperty(owner, key, field);
    case 'equal':
      return nullable
        ? failed(unread('nullable', `${owner}.${key} has a stated default`))
        : map(fallbackLiteral(tables, owner, key, field.shape, field.rule.fallback), (literal) => `differs('${key}', ${value}, ${literal}, ${valueWriter(field.shape, value)})`);
  }
};

/** A field's property in a variant: none where the variant never holds it, always written where it always does. */
const narrowedProperty = (tables: readonly EnumTable[], owner: string, key: string, field: Field, narrowing: Narrowing): Result<readonly string[], Unread> => {
  switch (narrowing.narrowing) {
    case 'none':
    case 'count':
      return map(fieldProperty(tables, owner, key, field), (line) => [line]);
    case 'value':
      return narrowing.group.absent.includes(key)
        ? ok([])
        : narrowing.group.present.includes(key)
          ? ok([`always('${key}', ${valueWriter(field.shape, `node.${key}`)})`])
          : map(fieldProperty(tables, owner, key, field), (line) => [line]);
  }
};

const constant = (key: string, text: string): string => `[${quoted(`${JSON.stringify(key)}:${JSON.stringify(text)}`)}]`;

/** Whether a class holds the `QualifiedName` its name parts and window type are read from. */
const hasQualifiedName = (model: ClassModel): boolean => model.members.flatMap(fieldsOf).some((each) => each.key === 'qualified_name' && fieldType(each.field) === 'QualifiedName');

const property = (tables: readonly EnumTable[], model: ClassModel, member: Member, narrowing: Narrowing): Result<readonly string[], Unread> => {
  switch (member.member) {
    case 'tag':
    case 'fixed':
      return ok([constant(member.key, member.text)]);
    case 'chosen':
      return ok([`always('${member.key}', quote(node.${member.key}))`]);
    case 'by-name':
      return hasQualifiedName(model) ? ok([`always('${member.key}', quote(windowTypeOf(partsOf(node.qualified_name).name)))`]) : failed(unread('by-name', `${model.owner} has no qualified_name`));
    case 'part':
      return hasQualifiedName(model)
        ? ok([member.part === 'catalog' ? `text('${member.key}', catalogOf(node.qualified_name))` : `text('${member.key}', partsOf(node.qualified_name).${member.part})`])
        : failed(unread('part', `${model.owner} has no qualified_name`));
    case 'field':
      return narrowedProperty(tables, model.owner, member.key, member.field, narrowing);
  }
};

/** The properties of one variant, each on a line of its own at `indent`, inside the `object([...])` the writer returns. */
const objectLines = (tables: readonly EnumTable[], model: ClassModel, narrowing: Narrowing, opening: string, indent: string): Result<readonly string[], Unread> =>
  map(all(model.members.map((member) => property(tables, model, member, narrowing))), (properties) => [`${opening}object([`, ...properties.flat().map((line) => `${indent}  ${line},`), `${indent}]);`]);

const classWriterLines = (tables: readonly EnumTable[], model: ClassModel): Result<readonly string[], Unread> => {
  const opening = `${model.owner === ROOT ? 'export ' : ''}const write${model.owner} = (node: ${model.owner}): string =>`;
  const variants = model.variants;
  switch (variants.variants) {
    case 'one':
    case 'by-count':
      return map(objectLines(tables, model, { narrowing: 'none' }, '  ', '  '), (lines) => [opening, ...lines, '']);
    case 'by-value':
      return map(
        all(
          variants.groups.map((group) =>
            map(objectLines(tables, model, { narrowing: 'value', key: variants.key, group }, '      return ', '      '), (lines) => [...group.texts.map((text) => `    case ${quoted(text)}:`), ...lines]),
          ),
        ),
        (cases) => [`${opening} {`, `  switch (node.${variants.key}) {`, ...cases.flat(), '  }', '};', ''],
      );
  }
};

const writerLines = (tables: readonly EnumTable[], entity: Entity): Result<readonly string[], Unread> => {
  switch (entity.entity) {
    case 'base':
      return ok([
        `export const write${entity.name} = (node: ${entity.name}): string => {`,
        `  switch (node.${entity.key}) {`,
        ...entity.classes.flatMap((each) => [`    case ${quoted(each.text)}:`, `      return write${each.owner}(node);`]),
        '  }',
        '};',
        '',
      ]);
    case 'class':
      return classWriterLines(tables, entity.model);
  }
};

/** Every value of an enum, once each, as DuckDB writes it. */
const enumTexts = (tables: readonly EnumTable[], table: EnumTable): Result<readonly string[], Unread> => all(enumMembers(table).map((member) => enumText(tables, table.name, member)));

const enumLines = (tables: readonly EnumTable[], entities: readonly Entity[]): Result<readonly string[], Unread> => {
  const names = classesOf(entities)
    .flatMap((model) => model.members.flatMap(fieldsOf))
    .flatMap((each) => enumsOf(each.field.shape));
  return map(
    all(
      tables
        .filter((table) => names.includes(table.name))
        .toSorted((left, right) => left.name.localeCompare(right.name))
        .map((table) => map(enumTexts(tables, table), (texts) => [`/** DuckDB's \`${table.name}\`, by the text it writes for each value. */`, `export type ${table.name} = ${texts.map(quoted).join(' | ')};`, ''])),
    ),
    (lines) => lines.flat(),
  );
};

const PREAMBLE: readonly string[] = [
  '/** A pointer DuckDB may hold as null, which its serializer then leaves out: absent, or present with its value. */',
  "export type Nullable<T> = { readonly present: 'no' } | { readonly present: 'yes'; readonly value: T };",
  '',
  '/** An entry of a map DuckDB writes as a list of keys and values. */',
  'export interface Entry<V> {',
  '  readonly key: string;',
  '  readonly value: V;',
  '}',
  '',
];

const HELPERS: readonly string[] = [
  "/** A JSON string as DuckDB's JSON writer (yyjson) writes it: as `JSON.stringify` does, with capital hex digits in its `\\u00` escapes. */",
  String.raw`const quote = (text: string): string => JSON.stringify(text).replace(/\\\\|\\u00[0-9a-f]{2}/gu, (escape) => escape.replace(/[a-f]/gu, (digit) => digit.toUpperCase()));`,
  '',
  '/** A number or a flag, as JSON writes it. */',
  'const literal = (value: number | boolean): string => `${value}`;',
  '',
  "const array = (items: readonly string[]): string => `[${items.join(',')}]`;",
  '',
  '/** An object of the properties written, in order; each property is written once or left out. */',
  "const object = (properties: readonly (readonly string[])[]): string => `{${properties.flat().join(',')}}`;",
  '',
  '/** A property the serializer always writes (`WriteProperty`). */',
  'const always = (key: string, json: string): readonly string[] => [`${quote(key)}:${json}`];',
  '',
  "/** Properties `WritePropertyWithDefault` leaves out at their type's default: an empty string, false, 0, an empty list or a null pointer. */",
  "const text = (key: string, value: string): readonly string[] => (value === '' ? [] : always(key, quote(value)));",
  "const flag = (key: string, value: boolean): readonly string[] => (value === false ? [] : always(key, 'true'));",
  'const count = (key: string, value: number): readonly string[] => (value === 0 ? [] : always(key, literal(value)));',
  'const list = <T>(key: string, items: readonly T[], write: (item: T) => string): readonly string[] => (items.length === 0 ? [] : always(key, array(items.map(write))));',
  'const nullable = <T>(key: string, member: Nullable<T>, write: (value: T) => string): readonly string[] => {',
  '  switch (member.present) {',
  "    case 'no':",
  '      return [];',
  "    case 'yes':",
  '      return always(key, write(member.value));',
  '  }',
  '};',
  '',
  '/** A property `WritePropertyWithDefault` leaves out when it equals the default stated with it. */',
  'const differs = <T>(key: string, value: T, fallback: T, json: string): readonly string[] => (value === fallback ? [] : always(key, json));',
  '',
  '/** A map entry as the serializer writes one: its key, then its value. */',
  'const entry =',
  '  <V>(write: (value: V) => string) =>',
  '  (item: Entry<V>): string =>',
  "    object([always('key', quote(item.key)), always('value', write(item.value))]);",
  '',
  '/** A grouping set as DuckDB holds it, a `set<ProjectionIndex>`: each group once, in ascending order. */',
  'const groupingSet = (groups: readonly number[]): string => array([...new Set(groups)].toSorted((left, right) => left - right).map(literal));',
  '',
  '/** The parts `QualifiedName` reads from its path: the name is the last, the schema the one before it, and the catalog the first of three or more. */',
  'interface NameParts {',
  '  readonly first: string;',
  '  readonly count: number;',
  '  readonly schema: string;',
  '  readonly name: string;',
  '}',
  '',
  'const partsOf = (qualified: QualifiedName): NameParts =>',
  "  qualified.path.reduce<NameParts>((sofar, part) => ({ first: sofar.count === 0 ? part : sofar.first, count: sofar.count + 1, schema: sofar.name, name: part }), { first: '', count: 0, schema: '', name: '' });",
  '',
  'const catalogOf = (qualified: QualifiedName): string => {',
  '  const parts = partsOf(qualified);',
  "  return parts.count >= 3 ? parts.first : '';",
  '};',
  '',
];

const windowLines = (types: ExpressionTypes): readonly string[] => [
  "/** The type DuckDB gives a window expression by its function's name (`WindowToExpressionType`); every other name is an aggregate's. */",
  'const WINDOW_TYPES: readonly { readonly name: string; readonly type: string }[] = [',
  ...types.windows.map((window) => `  { name: ${quoted(window.name)}, type: ${quoted(window.type)} },`),
  '];',
  '',
  `const windowTypeOf = (name: string): string => WINDOW_TYPES.filter((each) => each.name === name).reduce((_, each) => each.type, ${quoted(types.windowFallback)});`,
  '',
];

const notModeledLines = (entities: readonly Entity[]): readonly string[] => {
  const classes = entities.flatMap(leftOutOf).flatMap((owner) => LEFT_OUT_CLASSES.filter((each) => each.owner === owner).map((each) => ({ name: each.owner, why: each.why })));
  const members = LEFT_OUT_MEMBERS.filter((each) => classesOf(entities).some((model) => listed(model.written, each.owner, each.key))).map((each) => ({ name: `${each.owner}.${each.key}`, why: each.why }));
  return [
    "/** What a SELECT statement's parse tree can hold that this module leaves out, by DuckDB's names for it, and why. */",
    'export const NOT_MODELED = [',
    ...[...classes, ...members].map((each) => `  { name: ${quoted(each.name)}, why: ${quoted(each.why)} },`),
    '] as const;',
    '',
  ];
};

const WHAT = `DuckDB ${DUCKDB_TAG}'s parse tree for SELECT statements, read from the serializers \`json_serialize_sql\` runs: an interface per class, and a writer per class whose JSON is exactly what \`json_serialize_sql(sql, skip_default := true)\` writes for the same tree, positions aside.`;

const renderModule = (context: Context, entities: readonly Entity[]): Result<string, Unread> =>
  andThen(enumLines(context.tables, entities), (enums) =>
    andThen(all(entities.map((entity) => writerLines(context.tables, entity))), (writers) =>
      unlessIssues(
        [
          ...header(WHAT),
          '',
          ...PREAMBLE,
          ...enums,
          ...entities.flatMap(typeLines),
          ...HELPERS,
          ...windowLines(context.types),
          ...writers.flat(),
          ...notModeledLines(entities),
        ].join('\n'),
        staleEntries(entities),
      ),
    ),
  );

const deriveModule = (): Result<string, Unread> => {
  const texts = SERIALIZER_SOURCES.map((path) => sourceAt(path));
  return andThen(readEnumTables(), (tables) =>
    andThen(readVersions(), (versions) =>
      andThen(readExpressionTypes(tables), (types) =>
        andThen(readBodies(texts), (bodies) =>
          andThen(readDispatches(texts), (dispatches) => {
            const context: Context = { tables, versions, types, bodies, dispatches };
            return andThen(reach(context, [ROOT], []), (entities) => renderModule(context, entities));
          }),
        ),
      ),
    ),
  );
};

/** The module's text, or what kept it from being derived. */
export const sqlAstModule = (): Promise<string> => {
  const derived = deriveModule();
  switch (derived.result) {
    case 'ok':
      return Promise.resolve(derived.value);
    case 'failed':
      return Promise.resolve(unreadModule(itemsOf(derived.issues)));
  }
};
