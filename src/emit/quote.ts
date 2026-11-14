/**
 * The only places SQL text is made from names and strings. Every identifier is quoted, so no name is read as
 * a keyword and no name needs DuckDB's keyword list to be written safely; every string is a literal.
 */

/** An identifier, double-quoted, its double quotes doubled. */
export const identifier = (name: string): string => `"${name.replaceAll('"', '""')}"`;

/** A string literal, single-quoted, its single quotes doubled. DuckDB reads a backslash in one as itself. */
export const stringLiteral = (text: string): string => `'${text.replaceAll("'", "''")}'`;
