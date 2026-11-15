/**
 * Probes what one of DuckDB 2.0's scalar functions raises, in a process of its own: `effects.ts` starts one
 * for each function, under a limit on its data, with `MALLARD_EFFECTS` naming the function and the key it starts
 * after, and reads what it prints. Started without that variable, it probes nothing, and prints nothing.
 */
import { probeNamed } from './effects.ts';

/** The share and the key to start after, as the process that started the worker named them, or that it named none. */
type Start = { readonly start: 'named'; readonly named: string } | { readonly start: 'not named' };

const start: Start = process.env['MALLARD_EFFECTS'] === undefined ? { start: 'not named' } : { start: 'named', named: process.env['MALLARD_EFFECTS'] };

switch (start.start) {
  case 'named':
    await probeNamed(start.named);
    break;
  case 'not named':
    break;
}
