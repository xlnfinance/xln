/** The six moments of the dispute. The texts follow Court.sol, Depository.sol and the default window in dispute-config.ts. */
export const MOMENTS = [
  { name: 'Now', title: 'Both sides have signed the balance', text: 'You have $1,000 with a hub. $700 is collateral locked in the contract. $300 is credit you give the hub.' },
  { name: 'No answer', title: 'The hub stops answering', text: 'You still hold the last balance, signed by both sides.' },
  { name: 'Dispute', title: 'You send the last signed balance to the contract', text: 'You do this alone. By default the hub then has 48 hours to show a newer balance. Here it shows an older one, and the contract refuses it.' },
  { name: 'Collateral', title: 'The contract pays you $700', text: 'You close the dispute, and one transaction does the rest. The collateral goes to your Reserve, your free money in the contract. The hub does not have to agree.' },
  { name: 'Reserve', title: 'The contract takes $200 from the hub’s Reserve', text: 'That is all the hub has free at this moment. It goes toward the unsecured $300.' },
  { name: 'Debt', title: 'The missing $100 is recorded as the hub’s debt', text: 'You have $900. New dollars in the hub’s Reserve go to its debts, oldest first, before the hub can spend them.' },
] as const;

export const LAST = MOMENTS.length - 1;
/** Milliseconds of each movement, and of the rest before it. */
const MOVE = [3000, 7600, 3600, 3200, 3000] as const;
const REST = [2100, 1700, 1800, 2200, 2200] as const;

const part = (value: number, from: number, to: number): number => Math.min(1, Math.max(0, (value - from) / (to - from)));
const ease = (x: number): number => x * x * (3 - 2 * x);
const during = (time: number, step: number, from: number, to: number): number => ease(part(time - step, from, to));

/** Everything that moves, as a pure function of the moment between 0 and 5. */
export function sceneAt(time: number) {
  const slips = 1 - during(time, 2, 0, 0.12);
  const collateral = during(time, 2, 0.18, 0.7);
  const reserve = during(time, 3, 0.1, 0.65);
  const debt = during(time, 4, 0.1, 0.6);
  return {
    silent: during(time, 0, 0.2, 0.4),
    /** Three messages that leave you and get no answer. */
    calls: [0, 1, 2].map(index => part(time, 0.1 + index * 0.28, 0.4 + index * 0.28)),
    reserves: 1 - during(time, 1, 0, 0.06) + during(time, 2, 0.06, 0.18),
    sent: during(time, 1, 0.04, 0.2),
    slips: time > 1.04 ? slips : 0,
    clock: during(time, 1, 0.18, 0.25) * slips,
    hours: 17 * part(time, 1.25, 1.44) + 31 * part(time, 1.74, 1.98),
    old: during(time, 1, 0.44, 0.56),
    refused: during(time, 1, 0.6, 0.7),
    collateral, reserve, debt,
    recorded: during(time, 4, 0.55, 0.75),
    collateralLabel: 1 - during(time, 2, 0.04, 0.16),
    unsecuredLabel: 1 - during(time, 4, 0.02, 0.14),
    account: 1000 - 700 * collateral - 200 * reserve - 100 * debt,
    yours: 700 * collateral + 200 * reserve,
    hubs: 200 - 200 * reserve,
    unsecured: 300 - 200 * reserve,
  };
}

/** One frame of playing by itself: it rests at every moment, then moves on. */
export function advance(time: number, rest: number, elapsed: number): { time: number; rest: number } {
  if (rest > 0) return { time, rest: rest - elapsed };
  const step = Math.min(LAST - 1, Math.floor(time + 1e-6));
  const next = time + elapsed / MOVE[step]!;
  return next >= step + 1 ? { time: step + 1, rest: REST[step + 1] ?? 0 } : { time: next, rest: 0 };
}

/** One frame of an arrow: straight to the moment, faster back than forth. */
export function approach(time: number, target: number, elapsed: number): number {
  const step = Math.min(LAST - 1, Math.floor(Math.min(time, target) + 1e-6));
  const way = elapsed / (MOVE[step]! * (target < time ? 0.2 : 0.8));
  return target > time ? Math.min(target, time + way) : Math.max(target, time - way);
}

export const restAt = (time: number): number => (time % 1 ? 0 : (REST[time] ?? 0) * 0.5);
export const dollars = (amount: number): string => `$${Math.round(amount).toLocaleString('en-US')}`;
