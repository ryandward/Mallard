/**
 * DuckDB 2.0's function overload resolution, as a rule over Mallard's generated function and cast tables.
 * Every part cites the source at tag v2.0.0 it mirrors; `test/drift/resolution.drift.ts` checks the rule
 * against the engine.
 *
 * DuckDB prices each overload (`FunctionOverloads::Cost`, src/function/function_binder.cpp, lines 83-205):
 * an overload the arguments cannot fill, or whose parameters some argument cannot reach by an implicit cast,
 * does not match; one that matches costs the sum of its arguments' implicit casts. The cheapest overload
 * wins, and two or more at the lowest cost are refused as ambiguous (`Candidates` and `Select`, lines
 * 207-303). A cast's cost is `CastFunctionSet::ImplicitCastCost` (src/function/cast/cast_function_set.cpp,
 * lines 214-242): the cost of a cast an extension registered, or else `CastRules::ImplicitCast`
 * (src/function/cast_rules.cpp, lines 389-644). The chosen overload's templates are then bound from its
 * arguments (`ResolveTemplateTypes`, function_binder.cpp, lines 1150-1327), and its return type follows.
 *
 * What the rule covers: arguments of every scalar kind, `NULL` and `VARIANT` included, against every
 * parameter form the catalog declares (scalar kinds, `JSON`, `ANY`, templates, `DECIMAL`, lists, arrays,
 * maps, structs, tuples, unions and the rest). What it does not cover: arguments of nested or parameterized
 * types (lists, arrays, maps, structs, unions, enums, a `DECIMAL` with a width), whose casts recurse into
 * their children (cast_rules.cpp, lines 446-587), whose templates bind through their children
 * (function_binder.cpp, lines 1221-1276), and whose cost to `JSON` comes from casts registered for them by
 * shape (extension/json/json_functions/json_create.cpp, lines 1597-1630); and return types a bind callback
 * decides, which the rule names as such instead of guessing.
 *
 * What happens after the overload is chosen is the function's own code, which the catalog does not report:
 * a bind or resolve-types callback can refuse the call, or change even a complete declared return type
 * (`struct_position` types a call on a NULL struct as NULL, src/function/scalar/struct/struct_contains.cpp,
 * lines 237-241), and a scalar function with default NULL handling folds a call with a NULL constant
 * argument into a NULL of its declared return type, before its templates are bound (function_binder.cpp,
 * lines 922-944). The rule states what the signature determines. Arguments are positional and unnamed:
 * named arguments, and the names `struct_pack` captures from its arguments' aliases (lines 348-398), are
 * not modeled.
 */
import { IMPLICIT_COSTS } from './casts.generated.ts';
import { SCALAR_KINDS, SCALAR_SQL, type ScalarKind } from './catalog.generated.ts';
import { all, andThen, failed, gather, map, ok, type Result } from './result.ts';

// --------------------------------------------------------------------------------------------------------
// Types and overloads as the catalog declares them
// --------------------------------------------------------------------------------------------------------

/** The nested types a signature names without their parameters; only a bind callback completes them. */
export const UNPARAMETERIZED = ['ARRAY', 'LIST', 'MAP', 'STRUCT', 'TUPLE', 'UNION'] as const;
export type Unparameterized = (typeof UNPARAMETERIZED)[number];

/** The other types a signature names. None has an arm of its own in `TargetTypeCost`. */
export const OTHER_TYPES = ['GEOMETRY', 'INVALID', 'LAMBDA', 'TYPE'] as const;
export type OtherType = (typeof OTHER_TYPES)[number];

/** An array's size: a number of elements, or `ANY`, which an array of every size matches. */
export type ArraySize = { readonly size: 'fixed'; readonly count: number } | { readonly size: 'any' };

/** A struct's field: its name as DuckDB writes it (quoted where it must be), and its type. */
export interface Field {
  readonly name: string;
  readonly type: Declared;
}

/**
 * A type as a signature declares it. `ANY` carries the cost DuckDB charges for reaching it
 * (`AnyType::GetCastScore`, src/common/types.cpp, lines 1957-1964), which the catalog does not write.
 */
export type Declared =
  | { readonly declared: 'kind'; readonly kind: ScalarKind }
  | { readonly declared: 'json' }
  | { readonly declared: 'any'; readonly score: number }
  | { readonly declared: 'template'; readonly name: string }
  | { readonly declared: 'decimal' }
  | { readonly declared: 'list'; readonly child: Declared }
  | { readonly declared: 'array'; readonly child: Declared; readonly size: ArraySize }
  | { readonly declared: 'map'; readonly key: Declared; readonly value: Declared }
  | { readonly declared: 'struct'; readonly fields: readonly Field[] }
  | { readonly declared: 'tuple'; readonly items: readonly Declared[] }
  | { readonly declared: 'unparameterized'; readonly id: Unparameterized }
  | { readonly declared: 'other'; readonly id: OtherType };

/**
 * What an overload does with arguments past its parameters: refuses them; takes them as `*args`, each
 * reaching the variadic type; or takes only named ones as `**kwargs`, so a positional extra is refused
 * (function_binder.cpp, lines 132-135).
 */
export type Variadic =
  | { readonly variadic: 'none' }
  | { readonly variadic: 'positional'; readonly type: Declared }
  | { readonly variadic: 'keyword'; readonly type: Declared };

/**
 * One overload: its text as the generated table writes it, the positional parameters a call must fill, those
 * after them that have a default value, its variadic parameter, and its declared return type.
 */
export interface Overload {
  readonly text: string;
  readonly required: readonly Declared[];
  readonly defaulted: readonly Declared[];
  readonly variadic: Variadic;
  readonly returns: Declared;
}

// --------------------------------------------------------------------------------------------------------
// What `duckdb_functions()` does not report
// --------------------------------------------------------------------------------------------------------

/**
 * Facts about an overload that DuckDB's catalog does not write, so the generated table cannot hold them:
 * `duckdb_functions()` lists every non-variadic parameter's type without saying which have a default
 * value, reports a `**kwargs` parameter in the same `varargs` column as `*args`, and renders every `ANY`
 * alike whatever it costs (src/function/table/system/duckdb_functions.cpp, lines 143-150 and 175-184).
 */
export type Unreported =
  | { readonly fact: 'defaults'; readonly count: number }
  | { readonly fact: 'keyword-variadic' }
  | { readonly fact: 'any-score'; readonly score: number };

/** An unreported fact, the overloads of one function it holds for, and where DuckDB's source states it. */
export interface Amendment {
  readonly function: string;
  readonly overloads: RegExp;
  readonly fact: Unreported;
  readonly source: string;
}

/** Every unreported fact about a scalar, aggregate or window function's overloads at v2.0.0. */
export const AMENDMENTS: readonly Amendment[] = [
  {
    function: 'to_base',
    overloads: /^BIGINT; INTEGER; INTEGER -> VARCHAR$/u,
    fact: { fact: 'defaults', count: 1 },
    source: 'extension/core_functions/scalar/string/to_base.cpp:52 (min_length defaults to 0)',
  },
  {
    function: 'reservoir_quantile',
    overloads: /^[^;]+; DOUBLE; INTEGER -> /u,
    fact: { fact: 'defaults', count: 2 },
    source: 'extension/core_functions/aggregate/holistic/reservoir_quantile.cpp:423, 442, 463 and 465 (a scalar quantile and the sample size have defaults)',
  },
  {
    function: 'reservoir_quantile',
    overloads: /^[^;]+; DOUBLE\[\]; INTEGER -> /u,
    fact: { fact: 'defaults', count: 1 },
    source: 'extension/core_functions/aggregate/holistic/reservoir_quantile.cpp:435, 447, 461 and 465 (a list of quantiles has none; the sample size does)',
  },
  {
    function: 'json_serialize_plan',
    overloads: /^VARCHAR; BOOLEAN; BOOLEAN; BOOLEAN; BOOLEAN; BOOLEAN -> JSON$/u,
    fact: { fact: 'defaults', count: 5 },
    source: 'extension/json/json_functions/json_serialize_plan.cpp:203-207',
  },
  {
    function: 'json_serialize_sql',
    overloads: /^VARCHAR; BOOLEAN; BOOLEAN; BOOLEAN; BOOLEAN -> JSON$/u,
    fact: { fact: 'defaults', count: 4 },
    source: 'extension/json/json_functions/json_serialize_sql.cpp:157-160',
  },
  {
    function: 'lag',
    overloads: /^T; BIGINT; ANY -> T$/u,
    fact: { fact: 'defaults', count: 2 },
    source: 'src/function/window/window_value_function.cpp:591-592 (offset defaults to 1, default to NULL)',
  },
  {
    function: 'lead',
    overloads: /^T; BIGINT; ANY -> T$/u,
    fact: { fact: 'defaults', count: 2 },
    source: 'src/function/window/window_value_function.cpp:591-592 (offset defaults to 1, default to NULL)',
  },
  {
    function: 'struct_insert',
    overloads: /^ANY; \.\.\.ANY -> STRUCT$/u,
    fact: { fact: 'keyword-variadic' },
    source: 'extension/core_functions/scalar/struct/struct_insert.cpp:116',
  },
  {
    function: 'struct_update',
    overloads: /^ANY; \.\.\.ANY -> STRUCT$/u,
    fact: { fact: 'keyword-variadic' },
    source: 'extension/core_functions/scalar/struct/struct_update.cpp:163',
  },
  {
    function: 'union_value',
    overloads: /^\.\.\.ANY -> UNION$/u,
    fact: { fact: 'keyword-variadic' },
    source: 'extension/core_functions/scalar/union/union_value.cpp:64',
  },
  {
    function: 'write_log',
    overloads: /^VARCHAR; \.\.\.ANY -> ANY$/u,
    fact: { fact: 'keyword-variadic' },
    source: 'src/function/scalar/system/write_log.cpp:175',
  },
  {
    function: 'struct_pack',
    overloads: /^\.\.\.ANY -> STRUCT$/u,
    fact: { fact: 'keyword-variadic' },
    source:
      'src/function/scalar/struct/struct_pack.cpp:102-103: it names a positional argument by its alias (function_binder.cpp:369-390), and a cast has none, so a positional one is refused',
  },
  {
    function: 'equi_width_bins',
    overloads: /^ANY; ANY; BIGINT; BOOLEAN -> ANY\[\]$/u,
    fact: { fact: 'any-score', score: 150 },
    source: 'extension/core_functions/scalar/generic/binning.cpp:514',
  },
];

// --------------------------------------------------------------------------------------------------------
// Parsing the generated text, once, at this boundary
// --------------------------------------------------------------------------------------------------------

/**
 * Why a signature's text did not parse: text that is not what the grammar expects there, or a pattern of
 * this module that does not capture a group it names, or captures none.
 */
export type Unparsed =
  | { readonly unparsed: 'text'; readonly text: string; readonly expected: string }
  | { readonly unparsed: 'group'; readonly pattern: string; readonly group: string }
  | { readonly unparsed: 'groups'; readonly pattern: string };

const unparsedText = (text: string, expected: string): Unparsed => ({ unparsed: 'text', text, expected });

/** A value read from the front of a text, and the text after it. */
interface Parsed<T> {
  readonly value: T;
  readonly rest: string;
}

/** A pattern matched against a text: the match, or none. */
type Found = { readonly found: 'yes'; readonly match: RegExpExecArray } | { readonly found: 'no' };

const findIn = (text: string, pattern: RegExp): Found => {
  const match = pattern.exec(text);
  return match === null ? { found: 'no' } : { found: 'yes', match };
};

/** A named group of a match: its text, no such group, or a match that has no named groups at all. */
type Group = { readonly group: 'found'; readonly text: string } | { readonly group: 'missing' } | { readonly group: 'no-groups' };

const groupIn = (groups: { readonly [name: string]: string }, name: string): Group => {
  const text = groups[name];
  return text === undefined ? { group: 'missing' } : { group: 'found', text };
};

const groupOf = (match: RegExpExecArray, name: string): Group => {
  const groups = match.groups;
  return groups === undefined ? { group: 'no-groups' } : groupIn(groups, name);
};

/** A named group's text. Every pattern here names the groups it reads, so a missing one is this module's defect, reported as such. */
const textOf = (match: RegExpExecArray, pattern: RegExp, name: string): Result<string, Unparsed> => {
  const group = groupOf(match, name);
  switch (group.group) {
    case 'found':
      return ok(group.text);
    case 'missing':
      return failed({ unparsed: 'group', pattern: pattern.source, group: name });
    case 'no-groups':
      return failed({ unparsed: 'groups', pattern: pattern.source });
  }
};

/** The text after a fixed opening, or what was expected there. */
const after = (text: string, pattern: RegExp, expected: string): Result<string, Unparsed> => {
  const found = findIn(text, pattern);
  switch (found.found) {
    case 'no':
      return failed(unparsedText(text, expected));
    case 'yes':
      return textOf(found.match, pattern, 'rest');
  }
};

/** `ANY`'s cost when a function declares none of its own (types.cpp, lines 1957-1964). */
export const ANY_SCORE = 5;

/** A name a signature can write for a type that takes no parameters, with the type it names. */
interface NamedType {
  readonly name: string;
  readonly declared: Declared;
}

const NAMED: readonly NamedType[] = [
  ...SCALAR_KINDS.map((kind): NamedType => ({ name: SCALAR_SQL[kind], declared: { declared: 'kind', kind } })),
  { name: 'JSON', declared: { declared: 'json' } },
  { name: 'ANY', declared: { declared: 'any', score: ANY_SCORE } },
  { name: 'DECIMAL', declared: { declared: 'decimal' } },
  ...UNPARAMETERIZED.map((id): NamedType => ({ name: id, declared: { declared: 'unparameterized', id } })),
  ...OTHER_TYPES.map((id): NamedType => ({ name: id, declared: { declared: 'other', id } })),
];

const BY_NAME: ReadonlyMap<string, Declared> = new Map(NAMED.map((entry) => [entry.name, entry.declared]));

/** The type a name names, or no type: the name pattern only matches names this table holds. */
type Named = { readonly named: 'yes'; readonly declared: Declared } | { readonly named: 'no' };

const namedBy = (name: string): Named => {
  const declared = BY_NAME.get(name);
  return declared === undefined ? { named: 'no' } : { named: 'yes', declared };
};

/** What may follow a type's name: the end, a suffix, a separator or a closing parenthesis. */
const BOUNDARY = '(?=$|[\\[,); ])';

/** A name, longest first, so `TIMESTAMP WITH TIME ZONE` is not read as `TIMESTAMP`. */
const NAME = new RegExp(
  `^(?<name>${NAMED.map((entry) => entry.name)
    .toSorted((left, right) => right.length - left.length)
    .map((name) => RegExp.escape(name))
    .join('|')})${BOUNDARY}(?<rest>.*)$`,
  'su',
);

/** A template: DuckDB writes one by its name alone (`T`, `K`, `V`). */
const TEMPLATE = new RegExp(`^(?<name>[A-Z])${BOUNDARY}(?<rest>.*)$`, 'su');
const SUFFIX = /^\[(?<size>[0-9]*|ANY)\](?<rest>.*)$/su;
const FIELD_NAME = /^(?<name>"(?:[^"]|"")*"|[A-Za-z_][A-Za-z_0-9]*) (?<rest>.*)$/su;
const MAP_OPEN = /^MAP\((?<rest>.*)$/su;
const STRUCT_OPEN = /^STRUCT\((?<rest>.*)$/su;
const TUPLE_OPEN = /^TUPLE\((?<rest>.*)$/su;
const CLOSE = /^\)(?<rest>.*)$/su;
const COMMA = /^, (?<rest>.*)$/su;
const VARIADIC_PART = /^\.\.\.(?<type>.+)$/su;

const namedType = (match: RegExpExecArray): Result<Parsed<Declared>, Unparsed> =>
  andThen(textOf(match, NAME, 'name'), (name) =>
    andThen(textOf(match, NAME, 'rest'), (rest): Result<Parsed<Declared>, Unparsed> => {
      const named = namedBy(name);
      switch (named.named) {
        case 'yes':
          return ok({ value: named.declared, rest });
        case 'no':
          return failed(unparsedText(name, 'a type name'));
      }
    }),
  );

const templateType = (match: RegExpExecArray): Result<Parsed<Declared>, Unparsed> =>
  andThen(textOf(match, TEMPLATE, 'name'), (name) => map(textOf(match, TEMPLATE, 'rest'), (rest): Parsed<Declared> => ({ value: { declared: 'template', name }, rest })));

/** Items separated by `, ` up to a closing parenthesis, each read by `item`. */
const itemsUntilClose = <T>(text: string, item: (text: string) => Result<Parsed<T>, Unparsed>): Result<Parsed<readonly T[]>, Unparsed> =>
  andThen(item(text), (first) => {
    const close = findIn(first.rest, CLOSE);
    switch (close.found) {
      case 'yes':
        return map(textOf(close.match, CLOSE, 'rest'), (rest): Parsed<readonly T[]> => ({ value: [first.value], rest }));
      case 'no':
        return andThen(after(first.rest, COMMA, '", " or ")"'), (next) =>
          map(itemsUntilClose(next, item), (others): Parsed<readonly T[]> => ({ value: [first.value, ...others.value], rest: others.rest })),
        );
    }
  });

const fieldOf = (text: string): Result<Parsed<Field>, Unparsed> => {
  const found = findIn(text, FIELD_NAME);
  switch (found.found) {
    case 'no':
      return failed(unparsedText(text, 'a field name'));
    case 'yes':
      return andThen(textOf(found.match, FIELD_NAME, 'name'), (name) =>
        andThen(textOf(found.match, FIELD_NAME, 'rest'), (rest) => map(parseType(rest), (type): Parsed<Field> => ({ value: { name, type: type.value }, rest: type.rest }))),
      );
  }
};

const mapType = (text: string): Result<Parsed<Declared>, Unparsed> =>
  andThen(parseType(text), (key) =>
    andThen(after(key.rest, COMMA, '", "'), (next) =>
      andThen(parseType(next), (value) =>
        map(after(value.rest, CLOSE, '")"'), (rest): Parsed<Declared> => ({ value: { declared: 'map', key: key.value, value: value.value }, rest })),
      ),
    ),
  );

const structType = (text: string): Result<Parsed<Declared>, Unparsed> =>
  map(itemsUntilClose(text, fieldOf), (fields): Parsed<Declared> => ({ value: { declared: 'struct', fields: fields.value }, rest: fields.rest }));

const tupleType = (text: string): Result<Parsed<Declared>, Unparsed> =>
  map(itemsUntilClose(text, parseType), (items): Parsed<Declared> => ({ value: { declared: 'tuple', items: items.value }, rest: items.rest }));

/** One form a type can open with: the pattern that recognizes it, and how the rest of it is read. */
interface Form {
  readonly pattern: RegExp;
  readonly read: (match: RegExpExecArray) => Result<Parsed<Declared>, Unparsed>;
}

/** The forms in the order they are tried: a constructor with parameters before a name, which needs a boundary after it. */
const FORMS: readonly Form[] = [
  { pattern: MAP_OPEN, read: (match) => andThen(textOf(match, MAP_OPEN, 'rest'), mapType) },
  { pattern: STRUCT_OPEN, read: (match) => andThen(textOf(match, STRUCT_OPEN, 'rest'), structType) },
  { pattern: TUPLE_OPEN, read: (match) => andThen(textOf(match, TUPLE_OPEN, 'rest'), tupleType) },
  { pattern: NAME, read: namedType },
  { pattern: TEMPLATE, read: templateType },
];

/** A form that matched the text, with its match. */
interface Opening {
  readonly form: Form;
  readonly match: RegExpExecArray;
}

const openingOf = (text: string, form: Form): readonly Opening[] => {
  const found = findIn(text, form.pattern);
  switch (found.found) {
    case 'yes':
      return [{ form, match: found.match }];
    case 'no':
      return [];
  }
};

/** A type without its suffixes: a constructor with parameters, a name, or a template. */
const parsePrimary = (text: string): Result<Parsed<Declared>, Unparsed> => {
  const opening = gather(FORMS.flatMap((form) => openingOf(text, form)));
  switch (opening.gathered) {
    case 'none':
      return failed(unparsedText(text, 'a type'));
    case 'some':
      return opening.items.first.form.read(opening.items.first.match);
  }
};

const sizeOf = (size: string): ArraySize => (size === 'ANY' ? { size: 'any' } : { size: 'fixed', count: Number(size) });

/** Each `[]` makes a list of what precedes it, and each `[N]` or `[ANY]` an array. */
const withSuffixes = (parsed: Parsed<Declared>): Result<Parsed<Declared>, Unparsed> => {
  const suffix = findIn(parsed.rest, SUFFIX);
  switch (suffix.found) {
    case 'no':
      return ok(parsed);
    case 'yes':
      return andThen(textOf(suffix.match, SUFFIX, 'size'), (size) =>
        andThen(textOf(suffix.match, SUFFIX, 'rest'), (rest) =>
          withSuffixes({
            value: size === '' ? { declared: 'list', child: parsed.value } : { declared: 'array', child: parsed.value, size: sizeOf(size) },
            rest,
          }),
        ),
      );
  }
};

/** A type read from the front of a text. */
const parseType = (text: string): Result<Parsed<Declared>, Unparsed> => andThen(parsePrimary(text), withSuffixes);

/** A type that is the whole of a text. */
export const parseDeclared = (text: string): Result<Declared, Unparsed> =>
  andThen(parseType(text), (parsed) => (parsed.rest === '' ? ok(parsed.value) : failed(unparsedText(parsed.rest, 'the end of the type'))));

/** One parameter as the table writes it: a fixed one, or the variadic one, written `...type`. */
type Part = { readonly part: 'fixed'; readonly type: Declared } | { readonly part: 'variadic'; readonly type: Declared };

const partOf = (text: string): Result<Part, Unparsed> => {
  const variadic = findIn(text, VARIADIC_PART);
  switch (variadic.found) {
    case 'yes':
      return andThen(textOf(variadic.match, VARIADIC_PART, 'type'), (type) => map(parseDeclared(type), (declared): Part => ({ part: 'variadic', type: declared })));
    case 'no':
      return map(parseDeclared(text), (declared): Part => ({ part: 'fixed', type: declared }));
  }
};

/** The fixed parameters and the variadic one, which the generator writes last. */
interface Parameters {
  readonly fixed: readonly Declared[];
  readonly variadic: Variadic;
}

const parametersOf = (parts: readonly Part[], text: string): Result<Parameters, Unparsed> =>
  parts.reduce<Result<Parameters, Unparsed>>(
    (sofar, part) =>
      andThen(sofar, (parameters): Result<Parameters, Unparsed> => {
        switch (parameters.variadic.variadic) {
          case 'positional':
          case 'keyword':
            return failed(unparsedText(text, 'the variadic parameter last'));
          case 'none':
            switch (part.part) {
              case 'fixed':
                return ok({ fixed: [...parameters.fixed, part.type], variadic: parameters.variadic });
              case 'variadic':
                return ok({ fixed: parameters.fixed, variadic: { variadic: 'positional', type: part.type } });
            }
        }
      }),
    ok({ fixed: [], variadic: { variadic: 'none' } }),
  );

const NO_PARAMETERS = /^-> (?<returns>.+)$/su;
const WITH_PARAMETERS = /^(?<takes>.+) -> (?<returns>.+)$/su;

const overloadFrom = (text: string, takes: readonly string[], returns: string): Result<Overload, Unparsed> =>
  andThen(
    andThen(all(takes.map(partOf)), (parts) => parametersOf(parts, text)),
    (parameters) => map(parseDeclared(returns), (declared): Overload => ({ text, required: parameters.fixed, defaulted: [], variadic: parameters.variadic, returns: declared })),
  );

/** An overload as the generated table writes it: `takes -> gives`, parameters separated by `; `. */
export const parseOverload = (text: string): Result<Overload, Unparsed> => {
  const bare = findIn(text, NO_PARAMETERS);
  switch (bare.found) {
    case 'yes':
      return andThen(textOf(bare.match, NO_PARAMETERS, 'returns'), (returns) => overloadFrom(text, [], returns));
    case 'no':
      return parseWithParameters(text);
  }
};

const parseWithParameters = (text: string): Result<Overload, Unparsed> => {
  const full = findIn(text, WITH_PARAMETERS);
  switch (full.found) {
    case 'yes':
      return andThen(textOf(full.match, WITH_PARAMETERS, 'takes'), (takes) =>
        andThen(textOf(full.match, WITH_PARAMETERS, 'returns'), (returns) => overloadFrom(text, takes.split('; '), returns)),
      );
    case 'no':
      return failed(unparsedText(text, 'takes -> gives'));
  }
};

/** The parameters, the last `count` of them marked as having a default value. */
const withDefaults = (overload: Overload, count: number): Overload => {
  const split = overload.required.reduceRight<{ readonly required: readonly Declared[]; readonly defaulted: readonly Declared[] }>(
    (sofar, parameter) =>
      sofar.defaulted.length < count ? { required: sofar.required, defaulted: [parameter, ...sofar.defaulted] } : { required: [parameter, ...sofar.required], defaulted: sofar.defaulted },
    { required: [], defaulted: overload.defaulted },
  );
  return { ...overload, required: split.required, defaulted: split.defaulted };
};

/** A declared type with every `ANY` in it costing `score`. */
const scored = (declared: Declared, score: number): Declared => {
  switch (declared.declared) {
    case 'any':
      return { declared: 'any', score };
    case 'list':
      return { declared: 'list', child: scored(declared.child, score) };
    case 'kind':
    case 'json':
    case 'template':
    case 'decimal':
    case 'array':
    case 'map':
    case 'struct':
    case 'tuple':
    case 'unparameterized':
    case 'other':
      return declared;
  }
};

/** An overload whose variadic parameter takes named arguments only. */
const keywordVariadic = (overload: Overload): Overload => {
  switch (overload.variadic.variadic) {
    case 'none':
    case 'keyword':
      return overload;
    case 'positional':
      return { ...overload, variadic: { variadic: 'keyword', type: overload.variadic.type } };
  }
};

const amendedBy = (overload: Overload, fact: Unreported): Overload => {
  switch (fact.fact) {
    case 'defaults':
      return withDefaults(overload, fact.count);
    case 'keyword-variadic':
      return keywordVariadic(overload);
    case 'any-score':
      return {
        ...overload,
        required: overload.required.map((parameter) => scored(parameter, fact.score)),
        defaulted: overload.defaulted.map((parameter) => scored(parameter, fact.score)),
      };
  }
};

/** The amendments that hold for an overload of a function. */
export const amendmentsFor = (name: string, text: string): readonly Amendment[] =>
  AMENDMENTS.filter((amendment) => amendment.function === name && amendment.overloads.test(text));

/** A function's overloads, parsed from the generated table's text, with the facts its catalog does not report. */
export const overloadsOf = (name: string, texts: readonly string[]): Result<readonly Overload[], Unparsed> =>
  map(all(texts.map(parseOverload)), (overloads) =>
    overloads.map((overload) => amendmentsFor(name, overload.text).reduce((sofar, amendment) => amendedBy(sofar, amendment.fact), overload)),
  );

/** An array's size as DuckDB writes it between the brackets. */
const sizeText = (size: ArraySize): string => {
  switch (size.size) {
    case 'any':
      return 'ANY';
    case 'fixed':
      return String(size.count);
  }
};

/** A declared type written as DuckDB's `LogicalType::ToString` writes it, which is what `typeof` returns. */
export const render = (declared: Declared): string => {
  switch (declared.declared) {
    case 'kind':
      return SCALAR_SQL[declared.kind];
    case 'json':
      return 'JSON';
    case 'any':
      return 'ANY';
    case 'template':
      return declared.name;
    case 'decimal':
      return 'DECIMAL';
    case 'list':
      return `${render(declared.child)}[]`;
    case 'array':
      return `${render(declared.child)}[${sizeText(declared.size)}]`;
    case 'map':
      return `MAP(${render(declared.key)}, ${render(declared.value)})`;
    case 'struct':
      return `STRUCT(${declared.fields.map((field) => `${field.name} ${render(field.type)}`).join(', ')})`;
    case 'tuple':
      return `TUPLE(${declared.items.map(render).join(', ')})`;
    case 'unparameterized':
    case 'other':
      return declared.id;
  }
};

// --------------------------------------------------------------------------------------------------------
// What an implicit cast costs
// --------------------------------------------------------------------------------------------------------

/** What passing an argument to a parameter costs: an implicit cast at a cost, or no implicit cast at all. */
export type Cast = { readonly cast: 'implicit'; readonly cost: number } | { readonly cast: 'none' };

/** `TargetTypeCost` (cast_rules.cpp, lines 9-52) for the types that are not scalar kinds. */
export const TARGET_COSTS = {
  /** `DECIMAL`, lines 19-20. */
  decimal: 105,
  /** `STRUCT`, `TUPLE`, `MAP`, `LIST`, `UNION` and `ARRAY`, lines 37-43. */
  nested: 160,
  /** A template: anything casts to one, at a cost meant to lose to every other cast, lines 46-48. */
  template: 1_000_000,
  /** Every type without an arm of its own, lines 49-50. */
  other: 110,
} as const;

/** `NULL` to a template costs 5, so a template is preferred for a `NULL` (cast_rules.cpp, lines 390-393). */
export const NULL_TO_TEMPLATE = 5;

/** The kinds whose per-source rule casts to `DECIMAL` (cast_rules.cpp, lines 54-231). */
const TO_DECIMAL: readonly ScalarKind[] = ['TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'UTINYINT', 'USMALLINT', 'UINTEGER', 'UBIGINT', 'HUGEINT', 'UHUGEINT'];

const implicit = (cost: number): Cast => ({ cast: 'implicit', cost });

/** DuckDB's own encoding of a cast's cost, where -1 is no implicit cast. */
const costOrRefused = (cast: Cast): number => {
  switch (cast.cast) {
    case 'implicit':
      return cast.cost;
    case 'none':
      return -1;
  }
};

/** Whether `casts.generated.ts` lists a pair of kinds: the cost it lists, or no entry. */
type Listed = { readonly listed: 'yes'; readonly cost: number } | { readonly listed: 'no' };

const listedCost = (from: ScalarKind, to: ScalarKind): Listed => {
  const row: { readonly [to: string]: number } = IMPLICIT_COSTS[from];
  const cost = row[to];
  return cost === undefined ? { listed: 'no' } : { listed: 'yes', cost };
};

/**
 * Between two scalar kinds, the cost `casts.generated.ts` lists, which its generator checked pair by pair
 * against `can_cast_implicitly`. The table lists exactly the pairs that cast implicitly, so a pair it does
 * not list has no implicit cast.
 */
export const kindCast = (from: ScalarKind, to: ScalarKind): Cast => {
  const listed = listedCost(from, to);
  switch (listed.listed) {
    case 'yes':
      return implicit(listed.cost);
    case 'no':
      return { cast: 'none' };
  }
};

/**
 * To `JSON`, the JSON extension registers its casts, and a registered cast's cost wins over the rules
 * (cast_function_set.cpp, lines 220-225): `VARCHAR` costs one more than `NULL` to a `STRUCT`
 * (json_functions.cpp, lines 407-412) and `NULL` one more than `NULL` to `VARCHAR` (lines 414-418). Every
 * other type of `LogicalType::AllTypes()` costs one less than its own cast to `VARCHAR`, and nothing less
 * than 0 (json_create.cpp, lines 1597-1630), so a kind that does not cast to `VARCHAR` costs 0. `VARIANT`'s
 * cast is registered for the bare type id, but a `VARIANT` value's type carries its children
 * (`LogicalType::VARIANT`, types.cpp, lines 2037-2040), so the registered map's lookup misses it and the rules
 * refuse a cast that changes the alias (cast_rules.cpp, lines 436-445).
 */
const jsonCast = (from: ScalarKind): Cast =>
  from === 'NULL'
    ? implicit(costOrRefused(kindCast('NULL', 'VARCHAR')) + 1)
    : from === 'VARCHAR'
      ? implicit(TARGET_COSTS.nested + 1)
      : from === 'VARIANT'
        ? { cast: 'none' }
        : implicit(Math.max(costOrRefused(kindCast(from, 'VARCHAR')) - 1, 0));

/** A `NULL` casts to every type at its `TargetTypeCost`, and `VARIANT` to every type but a union (cast_rules.cpp, lines 313-315, 394-397 and 593-596). */
const castFromNullOrVariant = (from: ScalarKind, cost: number): Cast => (from === 'NULL' || from === 'VARIANT' ? implicit(cost) : { cast: 'none' });

/**
 * What passing an argument of a scalar kind to a parameter costs: `CastFunctionSet::ImplicitCastCost`
 * (cast_function_set.cpp, lines 214-242), whose only registered casts between these types are ICU's, at the
 * cost of the rules they mirror (extension/icu/icu-timezone.cpp, lines 274-277 and 435-438), and the JSON
 * extension's.
 */
export const castCost = (from: ScalarKind, to: Declared): Cast => {
  switch (to.declared) {
    case 'kind':
      return kindCast(from, to.kind);
    case 'json':
      return jsonCast(from);
    case 'any':
      return implicit(to.score);
    case 'template':
      return implicit(from === 'NULL' ? NULL_TO_TEMPLATE : TARGET_COSTS.template);
    case 'decimal':
      return TO_DECIMAL.includes(from) ? implicit(TARGET_COSTS.decimal) : castFromNullOrVariant(from, TARGET_COSTS.decimal);
    case 'list':
    case 'array':
    case 'map':
    case 'struct':
    case 'tuple':
      return castFromNullOrVariant(from, TARGET_COSTS.nested);
    case 'unparameterized':
      // VARIANT to a union is a union-member cast, which needs the union's members (cast_rules.cpp, lines 369-373)
      return to.id === 'UNION' ? (from === 'NULL' ? implicit(TARGET_COSTS.nested) : { cast: 'none' }) : castFromNullOrVariant(from, TARGET_COSTS.nested);
    case 'other':
      return castFromNullOrVariant(from, TARGET_COSTS.other);
  }
};

// --------------------------------------------------------------------------------------------------------
// Choosing the overload
// --------------------------------------------------------------------------------------------------------

/** An argument and the parameter it fills. */
export interface Pair {
  readonly argument: ScalarKind;
  readonly parameter: Declared;
}

/** The arguments paired with the parameters they fill, or no pairing, when there are more than the overload takes by position. */
type Pairing = { readonly paired: 'yes'; readonly pairs: readonly Pair[] } | { readonly paired: 'no' };

const prepend = (pair: Pair, rest: Pairing): Pairing => {
  switch (rest.paired) {
    case 'yes':
      return { paired: 'yes', pairs: [pair, ...rest.pairs] };
    case 'no':
      return rest;
  }
};

/** Pairs arguments with parameters in order, extras with the `*args` type (function_binder.cpp, line 146). */
const pairUp = (argumentKinds: readonly ScalarKind[], parameters: readonly Declared[], variadic: Variadic): Pairing => {
  const nextArgument = gather(argumentKinds);
  switch (nextArgument.gathered) {
    case 'none':
      return { paired: 'yes', pairs: [] };
    case 'some': {
      const nextParameter = gather(parameters);
      switch (nextParameter.gathered) {
        case 'some':
          return prepend({ argument: nextArgument.items.first, parameter: nextParameter.items.first }, pairUp(nextArgument.items.rest, nextParameter.items.rest, variadic));
        case 'none':
          switch (variadic.variadic) {
            case 'positional':
              return prepend({ argument: nextArgument.items.first, parameter: variadic.type }, pairUp(nextArgument.items.rest, [], variadic));
            case 'keyword':
            case 'none':
              return { paired: 'no' };
          }
      }
    }
  }
};

/** An overload that matches, its arguments' pairing, and what it costs. */
interface Priced {
  readonly overload: Overload;
  readonly pairs: readonly Pair[];
  readonly cost: number;
}

/** Two casts' costs added, or no implicit cast where either has none. */
const added = (sofar: Cast, cast: Cast): Cast => {
  switch (sofar.cast) {
    case 'none':
      return sofar;
    case 'implicit':
      switch (cast.cast) {
        case 'none':
          return cast;
        case 'implicit':
          return implicit(sofar.cost + cast.cost);
      }
  }
};

const summed = (pairs: readonly Pair[]): Cast => pairs.reduce<Cast>((sofar, pair) => added(sofar, castCost(pair.argument, pair.parameter)), implicit(0));

/**
 * The overload's cost for these arguments (function_binder.cpp, lines 83-205): every parameter without a
 * default must be filled (lines 101-125), arguments past the positional parameters need `*args` (lines
 * 127-135), and the costs of the arguments' casts add up, any impossible cast refusing the overload (lines
 * 137-156). Named arguments, which Mallard does not pass, take no part.
 */
const priced = (overload: Overload, argumentKinds: readonly ScalarKind[]): readonly Priced[] => {
  const pairing: Pairing = argumentKinds.length < overload.required.length ? { paired: 'no' } : pairUp(argumentKinds, [...overload.required, ...overload.defaulted], overload.variadic);
  switch (pairing.paired) {
    case 'no':
      return [];
    case 'yes': {
      const cost = summed(pairing.pairs);
      switch (cost.cast) {
        case 'none':
          return [];
        case 'implicit':
          return [{ overload, pairs: pairing.pairs, cost: cost.cost }];
      }
    }
  }
};

// --------------------------------------------------------------------------------------------------------
// Templates
// --------------------------------------------------------------------------------------------------------

/** What each template is bound to so far. */
type Bindings = ReadonlyMap<string, ScalarKind>;

/** The names of the templates a declared type contains. */
const templatesIn = (declared: Declared): readonly string[] => {
  switch (declared.declared) {
    case 'template':
      return [declared.name];
    case 'list':
    case 'array':
      return templatesIn(declared.child);
    case 'map':
      return [...templatesIn(declared.key), ...templatesIn(declared.value)];
    case 'struct':
      return declared.fields.flatMap((field) => templatesIn(field.type));
    case 'tuple':
      return declared.items.flatMap(templatesIn);
    case 'kind':
    case 'json':
    case 'any':
    case 'decimal':
    case 'unparameterized':
    case 'other':
      return [];
  }
};

/** The `LogicalTypeId` of each numeric kind, whose order `CombineNumericTypes` uses (src/include/duckdb/common/types.hpp, lines 196-264). */
const NUMERIC_IDS: ReadonlyMap<ScalarKind, number> = new Map([
  ['TINYINT', 11],
  ['SMALLINT', 12],
  ['INTEGER', 13],
  ['BIGINT', 14],
  ['FLOAT', 22],
  ['DOUBLE', 23],
  ['UTINYINT', 28],
  ['USMALLINT', 29],
  ['UINTEGER', 30],
  ['UBIGINT', 31],
  ['UHUGEINT', 49],
  ['HUGEINT', 50],
]);

/** The integral kinds (`LogicalType::IsIntegral`, types.cpp, lines 720-736). */
const INTEGRAL: readonly ScalarKind[] = ['TINYINT', 'SMALLINT', 'INTEGER', 'BIGINT', 'UTINYINT', 'USMALLINT', 'UINTEGER', 'UBIGINT', 'HUGEINT', 'UHUGEINT'];

/** Two kinds unified into one, or no kind both reach. */
export type Unified = { readonly unified: 'yes'; readonly kind: ScalarKind } | { readonly unified: 'no' };

/** A numeric kind's type id, or none for a kind that is not numeric (`LogicalType::IsNumeric`, types.cpp, lines 780-799). */
type NumericId = { readonly numeric: 'yes'; readonly id: number } | { readonly numeric: 'no' };

const numericId = (kind: ScalarKind): NumericId => {
  const id = NUMERIC_IDS.get(kind);
  return id === undefined ? { numeric: 'no' } : { numeric: 'yes', id };
};

/**
 * `CombineNumericTypes` (types.cpp, lines 1008-1039), reached only by two numeric kinds neither of which
 * casts implicitly to the other: a signed and an unsigned integer, or `HUGEINT` and `UHUGEINT`. The kinds
 * are ordered by type id, the smaller on the left.
 */
const combineNumeric = (left: ScalarKind, leftId: number, right: ScalarKind, rightId: number): ScalarKind =>
  leftId > rightId
    ? combineNumeric(right, rightId, left, leftId)
    : left === 'BIGINT' || right === 'UBIGINT'
      ? 'HUGEINT'
      : left === 'INTEGER' || right === 'UINTEGER'
        ? 'BIGINT'
        : left === 'SMALLINT' || right === 'USMALLINT'
          ? 'INTEGER'
          : left === 'TINYINT' || right === 'UTINYINT'
            ? 'SMALLINT'
            : 'DOUBLE';

/** A `BOOLEAN` and an integral kind unify as the integral kind (types.cpp, lines 1153-1160). */
const unifyBoolean = (left: ScalarKind, right: ScalarKind): Unified =>
  left === 'BOOLEAN' && INTEGRAL.includes(right)
    ? { unified: 'yes', kind: right }
    : right === 'BOOLEAN' && INTEGRAL.includes(left)
      ? { unified: 'yes', kind: left }
      : { unified: 'no' };

/** The fallbacks after neither kind casts implicitly to the other (types.cpp, lines 1148-1161). */
const unifyByFallback = (left: ScalarKind, right: ScalarKind): Unified => {
  const leftId = numericId(left);
  const rightId = numericId(right);
  switch (leftId.numeric) {
    case 'no':
      return unifyBoolean(left, right);
    case 'yes':
      switch (rightId.numeric) {
        case 'no':
          return unifyBoolean(left, right);
        case 'yes':
          return { unified: 'yes', kind: combineNumeric(left, leftId.id, right, rightId.id) };
      }
  }
};

/**
 * `LogicalType::TryGetMaxLogicalType` for two scalar kinds (types.cpp, lines 1121-1166): the first matching
 * combine rule (src/function/combine_types_rules.cpp, lines 353-371) prefers `VARIANT` (lines 304-308) and
 * takes the other kind over a `NULL` (lines 284-293); equal kinds stay; otherwise the kind the other casts to
 * more cheaply wins (`TryCombineViaImplicitCast`, types.cpp, lines 1080-1119), and then the fallbacks.
 */
export const unify = (left: ScalarKind, right: ScalarKind): Unified => {
  const leftToRight = costOrRefused(kindCast(left, right));
  const rightToLeft = costOrRefused(kindCast(right, left));
  return left === right
    ? { unified: 'yes', kind: left }
    : left === 'VARIANT' || right === 'VARIANT'
      ? { unified: 'yes', kind: 'VARIANT' }
      : left === 'NULL' || right === 'NULL'
        ? { unified: 'yes', kind: left === 'NULL' ? right : left }
        : leftToRight >= 0 && (leftToRight < rightToLeft || rightToLeft < 0)
          ? { unified: 'yes', kind: right }
          : rightToLeft >= 0
            ? { unified: 'yes', kind: left }
            : unifyByFallback(left, right);
};

/** Templates bound, or the template whose arguments no kind unifies. */
type Inferred = { readonly inferred: 'yes'; readonly bindings: Bindings } | { readonly inferred: 'conflict'; readonly template: string };

/** What a template is bound to, or that it is not bound yet. */
type Bound = { readonly bound: 'yes'; readonly kind: ScalarKind } | { readonly bound: 'no' };

const boundOf = (bindings: Bindings, template: string): Bound => {
  const kind = bindings.get(template);
  return kind === undefined ? { bound: 'no' } : { bound: 'yes', kind };
};

/** Whether a template is not bound yet. */
const unboundIn = (bindings: Bindings, template: string): boolean => {
  const bound = boundOf(bindings, template);
  switch (bound.bound) {
    case 'no':
      return true;
    case 'yes':
      return false;
  }
};

const bind = (bindings: Bindings, template: string, kind: ScalarKind): Bindings => new Map([...bindings, [template, kind]]);

/** Binds a template to an argument's kind, or unifies it with the kind it is bound to (function_binder.cpp, lines 1176-1219). */
const bindTemplate = (bindings: Bindings, template: string, argument: ScalarKind): Inferred => {
  const bound = boundOf(bindings, template);
  switch (bound.bound) {
    case 'no':
      return { inferred: 'yes', bindings: bind(bindings, template, argument) };
    case 'yes': {
      const unified = unify(bound.kind, argument);
      switch (unified.unified) {
        case 'yes':
          return { inferred: 'yes', bindings: bind(bindings, template, unified.kind) };
        case 'no':
          return { inferred: 'conflict', template };
      }
    }
  }
};

/**
 * `InferTemplateType` for an argument of a scalar kind (function_binder.cpp, lines 1150-1277): a `NULL`
 * binds every template of its parameter not yet bound to `NULL` (lines 1153-1174); a template parameter binds
 * or unifies (lines 1176-1219); a nested parameter learns nothing from an argument that is not nested (lines
 * 1221-1226).
 */
const infer = (bindings: Bindings, pair: Pair): Inferred =>
  pair.argument === 'NULL'
    ? {
        inferred: 'yes',
        bindings: templatesIn(pair.parameter)
          .filter((template) => unboundIn(bindings, template))
          .reduce((sofar, template) => bind(sofar, template, 'NULL'), bindings),
      }
    : inferFromKind(bindings, pair.parameter, pair.argument);

/** What an argument that is not `NULL` binds: a template parameter's template, and nothing in any other parameter. */
const inferFromKind = (bindings: Bindings, parameter: Declared, argument: ScalarKind): Inferred => {
  switch (parameter.declared) {
    case 'template':
      return bindTemplate(bindings, parameter.name, argument);
    case 'kind':
    case 'json':
    case 'any':
    case 'decimal':
    case 'list':
    case 'array':
    case 'map':
    case 'struct':
    case 'tuple':
    case 'unparameterized':
    case 'other':
      return { inferred: 'yes', bindings };
  }
};

/** Every template of the parameters, bound from the arguments in order (`ResolveTemplateTypes`, function_binder.cpp, lines 1300-1327). */
const inferAll = (pairs: readonly Pair[]): Inferred =>
  pairs.reduce<Inferred>(
    (sofar, pair) => {
      switch (sofar.inferred) {
        case 'yes':
          return templatesIn(pair.parameter).length === 0 ? sofar : infer(sofar.bindings, pair);
        case 'conflict':
          return sofar;
      }
    },
    { inferred: 'yes', bindings: new Map() },
  );

/** A template replaced by its kind where it is bound. */
const substituteTemplate = (declared: Declared, bound: Bound): Declared => {
  switch (bound.bound) {
    case 'yes':
      return { declared: 'kind', kind: bound.kind };
    case 'no':
      return declared;
  }
};

/** A declared type with every bound template replaced by its kind (`SubstituteTemplateType`, function_binder.cpp, lines 1279-1298). */
const substitute = (declared: Declared, bindings: Bindings): Declared => {
  switch (declared.declared) {
    case 'template':
      return substituteTemplate(declared, boundOf(bindings, declared.name));
    case 'list':
      return { declared: 'list', child: substitute(declared.child, bindings) };
    case 'array':
      return { declared: 'array', child: substitute(declared.child, bindings), size: declared.size };
    case 'map':
      return { declared: 'map', key: substitute(declared.key, bindings), value: substitute(declared.value, bindings) };
    case 'struct':
      return { declared: 'struct', fields: declared.fields.map((field) => ({ name: field.name, type: substitute(field.type, bindings) })) };
    case 'tuple':
      return { declared: 'tuple', items: declared.items.map((item) => substitute(item, bindings)) };
    case 'kind':
    case 'json':
    case 'any':
    case 'decimal':
    case 'unparameterized':
    case 'other':
      return declared;
  }
};

/**
 * Whether a type is complete (`LogicalType::IsComplete`, types.cpp, lines 823-869): no `ANY`, template or
 * `INVALID` in it, and no nested type or `DECIMAL` without its parameters.
 */
export const isComplete = (declared: Declared): boolean => {
  switch (declared.declared) {
    case 'kind':
    case 'json':
      return true;
    case 'any':
    case 'template':
    case 'decimal':
    case 'unparameterized':
      return false;
    case 'other':
      return declared.id !== 'INVALID';
    case 'list':
    case 'array':
      return isComplete(declared.child);
    case 'map':
      return isComplete(declared.key) && isComplete(declared.value);
    case 'struct':
      return declared.fields.every((field) => isComplete(field.type));
    case 'tuple':
      return declared.items.every(isComplete);
  }
};

// --------------------------------------------------------------------------------------------------------
// The rule
// --------------------------------------------------------------------------------------------------------

/**
 * The bound overload's return type: one its signature determines, a fixed type or templates its arguments
 * bind; or one its bind callback decides, because the declared type is incomplete without templates (`ANY`,
 * a `DECIMAL` without its width, a nested type without its parameters).
 */
export type Returns = { readonly returns: 'type'; readonly type: Declared } | { readonly returns: 'callback'; readonly declared: Declared };

/**
 * What DuckDB does with a call: binds one overload, or refuses it because no overload matches, because two
 * or more tie at the lowest cost (function_binder.cpp, lines 257-303), because two arguments bind one
 * template to kinds that do not unify (lines 1202-1218), or because a template is left unbound
 * (`VerifyTemplateType`, lines 1329-1346, called at lines 1557-1560, 1582, 1670 and 1768).
 */
export type Resolution =
  | { readonly resolution: 'binds'; readonly overload: Overload; readonly cost: number; readonly returns: Returns }
  | { readonly resolution: 'no-match' }
  | { readonly resolution: 'ambiguous'; readonly cost: number; readonly candidates: readonly Overload[] }
  | { readonly resolution: 'template-conflict'; readonly overload: Overload; readonly template: string }
  | { readonly resolution: 'unresolved-template'; readonly overload: Overload; readonly template: string };

/** The bound overload's templates and return type. */
const bound = (chosen: Priced): Resolution => {
  const inferred = inferAll(chosen.pairs);
  switch (inferred.inferred) {
    case 'conflict':
      return { resolution: 'template-conflict', overload: chosen.overload, template: inferred.template };
    case 'yes': {
      const unbound = gather(
        [...chosen.pairs.map((pair) => pair.parameter), chosen.overload.returns]
          .flatMap(templatesIn)
          .filter((template) => unboundIn(inferred.bindings, template)),
      );
      const returns = substitute(chosen.overload.returns, inferred.bindings);
      switch (unbound.gathered) {
        case 'some':
          return { resolution: 'unresolved-template', overload: chosen.overload, template: unbound.items.first };
        case 'none':
          return {
            resolution: 'binds',
            overload: chosen.overload,
            cost: chosen.cost,
            returns: isComplete(returns) ? { returns: 'type', type: returns } : { returns: 'callback', declared: returns },
          };
      }
    }
  }
};

/** The overload DuckDB binds for arguments of these kinds, passed by position, and its return type, or why it refuses the call. */
export const resolve = (overloads: readonly Overload[], argumentKinds: readonly ScalarKind[]): Resolution => {
  const matching = overloads.flatMap((overload) => priced(overload, argumentKinds));
  const lowest = Math.min(...matching.map((match) => match.cost));
  const cheapest = gather(matching.filter((match) => match.cost === lowest));
  switch (cheapest.gathered) {
    case 'none':
      return { resolution: 'no-match' };
    case 'some':
      return cheapest.items.rest.length === 0
        ? bound(cheapest.items.first)
        : { resolution: 'ambiguous', cost: lowest, candidates: [cheapest.items.first, ...cheapest.items.rest].map((match) => match.overload) };
  }
};
