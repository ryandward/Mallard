/**
 * Loading a CSV file parses it once: DuckDB reads every row to type each column, the rows go into a table
 * with those types, and every query reads the table. Each refusal comes back as an outcome of its own. The
 * files are written for the test, small, into a directory of its own.
 */
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, onTestFinished } from 'vitest';
import { ascending, groupBy, orderBy } from '../src/ast/relation.ts';
import { expect as expectColumns } from '../src/node/describe.ts';
import { loadCsv } from '../src/node/load.ts';
import { column } from '../src/types/column.ts';
import { andThen, issuesOf, map, valuesOf } from '../src/types/result.ts';
import { withEngine } from './harness/engine.ts';
import { outcomeOf } from './harness/outcome.ts';

/** A column of 30,000 integers, then `abc`: past the 20,480 rows DuckDB samples by default. */
const DRIFT = `n\n${'1\n'.repeat(30_000)}abc\n`;

/** `a,b`, then a row whose second field is two bytes that are not UTF-8. */
const NOT_UTF8 = new Uint8Array([0x61, 0x2c, 0x62, 0x0a, 0x31, 0x2c, 0xff, 0xfe, 0x0a]);

describe('loading a CSV file', () => {
  it('types each column from every row, reads the rows from the table, and names what it refuses', async () => {
    const directory = await mkdtemp(join(tmpdir(), 'mallard-load-'));
    onTestFinished(() => rm(directory, { recursive: true }));
    const drift = join(directory, 'drift.csv');
    const notUtf8 = join(directory, 'not-utf8.csv');
    await writeFile(drift, DRIFT);
    await writeFile(notUtf8, NOT_UTF8);
    const found = await withEngine(async (connection) => {
      const loaded = await loadCsv(connection, drift, { first: 'main', rest: ['drift'] });
      const query = map(
        andThen(loaded, (described) => expectColumns(described, { n: column('VARCHAR', 'nullable') })),
        (rows) => orderBy(groupBy(rows, (c) => ({ n: c('n') }), (g) => ({ n: g.key('n'), rows: g.count() })), (c) => ({ first: ascending(c('n'), 'nulls-last'), rest: [] })),
      );
      const outcomes = await Promise.all(valuesOf(query).map((ordered) => outcomeOf(connection, ordered, (result) => ({ n: result.column('n'), rows: result.column('rows') }))));
      return {
        columns: valuesOf(loaded).flatMap((described) => described.columns),
        outcomes,
        again: issuesOf(await loadCsv(connection, drift, { first: 'main', rest: ['drift'] })).map((issue) => issue.issue),
        noSchema: issuesOf(await loadCsv(connection, drift, { first: 'nowhere', rest: ['drift'] })).map((issue) => issue.issue),
        missing: issuesOf(await loadCsv(connection, join(directory, 'missing.csv'), { first: 'main', rest: ['missing'] })).map((issue) => issue.issue),
        notUtf8: issuesOf(await loadCsv(connection, notUtf8, { first: 'main', rest: ['not_utf8'] })).map((issue) => issue.issue),
      };
    });
    expect(found).toEqual({
      columns: [{ name: 'n', type: { type: 'scalar', kind: 'VARCHAR' }, nullability: 'nullable' }],
      outcomes: [{ ran: 'ok', rows: 2, columns: { n: { result: 'ok', value: ['1', 'abc'] }, rows: { result: 'ok', value: [30_000n, 1n] } } }],
      again: ['name-refused'],
      noSchema: ['name-refused'],
      missing: ['unreadable-file'],
      notUtf8: ['malformed-file'],
    });
  });
});
