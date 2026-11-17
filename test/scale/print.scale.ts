/**
 * The printer's time grows linearly: four times the columns of a select of one expression per column, up to the
 * pan-cancer width; four times the depth of a chain of shared expressions, up to forty; and four times both, for
 * such a chain filtering a table, each take at most five times as long. Each is printed from the tree the lowering
 * makes of it, and each test notes both times it measured.
 */
import { describe, expect, it } from 'vitest';
import type { Query } from '../../src/ast/relation.ts';
import { print } from '../../src/emit/print.ts';
import { lower, type LowerIssue, type Lowered } from '../../src/ir/lower.ts';
import { reify } from '../../src/ir/reify.ts';
import type { Effect } from '../../src/types/axes.ts';
import { map, type Result } from '../../src/types/result.ts';
import { filteredChain, growthOf, growthText, PAN_CANCER_WIDTH, perColumn, QUARTER_WIDTH, sharedChain, type Wide } from '../harness/scale.ts';

const loweredOf = (query: Query<Wide, never, 'unordered', Effect>): Result<Lowered, LowerIssue> => lower(reify(query));

describe('the printer', () => {
  it('prints a select of one expression per column in time linear in its width, up to the pan-cancer width', async ({ annotate }) => {
    const growth = growthOf(loweredOf(perColumn(QUARTER_WIDTH)), loweredOf(perColumn(PAN_CANCER_WIDTH)), (lowered) => map(lowered, (each) => print(each.statement, each.raw)));
    const text = growthText(growth, '5,133 columns', '20,532');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });

  it('prints a chain of shared expressions in time linear in its depth, up to forty', async ({ annotate }) => {
    const growth = growthOf(loweredOf(sharedChain(10)), loweredOf(sharedChain(40)), (lowered) => map(lowered, (each) => print(each.statement, each.raw)));
    const text = growthText(growth, 'depth 10', 'depth 40');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });

  it('prints a chain of shared expressions filtering a table in time linear in both, up to forty deep at the pan-cancer width', async ({ annotate }) => {
    const growth = growthOf(loweredOf(filteredChain(QUARTER_WIDTH, 10)), loweredOf(filteredChain(PAN_CANCER_WIDTH, 40)), (lowered) => map(lowered, (each) => print(each.statement, each.raw)));
    const text = growthText(growth, 'depth 10 over 5,133 columns', 'depth 40 over 20,532');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });
});
