/**
 * The verifier's time grows linearly: four times the columns of a select of one expression per column, up to the
 * pan-cancer width; four times the depth of a chain of shared expressions, up to forty; and four times both, for
 * such a chain filtering a table, each take at most five times as long. Each test notes both times it measured.
 */
import { describe, expect, it } from 'vitest';
import { reify } from '../../src/ir/reify.ts';
import { verify } from '../../src/ir/verify.ts';
import { filteredChain, growthOf, growthText, PAN_CANCER_WIDTH, perColumn, QUARTER_WIDTH, sharedChain } from '../harness/scale.ts';

describe('the verifier', () => {
  it('verifies a select of one expression per column in time linear in its width, up to the pan-cancer width', async ({ annotate }) => {
    const growth = growthOf(reify(perColumn(QUARTER_WIDTH)), reify(perColumn(PAN_CANCER_WIDTH)), (program) => verify(program));
    const text = growthText(growth, '5,133 columns', '20,532');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });

  it('verifies a chain of shared expressions in time linear in its depth, up to forty', async ({ annotate }) => {
    const growth = growthOf(reify(sharedChain(10)), reify(sharedChain(40)), (program) => verify(program));
    const text = growthText(growth, 'depth 10', 'depth 40');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });

  it('verifies a chain of shared expressions filtering a table in time linear in both, up to forty deep at the pan-cancer width', async ({ annotate }) => {
    const growth = growthOf(reify(filteredChain(QUARTER_WIDTH, 10)), reify(filteredChain(PAN_CANCER_WIDTH, 40)), (program) => verify(program));
    const text = growthText(growth, 'depth 10 over 5,133 columns', 'depth 40 over 20,532');
    await annotate(text);
    expect(growth.ratio, text).toBeLessThanOrEqual(5);
  });
});
