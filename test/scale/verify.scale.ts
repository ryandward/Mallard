/**
 * The verifier's time grows linearly: four times the columns, up to the pan-cancer width, and four times the depth
 * of a chain of shared expressions, up to forty, each take at most five times as long. The wide program is built
 * by hand, so the verifier is timed at that width whatever reification costs there.
 */
import { describe, expect, it } from 'vitest';
import { reify } from '../../src/ir/reify.ts';
import { verify } from '../../src/ir/verify.ts';
import { growthOf, growthText, PAN_CANCER_WIDTH, perColumnProgram, QUARTER_WIDTH, sharedChain } from '../harness/scale.ts';

describe('the verifier', () => {
  it('verifies a select of one expression per column in time linear in its width, up to the pan-cancer width', () => {
    const growth = growthOf(perColumnProgram(QUARTER_WIDTH), perColumnProgram(PAN_CANCER_WIDTH), (program) => verify(program));
    expect(growth.ratio, growthText(growth, '5,133 columns', '20,532')).toBeLessThanOrEqual(5);
  });

  it('verifies a chain of shared expressions in time linear in its depth, up to forty', () => {
    const growth = growthOf(reify(sharedChain(10)), reify(sharedChain(40)), (program) => verify(program));
    expect(growth.ratio, growthText(growth, 'depth 10', 'depth 40')).toBeLessThanOrEqual(5);
  });
});
