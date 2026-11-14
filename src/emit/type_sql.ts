/**
 * A DuckType in DuckDB 2.0's own type syntax (`src/parser/peg/grammar/statements/common.gram`): field names
 * and union tags are quoted identifiers and ENUM members are string literals, at every depth, so no name a
 * type holds can be read as syntax. Nullability is not part of SQL's type syntax and is not written.
 */
import { SCALAR_SQL } from '../types/catalog.generated.ts';
import type { Crs, DuckType } from '../types/duck_type.ts';
import { itemsOf } from '../types/result.ts';
import { identifier, stringLiteral } from './quote.ts';

const crsSql = (crs: Crs): string => {
  switch (crs.crs) {
    case 'none':
      return 'GEOMETRY';
    case 'named':
      return `GEOMETRY(${stringLiteral(crs.name)})`;
  }
};

export const typeSql = (type: DuckType): string => {
  switch (type.type) {
    case 'scalar':
      return SCALAR_SQL[type.kind];
    case 'decimal':
      return `DECIMAL(${type.precision}, ${type.scale})`;
    case 'enum':
      return `ENUM(${itemsOf(type.members).map(stringLiteral).join(', ')})`;
    case 'json':
      return 'JSON';
    case 'geometry':
      return crsSql(type.crs);
    case 'list':
      return `${typeSql(type.element.type)}[]`;
    case 'array':
      return `${typeSql(type.element.type)}[${type.length}]`;
    case 'struct':
      return type.fields.length === 0 ? 'STRUCT' : `STRUCT(${type.fields.map((field) => `${identifier(field.name)} ${typeSql(field.child.type)}`).join(', ')})`;
    case 'map':
      return `MAP(${typeSql(type.key)}, ${typeSql(type.value.type)})`;
    case 'union':
      return `UNION(${itemsOf(type.members).map((member) => `${identifier(member.tag)} ${typeSql(member.child.type)}`).join(', ')})`;
    case 'tuple':
      return `TUPLE(${type.items.map((item) => typeSql(item.type)).join(', ')})`;
  }
};
