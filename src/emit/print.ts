/**
 * SQL text for DuckDB v2.0.0's SELECT parse tree (`sql_ast.generated.ts`), written so that DuckDB's parser reads it
 * back as the same tree. Names are quoted and strings are literals (`quote.ts`). Each parameter is written `$n`,
 * numbered from 1 in the order the text first writes it, and `print` lists each identifier once, by its number.
 * DuckDB binds `$n` to the n-th value whatever order its parser reads the text in, and a parameter the tree holds
 * twice is one parameter to DuckDB, so an expression that holds it matches its copy in GROUP BY. A `?` written for
 * each would be two parameters, and the copies would not match.
 *
 * Parentheses follow DuckDB's PEG grammar (`expression.gram`) and its transformer. Each printed form is an instance
 * of one grammar rule, and the rules bind more or less tightly (`BINDS`); an operand whose form binds more loosely
 * than its place takes goes in parentheses, which `TransformParensExpression` drops again. Where the transformer
 * reads a form specially, the printer writes it another way: a struct field as `(x)."f"`, since `x."f"` is a column
 * name; an omitted slice bound as `list_value()`, which is what the parser makes of one, since `x[a::c]` reads `::`
 * as a cast; and a second ORDER BY or LIMIT on one query by putting the query in parentheses, since the transformer
 * appends a statement's ORDER BY and LIMIT to those of the query it holds.
 *
 * A tree the parser never makes prints, where it can, as text DuckDB reads as another tree with the same meaning:
 * AND inside AND, and a UNION first inside the same UNION, come back merged; parameters come back with their numbers
 * as their identifiers; NOT IN and NOT EXISTS come back as NOT around IN and EXISTS; a comma join outside a FROM list comes back as
 * CROSS JOIN, and nothing in DuckDB but `JoinRef::ToString` reads which it was; and an alias on an expression SQL has
 * no place for is dropped, since DuckDB names nothing by it but a `struct_pack` field. Where no text means the same,
 * `print` writes none and says what in the tree has none.
 *
 * A table a tree reads by a one-part name that `sources` holds is SQL a caller wrote (`mallard/unsafe`): it prints
 * as that text in parentheses, under the table's alias, or under its name when it has none.
 */
import type { UnverifiedSql } from '../ast/relation.ts';
import { gather, type NonEmpty } from '../types/result.ts';
import { identifier, stringLiteral } from './quote.ts';
import {
  writeParsedExpression,
  type AggregateHandling,
  type BaseTableRef,
  type CaseExpression,
  type CastExpression,
  type ColumnRefExpression,
  type CommonTableExpressionInfo,
  type CommonTableExpressionMap,
  type ComparisonExpression,
  type ConjunctionExpression,
  type ConstantExpression,
  type CTEMaterialize,
  type DistinctModifier,
  type Entry,
  type ExpressionListRef,
  type ExpressionType,
  type FunctionArgument,
  type FunctionExpression,
  type JoinRef,
  type JoinType,
  type LambdaExpression,
  type LimitModifier,
  type LimitValueType,
  type Literal,
  type LiteralKind,
  type Nullable,
  type OperatorExpression,
  type OrderByNode,
  type OrderByNullType,
  type OrderModifier,
  type OrderType,
  type OrdinalityType,
  type ParsedExpression,
  type QueryNode,
  type RecursiveCTENode,
  type ResultModifier,
  type SelectNode,
  type SelectStatement,
  type SetOperationNode,
  type SetOperationType,
  type StarExpression,
  type SubqueryExpression,
  type TableFunctionRef,
  type TableRef,
  type TypeExpression,
  type WindowBoundary,
  type WindowExcludeMode,
  type WindowExpression,
} from './sql_ast.generated.ts';

/**
 * Printed text, as a tree whose words are SQL as it is or parts: a parameter, by the identifier the tree gives it,
 * numbered once the text is whole; no SQL here, and why; words in order; or a list, with a separator between each
 * two of its items. A part holds the words it is made of, never a copy of their text, so text nested n deep is built
 * in time linear in n, and `printedOf` reads the whole tree once.
 */
type Part =
  | { readonly part: 'parameter'; readonly identifier: string }
  | { readonly part: 'missing'; readonly why: string }
  | { readonly part: 'phrase'; readonly words: readonly Word[] }
  | { readonly part: 'list'; readonly items: NonEmpty<Word>; readonly separator: string };

/** A piece of printed text: SQL written as it is, or a part already printed. */
type Word = string | Part;

/** Words in order. */
const phrase = (...words: readonly Word[]): Part => ({ part: 'phrase', words });

const NOTHING = phrase();

/** Words in order, with `separator` between each two. */
const joined = (words: readonly Word[], separator: string): Part => {
  const gathered = gather(words);
  switch (gathered.gathered) {
    case 'none':
      return NOTHING;
    case 'some':
      return { part: 'list', items: gathered.items, separator };
  }
};

/** No SQL here, and why: what in the tree DuckDB's parser never makes, and no text means the same as. */
const missing = (why: string): Part => ({ part: 'missing', why });

/** A parameter: written `$n` once the text is whole, and listed by its identifier. */
const placeholder = (identifier: string): Part => ({ part: 'parameter', identifier });

const parenthesized = (inner: Word): Part => phrase('(', inner, ')');

/**
 * What `print` makes of a tree: SQL text, with the identifier of each parameter `$n` in it listed n-th; or no SQL,
 * because the tree holds something that no SQL text parses to, with each such thing and why.
 */
export type Printed =
  | { readonly printed: 'sql'; readonly sql: string; readonly parameters: readonly string[] }
  | { readonly printed: 'no-sql'; readonly reasons: readonly [string, ...string[]] };

/**
 * Whole text, read once in the order it is written: its SQL, each parameter numbered by where the text first writes
 * it, with the identifiers in number order; or, where the tree holds anything with no SQL, each reason once, in the
 * order the text meets them.
 */
const printedOf = (whole: Part): Printed => {
  const pieces: string[] = [];
  const numbers = new Map<string, number>();
  const reasons = new Set<string>();
  const walk = (word: Word): void => {
    if (typeof word === 'string') {
      pieces.push(word);
    } else {
      walkPart(word);
    }
  };
  const walkPart = (part: Part): void => {
    switch (part.part) {
      case 'parameter':
        pieces.push(`$${numbers.getOrInsert(part.identifier, numbers.size + 1)}`);
        break;
      case 'missing':
        reasons.add(part.why);
        break;
      case 'phrase':
        for (const each of part.words) {
          walk(each);
        }
        break;
      case 'list':
        walk(part.items.first);
        for (const each of part.items.rest) {
          pieces.push(part.separator);
          walk(each);
        }
        break;
    }
  };
  walk(whole);
  const gathered = gather([...reasons]);
  switch (gathered.gathered) {
    case 'none':
      return { printed: 'sql', sql: pieces.join(''), parameters: [...numbers.keys()] };
    case 'some':
      return { printed: 'no-sql', reasons: [gathered.items.first, ...gathered.items.rest] };
  }
};

/** SQL a caller wrote (`mallard/unsafe`), by the one-part table name a tree reads it under. An empty map means none. */
export type RawSources = ReadonlyMap<string, UnverifiedSql>;

/** SQL text DuckDB parses to `statement`, or why there is none; a table `sources` names prints as the caller's SQL. */
export const print = (statement: SelectStatement, sources: RawSources): Printed => printedOf(statementOf(sources, statement));

/**
 * How loosely each printed form binds: the rule of DuckDB's expression grammar its text is a whole instance of,
 * numbered from the loosest. A rule's operands are instances of tighter rules, and the left operand of a rule folded
 * from the left may be an instance of the same rule.
 */
const BINDS = {
  /** `lambda x: e`: its body runs to the end of the expression, so it binds loosest of all. */
  keywordLambda: 0,
  /** `x -> e` (LambdaArrowExpression), folded from the left; its body is a LogicalOrExpression. */
  arrowLambda: 1,
  /** `a OR b`: each operand a LogicalAndExpression. */
  or: 2,
  /** `a AND b`: each operand a LogicalNotExpression. */
  and: 3,
  /** `NOT a` and `NOT EXISTS (...)`: the operand an IsExpression. */
  not: 4,
  /** `a IS NULL`, `a IS NOT NULL`: the operand an IsDistinctFromExpression. */
  is: 5,
  /** `a IS [NOT] DISTINCT FROM b`: both operands ComparisonExpressions, and only one per expression. */
  distinctFrom: 6,
  /** `a = b` and its kin: both operands BetweenInLikeExpressions, and only one per expression. */
  comparison: 7,
  /** IN, BETWEEN and LIKE (BetweenInLikeExpression): operands OtherOperatorExpressions. */
  predicate: 8,
  /** `a || b`, `a OPERATOR(op) b` and `a = ANY (...)` (InfixOtherOperatorExpression), folded from the left. */
  otherOperator: 9,
  /** `&`, `|`, `<<` and `>>`, folded from the left. */
  bitwise: 10,
  /** `~a`: its operand an AdditiveExpression. */
  tilde: 11,
  /** `+` and `-`, folded from the left. */
  additive: 12,
  /** `*`, `/`, `//` and `%`, folded from the left. */
  multiplicative: 13,
  /** `^` and `**`, folded from the left. */
  exponent: 14,
  /** `a COLLATE c`: its operand an AtTimeZoneExpression, which nothing here prints but a PrefixExpression. */
  collate: 15,
  /** `-a`, `+a`, `OPERATOR(op) a`, and a negative number: the operand a BaseExpression. */
  prefix: 16,
  /** A SingleExpression and its indirections: names, literals, calls, CASE, CAST, subqueries, `x[i]`, `(x)."f"`. */
  primary: 17,
} as const;

type Binds = (typeof BINDS)[keyof typeof BINDS];

/** A printed expression, and how loosely its text binds. */
interface Operand {
  readonly part: Part;
  readonly binds: Binds;
}

const form = (binds: Binds, ...words: readonly Word[]): Operand => ({ part: phrase(...words), binds });

/** An operand's text where the grammar takes forms binding at least as tightly as `floor`: in parentheses when it binds more loosely. */
const atLeast = (floor: Binds, operand: Operand): Part => (operand.binds >= floor ? operand.part : parenthesized(operand.part));

/** An operand, with more that may have no SQL. */
const withMissing = (operand: Operand, more: Part): Operand => ({ part: phrase(operand.part, more), binds: operand.binds });

const absent = { present: 'no' } as const;
const present = <T>(value: T): Nullable<T> => ({ present: 'yes', value });

const isAbsent = <T>(member: Nullable<T>): boolean => {
  switch (member.present) {
    case 'no':
      return true;
    case 'yes':
      return false;
  }
};

/** A value in a lookup by key, or none. */
type Found<V> = { readonly found: 'no' } | { readonly found: 'yes'; readonly value: V };

const foundIn = <K, V>(map: ReadonlyMap<K, V>, key: K): Found<V> => {
  const value = map.get(key);
  return value === undefined ? { found: 'no' } : { found: 'yes', value };
};

/** A name, quoted. DuckDB refuses a zero-length quoted identifier, so an empty name has no SQL. */
const nameOf = (name: string, what: string): Part =>
  name === '' ? missing(`${what} is empty, and DuckDB refuses a zero-length quoted identifier`) : phrase(identifier(name));

const namesOf = (names: readonly string[], what: string): Part => joined(names.map((name) => nameOf(name, what)), ', ');

const pathOf = (path: readonly string[], what: string): Part =>
  path.length === 0 ? missing(`${what} has no parts`) : joined(path.map((part) => nameOf(part, what)), '.');

/** A qualified name as DuckDB reads one: its last part names it, and the parts before it qualify it. */
type Named = { readonly named: 'no' } | { readonly named: 'yes'; readonly qualifiers: readonly string[]; readonly name: string };

const namedOf = (path: readonly string[]): Named =>
  path.reduce<Named>(
    (sofar, part) => {
      switch (sofar.named) {
        case 'no':
          return { named: 'yes', qualifiers: [], name: part };
        case 'yes':
          return { named: 'yes', qualifiers: [...sofar.qualifiers, sofar.name], name: part };
      }
    },
    { named: 'no' },
  );

/** The classes of expression some place in the grammar reads specially, with their nodes; every other class is `other`. */
type Shape =
  | { readonly shape: 'column'; readonly node: ColumnRefExpression }
  | { readonly shape: 'constant'; readonly node: ConstantExpression }
  | { readonly shape: 'function'; readonly node: FunctionExpression }
  | { readonly shape: 'lambda' }
  | { readonly shape: 'star'; readonly node: StarExpression }
  | { readonly shape: 'subquery' }
  | { readonly shape: 'type'; readonly node: TypeExpression }
  | { readonly shape: 'other' };

const shapeOf = (node: ParsedExpression): Shape => {
  switch (node.class) {
    case 'COLUMN_REF':
      return { shape: 'column', node };
    case 'CONSTANT':
      return { shape: 'constant', node };
    case 'FUNCTION':
      return { shape: 'function', node };
    case 'LAMBDA':
      return { shape: 'lambda' };
    case 'STAR':
      return { shape: 'star', node };
    case 'SUBQUERY':
      return { shape: 'subquery' };
    case 'TYPE':
      return { shape: 'type', node };
    case 'BETWEEN':
    case 'CASE':
    case 'CAST':
    case 'COLLATE':
    case 'COMPARISON':
    case 'CONJUNCTION':
    case 'DEFAULT':
    case 'OPERATOR':
    case 'PARAMETER':
    case 'POSITIONAL_REFERENCE':
    case 'WINDOW':
      return { shape: 'other' };
  }
};

/** `*` alone: no relation, not COLUMNS, no expression and no alias, as `TransformStarExpression` makes it. */
const isPlainStar = (node: ParsedExpression): boolean => {
  const shape = shapeOf(node);
  switch (shape.shape) {
    case 'star':
      return shape.node.relation_name === '' && shape.node.columns === false && isAbsent(shape.node.expr) && shape.node.alias === '';
    case 'column':
    case 'constant':
    case 'function':
    case 'lambda':
    case 'subquery':
    case 'type':
    case 'other':
      return false;
  }
};

const isSubquery = (node: ParsedExpression): boolean => {
  const shape = shapeOf(node);
  switch (shape.shape) {
    case 'subquery':
      return true;
    case 'column':
    case 'constant':
    case 'function':
    case 'lambda':
    case 'star':
    case 'type':
    case 'other':
      return false;
  }
};

const isNumberKind = (kind: LiteralKind): boolean => {
  switch (kind) {
    case 'INTEGER':
    case 'NUMERIC':
      return true;
    case 'INVALID':
    case 'NULL_LITERAL':
    case 'BOOLEAN':
    case 'STRING':
    case 'HEX':
    case 'BIT':
    case 'POINTER':
      return false;
  }
};

/** A number literal, into which DuckDB folds a minus sign written in front of it. */
const isNumber = (node: ParsedExpression): boolean => {
  const shape = shapeOf(node);
  switch (shape.shape) {
    case 'constant':
      return isNumberKind(shape.node.literal.kind);
    case 'column':
    case 'function':
    case 'lambda':
    case 'star':
    case 'subquery':
    case 'type':
    case 'other':
      return false;
  }
};

const DIGITS = '[0-9]+(?:_[0-9]+)*';

/** Numbers as DuckDB's tokenizer reads them, with the minus sign `FinalizePrefixExpressionTrampoline` folds into the number it precedes. */
const INTEGER_TEXT = new RegExp(`^-?${DIGITS}$`, 'u');
const NUMERIC_TEXT = new RegExp(`^-?(?:${DIGITS}(?:\\.(?:${DIGITS})?)?|\\.${DIGITS})(?:[eE][+-]?${DIGITS})?$`, 'u');

/** What makes `Literal::Number` read a number as NUMERIC rather than INTEGER. */
const NUMERIC_MARK = /[.eE]/u;

const NEGATIVE = /^-/u;
const HEX_TEXT = /^(?:[0-9A-Fa-f]{2})*$/u;
const BIT_TEXT = /^[01]*$/u;

/** A number, which binds as a prefix form when its sign is written in front of it. */
const numberOf = (text: string): Operand => form(NEGATIVE.test(text) ? BINDS.prefix : BINDS.primary, text);

const booleanOf = (text: string): Word => {
  switch (text) {
    case 'true':
      return 'TRUE';
    case 'false':
      return 'FALSE';
    default:
      return missing(`a BOOLEAN literal with the text "${text}", where DuckDB writes true or false`);
  }
};

const literalOf = (literal: Literal): Operand => {
  switch (literal.kind) {
    case 'NULL_LITERAL':
      return form(BINDS.primary, literal.text === '' ? 'NULL' : missing(`a NULL literal with the text "${literal.text}", where DuckDB writes none`));
    case 'BOOLEAN':
      return form(BINDS.primary, booleanOf(literal.text));
    case 'INTEGER':
      return INTEGER_TEXT.test(literal.text)
        ? numberOf(literal.text)
        : form(BINDS.primary, missing(`the INTEGER literal "${literal.text}", which DuckDB's tokenizer does not read as a whole number`));
    case 'NUMERIC':
      return NUMERIC_TEXT.test(literal.text) && NUMERIC_MARK.test(literal.text)
        ? numberOf(literal.text)
        : form(BINDS.primary, missing(`the NUMERIC literal "${literal.text}", which DuckDB's tokenizer does not read as a number with a point or an exponent`));
    case 'STRING':
      return form(BINDS.primary, stringLiteral(literal.text));
    case 'HEX':
      return form(BINDS.primary, HEX_TEXT.test(literal.text) ? `X'${literal.text}'` : missing(`the HEX literal "${literal.text}", which is not pairs of hexadecimal digits`));
    case 'BIT':
      return form(BINDS.primary, BIT_TEXT.test(literal.text) ? `B'${literal.text}'` : missing(`the BIT literal "${literal.text}", which is not binary digits`));
    case 'POINTER':
    case 'INVALID':
      return form(BINDS.primary, missing(`a ${literal.kind} literal, which no SQL text writes`));
  }
};

/** An array's size as the parser writes one (`ConstantExpression::Integer`): a canonical whole number. */
const ARRAY_SIZE = /^(?:0|[1-9][0-9]*)$/u;

/** A type's children as the type grammar reads them: its nested types, its constant modifiers, and a letter per child (T, M, or X for neither). */
interface TypeChildren {
  readonly types: readonly TypeExpression[];
  readonly modifiers: readonly ConstantExpression[];
  readonly letters: string;
}

const typeChildrenOf = (children: readonly ParsedExpression[]): TypeChildren =>
  children.reduce<TypeChildren>(
    (sofar, child) => {
      const shape = shapeOf(child);
      switch (shape.shape) {
        case 'type':
          return { ...sofar, types: [...sofar.types, shape.node], letters: `${sofar.letters}T` };
        case 'constant':
          return { ...sofar, modifiers: [...sofar.modifiers, shape.node], letters: `${sofar.letters}M` };
        case 'column':
        case 'function':
        case 'lambda':
        case 'star':
        case 'subquery':
        case 'other':
          return { ...sofar, letters: `${sofar.letters}X` };
      }
    },
    { types: [], modifiers: [], letters: '' },
  );

const ONE_TYPE = /^T$/u;
const TYPE_AND_SIZE = /^TM$/u;
const TYPES = /^T+$/u;
const MODIFIERS = /^M*$/u;

const typesOf = (types: readonly TypeExpression[], separator: string): Part => joined(types.map(typeOf), separator);

/** STRUCT and UNION members, each its name and then its type (`ColIdType`). */
const membersOf = (types: readonly TypeExpression[]): Part =>
  joined(
    types.map((type) => phrase(nameOf(type.alias, 'a STRUCT or UNION member name'), ' ', typeOf(type))),
    ', ',
  );

const modifierOf = (modifier: ConstantExpression): Part =>
  modifier.alias === '' ? literalOf(modifier.literal).part : missing('a type modifier with an alias, which the type grammar has no place for');

/** A type written by name (`QualifiedSimpleType`): quoted, so no keyword rule reads it, and with its constant modifiers. */
const namedTypeOf = (type: TypeExpression, children: TypeChildren): Part =>
  MODIFIERS.test(children.letters)
    ? phrase(pathOf(type.qualified_name.path, 'a type name'), children.modifiers.length === 0 ? NOTHING : parenthesized(joined(children.modifiers.map(modifierOf), ', ')))
    : missing(`the type ${type.qualified_name.path.join('.')}, whose children are neither the types of a nested type's syntax nor all constant modifiers`);

const isArraySize = (size: ConstantExpression): boolean => size.alias === '' && size.literal.kind === 'INTEGER' && ARRAY_SIZE.test(size.literal.text);

/** A type the grammar has syntax of its own for, by the name the transformer gives it (`transform_common.cpp`); any other is written by name. */
const builtinTypeOf = (type: TypeExpression, name: string, children: TypeChildren): Part => {
  switch (name) {
    case 'list':
      return ONE_TYPE.test(children.letters) ? phrase(typesOf(children.types, ''), '[]') : namedTypeOf(type, children);
    case 'array':
      return TYPE_AND_SIZE.test(children.letters) && children.modifiers.every(isArraySize)
        ? phrase(typesOf(children.types, ''), '[', joined(children.modifiers.map((size) => size.literal.text), ''), ']')
        : namedTypeOf(type, children);
    case 'STRUCT':
      return TYPES.test(children.letters) ? phrase('STRUCT(', membersOf(children.types), ')') : namedTypeOf(type, children);
    case 'UNION':
      return TYPES.test(children.letters) ? phrase('UNION(', membersOf(children.types), ')') : namedTypeOf(type, children);
    case 'MAP':
      return TYPES.test(children.letters) ? phrase('MAP(', typesOf(children.types, ', '), ')') : namedTypeOf(type, children);
    case 'TUPLE':
      return TYPES.test(children.letters) ? phrase('TUPLE(', typesOf(children.types, ', '), ')') : namedTypeOf(type, children);
    default:
      return namedTypeOf(type, children);
  }
};

const typeOf = (type: TypeExpression): Part => {
  const named = namedOf(type.qualified_name.path);
  const children = typeChildrenOf(type.children);
  switch (named.named) {
    case 'no':
      return missing('a type with no name');
    case 'yes':
      return named.qualifiers.length === 0 ? builtinTypeOf(type, named.name, children) : namedTypeOf(type, children);
  }
};

const expressionOf = (sources: RawSources, node: ParsedExpression): Operand => {
  switch (node.class) {
    case 'BETWEEN':
      return form(
        BINDS.predicate,
        operandOf(sources, node.input, BINDS.otherOperator),
        ' BETWEEN ',
        operandOf(sources, node.lower, BINDS.otherOperator),
        ' AND ',
        operandOf(sources, node.upper, BINDS.otherOperator),
      );
    case 'CASE':
      return caseOf(sources, node);
    case 'CAST':
      return castOf(sources, node);
    case 'COLLATE':
      return form(BINDS.collate, operandOf(sources, node.child, BINDS.prefix), ' COLLATE ', stringLiteral(node.collation));
    case 'COLUMN_REF':
      return form(BINDS.primary, pathOf(node.column_names, 'a column name'));
    case 'COMPARISON':
      return comparisonOf(sources, node);
    case 'CONJUNCTION':
      return conjunctionOf(sources, node);
    case 'CONSTANT':
      return literalOf(node.literal);
    case 'DEFAULT':
      return form(BINDS.primary, 'DEFAULT');
    case 'FUNCTION':
      return node.is_operator === true ? operatorCallOf(sources, node) : form(BINDS.primary, callOf(sources, node));
    case 'LAMBDA':
      return lambdaOf(sources, node);
    case 'OPERATOR':
      return operatorOf(sources, node);
    case 'PARAMETER':
      return form(BINDS.primary, placeholder(node.identifier));
    case 'POSITIONAL_REFERENCE':
      return form(BINDS.primary, Number.isSafeInteger(node.index) && node.index >= 1 ? `#${node.index}` : missing(`the positional reference #${node.index}, where DuckDB counts from 1`));
    case 'STAR':
      return form(BINDS.primary, starOf(sources, node));
    case 'SUBQUERY':
      return subqueryOf(sources, node);
    case 'TYPE':
      return form(BINDS.primary, missing('a type expression where a value goes: SQL writes a type only as what CAST casts to, or inside another type'));
    case 'WINDOW':
      return form(BINDS.primary, windowOf(sources, node));
  }
};

const operandOf = (sources: RawSources, node: ParsedExpression, floor: Binds): Part => atLeast(floor, expressionOf(sources, node));

/** An expression where the grammar takes a whole Expression, so any form goes without parentheses. */
const wholeOf = (sources: RawSources, node: ParsedExpression): Part => expressionOf(sources, node).part;

const wholesOf = (sources: RawSources, nodes: readonly ParsedExpression[]): Part => joined(nodes.map((node) => wholeOf(sources, node)), ', ');

const caseOf = (sources: RawSources, node: CaseExpression): Operand =>
  form(
    BINDS.primary,
    'CASE ',
    joined(
      node.case_checks.map((check) => phrase('WHEN ', wholeOf(sources, check.when_expr), ' THEN ', wholeOf(sources, check.then_expr))),
      ' ',
    ),
    ' ELSE ',
    wholeOf(sources, node.else_expr),
    ' END',
  );

const castOf = (sources: RawSources, node: CastExpression): Operand =>
  form(BINDS.primary, node.try_cast === true ? 'TRY_CAST(' : 'CAST(', wholeOf(sources, node.child), ' AS ', typeOf(node.type_expr), ')');

/** Each comparison: its operator, how loosely it binds, and how tightly each operand must. */
const COMPARISONS: { readonly [T in ComparisonExpression['type']]: { readonly text: string; readonly binds: Binds; readonly operands: Binds } } = {
  COMPARE_EQUAL: { text: ' = ', binds: BINDS.comparison, operands: BINDS.predicate },
  COMPARE_NOTEQUAL: { text: ' <> ', binds: BINDS.comparison, operands: BINDS.predicate },
  COMPARE_LESSTHAN: { text: ' < ', binds: BINDS.comparison, operands: BINDS.predicate },
  COMPARE_GREATERTHAN: { text: ' > ', binds: BINDS.comparison, operands: BINDS.predicate },
  COMPARE_LESSTHANOREQUALTO: { text: ' <= ', binds: BINDS.comparison, operands: BINDS.predicate },
  COMPARE_GREATERTHANOREQUALTO: { text: ' >= ', binds: BINDS.comparison, operands: BINDS.predicate },
  COMPARE_DISTINCT_FROM: { text: ' IS DISTINCT FROM ', binds: BINDS.distinctFrom, operands: BINDS.comparison },
  COMPARE_NOT_DISTINCT_FROM: { text: ' IS NOT DISTINCT FROM ', binds: BINDS.distinctFrom, operands: BINDS.comparison },
};

const comparisonOf = (sources: RawSources, node: ComparisonExpression): Operand => {
  const comparison = COMPARISONS[node.type];
  return form(comparison.binds, operandOf(sources, node.left, comparison.operands), comparison.text, operandOf(sources, node.right, comparison.operands));
};

const CONJUNCTIONS: { readonly [T in ConjunctionExpression['type']]: { readonly text: string; readonly binds: Binds; readonly operands: Binds } } = {
  CONJUNCTION_AND: { text: ' AND ', binds: BINDS.and, operands: BINDS.not },
  CONJUNCTION_OR: { text: ' OR ', binds: BINDS.or, operands: BINDS.and },
};

/** AND or OR, which the parser makes only of two operands or more: of one alone it would also cast that one to BOOLEAN, which no text writes. */
const conjunctionOf = (sources: RawSources, node: ConjunctionExpression): Operand => {
  const conjunction = CONJUNCTIONS[node.type];
  return form(
    conjunction.binds,
    joined(
      node.children.map((child) => operandOf(sources, child, conjunction.operands)),
      conjunction.text,
    ),
    node.children.length === 1 ? missing(`${node.type} of one operand, which DuckDB's parser never makes and which casts its operand to BOOLEAN`) : NOTHING,
  );
};

/** An argument as the grammar writes one (`FunctionArgument`): by position, or `name := value`. */
const argumentOf = (sources: RawSources, argument: FunctionArgument): Part =>
  argument.name === '' ? wholeOf(sources, argument.expression) : phrase(nameOf(argument.name, 'an argument name'), ' := ', wholeOf(sources, argument.expression));

const orderOf = (sources: RawSources, order: OrderByNode): Part => phrase(wholeOf(sources, order.expression), ORDER_TYPES[order.type], NULL_ORDERS[order.null_order]);

const ordersOf = (sources: RawSources, orders: readonly OrderByNode[]): Part => joined(orders.map((order) => orderOf(sources, order)), ', ');

/** What goes in a call's parentheses: DISTINCT, the arguments, ORDER BY, and for a window function IGNORE or RESPECT NULLS (`FunctionExpressionArgumentList`). */
const argumentListOf = (sources: RawSources, distinct: boolean, args: readonly FunctionArgument[], orders: readonly OrderByNode[], after: readonly Word[]): Part =>
  joined(
    [
      ...(distinct === true ? [args.length === 0 ? missing('DISTINCT with no arguments, which DuckDB refuses') : 'DISTINCT'] : []),
      ...(args.length === 0 ? [] : [joined(args.map((argument) => argumentOf(sources, argument)), ', ')]),
      ...(orders.length === 0 ? [] : [phrase('ORDER BY ', ordersOf(sources, orders))]),
      ...after,
    ],
    ' ',
  );

const filterOf = (sources: RawSources, filter: Nullable<ParsedExpression>): Part => {
  switch (filter.present) {
    case 'no':
      return NOTHING;
    case 'yes':
      return phrase(' FILTER (WHERE ', wholeOf(sources, filter.value), ')');
  }
};

/** Names a call to which DuckDB's parser rewrites into another node however it is written (`TransformParserFunctionRewrite`). */
const REWRITTEN: ReadonlySet<string> = new Set(['unpack', 'try', 'construct_array', 'ifnull', 'date']);

/** `struct_pack` names a field by its argument's alias (`SetCaptureArgumentAliases`), which SQL writes only as a named argument. */
const aliasesOf = (name: string, args: readonly FunctionArgument[]): Part =>
  name.toLowerCase() === 'struct_pack' && args.some((argument) => argument.name === '' && argument.expression.alias !== '')
    ? missing('a struct_pack argument by position with an alias, which names its field and has no SQL text')
    : NOTHING;

/** A call: its name quoted, so no special form of the grammar reads it. DuckDB's parser lowercases the name's last part. */
const callOf = (sources: RawSources, node: FunctionExpression): Part => {
  const named = namedOf(node.qualified_name.path);
  switch (named.named) {
    case 'no':
      return missing('a call with no function name');
    case 'yes':
      return REWRITTEN.has(named.name.toLowerCase())
        ? missing(`a call to ${named.name}, which DuckDB's parser rewrites into another node however it is written`)
        : phrase(
            pathOf(node.qualified_name.path, 'a function name'),
            '(',
            argumentListOf(sources, node.distinct, node.arguments, node.order_bys.orders, []),
            ')',
            filterOf(sources, node.filter),
            node.export_state === true ? ' EXPORT_STATE' : '',
            aliasesOf(named.name, node.arguments),
          );
  }
};

/** The characters an operator's name is made of. A name with any other is not an operator DuckDB's tokenizer reads. */
const OPERATOR_NAME = /^[-+*/<>=~!@#%^&|]+$/u;
const DOT = /\./u;

/** Infix operators with a grammar rule of their own: how loosely each binds, and how tightly its right operand must. */
const INFIX: ReadonlyMap<string, { readonly binds: Binds; readonly right: Binds }> = new Map([
  ['+', { binds: BINDS.additive, right: BINDS.multiplicative }],
  ['-', { binds: BINDS.additive, right: BINDS.multiplicative }],
  ['*', { binds: BINDS.multiplicative, right: BINDS.exponent }],
  ['/', { binds: BINDS.multiplicative, right: BINDS.exponent }],
  ['//', { binds: BINDS.multiplicative, right: BINDS.exponent }],
  ['%', { binds: BINDS.multiplicative, right: BINDS.exponent }],
  ['^', { binds: BINDS.exponent, right: BINDS.collate }],
  ['**', { binds: BINDS.exponent, right: BINDS.collate }],
  ['&', { binds: BINDS.bitwise, right: BINDS.tilde }],
  ['|', { binds: BINDS.bitwise, right: BINDS.tilde }],
  ['<<', { binds: BINDS.bitwise, right: BINDS.tilde }],
  ['>>', { binds: BINDS.bitwise, right: BINDS.tilde }],
  ['||', { binds: BINDS.otherOperator, right: BINDS.bitwise }],
]);

/** The function names LIKE, ILIKE and GLOB parse to (`TransformLikeClause`), by how SQL writes each. */
const LIKE: ReadonlyMap<string, string> = new Map([
  ['~~', ' LIKE '],
  ['!~~', ' NOT LIKE '],
  ['~~*', ' ILIKE '],
  ['!~~*', ' NOT ILIKE '],
  ['~~~', ' GLOB '],
]);

/** The same with an ESCAPE clause, which renames LIKE and ILIKE and keeps the other names. */
const LIKE_ESCAPE: ReadonlyMap<string, string> = new Map([
  ['like_escape', ' LIKE '],
  ['ilike_escape', ' ILIKE '],
  ['~~~', ' GLOB '],
  ['!~~', ' !~~ '],
  ['!~~*', ' !~~* '],
]);

/** An operator call's operands, by how many. */
type Arity =
  | { readonly arity: 'none' }
  | { readonly arity: 'one'; readonly operand: ParsedExpression }
  | { readonly arity: 'two'; readonly left: ParsedExpression; readonly right: ParsedExpression }
  | { readonly arity: 'three'; readonly input: ParsedExpression; readonly pattern: ParsedExpression; readonly escape: ParsedExpression }
  | { readonly arity: 'more' };

const arityOf = (args: readonly FunctionArgument[]): Arity =>
  args.reduce<Arity>(
    (sofar, argument) => {
      switch (sofar.arity) {
        case 'none':
          return { arity: 'one', operand: argument.expression };
        case 'one':
          return { arity: 'two', left: sofar.operand, right: argument.expression };
        case 'two':
          return { arity: 'three', input: sofar.left, pattern: sofar.right, escape: argument.expression };
        case 'three':
        case 'more':
          return { arity: 'more' };
      }
    },
    { arity: 'none' },
  );

/** A prefix operator. DuckDB folds a minus written in front of a number into the number, so `-(n)` has no SQL but the number -n. */
const prefixOf = (sources: RawSources, name: string, operand: ParsedExpression): Operand => {
  switch (name) {
    case '-':
      return isNumber(operand)
        ? form(BINDS.prefix, missing("a minus applied to a number literal, which DuckDB's parser folds into the literal: write the negative number"))
        : form(BINDS.prefix, '- ', operandOf(sources, operand, BINDS.primary));
    case '+':
      return form(BINDS.prefix, '+ ', operandOf(sources, operand, BINDS.primary));
    case '~':
      return form(BINDS.tilde, '~ ', operandOf(sources, operand, BINDS.additive));
    default:
      return OPERATOR_NAME.test(name)
        ? form(BINDS.prefix, 'OPERATOR(', name, ') ', operandOf(sources, operand, BINDS.primary))
        : form(BINDS.prefix, missing(`the prefix operator ${name}, which is not made of operator characters`));
  }
};

/** An infix operator: by its own rule where it has one, as LIKE, ILIKE or GLOB where it is one, and otherwise as `OPERATOR(op)`, which names any. */
const infixOf = (sources: RawSources, name: string, left: ParsedExpression, right: ParsedExpression): Operand => {
  const infix = foundIn(INFIX, name);
  const like = foundIn(LIKE, name);
  switch (infix.found) {
    case 'yes':
      return form(infix.value.binds, operandOf(sources, left, infix.value.binds), ` ${name} `, operandOf(sources, right, infix.value.right));
    case 'no':
      switch (like.found) {
        case 'yes':
          return form(BINDS.predicate, operandOf(sources, left, BINDS.otherOperator), like.value, operandOf(sources, right, BINDS.otherOperator));
        case 'no':
          return OPERATOR_NAME.test(name)
            ? form(BINDS.otherOperator, operandOf(sources, left, BINDS.otherOperator), ' OPERATOR(', name, ') ', operandOf(sources, right, BINDS.bitwise))
            : form(BINDS.otherOperator, missing(`the infix operator ${name}, which is not made of operator characters`));
      }
  }
};

/** A schema's infix operator, `OPERATOR(schema.op)`, which the transformer splits at its one dot (`TransformOperatorFunction`). */
const qualifiedInfixOf = (sources: RawSources, qualifiers: readonly string[], name: string, left: ParsedExpression, right: ParsedExpression): Operand =>
  qualifiers.length === 1 && qualifiers.every((qualifier) => !DOT.test(qualifier)) && OPERATOR_NAME.test(name)
    ? form(BINDS.otherOperator, operandOf(sources, left, BINDS.otherOperator), ' OPERATOR(', namesOf(qualifiers, 'an operator schema'), '.', name, ') ', operandOf(sources, right, BINDS.bitwise))
    : form(BINDS.otherOperator, missing(`the operator ${[...qualifiers, name].join('.')}, which OPERATOR(schema.op) cannot name`));

/** LIKE, ILIKE or GLOB with an ESCAPE clause: all three operands are OtherOperatorExpressions. */
const escapeOf = (sources: RawSources, qualifiers: readonly string[], name: string, input: ParsedExpression, pattern: ParsedExpression, escape: ParsedExpression): Operand => {
  const like = foundIn(LIKE_ESCAPE, name);
  switch (like.found) {
    case 'yes':
      return qualifiers.length === 0
        ? form(
            BINDS.predicate,
            operandOf(sources, input, BINDS.otherOperator),
            like.value,
            operandOf(sources, pattern, BINDS.otherOperator),
            ' ESCAPE ',
            operandOf(sources, escape, BINDS.otherOperator),
          )
        : form(BINDS.predicate, missing(`the operator ${[...qualifiers, name].join('.')} of three operands, which no operator syntax takes`));
    case 'no':
      return form(BINDS.predicate, missing(`the operator ${name} of three operands, which no operator syntax takes`));
  }
};

/** A call DuckDB's parser marks as an operator: written as one, with none of what only a call has. */
const operatorCallOf = (sources: RawSources, node: FunctionExpression): Operand => {
  const named = namedOf(node.qualified_name.path);
  const arity = arityOf(node.arguments);
  const extra =
    node.distinct === true || !isAbsent(node.filter) || node.order_bys.orders.length > 0 || node.export_state === true || node.arguments.some((argument) => argument.name !== '')
      ? missing('an operator with DISTINCT, FILTER, ORDER BY, EXPORT_STATE or a named operand, none of which an operator takes')
      : NOTHING;
  switch (named.named) {
    case 'no':
      return form(BINDS.primary, missing('an operator with no name'));
    case 'yes':
      switch (arity.arity) {
        case 'one':
          return named.qualifiers.length === 0
            ? withMissing(prefixOf(sources, named.name, arity.operand), extra)
            : form(BINDS.prefix, missing(`the prefix operator ${node.qualified_name.path.join('.')}, which DuckDB reads as one name with a dot in it`));
        case 'two':
          return withMissing(
            named.qualifiers.length === 0 ? infixOf(sources, named.name, arity.left, arity.right) : qualifiedInfixOf(sources, named.qualifiers, named.name, arity.left, arity.right),
            extra,
          );
        case 'three':
          return withMissing(escapeOf(sources, named.qualifiers, named.name, arity.input, arity.pattern, arity.escape), extra);
        case 'none':
        case 'more':
          return form(BINDS.primary, missing(`the operator ${named.name} of ${node.arguments.length} operands, which no operator syntax takes`));
      }
  }
};

/** A lambda's parameters as `lambda x, y:` writes them: one name, or a row of two names or more, as `LambdaExpression` builds from them. */
type Parameters = { readonly parameters: 'names'; readonly names: readonly string[] } | { readonly parameters: 'other' };

const OTHER_PARAMETERS: Parameters = { parameters: 'other' };

/** A name alone: a column reference of one part and no alias. */
const loneNameOf = (node: ParsedExpression): Parameters => {
  const shape = shapeOf(node);
  switch (shape.shape) {
    case 'column':
      return shape.node.column_names.length === 1 && shape.node.alias === '' ? { parameters: 'names', names: shape.node.column_names } : OTHER_PARAMETERS;
    case 'constant':
    case 'function':
    case 'lambda':
    case 'star':
    case 'subquery':
    case 'type':
    case 'other':
      return OTHER_PARAMETERS;
  }
};

/** The names of `row(x, y)`, plain and unqualified, as `LambdaExpression` makes of two parameters or more. */
const rowOfNames = (node: FunctionExpression): Parameters => {
  const names = node.arguments.reduce<Parameters>(
    (sofar, argument) => {
      const one = argument.name === '' ? loneNameOf(argument.expression) : OTHER_PARAMETERS;
      switch (sofar.parameters) {
        case 'other':
          return sofar;
        case 'names':
          switch (one.parameters) {
            case 'names':
              return { parameters: 'names', names: [...sofar.names, ...one.names] };
            case 'other':
              return one;
          }
      }
    },
    { parameters: 'names', names: [] },
  );
  const plain =
    JSON.stringify(node.qualified_name.path) === '["row"]' &&
    node.is_operator === false &&
    node.distinct === false &&
    isAbsent(node.filter) &&
    node.order_bys.orders.length === 0 &&
    node.export_state === false &&
    node.alias === '' &&
    node.arguments.length >= 2;
  return plain === true ? names : OTHER_PARAMETERS;
};

const parametersOf = (lhs: ParsedExpression): Parameters => {
  const shape = shapeOf(lhs);
  switch (shape.shape) {
    case 'column':
      return loneNameOf(lhs);
    case 'function':
      return rowOfNames(shape.node);
    case 'constant':
    case 'lambda':
    case 'star':
    case 'subquery':
    case 'type':
    case 'other':
      return OTHER_PARAMETERS;
  }
};

const arrowOf = (sources: RawSources, node: LambdaExpression): Operand =>
  form(BINDS.arrowLambda, operandOf(sources, node.lhs, BINDS.arrowLambda), ' -> ', operandOf(sources, node.expr, BINDS.or));

/** `lambda x, y: e`, where its parameters are names; any other lambda is written with an arrow, which reads the same lambda. */
const keywordLambdaOf = (sources: RawSources, node: LambdaExpression): Operand => {
  const parameters = parametersOf(node.lhs);
  switch (parameters.parameters) {
    case 'names':
      return form(BINDS.keywordLambda, 'lambda ', namesOf(parameters.names, 'a lambda parameter'), ': ', wholeOf(sources, node.expr));
    case 'other':
      return arrowOf(sources, node);
  }
};

const lambdaOf = (sources: RawSources, node: LambdaExpression): Operand => {
  switch (node.syntax_type) {
    case 'LAMBDA_KEYWORD':
      return keywordLambdaOf(sources, node);
    case 'SINGLE_ARROW':
    case 'SINGLE_ARROW_STORAGE':
      return arrowOf(sources, node);
  }
};

/** `x IN (a, b)`. An IN list of one subquery is read as an ANY subquery (`TransformInExpressionList`), so it has no SQL. */
const inListOf = (sources: RawSources, keyword: string, input: ParsedExpression, ...options: readonly ParsedExpression[]): Operand =>
  form(
    BINDS.predicate,
    operandOf(sources, input, BINDS.otherOperator),
    keyword,
    parenthesized(wholesOf(sources, options)),
    options.length === 1 && options.every(isSubquery) ? missing("an IN list of one subquery, which DuckDB's parser reads as an ANY subquery") : NOTHING,
  );

/** A struct field's name, which `(x).f` writes and the parser holds as a string constant. */
const fieldOf = (key: ParsedExpression): Part => {
  const shape = shapeOf(key);
  switch (shape.shape) {
    case 'constant':
      return shape.node.alias === '' && shape.node.literal.kind === 'STRING'
        ? nameOf(shape.node.literal.text, 'a struct field name')
        : missing('a struct field named by something other than a string, which `(x).f` cannot write');
    case 'column':
    case 'function':
    case 'lambda':
    case 'star':
    case 'subquery':
    case 'type':
    case 'other':
      return missing('a struct field named by something other than a string, which `(x).f` cannot write');
  }
};

/** A slice bound: any expression, but a `lambda x:` one, whose colon would end the bound, goes in parentheses. */
const boundOf = (sources: RawSources, bound: ParsedExpression): Part => operandOf(sources, bound, BINDS.arrowLambda);

/** `x[a:b]` or `x[a:b:c]`; an omitted bound is `list_value()`, as the parser holds it, since `x[a::c]` reads `::` as a cast. */
const sliceOf = (
  sources: RawSources,
  children: readonly [ParsedExpression, ParsedExpression, ParsedExpression] | readonly [ParsedExpression, ParsedExpression, ParsedExpression, ParsedExpression],
): Operand => {
  switch (children.length) {
    case 3: {
      const [list, begin, end] = children;
      return form(BINDS.primary, operandOf(sources, list, BINDS.primary), '[', boundOf(sources, begin), ':', boundOf(sources, end), ']');
    }
    case 4: {
      const [list, begin, end, step] = children;
      return form(BINDS.primary, operandOf(sources, list, BINDS.primary), '[', boundOf(sources, begin), ':', boundOf(sources, end), ':', boundOf(sources, step), ']');
    }
  }
};

const operatorOf = (sources: RawSources, node: OperatorExpression): Operand => {
  switch (node.type) {
    case 'COMPARE_IN':
      return inListOf(sources, ' IN ', ...node.children);
    case 'COMPARE_NOT_IN':
      return inListOf(sources, ' NOT IN ', ...node.children);
    case 'OPERATOR_UNPACK':
      return form(BINDS.primary, 'UNPACK(', wholesOf(sources, node.children), ')');
    case 'OPERATOR_TRY':
      return form(BINDS.primary, 'TRY(', wholesOf(sources, node.children), ')');
    case 'OPERATOR_NOT':
      return form(BINDS.not, 'NOT ', joined(node.children.map((child) => operandOf(sources, child, BINDS.is)), ''));
    case 'OPERATOR_IS_NULL':
      return form(BINDS.is, joined(node.children.map((child) => operandOf(sources, child, BINDS.distinctFrom)), ''), ' IS NULL');
    case 'OPERATOR_IS_NOT_NULL':
      return form(BINDS.is, joined(node.children.map((child) => operandOf(sources, child, BINDS.distinctFrom)), ''), ' IS NOT NULL');
    case 'GROUPING_FUNCTION':
      return form(BINDS.primary, 'GROUPING(', wholesOf(sources, node.children), ')');
    case 'OPERATOR_COALESCE':
      return form(BINDS.primary, 'COALESCE(', wholesOf(sources, node.children), ')');
    case 'ARRAY_EXTRACT': {
      const [list, position] = node.children;
      return form(BINDS.primary, operandOf(sources, list, BINDS.primary), '[', wholeOf(sources, position), ']');
    }
    case 'STRUCT_EXTRACT': {
      const [record, key] = node.children;
      return form(BINDS.primary, parenthesized(wholeOf(sources, record)), '.', fieldOf(key));
    }
    case 'ARRAY_SLICE':
      return sliceOf(sources, node.children);
    case 'ARRAY_CONSTRUCTOR':
      return form(BINDS.primary, 'ARRAY[', wholesOf(sources, node.children), ']');
    case 'COMPARE_EQUAL':
    case 'COMPARE_NOTEQUAL':
    case 'COMPARE_LESSTHAN':
    case 'COMPARE_GREATERTHAN':
    case 'COMPARE_LESSTHANOREQUALTO':
    case 'COMPARE_GREATERTHANOREQUALTO':
    case 'COMPARE_DISTINCT_FROM':
    case 'COMPARE_NOT_DISTINCT_FROM':
      return form(BINDS.comparison, missing(`an operator of type ${node.type}: SQL writes a comparison only as a ComparisonExpression`));
  }
};

/** `*`, `t.*`, `COLUMNS(*)`, `COLUMNS(t.*)` and `COLUMNS(e)`, as `TransformStarExpression` and `TransformColumnsExpression` make them. */
const starOf = (sources: RawSources, node: StarExpression): Part => {
  const relation = node.relation_name === '' ? phrase('*') : phrase(nameOf(node.relation_name, "a star's relation"), '.*');
  switch (node.expr.present) {
    case 'no':
      return node.columns === true ? phrase('COLUMNS(', relation, ')') : relation;
    case 'yes':
      return node.columns === true && node.relation_name === ''
        ? phrase('COLUMNS(', columnsArgumentOf(sources, node.expr.value), ')')
        : missing('a star with an expression that is not COLUMNS(expression), which no SQL text writes');
  }
};

/** What COLUMNS(...) holds. The parser makes COLUMNS of a plain star the star itself, and COLUMNS of a lambda `list_filter(*, lambda)`. */
const columnsArgumentOf = (sources: RawSources, argument: ParsedExpression): Part => {
  const shape = shapeOf(argument);
  switch (shape.shape) {
    case 'star':
      return shape.node.columns === true ? wholeOf(sources, argument) : missing("COLUMNS holding a star that is not COLUMNS, which DuckDB's parser makes the star itself");
    case 'lambda':
      return missing("COLUMNS holding a lambda, which DuckDB's parser makes COLUMNS(list_filter(*, lambda))");
    case 'column':
    case 'constant':
    case 'function':
    case 'subquery':
    case 'type':
    case 'other':
      return wholeOf(sources, argument);
  }
};

/** The comparisons ANY and ALL take (`OperatorToExpressionType`), by how SQL writes each. */
const ANY_COMPARISONS: ReadonlyMap<ExpressionType, string> = new Map<ExpressionType, string>([
  ['COMPARE_EQUAL', ' = '],
  ['COMPARE_NOTEQUAL', ' <> '],
  ['COMPARE_LESSTHAN', ' < '],
  ['COMPARE_GREATERTHAN', ' > '],
  ['COMPARE_LESSTHANOREQUALTO', ' <= '],
  ['COMPARE_GREATERTHANOREQUALTO', ' >= '],
]);

/** A subquery as an expression. NOT EXISTS reads as NOT around EXISTS, which means the same. */
const subqueryOf = (sources: RawSources, node: SubqueryExpression): Operand => {
  const query = parenthesized(statementOf(sources, node.subquery));
  switch (node.subquery_type) {
    case 'SCALAR':
      return form(BINDS.primary, query);
    case 'EXISTS':
      return form(BINDS.primary, 'EXISTS ', query);
    case 'NOT_EXISTS':
      return form(BINDS.not, 'NOT EXISTS ', query);
    case 'ANY':
      return anyOf(sources, node.child, node.comparison_type, query);
  }
};

const anyOf = (sources: RawSources, child: ParsedExpression, comparisonType: ExpressionType, query: Part): Operand => {
  const comparison = foundIn(ANY_COMPARISONS, comparisonType);
  switch (comparison.found) {
    case 'yes':
      return form(BINDS.otherOperator, operandOf(sources, child, BINDS.otherOperator), comparison.value, 'ANY ', query);
    case 'no':
      return form(BINDS.otherOperator, missing(`an ANY subquery comparing by ${comparisonType}, which ANY does not take`));
  }
};

/** A frame's unit, which DuckDB keeps only in the boundaries that have one: UNBOUNDED keeps none. */
type Framing = 'ROWS' | 'RANGE' | 'GROUPS' | 'any';

/** A frame boundary as SQL writes it, by where it falls: 0 for UNBOUNDED PRECEDING to 4 for UNBOUNDED FOLLOWING. */
type Bound =
  | { readonly bound: 'fixed'; readonly framing: Framing; readonly rank: number; readonly text: string }
  | { readonly bound: 'offset'; readonly framing: Framing; readonly rank: number; readonly text: string }
  | { readonly bound: 'invalid' };

const BOUNDS: { readonly [B in WindowBoundary]: Bound } = {
  INVALID: { bound: 'invalid' },
  UNBOUNDED_PRECEDING: { bound: 'fixed', framing: 'any', rank: 0, text: 'UNBOUNDED PRECEDING' },
  EXPR_PRECEDING_ROWS: { bound: 'offset', framing: 'ROWS', rank: 1, text: ' PRECEDING' },
  EXPR_PRECEDING_RANGE: { bound: 'offset', framing: 'RANGE', rank: 1, text: ' PRECEDING' },
  EXPR_PRECEDING_GROUPS: { bound: 'offset', framing: 'GROUPS', rank: 1, text: ' PRECEDING' },
  CURRENT_ROW_ROWS: { bound: 'fixed', framing: 'ROWS', rank: 2, text: 'CURRENT ROW' },
  CURRENT_ROW_RANGE: { bound: 'fixed', framing: 'RANGE', rank: 2, text: 'CURRENT ROW' },
  CURRENT_ROW_GROUPS: { bound: 'fixed', framing: 'GROUPS', rank: 2, text: 'CURRENT ROW' },
  EXPR_FOLLOWING_ROWS: { bound: 'offset', framing: 'ROWS', rank: 3, text: ' FOLLOWING' },
  EXPR_FOLLOWING_RANGE: { bound: 'offset', framing: 'RANGE', rank: 3, text: ' FOLLOWING' },
  EXPR_FOLLOWING_GROUPS: { bound: 'offset', framing: 'GROUPS', rank: 3, text: ' FOLLOWING' },
  UNBOUNDED_FOLLOWING: { bound: 'fixed', framing: 'any', rank: 4, text: 'UNBOUNDED FOLLOWING' },
};

const EXCLUDES: { readonly [E in WindowExcludeMode]: string } = {
  NO_OTHER: '',
  CURRENT_ROW: ' EXCLUDE CURRENT ROW',
  GROUP: ' EXCLUDE GROUP',
  TIES: ' EXCLUDE TIES',
};

const boundTextOf = (sources: RawSources, bound: Bound, offset: Nullable<ParsedExpression>): Part => {
  switch (bound.bound) {
    case 'invalid':
      return missing('an INVALID window frame boundary');
    case 'fixed':
      return isAbsent(offset) ? phrase(bound.text) : missing(`the frame boundary ${bound.text} with an offset, which it takes none of`);
    case 'offset':
      switch (offset.present) {
        case 'yes':
          return phrase(wholeOf(sources, offset.value), bound.text);
        case 'no':
          return missing(`a frame boundary n${bound.text} with no n`);
      }
  }
};

const framingOfBound = (bound: Bound): Framing => {
  switch (bound.bound) {
    case 'fixed':
    case 'offset':
      return bound.framing;
    case 'invalid':
      return 'any';
  }
};

/** Where a boundary falls, from 0 to 4; an INVALID one has no SQL, and is reported where it is written. */
const rankOf = (bound: Bound, fallback: number): number => {
  switch (bound.bound) {
    case 'fixed':
    case 'offset':
      return bound.rank;
    case 'invalid':
      return fallback;
  }
};

/** The frame's unit: whichever its boundaries keep, or ROWS where neither keeps one, since then any unit makes the same tree. */
const framingOf = (start: Bound, end: Bound): Part => {
  const framings = new Set([framingOfBound(start), framingOfBound(end)].filter((framing) => framing !== 'any'));
  return framings.size > 1 ? missing('a frame whose boundaries are in different units, ROWS, RANGE or GROUPS') : phrase(...(framings.size === 0 ? ['ROWS'] : framings));
};

/** The frame clause, or nothing for the frame DuckDB gives a window without one (`TransformWindowFrameContents`). */
const frameOf = (sources: RawSources, node: WindowExpression): readonly Word[] => {
  const start = BOUNDS[node.start];
  const end = BOUNDS[node.end];
  const unordered = rankOf(start, 0) > rankOf(end, 4) || rankOf(start, 0) === 4 || rankOf(end, 4) === 0;
  return node.start === 'UNBOUNDED_PRECEDING' && node.end === 'CURRENT_ROW_RANGE' && isAbsent(node.start_expr) && isAbsent(node.end_expr) && node.exclude_clause === 'NO_OTHER'
    ? []
    : [
        phrase(
          framingOf(start, end),
          ' BETWEEN ',
          boundTextOf(sources, start, node.start_expr),
          ' AND ',
          boundTextOf(sources, end, node.end_expr),
          EXCLUDES[node.exclude_clause],
          unordered === true ? missing("a frame that starts after it ends, or at UNBOUNDED FOLLOWING, or ends at UNBOUNDED PRECEDING, which DuckDB's parser refuses") : NOTHING,
        ),
      ];
};

const nullsOf = (node: WindowExpression): readonly Word[] => {
  if (node.has_ignore_nulls === true) {
    return [node.ignore_nulls === true ? 'IGNORE NULLS' : 'RESPECT NULLS'];
  }
  return node.ignore_nulls === true ? [missing('IGNORE NULLS that the window does not say it has, which no SQL text writes')] : [];
};

/** The names DuckDB's parser renames a window function from (`TransformFunctionExpression`), unsure itself that they mean the same. */
const RENAMED_WINDOWS: ReadonlySet<string> = new Set(['first', 'last']);

const renamedOf = (named: Named): Part => {
  switch (named.named) {
    case 'no':
      return missing('a window function with no name');
    case 'yes':
      return RENAMED_WINDOWS.has(named.name.toLowerCase())
        ? missing(`the window function ${named.name}, which DuckDB's parser renames ${named.name}_value however it is written`)
        : NOTHING;
  }
};

const windowOf = (sources: RawSources, node: WindowExpression): Part =>
  phrase(
    pathOf(node.qualified_name.path, 'a window function name'),
    '(',
    argumentListOf(sources, node.distinct, node.arguments, node.arg_orders, nullsOf(node)),
    ')',
    filterOf(sources, node.filter_expr),
    ' OVER (',
    joined(
      [
        ...(node.partitions.length === 0 ? [] : [phrase('PARTITION BY ', wholesOf(sources, node.partitions))]),
        ...(node.orders.length === 0 ? [] : [phrase('ORDER BY ', ordersOf(sources, node.orders))]),
        ...frameOf(sources, node),
      ],
      ' ',
    ),
    ')',
    renamedOf(namedOf(node.qualified_name.path)),
  );

const ORDER_TYPES: { readonly [T in OrderType]: Word } = {
  INVALID: missing('an INVALID sort order'),
  ORDER_DEFAULT: '',
  ASCENDING: ' ASC',
  DESCENDING: ' DESC',
};

const NULL_ORDERS: { readonly [T in OrderByNullType]: Word } = {
  INVALID: missing('an INVALID null order'),
  ORDER_DEFAULT: '',
  'NULLS FIRST': ' NULLS FIRST',
  'NULLS LAST': ' NULLS LAST',
};

const statementOf = (sources: RawSources, statement: SelectStatement): Part => nodeOf(sources, statement.node);

const nodeOf = (sources: RawSources, node: QueryNode): Part => {
  switch (node.type) {
    case 'SELECT_NODE':
      return selectOf(sources, node);
    case 'SET_OPERATION_NODE':
      return setOperationOf(sources, node);
    case 'RECURSIVE_CTE_NODE':
      return missing('a recursive CTE node outside the body of an entry of WITH RECURSIVE, the only place the parser makes one');
  }
};

/** The ORDER BY and LIMIT one statement writes after the query it holds (`ResultModifiers`): one of each at most, ORDER BY first. */
type Layer =
  | { readonly layer: 'order'; readonly order: OrderModifier }
  | { readonly layer: 'limit'; readonly limit: LimitModifier }
  | { readonly layer: 'both'; readonly order: OrderModifier; readonly limit: LimitModifier };

/**
 * A query's modifiers as SQL writes them: DISTINCT, first, in its SELECT clause, then layers of ORDER BY and LIMIT,
 * each wrapping the text before it in parentheses, since the transformer appends a statement's modifiers to the
 * query's (`FinalizeSelectStatementInternalTrampoline`).
 */
interface Layering {
  readonly seen: boolean;
  readonly distinct: Nullable<DistinctModifier>;
  readonly closed: readonly Layer[];
  readonly open: Nullable<Layer>;
  readonly stray: Part;
}

const NO_LAYERS: Layering = { seen: false, distinct: absent, closed: [], open: absent, stray: NOTHING };

const ordered = (sofar: Layering, order: OrderModifier): Layering => {
  switch (sofar.open.present) {
    case 'no':
      return { ...sofar, open: present<Layer>({ layer: 'order', order }) };
    case 'yes':
      return { ...sofar, closed: [...sofar.closed, sofar.open.value], open: present<Layer>({ layer: 'order', order }) };
  }
};

const limitedAfter = (sofar: Layering, open: Layer, limit: LimitModifier): Layering => {
  switch (open.layer) {
    case 'order':
      return { ...sofar, open: present<Layer>({ layer: 'both', order: open.order, limit }) };
    case 'limit':
    case 'both':
      return { ...sofar, closed: [...sofar.closed, open], open: present<Layer>({ layer: 'limit', limit }) };
  }
};

const limited = (sofar: Layering, limit: LimitModifier): Layering => {
  switch (sofar.open.present) {
    case 'no':
      return { ...sofar, open: present<Layer>({ layer: 'limit', limit }) };
    case 'yes':
      return limitedAfter(sofar, sofar.open.value, limit);
  }
};

const layeringOf = (modifiers: readonly ResultModifier[], takesDistinct: boolean): Layering =>
  modifiers.reduce<Layering>((sofar, modifier) => {
    switch (modifier.type) {
      case 'DISTINCT_MODIFIER':
        return sofar.seen === false && takesDistinct === true
          ? { ...sofar, seen: true, distinct: present(modifier) }
          : {
              ...sofar,
              seen: true,
              stray: phrase(sofar.stray, missing('a DISTINCT modifier after ORDER BY or LIMIT, or on a set operation: SQL writes DISTINCT only in a SELECT clause')),
            };
      case 'ORDER_MODIFIER':
        return { ...ordered(sofar, modifier), seen: true };
      case 'LIMIT_MODIFIER':
        return { ...limited(sofar, modifier), seen: true };
    }
  }, NO_LAYERS);

const layersOf = (layering: Layering): readonly Layer[] => {
  switch (layering.open.present) {
    case 'no':
      return layering.closed;
    case 'yes':
      return [...layering.closed, layering.open.value];
  }
};

const orderByOf = (sources: RawSources, order: OrderModifier): Part =>
  order.orders.length === 0 ? missing('an ORDER BY of nothing') : phrase(' ORDER BY ', ordersOf(sources, order.orders));

const limitValueOf = (sources: RawSources, type: LimitValueType, limit: ParsedExpression): Part => {
  switch (type) {
    case 'ROW_COUNT':
      return phrase(' LIMIT ', wholeOf(sources, limit));
    case 'PERCENTAGE':
      return phrase(' LIMIT ', parenthesized(wholeOf(sources, limit)), '%');
  }
};

const offsetOf = (sources: RawSources, offset: Nullable<ParsedExpression>): Part => {
  switch (offset.present) {
    case 'no':
      return NOTHING;
    case 'yes':
      return phrase(' OFFSET ', wholeOf(sources, offset.value));
  }
};

/** LIMIT and OFFSET. The parser makes no modifier of neither (`VerifyLimitOffset`), and a percentage only of a limit. */
const limitOf = (sources: RawSources, modifier: LimitModifier): Part => {
  switch (modifier.limit.present) {
    case 'yes':
      return phrase(limitValueOf(sources, modifier.limit_type, modifier.limit.value), offsetOf(sources, modifier.offset));
    case 'no':
      return phrase(
        offsetOf(sources, modifier.offset),
        isAbsent(modifier.offset) ? missing('a LIMIT modifier with neither a limit nor an offset, which DuckDB makes of no text') : NOTHING,
        modifier.limit_type === 'PERCENTAGE' ? missing('a LIMIT by percentage with no limit') : NOTHING,
      );
  }
};

const layerOf = (sources: RawSources, layer: Layer): Part => {
  switch (layer.layer) {
    case 'order':
      return orderByOf(sources, layer.order);
    case 'limit':
      return limitOf(sources, layer.limit);
    case 'both':
      return phrase(orderByOf(sources, layer.order), limitOf(sources, layer.limit));
  }
};

/** The query's text with its layers of ORDER BY and LIMIT: the first written after it, each later one after it in parentheses. */
const modifiedOf = (sources: RawSources, core: Part, layers: readonly Layer[]): Part =>
  layers.reduce<{ readonly bare: boolean; readonly text: Part }>(
    (sofar, layer) => ({ bare: false, text: phrase(sofar.bare === true ? sofar.text : parenthesized(sofar.text), layerOf(sources, layer)) }),
    { bare: true, text: core },
  ).text;

const isRecursive = (node: QueryNode): boolean => {
  switch (node.type) {
    case 'RECURSIVE_CTE_NODE':
      return true;
    case 'SELECT_NODE':
    case 'SET_OPERATION_NODE':
      return false;
  }
};

/** Under WITH RECURSIVE the parser turns every UNION body into a recursive CTE node, whether it reads itself or not (`ToRecursiveCTE`). */
const TURNS_RECURSIVE: { readonly [T in SetOperationType]: boolean } = {
  NONE: false,
  UNION: true,
  EXCEPT: false,
  INTERSECT: false,
  UNION_BY_NAME: false,
};

const MATERIALIZED: { readonly [M in CTEMaterialize]: string } = {
  CTE_MATERIALIZE_DEFAULT: '',
  CTE_MATERIALIZE_ALWAYS: 'MATERIALIZED ',
  CTE_MATERIALIZE_NEVER: 'NOT MATERIALIZED ',
};

const sameText = (left: readonly string[], right: readonly string[]): boolean => JSON.stringify(left) === JSON.stringify(right);

/** A recursive CTE's body, `(left) UNION [ALL] (right)`; its name, columns and USING KEY are its entry's, which the parser copies to it. */
const recursiveBodyOf = (sources: RawSources, entry: Entry<CommonTableExpressionInfo>, node: RecursiveCTENode): Part =>
  phrase(
    withOf(sources, node.cte_map),
    parenthesized(nodeOf(sources, node.left)),
    node.union_all === true ? ' UNION ALL ' : ' UNION ',
    parenthesized(nodeOf(sources, node.right)),
    node.cte_name === entry.key &&
      sameText(node.aliases, entry.value.aliases) &&
      sameText(node.key_targets.map(writeParsedExpression), entry.value.key_targets.map(writeParsedExpression)) &&
      node.modifiers.length === 0
      ? NOTHING
      : missing("a recursive CTE node whose name, columns or USING KEY differ from its WITH entry's, or that has modifiers, which the parser drops or refuses"),
  );

const cteBodyOf = (sources: RawSources, entry: Entry<CommonTableExpressionInfo>, recursive: boolean): Part => {
  const node = entry.value.query_node;
  switch (node.type) {
    case 'RECURSIVE_CTE_NODE':
      return recursiveBodyOf(sources, entry, node);
    case 'SET_OPERATION_NODE':
      return phrase(
        nodeOf(sources, node),
        recursive === true && TURNS_RECURSIVE[node.setop_type] === true ? missing('a UNION body in a WITH RECURSIVE, which DuckDB makes a recursive CTE whether it reads itself or not') : NOTHING,
      );
    case 'SELECT_NODE':
      return nodeOf(sources, node);
  }
};

/** A select list item or USING KEY target: its expression, and its alias if it has one (`AliasedExpression`). */
const itemOf = (sources: RawSources, item: ParsedExpression): Part =>
  phrase(wholeOf(sources, item), item.alias === '' ? NOTHING : phrase(' AS ', nameOf(item.alias, 'an alias')));

const cteOf = (sources: RawSources, entry: Entry<CommonTableExpressionInfo>, recursive: boolean): Part =>
  phrase(
    nameOf(entry.key, 'a CTE name'),
    entry.value.aliases.length === 0 ? NOTHING : parenthesized(namesOf(entry.value.aliases, 'a CTE column name')),
    entry.value.key_targets.length === 0 ? NOTHING : phrase(' USING KEY (', joined(entry.value.key_targets.map((target) => itemOf(sources, target)), ', '), ')'),
    ' AS ',
    MATERIALIZED[entry.value.materialized],
    parenthesized(cteBodyOf(sources, entry, recursive)),
    entry.value.payload_aggregates.length === 0 ? NOTHING : missing("a CTE's payload aggregates, which no SQL text writes"),
  );

/** A WITH clause: RECURSIVE when an entry's body is a recursive CTE node, which only WITH RECURSIVE makes. */
const withOf = (sources: RawSources, ctes: CommonTableExpressionMap): Part => {
  const recursive = ctes.map.some((entry) => isRecursive(entry.value.query_node));
  return ctes.map.length === 0
    ? NOTHING
    : phrase(
        recursive === true ? 'WITH RECURSIVE ' : 'WITH ',
        joined(
          ctes.map.map((entry) => cteOf(sources, entry, recursive)),
          ', ',
        ),
        ' ',
        new Set(ctes.map.map((entry) => entry.key)).size === ctes.map.length ? NOTHING : missing('two CTEs of one WITH with one name, which DuckDB refuses'),
      );
};

const clauseOf = (sources: RawSources, keyword: string, member: Nullable<ParsedExpression>): Part => {
  switch (member.present) {
    case 'no':
      return NOTHING;
    case 'yes':
      return phrase(keyword, wholeOf(sources, member.value));
  }
};

const distinctOf = (sources: RawSources, distinct: Nullable<DistinctModifier>): Part => {
  switch (distinct.present) {
    case 'no':
      return NOTHING;
    case 'yes':
      return distinct.value.distinct_on_targets.length === 0 ? phrase('DISTINCT ') : phrase('DISTINCT ON (', wholesOf(sources, distinct.value.distinct_on_targets), ') ');
  }
};

/** The group expressions at the positions a grouping set names, in the order of the positions, by a fold that counts them. */
const chosenOf = (expressions: readonly ParsedExpression[], set: readonly number[]): readonly ParsedExpression[] => {
  const wanted: ReadonlySet<number> = new Set(set);
  return expressions.reduce<{ readonly at: number; readonly chosen: readonly ParsedExpression[] }>(
    (sofar, expression) => ({ at: sofar.at + 1, chosen: wanted.has(sofar.at) ? [...sofar.chosen, expression] : sofar.chosen }),
    { at: 0, chosen: [] },
  ).chosen;
};

/** A call to `row`, which the transformer recognizes by its lowercased name whatever qualifies it (`AddGroupByExpression`). */
const isRow = (node: FunctionExpression): boolean => {
  const named = namedOf(node.qualified_name.path);
  switch (named.named) {
    case 'no':
      return false;
    case 'yes':
      return named.name.toLowerCase() === 'row';
  }
};

/** A group expression the parser would not keep as one: `row(...)`, whose arguments it groups by instead, and `*`, which is GROUP BY ALL. */
const groupExpressionOf = (expression: ParsedExpression): Part => {
  const shape = shapeOf(expression);
  switch (shape.shape) {
    case 'function':
      return isRow(shape.node) ? missing("a row(...) group expression, which DuckDB's parser groups by as each of its arguments") : NOTHING;
    case 'star':
      return isPlainStar(expression) ? missing("a * group expression, which DuckDB's parser reads as GROUP BY ALL") : NOTHING;
    case 'column':
    case 'constant':
    case 'lambda':
    case 'subquery':
    case 'type':
    case 'other':
      return NOTHING;
  }
};

/**
 * GROUP BY, with grouping sets as positions in the group expressions (`TransformGroupByList`): `GROUP BY a, b` when
 * there is one set of them all, and GROUPING SETS otherwise. The parser numbers an expression where it first appears,
 * so a tree numbering its expressions otherwise comes back renumbered, with the same sets.
 */
const groupsOf = (sources: RawSources, expressions: readonly ParsedExpression[], sets: readonly (readonly number[])[]): Part => {
  const used: ReadonlySet<number> = new Set(sets.flat());
  const named = [...used].every((position) => Number.isSafeInteger(position) && position >= 0 && position < expressions.length) && used.size === expressions.length;
  return expressions.length === 0 && sets.length === 0
    ? NOTHING
    : phrase(
        ' GROUP BY ',
        sets.length === 1 && expressions.length > 0
          ? wholesOf(sources, expressions)
          : phrase(
              'GROUPING SETS (',
              joined(
                sets.map((set) => parenthesized(wholesOf(sources, chosenOf(expressions, set)))),
                ', ',
              ),
              ')',
            ),
        named === true ? NOTHING : missing('grouping sets naming a position with no group expression, or no set naming one that has, which SQL cannot write'),
        joined(expressions.map(groupExpressionOf), ''),
      );
};

const groupByOf = (sources: RawSources, node: SelectNode): Part => {
  switch (node.aggregate_handling) {
    case 'FORCE_AGGREGATES':
      return node.group_expressions.length === 0 && node.group_sets.length === 0 ? phrase(' GROUP BY ALL') : missing('GROUP BY ALL with group expressions, which it has none of');
    case 'NO_AGGREGATES_ALLOWED':
      return missing('NO_AGGREGATES_ALLOWED, which no SQL text writes');
    case 'STANDARD_HANDLING':
      return groupsOf(sources, node.group_expressions, node.group_sets);
  }
};

const STANDARD: { readonly [A in AggregateHandling]: boolean } = {
  STANDARD_HANDLING: true,
  NO_AGGREGATES_ALLOWED: false,
  FORCE_AGGREGATES: false,
};

/** VALUES, which the parser reads as SELECT * FROM a list named valueslist and nothing more (`TransformValuesClause`). */
const valuesOf = (sources: RawSources, node: SelectNode, list: ExpressionListRef, distinct: Nullable<DistinctModifier>): Part =>
  isAbsent(distinct) &&
  node.select_list.length === 1 &&
  node.select_list.every(isPlainStar) &&
  isAbsent(node.where_clause) &&
  isAbsent(node.having) &&
  isAbsent(node.qualify) &&
  node.group_expressions.length === 0 &&
  node.group_sets.length === 0 &&
  STANDARD[node.aggregate_handling] === true &&
  list.alias === 'valueslist' &&
  list.expected_names.length === 0 &&
  list.values.length > 0 &&
  list.values.every((row) => row.length > 0) &&
  new Set(list.values.map((row) => row.length)).size === 1
    ? phrase(
        'VALUES ',
        joined(
          list.values.map((row) => parenthesized(wholesOf(sources, row))),
          ', ',
        ),
      )
    : missing("a list of values that is not alone under SELECT * as valueslist, in rows of one length: SQL writes one only as VALUES (...), which DuckDB's parser reads as exactly that");

const selectClauseOf = (sources: RawSources, node: SelectNode, distinct: Nullable<DistinctModifier>): Part =>
  phrase(
    'SELECT ',
    distinctOf(sources, distinct),
    joined(
      node.select_list.map((item) => itemOf(sources, item)),
      ', ',
    ),
    fromOf(sources, node.from_table),
    clauseOf(sources, ' WHERE ', node.where_clause),
    groupByOf(sources, node),
    clauseOf(sources, ' HAVING ', node.having),
    clauseOf(sources, ' QUALIFY ', node.qualify),
  );

const coreOf = (sources: RawSources, node: SelectNode, distinct: Nullable<DistinctModifier>): Part => {
  switch (node.from_table.type) {
    case 'EXPRESSION_LIST':
      return valuesOf(sources, node, node.from_table, distinct);
    case 'BASE_TABLE':
    case 'EMPTY':
    case 'JOIN':
    case 'SUBQUERY':
    case 'TABLE_FUNCTION':
      return selectClauseOf(sources, node, distinct);
  }
};

const selectOf = (sources: RawSources, node: SelectNode): Part => {
  const layering = layeringOf(node.modifiers, true);
  return phrase(withOf(sources, node.cte_map), modifiedOf(sources, coreOf(sources, node, layering.distinct), layersOf(layering)), layering.stray);
};

/** Each set operation's keyword, without and with ALL, and whether the parser nests it two queries at a time. */
type SetOperation = { readonly setop: 'none' } | { readonly setop: 'some'; readonly distinct: string; readonly all: string; readonly binary: boolean };

const SET_OPERATIONS: { readonly [T in SetOperationType]: SetOperation } = {
  NONE: { setop: 'none' },
  UNION: { setop: 'some', distinct: ' UNION ', all: ' UNION ALL ', binary: false },
  EXCEPT: { setop: 'some', distinct: ' EXCEPT ', all: ' EXCEPT ALL ', binary: true },
  INTERSECT: { setop: 'some', distinct: ' INTERSECT ', all: ' INTERSECT ALL ', binary: true },
  UNION_BY_NAME: { setop: 'some', distinct: ' UNION BY NAME ', all: ' UNION ALL BY NAME ', binary: false },
};

/**
 * Queries joined by a set operation, each in parentheses. The parser merges a UNION of the same kind into the UNION
 * it is the first query of (`TransformSelectSetOpChain`), and nests EXCEPT and INTERSECT two at a time.
 */
const setCoreOf = (sources: RawSources, node: SetOperationNode): Part => {
  const operation = SET_OPERATIONS[node.setop_type];
  switch (operation.setop) {
    case 'none':
      return missing('a set operation of type NONE');
    case 'some':
      return phrase(
        joined(
          node.children.map((child) => parenthesized(nodeOf(sources, child))),
          node.setop_all === true ? operation.all : operation.distinct,
        ),
        node.children.length < 2 ? missing('a set operation of fewer than two queries') : NOTHING,
        operation.binary === true && node.children.length > 2 ? missing(`${node.setop_type} of more than two queries, which DuckDB's parser nests two at a time`) : NOTHING,
      );
  }
};

const setOperationOf = (sources: RawSources, node: SetOperationNode): Part => {
  const layering = layeringOf(node.modifiers, false);
  return phrase(withOf(sources, node.cte_map), modifiedOf(sources, setCoreOf(sources, node), layersOf(layering)), layering.stray);
};

const columnsOf = (columns: readonly string[]): Part => (columns.length === 0 ? NOTHING : parenthesized(namesOf(columns, 'a column alias')));

/** A table's alias and its column names, which SQL writes only after an alias. */
const aliasOf = (alias: string, columns: readonly string[]): Part => {
  if (alias === '') {
    return columns.length === 0 ? NOTHING : missing("column names with no table alias, which DuckDB's parser would read as a table function call");
  }
  return phrase(' AS ', nameOf(alias, 'a table alias'), columnsOf(columns));
};

/** SQL a caller wrote, which a tree reads under a one-part table name. */
type Raw = { readonly raw: 'no' } | { readonly raw: 'yes'; readonly name: string; readonly text: UnverifiedSql };

const rawNamed = (sources: RawSources, name: string): Raw => {
  const text = foundIn(sources, name);
  switch (text.found) {
    case 'no':
      return { raw: 'no' };
    case 'yes':
      return { raw: 'yes', name, text: text.value };
  }
};

/** The caller's SQL for a table read by a one-part name that `sources` holds; a qualified name is always a table. */
const rawOf = (sources: RawSources, path: readonly string[]): Raw => {
  const named = namedOf(path);
  switch (named.named) {
    case 'no':
      return { raw: 'no' };
    case 'yes':
      return named.qualifiers.length === 0 ? rawNamed(sources, named.name) : { raw: 'no' };
  }
};

/**
 * A table by name, or SQL a caller wrote in its place, in parentheses under the table's alias or name. A newline
 * closes the parentheses, so a line comment at the end of the caller's text comments out nothing after it.
 */
const baseTableOf = (sources: RawSources, ref: BaseTableRef): Part => {
  const raw = rawOf(sources, ref.qualified_name.path);
  switch (raw.raw) {
    case 'yes':
      return phrase('(', raw.text.sql, '\n) AS ', nameOf(ref.alias === '' ? raw.name : ref.alias, 'a table alias'), columnsOf(ref.column_name_alias));
    case 'no':
      return phrase(pathOf(ref.qualified_name.path, 'a table name'), aliasOf(ref.alias, ref.column_name_alias));
  }
};

const ORDINALITY: { readonly [O in OrdinalityType]: string } = {
  WITHOUT_ORDINALITY: '',
  WITH_ORDINALITY: ' WITH ORDINALITY',
};

/** A table function's call, which takes arguments and nothing else of a call's. */
const tableCallOf = (sources: RawSources, node: FunctionExpression): Part =>
  phrase(
    pathOf(node.qualified_name.path, 'a table function name'),
    parenthesized(joined(node.arguments.map((argument) => argumentOf(sources, argument)), ', ')),
    node.is_operator === false && node.distinct === false && isAbsent(node.filter) && node.order_bys.orders.length === 0 && node.export_state === false
      ? NOTHING
      : missing('a table function called as an operator, or with DISTINCT, FILTER, ORDER BY or EXPORT_STATE, none of which a table function takes'),
  );

const tableFunctionOf = (sources: RawSources, ref: TableFunctionRef): Part => {
  const shape = shapeOf(ref.function);
  switch (shape.shape) {
    case 'function':
      return phrase(tableCallOf(sources, shape.node), ORDINALITY[ref.with_ordinality], aliasOf(ref.alias, ref.column_name_alias));
    case 'column':
    case 'constant':
    case 'lambda':
    case 'star':
    case 'subquery':
    case 'type':
    case 'other':
      return missing('a table function that is not a function call');
  }
};

/** A table reference the grammar takes alone, with no join after it (`InnerTableRef`); a join goes in parentheses. */
const innerOf = (sources: RawSources, ref: TableRef): Part => {
  switch (ref.type) {
    case 'BASE_TABLE':
      return baseTableOf(sources, ref);
    case 'SUBQUERY':
      return phrase(parenthesized(statementOf(sources, ref.subquery)), aliasOf(ref.alias, ref.column_name_alias));
    case 'TABLE_FUNCTION':
      return tableFunctionOf(sources, ref);
    case 'JOIN':
      return parenthesized(joinOf(sources, ref));
    case 'EMPTY':
      return missing('an empty table reference among others: SQL writes one only as a SELECT with no FROM');
    case 'EXPRESSION_LIST':
      return missing("a list of values in a FROM clause: SQL writes one only as VALUES (...), which DuckDB's parser reads as SELECT * FROM it");
  }
};

/** A join's right side: one table reference, or a join in parentheses, which the transformer drops again (`TransformParensTableRef`). */
const joinRightOf = (sources: RawSources, ref: TableRef): Part => innerOf(sources, ref);

/** A join's kind as SQL writes it: by keyword, by `JOIN BY (TYPE name)`, which names any, or not at all. */
type JoinTypeText = { readonly join: 'keyword'; readonly keyword: string } | { readonly join: 'by-type'; readonly name: string } | { readonly join: 'none' };

const JOIN_TYPES: { readonly [T in JoinType]: JoinTypeText } = {
  INVALID: { join: 'none' },
  LEFT: { join: 'keyword', keyword: 'LEFT ' },
  RIGHT: { join: 'keyword', keyword: 'RIGHT ' },
  INNER: { join: 'keyword', keyword: '' },
  FULL: { join: 'keyword', keyword: 'FULL ' },
  SEMI: { join: 'keyword', keyword: 'SEMI ' },
  ANTI: { join: 'keyword', keyword: 'ANTI ' },
  MARK: { join: 'by-type', name: 'mark' },
  SINGLE: { join: 'by-type', name: 'single' },
  RIGHT_SEMI: { join: 'by-type', name: 'right_semi' },
  RIGHT_ANTI: { join: 'by-type', name: 'right_anti' },
};

/** A join type before NATURAL's or ASOF's JOIN, which takes only the keywords. */
const keywordOf = (join: JoinRef): Word => {
  const text = JOIN_TYPES[join.join_type];
  switch (text.join) {
    case 'keyword':
      return text.keyword;
    case 'by-type':
    case 'none':
      return missing(`a ${join.ref_type} join of type ${join.join_type}, where it takes only LEFT, RIGHT, FULL, SEMI, ANTI or INNER`);
  }
};

const regularOf = (join: JoinRef): Word => {
  const text = JOIN_TYPES[join.join_type];
  switch (text.join) {
    case 'keyword':
      return `${text.keyword}JOIN `;
    case 'by-type':
      return `JOIN BY (TYPE ${text.name}) `;
    case 'none':
      return missing('a join of type INVALID');
  }
};

/** ON or USING, one of which a regular or ASOF join must have. */
const qualifierOf = (sources: RawSources, join: JoinRef): Part => {
  switch (join.condition.present) {
    case 'yes':
      return phrase(' ON ', wholeOf(sources, join.condition.value), join.using_columns.length === 0 ? NOTHING : missing('a join with both ON and USING'));
    case 'no':
      return join.using_columns.length === 0 ? missing('a join with neither ON nor USING, one of which its syntax requires') : phrase(' USING (', namesOf(join.using_columns, 'a USING column'), ')');
  }
};

/** What a CROSS, NATURAL, POSITIONAL or NEAREST join's syntax takes none of. */
const qualifierless = (join: JoinRef): Part =>
  isAbsent(join.condition) && join.using_columns.length === 0 ? NOTHING : missing(`ON or USING on a ${join.ref_type} join, whose syntax takes neither`);

/** What only a NEAREST join has. */
const nearestless = (join: JoinRef): Part =>
  isAbsent(join.ranking_expression) && join.nearest_count === 1 && join.nearest_order_type === 'ASCENDING' && join.nearest_approx === false
    ? NOTHING
    : missing(`NEAREST BY on a ${join.ref_type} join`);

const innerOnly = (join: JoinRef): Part => (join.join_type === 'INNER' ? NOTHING : missing(`a ${join.join_type} ${join.ref_type} join, which SQL writes only as INNER`));

const NEAREST_METRICS: { readonly [T in OrderType]: Word } = {
  INVALID: missing('a NEAREST join ordered INVALID'),
  ORDER_DEFAULT: missing('a NEAREST join with no order, where it takes DISTANCE or SIMILARITY'),
  ASCENDING: 'DISTANCE',
  DESCENDING: 'SIMILARITY',
};

const nearestTypeOf = (join: JoinRef): Word => {
  switch (join.join_type) {
    case 'INNER':
      return '';
    case 'LEFT':
      return 'LEFT ';
    case 'INVALID':
    case 'RIGHT':
    case 'FULL':
    case 'SEMI':
    case 'ANTI':
    case 'MARK':
    case 'SINGLE':
    case 'RIGHT_SEMI':
    case 'RIGHT_ANTI':
      return missing(`a NEAREST join of type ${join.join_type}, where it takes only INNER or LEFT`);
  }
};

const rankingOf = (sources: RawSources, ranking: Nullable<ParsedExpression>): Part => {
  switch (ranking.present) {
    case 'yes':
      return wholeOf(sources, ranking.value);
    case 'no':
      return missing('a NEAREST join with nothing to rank by');
  }
};

/** `[LEFT] JOIN t [APPROX] NEAREST [n] BY DISTANCE|SIMILARITY e` (`BuildNearestJoin`), whose count defaults to 1. */
const nearestOf = (sources: RawSources, join: JoinRef): Part =>
  phrase(
    ' ',
    nearestTypeOf(join),
    'JOIN ',
    joinRightOf(sources, join.right),
    join.nearest_approx === true ? ' APPROX' : '',
    ' NEAREST ',
    Number.isSafeInteger(join.nearest_count) && join.nearest_count >= 1
      ? join.nearest_count === 1
        ? ''
        : `${join.nearest_count} `
      : missing(`a NEAREST count of ${join.nearest_count}, where DuckDB takes a positive whole number`),
    'BY ',
    NEAREST_METRICS[join.nearest_order_type],
    ' ',
    rankingOf(sources, join.ranking_expression),
    qualifierless(join),
  );

const joinTailOf = (sources: RawSources, join: JoinRef): Part => {
  switch (join.ref_type) {
    case 'CROSS':
      return phrase(' CROSS JOIN ', joinRightOf(sources, join.right), innerOnly(join), qualifierless(join), nearestless(join));
    case 'POSITIONAL':
      return phrase(' POSITIONAL JOIN ', joinRightOf(sources, join.right), innerOnly(join), qualifierless(join), nearestless(join));
    case 'NATURAL':
      return phrase(' NATURAL ', keywordOf(join), 'JOIN ', joinRightOf(sources, join.right), qualifierless(join), nearestless(join));
    case 'REGULAR':
      return phrase(' ', regularOf(join), joinRightOf(sources, join.right), qualifierOf(sources, join), nearestless(join));
    case 'ASOF':
      return phrase(' ASOF ', keywordOf(join), 'JOIN ', joinRightOf(sources, join.right), qualifierOf(sources, join), nearestless(join));
    case 'NEAREST':
      return nearestOf(sources, join);
    case 'DEPENDENT':
      return missing('a DEPENDENT join, which DuckDB makes only while binding');
  }
};

/** A join, its left side written first: the grammar folds joins from the left (`FinalizeTableRefTrampoline`). */
const joinOf = (sources: RawSources, join: JoinRef): Part =>
  phrase(
    tableOf(sources, join.left),
    joinTailOf(sources, join),
    join.alias === '' ? NOTHING : missing("an alias on a join, which DuckDB's parser reads as a subquery around the join"),
  );

/** A table reference with the joins after it (`TableRef`). A comma join here is written CROSS JOIN, which DuckDB treats alike. */
const tableOf = (sources: RawSources, ref: TableRef): Part => {
  switch (ref.type) {
    case 'JOIN':
      return joinOf(sources, ref);
    case 'BASE_TABLE':
    case 'EMPTY':
    case 'EXPRESSION_LIST':
    case 'SUBQUERY':
    case 'TABLE_FUNCTION':
      return innerOf(sources, ref);
  }
};

/** A FROM list, whose commas the transformer folds from the left into implicit CROSS joins (`TransformFromClause`). */
const fromListOf = (sources: RawSources, ref: TableRef): Part => {
  switch (ref.type) {
    case 'JOIN':
      return ref.is_implicit === true && ref.ref_type === 'CROSS'
        ? phrase(fromListOf(sources, ref.left), ', ', tableOf(sources, ref.right), innerOnly(ref), qualifierless(ref), nearestless(ref), ref.alias === '' ? NOTHING : missing("an alias on a join, which DuckDB's parser reads as a subquery around the join"))
        : tableOf(sources, ref);
    case 'BASE_TABLE':
    case 'EMPTY':
    case 'EXPRESSION_LIST':
    case 'SUBQUERY':
    case 'TABLE_FUNCTION':
      return tableOf(sources, ref);
  }
};

/** A FROM clause, or none for the empty table a SELECT without one reads (`TransformSelectFromClause`). */
const fromOf = (sources: RawSources, ref: TableRef): Part => {
  switch (ref.type) {
    case 'EMPTY':
      return ref.alias === '' ? NOTHING : missing('an empty FROM with an alias');
    case 'BASE_TABLE':
    case 'EXPRESSION_LIST':
    case 'JOIN':
    case 'SUBQUERY':
    case 'TABLE_FUNCTION':
      return phrase(' FROM ', fromListOf(sources, ref));
  }
};
