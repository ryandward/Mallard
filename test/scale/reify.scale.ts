/**
 * Reification's time grows linearly: four times the columns of a select of one expression per column, at 2,000
 * and 8,000 columns and again up to the pan-cancer width; four times the depth of a chain of shared expressions,
 * up to forty; and four times both, for such a chain filtering a table, each take at most five times as long. Each
 * test notes both times it measured.
 */
import { describe, expect, it } from 'vitest';
import { reify } from '../../src/ir/reify.ts';
import { filteredChain, growthOf, growthText, PAN_CANCER_WIDTH, perColumn, QUARTER_WIDTH, sharedChain } from '../harness/scale.ts';

describe('reification', () => {
  it('reifies a select of one expression per column in time linear in its width, from 2,000 to 8,000 columns', async ({ annotate }) => {
    const growth = growthOf(perColumn(2_000), perColumn(8_000), (query) => reify(query));
    const text = growthText(growth, '2,000 columns', '8,000');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });

  it('reifies a select of one expression per column in time linear in its width, up to the pan-cancer width', async ({ annotate }) => {
    const growth = growthOf(perColumn(QUARTER_WIDTH), perColumn(PAN_CANCER_WIDTH), (query) => reify(query));
    const text = growthText(growth, '5,133 columns', '20,532');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });

  it('reifies a chain of shared expressions in time linear in its depth, up to forty', async ({ annotate }) => {
    const growth = growthOf(sharedChain(10), sharedChain(40), (query) => reify(query));
    const text = growthText(growth, 'depth 10', 'depth 40');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });

  it('reifies a chain of shared expressions filtering a table in time linear in both, up to forty deep at the pan-cancer width', async ({ annotate }) => {
    const growth = growthOf(filteredChain(QUARTER_WIDTH, 10), filteredChain(PAN_CANCER_WIDTH, 40), (query) => reify(query));
    const text = growthText(growth, 'depth 10 over 5,133 columns', 'depth 40 over 20,532');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });
});
