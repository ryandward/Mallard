/**
 * `mallard/unsafe`: the one door for SQL text. `unverified` wraps text a caller wrote, with the reason the
 * caller gives for writing it, as a source with no schema. It becomes a typed relation only the way any
 * outside source does: `describe` asks DuckDB what it returns, and `expect` checks the columns the caller
 * states against that. The check is of the result's shape; it cannot make the text safe to run.
 */
import { UnverifiedSql, type Origin } from './ast/relation.ts';

/** SQL a caller wrote, and why. Nothing checks the text; it is written into queries as it is. */
export const unverified = (sql: string, reason: string): Origin => ({ origin: 'unverified', text: new UnverifiedSql(sql, reason) });
