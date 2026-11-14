/**
 * SQL as an immutable document: text, concatenations, lists joined by a separator, and parameters. Building a
 * query composes documents without copying them. Rendering walks the tree once, writing each parameter as `?`
 * and listing its value at the same point of the same walk, so the text and its values can't disagree:
 * DuckDB binds `?` in the order the text writes them, and refuses a statement given one value too few or
 * too many.
 */
import type { AnyParam } from './param.ts';

export type Doc =
  | { readonly doc: 'text'; readonly text: string }
  | { readonly doc: 'concat'; readonly parts: readonly Doc[] }
  | { readonly doc: 'join'; readonly parts: readonly Doc[]; readonly separator: string }
  | { readonly doc: 'param'; readonly param: AnyParam };

export const text = (written: string): Doc => ({ doc: 'text', text: written });

export const concat = (...parts: readonly Doc[]): Doc => ({ doc: 'concat', parts });

export const join = (parts: readonly Doc[], separator: string): Doc => ({ doc: 'join', parts, separator });

export const param = (bound: AnyParam): Doc => ({ doc: 'param', param: bound });

/** A document in parentheses. */
export const parens = (inner: Doc): Doc => concat(text('('), inner, text(')'));

/** A query as the driver takes it: its text, and the parameter of each `?` in it, in the order the text writes them. */
export interface Rendered {
  readonly sql: string;
  readonly params: readonly AnyParam[];
}

/** Renders parts in order, the separator between each two. */
const renderParts = (parts: readonly Doc[], separator: string): Rendered => {
  const rendered = parts.map(render);
  return { sql: rendered.map((part) => part.sql).join(separator), params: rendered.flatMap((part) => part.params) };
};

/** Writes a document as SQL text, each parameter as `?`, and lists the parameters in the order the text writes them. */
export const render = (doc: Doc): Rendered => {
  switch (doc.doc) {
    case 'text':
      return { sql: doc.text, params: [] };
    case 'concat':
      return renderParts(doc.parts, '');
    case 'join':
      return renderParts(doc.parts, doc.separator);
    case 'param':
      return { sql: '?', params: [doc.param] };
  }
};
