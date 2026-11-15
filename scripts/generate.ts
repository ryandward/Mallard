/**
 * Prints Mallard's generated modules, derived from DuckDB v2.0.0's source or its live engine:
 *
 *   node scripts/generate.ts exceptions   (src/node/exceptions.generated.ts)
 *   node scripts/generate.ts types        (src/types/catalog.generated.ts)
 *   node scripts/generate.ts operators    (src/ast/operators.generated.ts)
 *   node scripts/generate.ts type-ids     (src/node/type_ids.generated.ts)
 *   node scripts/generate.ts scalar-functions     (src/ast/scalar_functions.generated.ts)
 *   node scripts/generate.ts aggregate-functions  (src/ast/aggregate_functions.generated.ts)
 *   node scripts/generate.ts window-functions     (src/ast/window_functions.generated.ts)
 *   node scripts/generate.ts sql-ast      (src/emit/sql_ast.generated.ts)
 *   node scripts/generate.ts casts        (src/types/casts.generated.ts)
 *   node scripts/generate.ts scalar-effects       (src/ast/scalar_effects.generated.ts)
 *
 * L checks every TypeScript file an edit writes, so the printed module is landed with an edit, never
 * written by this script. `test/generated.test.ts` derives the quick modules again and compares;
 * `test/drift/generated.drift.ts` does the same for the slow ones.
 */
import { MODULES, SLOW_MODULES, type GeneratedModule } from './modules.ts';

const everything: readonly GeneratedModule[] = [...MODULES, ...SLOW_MODULES];
const requested = everything.filter((module) => process.argv.includes(module.name));

console.log(
  requested.length === 0
    ? `// name a module to print: ${everything.map((module) => module.name).join(', ')}`
    : (await Array.fromAsync(requested, (module) => module.derive())).join('\n'),
);
