/**
 * SQL as an immutable document: text, concatenations, lists joined by a separator, and parameters. Building a
 * query composes documents without copying them; rendering walks the tree once, writing the text and naming
 * each distinct parameter (`$p1`, `$p2`, …) where it first occurs.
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

/** A name a rendered query gives a parameter, and the parameter it names. */
export interface Binding {
  readonly name: string;
  readonly param: AnyParam;
}

/** A query as the driver takes it: its text, and each parameter's binding by name, in the order first written. */
export interface Rendered {
  readonly sql: string;
  readonly bindings: readonly Binding[];
}

/** The parameters named so far, by the parameter, and their bindings in the order named. */
interface Named {
  readonly names: ReadonlyMap<AnyParam, string>;
  readonly bindings: readonly Binding[];
}

interface Written {
  readonly text: string;
  readonly named: Named;
}

/** Where a parameter is met: the first time, when it takes the next name, or again, under the name it took. */
type Occurrence = { readonly occurrence: 'first'; readonly name: string } | { readonly occurrence: 'again'; readonly name: string };

const occurrenceOf = (bound: AnyParam, named: Named): Occurrence => {
  const seen = named.names.get(bound);
  return seen === undefined ? { occurrence: 'first', name: `p${named.bindings.length + 1}` } : { occurrence: 'again', name: seen };
};

const writeParam = (bound: AnyParam, named: Named): Written => {
  const occurrence = occurrenceOf(bound, named);
  switch (occurrence.occurrence) {
    case 'first':
      return {
        text: `$${occurrence.name}`,
        named: { names: new Map([...named.names, [bound, occurrence.name]]), bindings: [...named.bindings, { name: occurrence.name, param: bound }] },
      };
    case 'again':
      return { text: `$${occurrence.name}`, named };
  }
};

/** Writes parts in order, each after the separator but the first. */
const writeParts = (parts: readonly Doc[], separator: string, named: Named): Written => {
  const written = parts.reduce<{ readonly text: string; readonly named: Named; readonly count: number }>(
    (sofar, part) => {
      const next = write(part, sofar.named);
      return { text: sofar.count === 0 ? next.text : `${sofar.text}${separator}${next.text}`, named: next.named, count: sofar.count + 1 };
    },
    { text: '', named, count: 0 },
  );
  return { text: written.text, named: written.named };
};

const write = (doc: Doc, named: Named): Written => {
  switch (doc.doc) {
    case 'text':
      return { text: doc.text, named };
    case 'concat':
      return writeParts(doc.parts, '', named);
    case 'join':
      return writeParts(doc.parts, doc.separator, named);
    case 'param':
      return writeParam(doc.param, named);
  }
};

/** Writes a document as SQL text and the bindings its parameters need. */
export const render = (doc: Doc): Rendered => {
  const written = write(doc, { names: new Map(), bindings: [] });
  return { sql: written.text, bindings: written.named.bindings };
};
