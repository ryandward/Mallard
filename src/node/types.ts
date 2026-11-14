/**
 * Where a type the DuckDB client reports enters Mallard: node-api's structured `DuckDBType`, never a
 * rendered type string, parsed into a DuckType with nothing lost. The dispatch on the client's type id is
 * generated from the engine (`type_ids.generated.ts`); this module reads each constructed type's parts.
 *
 * DuckDB does not track whether a child of a nested type can be NULL, so every child it reports may be.
 */
import type { DuckDBType } from '@duckdb/node-api';
import {
  JSON_TYPE,
  array,
  child,
  decimal,
  enumOf,
  geometry,
  list,
  map as mapOf,
  scalar,
  struct,
  tuple,
  union,
  type Child,
  type DuckType,
  type Field,
  type Member,
  type TypeIssue,
} from '../types/duck_type.ts';
import { all, andThen, failed, gather, itemsOf, map, ok, type Result } from '../types/result.ts';
import { meaningOf } from './type_ids.generated.ts';

/** Why a type the client reported could not be read as a DuckType. */
export type TypeReadIssue =
  | { readonly issue: 'not-a-column'; readonly type: string }
  | { readonly issue: 'unknown-alias'; readonly alias: string; readonly type: string }
  | { readonly issue: 'no-members'; readonly type: 'ENUM' | 'UNION' }
  | { readonly issue: 'refused'; readonly refused: TypeIssue };

/** A constructor's refusal, as a reason the reported type could not be read. */
const lift = <T>(result: Result<T, TypeIssue>): Result<T, TypeReadIssue> => {
  switch (result.result) {
    case 'ok':
      return result;
    case 'failed':
      return { result: 'failed', issues: { first: { issue: 'refused', refused: result.issues.first }, rest: result.issues.rest.map((refused) => ({ issue: 'refused', refused })) } };
  }
};

/** A child the client reported: its type, NULL as DuckDB allows any child to be. */
const reportedChild = (type: DuckDBType): Result<Child, TypeReadIssue> => map(readType(type), (read) => child(read, 'nullable'));

/** The name a reported type carries besides its own: none, or an alias. */
type Alias = { readonly alias: 'none' } | { readonly alias: 'named'; readonly name: string };

/** DuckDB reports `JSON` as a VARCHAR aliased JSON, and erases the names users give types; any other alias is one Mallard does not model. */
const aliased = (base: DuckType, alias: Alias): Result<DuckType, TypeReadIssue> => {
  switch (alias.alias) {
    case 'none':
      return ok(base);
    case 'named':
      return alias.name === 'JSON' && base.type === 'scalar' && base.kind === 'VARCHAR'
        ? ok(JSON_TYPE)
        : failed({ issue: 'unknown-alias', alias: alias.name, type: base.type === 'scalar' ? base.kind : base.type });
  }
};

/** Reads a type the client reported. */
export const readType = (reported: DuckDBType): Result<DuckType, TypeReadIssue> => {
  const meaning = meaningOf(reported);
  const alias = reported.alias;
  switch (meaning.id) {
    case 'scalar':
      return aliased(scalar(meaning.kind), alias === undefined ? { alias: 'none' } : { alias: 'named', name: alias });
    case 'DECIMAL':
      return lift(decimal(meaning.type.width, meaning.type.scale));
    case 'ENUM': {
      const members = gather(meaning.type.values);
      switch (members.gathered) {
        case 'none':
          return failed({ issue: 'no-members', type: 'ENUM' });
        case 'some':
          return lift(enumOf(members.items));
      }
    }
    case 'GEOMETRY': {
      const crs = meaning.type.crs;
      return ok(geometry(crs === undefined ? { crs: 'none' } : { crs: 'named', name: crs }));
    }
    case 'LIST':
      return map(reportedChild(meaning.type.valueType), list);
    case 'ARRAY': {
      const length = meaning.type.length;
      return andThen(reportedChild(meaning.type.valueType), (element) => lift(array(element, length)));
    }
    case 'MAP': {
      const value = meaning.type.valueType;
      return andThen(readType(meaning.type.keyType), (key) => map(reportedChild(value), (read) => mapOf(key, read)));
    }
    case 'STRUCT': {
      const reportedStruct = meaning.type;
      return reportedStruct.isTuple
        ? map(all(reportedStruct.entryTypes.map(reportedChild)), tuple)
        : andThen(
            all(reportedStruct.entryNames.map((name) => map(reportedChild(reportedStruct.typeForEntry(name)), (read): Field => ({ name, child: read })))),
            (fields) => lift(struct(fields)),
          );
    }
    case 'UNION': {
      const reportedUnion = meaning.type;
      const members = all(reportedUnion.memberTags.map((tag) => map(reportedChild(reportedUnion.memberTypeForTag(tag)), (read): Member => ({ tag, child: read }))));
      return andThen(members, (read) => {
        const gathered = gather(read);
        switch (gathered.gathered) {
          case 'none':
            return failed({ issue: 'no-members', type: 'UNION' });
          case 'some':
            return lift(union(gathered.items));
        }
      });
    }
    case 'not-a-column':
      return failed({ issue: 'not-a-column', type: meaning.name });
  }
};

/** Every issue of a failed read, for a reader that reports them all. */
export const readIssues = (issues: Result<unknown, TypeReadIssue>): readonly TypeReadIssue[] => {
  switch (issues.result) {
    case 'ok':
      return [];
    case 'failed':
      return itemsOf(issues.issues);
  }
};
