/**
 * The generated SQL AST, held to the live engine. Each case of the corpus (`harness/sql_ast_corpus.ts`) is a tree
 * built from the generated types and the SQL text DuckDB parses to that tree. The JSON the generated writer writes for
 * the tree must be exactly what `json_serialize_sql(sql, skip_default := true)` writes for the text, positions aside.
 * And DuckDB must read the writer's JSON back to the same tree: `json_deserialize_sql` turns it into SQL text, and
 * `json_serialize_sql` must write that text's tree as exactly the same JSON, except where DuckDB's own `ToString`
 * changes the tree, which a case states with the reason. The generator, run again, must print exactly the committed
 * module.
 */
import { readFile } from 'node:fs/promises';
import type { DuckDBConnection } from '@duckdb/node-api';
import { describe, expect, it } from 'vitest';
import { sqlAstModule } from '../scripts/sql_ast.ts';
import { inOrder, withEngine } from './harness/engine.ts';
import { answer, CASES, comparable, PARSED, statements, type Case } from './harness/sql_ast_corpus.ts';

const REPRINTED = 'SELECT json_serialize_sql(json_deserialize_sql($1::JSON), skip_default := true) AS answer';

/** What a case comes to: the JSON DuckDB writes for its text, and for the text DuckDB reprints its tree as. */
interface Outcome {
  readonly name: string;
  readonly parsed: string;
  readonly reprinted: string;
}

const reprinted = (connection: DuckDBConnection, each: Case): Promise<string> => {
  switch (each.reprint.reprint) {
    case 'same':
      return answer(connection, REPRINTED, statements(each.statement)).then(comparable);
    case 'differs':
      return Promise.resolve(`not compared: ${each.reprint.why}`);
  }
};

const outcomeOf = async (connection: DuckDBConnection, each: Case): Promise<Outcome> => ({
  name: each.name,
  parsed: comparable(await answer(connection, PARSED, each.sql)),
  reprinted: await reprinted(connection, each),
});

/** What a case must come to: the writer's JSON, each time DuckDB is asked. */
const expected = (each: Case): Outcome => {
  const written = comparable(statements(each.statement));
  switch (each.reprint.reprint) {
    case 'same':
      return { name: each.name, parsed: written, reprinted: written };
    case 'differs':
      return { name: each.name, parsed: written, reprinted: `not compared: ${each.reprint.why}` };
  }
};

describe('the generated SQL AST', () => {
  it("writes exactly the JSON DuckDB writes for each tree's SQL, and DuckDB reads it back to the same tree", async () => {
    const outcomes = await withEngine((connection) => inOrder(CASES, (each) => outcomeOf(connection, each)));
    expect(outcomes).toEqual(CASES.map(expected));
  });

  it('is what DuckDB v2.0.0 says, exactly as committed', async () => {
    expect(await readFile(new URL('../src/emit/sql_ast.generated.ts', import.meta.url), 'utf8')).toEqual(await sqlAstModule());
  });
});
