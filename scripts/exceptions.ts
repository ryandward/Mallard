/**
 * Reads DuckDB's exception types from its source at v2.0.0. Every engine failure the client reports opens
 * with `<type> Error: ` (`ErrorData::ConstructFinalMessage` in `src/common/error_data.cpp`), where `<type>`
 * is the text `EXCEPTION_MAP` in `src/common/exception.cpp` gives the failure's `ExceptionType`. Mallard
 * parses a failure's type from that opening, so the table it parses with comes from the same map.
 */
import { execFileSync } from 'node:child_process';
import { homedir } from 'node:os';
import { join } from 'node:path';

export const DUCKDB_REPOSITORY = join(homedir(), 'Git', 'duckdb');
export const DUCKDB_TAG = 'v2.0.0';
export const EXCEPTION_SOURCE = 'src/common/exception.cpp';

/** One entry of `EXCEPTION_MAP`: the `ExceptionType` enumerator and the text DuckDB writes for it. */
export interface ExceptionFact {
  readonly enumerator: string;
  readonly text: string;
}

/** An entry of the map as read: the fact, or which part of it the pattern did not capture. */
export type EntryRead =
  | { readonly entry: 'read'; readonly fact: ExceptionFact }
  | { readonly entry: 'no-groups'; readonly match: string }
  | { readonly entry: 'no-enumerator'; readonly match: string }
  | { readonly entry: 'no-text'; readonly match: string };

/** The map as read: its entries, the map missing from the source, or the entries that could not be read. */
export type ExceptionsRead =
  | { readonly read: 'entries'; readonly facts: readonly ExceptionFact[] }
  | { readonly read: 'no-map'; readonly path: string }
  | { readonly read: 'unreadable-entries'; readonly entries: readonly EntryRead[] };

/** Reads a file of DuckDB's source at the pinned tag, without checking anything out. */
export const sourceAt = (path: string): string =>
  execFileSync('git', ['-C', DUCKDB_REPOSITORY, 'show', `${DUCKDB_TAG}:${path}`], { encoding: 'utf8', maxBuffer: 64 * 1024 * 1024 });

const MAP = /EXCEPTION_MAP\[\] = \{[^;]*\};/u;
const ENTRY = /\{ExceptionType::(?<enumerator>[A-Z_]+),\s*"(?<text>[^"]+)"\}/gu;

const entryOfGroups = (groups: Readonly<Record<string, string>>, match: string): EntryRead => {
  const enumerator = groups['enumerator'];
  const text = groups['text'];
  return enumerator === undefined
    ? { entry: 'no-enumerator', match }
    : text === undefined
      ? { entry: 'no-text', match }
      : { entry: 'read', fact: { enumerator, text } };
};

const entryOf = (match: RegExpExecArray): EntryRead => {
  const groups = match.groups;
  return groups === undefined ? { entry: 'no-groups', match: match.toString() } : entryOfGroups(groups, match.toString());
};

/** The fact an entry holds, or none where it could not be read. */
const factsOf = (entry: EntryRead): readonly ExceptionFact[] => {
  switch (entry.entry) {
    case 'read':
      return [entry.fact];
    case 'no-groups':
    case 'no-enumerator':
    case 'no-text':
      return [];
  }
};

/** The entries of `EXCEPTION_MAP`, in the order DuckDB lists them. */
export const readExceptions = (): ExceptionsRead => {
  const map = MAP.exec(sourceAt(EXCEPTION_SOURCE));
  if (map === null) {
    return { read: 'no-map', path: EXCEPTION_SOURCE };
  }
  const entries = [...map.toString().matchAll(ENTRY)].map(entryOf);
  const facts = entries.flatMap(factsOf);
  return facts.length === entries.length
    ? { read: 'entries', facts }
    : { read: 'unreadable-entries', entries: entries.filter((entry) => factsOf(entry).length === 0) };
};
