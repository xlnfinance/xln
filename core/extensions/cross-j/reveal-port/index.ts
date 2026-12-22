import { ethers } from 'ethers';
import { Depository__factory } from '../../../../jurisdictions/typechain-types/index.ts';
import type { JAdapter } from '../../../jurisdiction/adapter/types';
import type { HashLadderRegistration } from '../../../jurisdiction/machine/batch';
import {
  extractCanonicalDepositoryEventArgs,
  parseKnownDepositoryLog,
} from '../../../jurisdiction/machine/events/depository-event-codec';
import { normalizeJurisdictionEvent } from '../../../jurisdiction/machine/events/event-normalization';
import type { JEventLog } from '../../../jurisdiction/machine/events/log-decoder';
import { ladderHashForPull } from '../../../protocol/htlc/registry-slot';
import type { CrossJurisdictionRevealWitness, CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
import { isCrossJurisdictionTerminalStatus } from '..';
import { CROSS_J_LEG_MARGIN } from '../deadlines';

/**
 * An order to carry one hash-ladder reveal from the Source registry to the Target registry.
 *
 * A registry takes a reveal from anyone and keeps the highest one, so the carrier needs no authority and gets none. The
 * order names a ladder, two stacks and one deadline. It does not say whose swap this is or what it is worth.
 */
export type RevealPortOrder = Readonly<{
  fullHash: string;
  partialRoot: string;
  sourceDeadline: number;
  source: string;
  target: string;
}>;

export const revealPortDeadline = (order: Pick<RevealPortOrder, 'sourceDeadline'>): number =>
  order.sourceDeadline + CROSS_J_LEG_MARGIN;

/** An order has no owner, so its content is its name: nobody can replace it, and sending it again changes nothing. */
export const revealPortOrderKey = (order: RevealPortOrder): string =>
  ethers.id([order.fullHash, order.partialRoot, order.sourceDeadline, order.source, order.target].join('|'));

/** Whether this swap is still open and its Target leg pays this Entity, so that it is the one who needs the reveal there. */
export const isRevealBeneficiary = ({ target, status }: CrossJurisdictionSwapRoute, entityId: string): boolean =>
  !isCrossJurisdictionTerminalStatus(status) && target.counterpartyEntityId.toLowerCase() === entityId.toLowerCase();

/** The order that covers this swap, or null before both of its Pulls are agreed. */
export const revealPortOrderOf = (
  { source, target, sourcePull, targetPull }: CrossJurisdictionSwapRoute,
): RevealPortOrder | null => sourcePull && targetPull ? {
  fullHash: targetPull.fullHash.toLowerCase(),
  partialRoot: targetPull.partialRoot.toLowerCase(),
  sourceDeadline: sourcePull.deadline,
  source: source.jurisdiction.toLowerCase(),
  target: target.jurisdiction.toLowerCase(),
} : null;

/** One sixteenth of an order. */
const LARGE_RAISE = 0x1000;

/**
 * Whether what Target lacks is worth a transaction now. Once the Source slot is closed, any difference is. Until then a
 * raise has to double what Target holds or to add a sixteenth of the order. So a low reveal that somebody else carried
 * first does not hold the real one back, and a hub that raises its slot step by step makes the carrier pay for less than
 * thirty steps.
 */
export const isRevealWorthCarrying = (disclosed: number, carried: number, isSourceClosed: boolean): boolean =>
  disclosed - carried >= (isSourceClosed ? 1 : Math.min(Math.max(carried, 1), LARGE_RAISE));

/** What a carrier reads from one chain, always at its latest block. */
export type RevealRegistry = Readonly<{
  fillRatio: (ladderHash: string, deadline: number) => Promise<bigint>;
  raisedInBlock: (ladderHash: string, deadline: number) => Promise<bigint>;
  logs: (filter: { topics: ethers.TopicFilter; fromBlock: number; toBlock: number }) => Promise<readonly JEventLog[]>;
}>;

export const revealRegistryOf = ({ addresses, depository, provider }: JAdapter): RevealRegistry => ({
  fillRatio: (ladderHash, deadline) => depository.hashLadderReveals(ladderHash, deadline),
  raisedInBlock: (ladderHash, deadline) => depository.hashLadderRevealBlock(ladderHash, deadline),
  logs: filter => provider.getLogs({ address: addresses.depository, ...filter }),
});

const REVEALED = 'HashLadderRevealRegistered';
const DEPOSITORY = Depository__factory.createInterface();

/** The slot keeps a ratio, and the event in the block that raised it keeps the witness. */
const readHighestReveal = async (
  registry: RevealRegistry,
  ladderHash: string,
  deadline: number,
): Promise<CrossJurisdictionRevealWitness> => {
  const block = Number(await registry.raisedInBlock(ladderHash, deadline));
  const topics = DEPOSITORY.encodeFilterTopics(REVEALED, [ladderHash, deadline]);
  let highest: CrossJurisdictionRevealWitness | undefined;
  for (const log of await registry.logs({ topics, fromBlock: block, toBlock: block })) {
    const parsed = parseKnownDepositoryLog(log);
    const event = parsed && normalizeJurisdictionEvent({
      type: parsed.name, data: extractCanonicalDepositoryEventArgs(parsed),
    });
    if (event?.type !== REVEALED || event.data.fillRatio <= (highest?.fillRatio ?? 0)) continue;
    const { fillRatio, fullSecret, reveals } = event.data;
    highest = { fillRatio, fullSecret, reveals };
  }
  if (!highest) throw new Error(`CROSS_J_REVEAL_EVENT_NOT_FOUND:${ladderHash}:block=${block}`);
  return highest;
};

/**
 * What is left to carry for one order: null, or the registration to send to the Target registry. The two slots are the
 * whole evidence, so a restart, a chain reorganization or another carrier needs no bookkeeping.
 */
export const planRevealPort = async (
  order: RevealPortOrder,
  open: (stackId: string) => Promise<RevealRegistry>,
  nowSeconds: number,
): Promise<HashLadderRegistration | null> => {
  const { fullHash, partialRoot, sourceDeadline } = order;
  const ladderHash = ladderHashForPull(order);
  const deadline = revealPortDeadline(order);
  const source = await open(order.source);
  const disclosed = Number(await source.fillRatio(ladderHash, sourceDeadline));
  if (disclosed === 0) return null;
  const target = await open(order.target);
  const carried = Number(await target.fillRatio(ladderHash, deadline));
  if (!isRevealWorthCarrying(disclosed, carried, nowSeconds > sourceDeadline)) return null;
  return { fullHash, partialRoot, deadline, witness: await readHighestReveal(source, ladderHash, sourceDeadline) };
};
