/**
 * SQL NULL, as a value of its own. A nullable column's values are its type's values or `NULL`; JavaScript's
 * `null` and `undefined` never stand for it, so nothing that reads a value can mistake a missing property,
 * an absent argument or a driver's `null` for the database's NULL.
 */
export const NULL: unique symbol = Symbol('SQL NULL');
export type Null = typeof NULL;
