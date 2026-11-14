/**
 * The outcome of anything that can refuse its input: a value, or the issues that kept it from one. A failure
 * always has at least one issue, so a list of issues names its first.
 */

/** At least one item: the first, and the rest. */
export interface NonEmpty<T> {
  readonly first: T;
  readonly rest: readonly T[];
}

export type Result<V, I> = { readonly result: 'ok'; readonly value: V } | { readonly result: 'failed'; readonly issues: NonEmpty<I> };

export const ok = <V>(value: V): { readonly result: 'ok'; readonly value: V } => ({ result: 'ok', value });

export const failed = <I>(issue: I): { readonly result: 'failed'; readonly issues: NonEmpty<I> } => ({ result: 'failed', issues: { first: issue, rest: [] } });

/** Every item of a non-empty list, first included. */
export const itemsOf = <T>(items: NonEmpty<T>): readonly T[] => [items.first, ...items.rest];

/** A list that may be empty, as a non-empty list or the absence of any item. */
export type Gathered<T> = { readonly gathered: 'none' } | { readonly gathered: 'some'; readonly items: NonEmpty<T> };

/** Gathers a list into a non-empty one, or says it was empty. */
export const gather = <T>(items: readonly T[]): Gathered<T> =>
  items.reduce<Gathered<T>>((gathered, item) => {
    switch (gathered.gathered) {
      case 'none':
        return { gathered: 'some', items: { first: item, rest: [] } };
      case 'some':
        return { gathered: 'some', items: { first: gathered.items.first, rest: [...gathered.items.rest, item] } };
    }
  }, { gathered: 'none' });

/** The issues a result holds, none for a value. */
export const issuesOf = <V, I>(result: Result<V, I>): readonly I[] => {
  switch (result.result) {
    case 'ok':
      return [];
    case 'failed':
      return itemsOf(result.issues);
  }
};

/** The value a result holds, as a list of one, or none for a failure. */
export const valuesOf = <V, I>(result: Result<V, I>): readonly V[] => {
  switch (result.result) {
    case 'ok':
      return [result.value];
    case 'failed':
      return [];
  }
};

/** Every value, if every result holds one; otherwise every issue of every result that failed. */
export const all = <V, I>(results: readonly Result<V, I>[]): Result<readonly V[], I> => {
  const issues = gather(results.flatMap(issuesOf));
  switch (issues.gathered) {
    case 'none':
      return ok(results.flatMap(valuesOf));
    case 'some':
      return { result: 'failed', issues: issues.items };
  }
};

/** The value of a result made from the value of another, or the first's issues. */
export const andThen = <V, W, I>(result: Result<V, I>, next: (value: V) => Result<W, I>): Result<W, I> => {
  switch (result.result) {
    case 'ok':
      return next(result.value);
    case 'failed':
      return result;
  }
};

export const map = <V, W, I>(result: Result<V, I>, next: (value: V) => W): Result<W, I> => {
  switch (result.result) {
    case 'ok':
      return ok(next(result.value));
    case 'failed':
      return result;
  }
};
