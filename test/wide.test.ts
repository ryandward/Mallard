/**
 * A schema's type stays workable at the pan-cancer file's width: a table of 20,532 columns, declared
 * statically, and a query over three of them, compile with no diagnostic, in seconds. Schema types are
 * mapped types over the caller's record, never recursive tuples, so their cost grows with the columns read.
 * At that width the column names are still exact: a name one past the last gene is refused.
 */
import { describe, expect, it } from 'vitest';
import { typecheck, type Snippet } from './harness/typecheck.ts';

const DIGITS: readonly string[] = [...'0123456789'];

/** Every five-digit string, in order: `00000` to `99999`. */
const FIVE_DIGITS: readonly string[] = DIGITS.flatMap((a) => DIGITS.flatMap((b) => DIGITS.flatMap((c) => DIGITS.flatMap((d) => DIGITS.map((e) => `${a}${b}${c}${d}${e}`)))));

/** The pan-cancer file's genes, as DuckDB names them: `gene_0` to `gene_20530`. */
const GENES: readonly string[] = FIVE_DIGITS.map(Number)
  .filter((gene) => gene < 20_531)
  .map((gene) => `gene_${gene}`);

/** The pan-cancer table declared column by column, then a query over it that reads `last` as the named gene. */
const wide = (name: string, last: string): Snippet => ({
  name,
  source: [
    "import { column, compile, double, gt, select, table, where } from 'mallard';",
    "const samples = table({ first: 'main', rest: ['pan_cancer'] }, {",
    "  column00000: column('VARCHAR', 'nullable'),",
    ...GENES.map((gene) => `  ${gene}: column('DOUBLE', 'nullable'),`),
    '});',
    `export const compiled = compile(select(where(samples, (c) => gt(c('gene_17'), double(1))), (c) => ({ sample: c('column00000'), gene_17: c('gene_17'), last: c('${last}') })));`,
  ].join('\n'),
});

describe('a schema of 20,532 columns', () => {
  it('type-checks, with a query over it, in seconds, and still refuses a column it does not have', () => {
    const started = performance.now();
    const checked = typecheck([wide('wide', 'gene_20530'), wide('wide-unknown-column', 'gene_20531')]);
    const seconds = (performance.now() - started) / 1000;
    expect({
      genes: GENES.length,
      checked: checked.checked === 'ok' ? checked.snippets.map((snippet) => ({ name: snippet.name, codes: snippet.codes })) : checked.issues,
      fast: seconds < 60,
    }).toEqual({
      genes: 20_531,
      checked: [
        { name: 'wide', codes: [] },
        { name: 'wide-unknown-column', codes: [2345] },
      ],
      fast: true,
    });
  });
});
