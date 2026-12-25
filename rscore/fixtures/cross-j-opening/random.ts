import { safeStringify } from '../../../core/protocol/serialization';
import { runCase, type Case, type Work } from './j-range';
import { LAYER_NAMES } from './sealed';

/** What can meet in one flush: honest work of both sides, commands that fail, a dispute, and everything a peer can send wrongly. */
const WORKS: readonly Work[] = [
  'sourceCredit', 'sourceCredit', 'hubPay', 'profile', 'badApprove', 'propose', 'dispute', 'openStranger', 'wake',
  'reply', 'reply', 'reply', 'userCredit', 'userPay', 'loseReply', 'replyWithForged',
  'impossibleLocks', 'contradictoryLocks', 'copiedHashlock', 'forgedLock', 'forgedNine', 'forgedRivals', 'forgedLater', 'forgedSavings',
  'forgedLockAndPayment', 'oldFrames', 'strangers', 'copiedAck', 'oldAck', 'futureAck', 'wrongAckHeight', 'badPaymentAndCredit',
  'sealedLocks', 'signedBadRoot', 'copiedSeal', ...LAYER_NAMES.map((name): Work => `pay with ${name}`).filter((_, index) => index % 4 === 0),
];

/** What makes a payment wait for its funds, and what lets it go. Every second seed draws from here only. */
const WAITS: readonly Work[] = [
  'propose', 'pays 10%', 'pays 30%', 'pays 30%', 'pays 60%', 'pays 60%', 'proposesToPay', 'paysBesideBroken', 'otherDevice', 'hubPay',
  'reply', 'reply', 'reply', 'loseReply', 'userCredit', 'userPay', 'sourceCredit', 'openStranger', 'profile', 'dispute', 'dispute', 'dispute', 'wake',
];

/** mulberry32: the same seed makes the same sequence on every machine. */
const numbersFrom = (seed: number) => (below: number): number => {
  seed = (seed + 0x6d2b79f5) | 0;
  let mixed = Math.imul(seed ^ (seed >>> 15), 1 | seed);
  mixed = (mixed + Math.imul(mixed ^ (mixed >>> 7), 61 | mixed)) ^ mixed;
  return ((mixed ^ (mixed >>> 14)) >>> 0) % below;
};

const caseOf = (seed: number): Case => {
  const next = numbersFrom(seed);
  const works = seed % 2 === 0 ? WORKS : WAITS;
  // Five seconds end the wait of a payment for a silent peer.
  const frames = Array.from({ length: 2 + next(3) }, () => ({
    work: Array.from({ length: 1 + next(6) }, () => works[next(works.length)]!),
    ...(next(4) === 0 ? { later: 5_000 } : {}),
  }));
  // Whatever still waits goes out here, so an idle pass after it writes nothing.
  frames.push({ work: ['wake'], later: 5_000 });
  return { name: `seed ${seed}: ${frames.map(({ work, later }) => [...work, ...(later ? ['5s'] : [])].join('+')).join(' | ')}`, frames };
};

// One line for each seed from the first up to the second argument, between the lines of the log.
const [first, end] = process.argv.slice(2).map(Number);
for (let seed = first!; seed < end!; seed += 1) {
  const row = caseOf(seed);
  const { setup, ...executed } = await runCase(row).catch(cause => { throw new Error(row.name, { cause }); });
  await Bun.write(Bun.stdout, `\nCASE ${safeStringify({ setup, case: executed })}\n`);
}
