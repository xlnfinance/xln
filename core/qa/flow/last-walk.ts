/** What /status says about the hourly walk of a new person through the hosted wallet. */
import type { FlowRun } from './evidence';

/** The walk starts every hour, so after two hours without a new one nobody watches the wallet any more. */
const LATE_MS = 2 * 60 * 60_000;
const SCREEN = 'On the screen: ';

/** The words that were on the screen. A browser that never opened leaves only its log, with one line for the error. */
const failureWords = (walk: FlowRun): string => {
  const error = walk.tests.flatMap(test => test.steps).findLast(step => step.status === 'failed')?.error;
  const lines = (error || walk.log).split('\n').map(line => line.trim()).filter(Boolean);
  const words = lines.find(line => line.startsWith(SCREEN))?.slice(SCREEN.length)
    ?? lines.find(line => line.includes('Error: ')) ?? lines.at(error ? 0 : -1) ?? 'none';
  return words.length > 300 ? `${words.slice(0, 300)}…` : words;
};

export const describeLastWalk = (walk: FlowRun | null, now: number): { ok: boolean; text: string } => {
  if (!walk) return { ok: false, text: 'No walk of a new person through the wallet is recorded yet.' };
  const passed = walk.status === 'passed';
  const late = now - walk.startedAt > LATE_MS;
  const when = new Date(walk.startedAt).toISOString().slice(0, 16).replace('T', ' ');
  return {
    ok: passed && !late,
    text: (late ? 'No new walk for more than two hours. ' : '')
      + `The last walk of a new person through the wallet, ${when} UTC, `
      + (passed ? 'passed.' : `failed at “${walk.step}” with these words: ${failureWords(walk)}`),
  };
};
