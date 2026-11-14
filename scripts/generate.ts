/**
 * Prints Mallard's generated modules, derived from DuckDB v2.0.0's source or its live engine:
 *
 *   node scripts/generate.ts exceptions   (src/node/exceptions.generated.ts)
 *   node scripts/generate.ts types        (src/types/catalog.generated.ts)
 *   node scripts/generate.ts operators    (src/ast/operators.generated.ts)
 *
 * L checks every TypeScript file an edit writes, so the printed module is landed with an edit, never
 * written by this script. `test/generated.test.ts` derives each module again and compares.
 */
import { MODULES } from './modules.ts';

const requested = MODULES.filter((module) => process.argv.includes(module.name));

console.log(
  requested.length === 0
    ? `// name a module to print: ${MODULES.map((module) => module.name).join(', ')}`
    : (await Promise.all(requested.map((module) => module.derive()))).join('\n'),
);
