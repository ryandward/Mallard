/**
 * `compile`'s time grows linearly: four times the columns of a select of one expression per column, up to the
 * pan-cancer width, and four times the depth of a chain of shared expressions, up to forty, each take at most five
 * times as long, from the query to its SQL. Each test notes both times it measured.
 */
import { describe, expect, it } from 'vitest';
import { compile } from '../../src/ir/compile.ts';
import { growthOf, growthText, PAN_CANCER_WIDTH, perColumn, QUARTER_WIDTH, sharedChain } from '../harness/scale.ts';

describe('compile', () => {
  it('compiles a select of one expression per column in time linear in its width, up to the pan-cancer width', async ({ annotate }) => {
    const growth = growthOf(perColumn(QUARTER_WIDTH), perColumn(PAN_CANCER_WIDTH), (query) => compile(query));
    const text = growthText(growth, '5,133 columns', '20,532');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });

  it('compiles a chain of shared expressions in time linear in its depth, up to forty', async ({ annotate }) => {
    const growth = growthOf(sharedChain(10), sharedChain(40), (query) => compile(query));
    const text = growthText(growth, 'depth 10', 'depth 40');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });
});
