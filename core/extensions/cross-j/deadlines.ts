import { RESPONSE_SECONDS } from '../../account/config/dispute-config';
import type { AccountReplica } from '../../types/account';
import type { CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';

const DAY_MS = 24 * 60 * 60 * 1_000;

/**
 * A cross-chain order has no term: no expiry field, no expiry status, no timer that closes it, and its Pulls name no
 * time at all. It rests until it is removed, a partially filled one like any other.
 *
 * There is one way to remove it. The user asks the Hub, the Hub commands the orderbook and closes both Pulls. If the
 * Hub does not answer, the user starts a dispute, and the chain settles the Pulls. An expiry would only repeat this: it
 * cannot free a Pull that the peer signed, because just a new signature or the chain can do that, and it cannot stop a
 * Hub that ignores a cancel, because the same Hub would run the clock. A date inside the Pull was tried and is the same
 * thing under another name: trading had to stop before it, and every filled order had to go to the chain.
 *
 * So only a dispute runs a clock. Both windows start with the dispute on their own chain (ClauseEvaluator.sol):
 *
 *   Target dispute starts                    b
 *   the user starts the Source dispute       by b + 1 day
 *   the Hub reveals on Source                by b + 2 days
 *   the user copies the ratio to Target      by b + 3 days
 *
 * A swap needs its user online for that. No watchtower takes part, neither to start a dispute nor to carry a reveal:
 * one that may start a dispute can agree with the Hub, start it with an old state and give the user's money away.
 *
 * proofs/lean/CrossJ.lean proves it for any Hub (`user_safe`, `order_never_expires`), and shows what is lost with a
 * shorter day on either chain (`short_source_window_loses`, `short_target_window_loses`).
 */
const CROSS_J_SOURCE_REVEAL_SECONDS = RESPONSE_SECONDS;
const CROSS_J_TARGET_OPEN_SECONDS = 3 * RESPONSE_SECONDS;
/** Bounded allowance for local wall-clock drift when Source dispute start is unobserved (fits inside 1-day Source window). */
export const MAX_CLOCK_SKEW_SECONDS = 300;

/** When a Pull of that leg takes no more evidence, in seconds. Parity target: ClauseEvaluator._pullWindowEnd. */
export const crossJPullWindowEnd = (isSource: boolean, disputeStartTimestamp: number): number =>
  disputeStartTimestamp + (isSource ? CROSS_J_SOURCE_REVEAL_SECONDS : CROSS_J_TARGET_OPEN_SECONDS);

/** Whether a Source reveal of that second pays nothing: the contract reads a slot that rose after the window as zero. */
export const isCrossJSourceRevealLate = (
  account: Pick<AccountReplica, 'activeDispute'> | undefined,
  revealedAt: number,
): boolean => {
  const start = account?.activeDispute?.disputeStartTimestamp;
  return start !== undefined && start > 0 && revealedAt > crossJPullWindowEnd(true, start);
};

/**
 * After this second the Source ratio is final, so the user pays for one copy to Target. Copying earlier would pay for
 * every small raise that a Hub cares to make.
 */
export const crossJCarryAfter = (targetDisputeStart: number): number =>
  crossJPullWindowEnd(false, targetDisputeStart) - RESPONSE_SECONDS;

/** How often a route that something still names is looked at again. */
export const CROSS_J_ROUTE_RECHECK_MS = DAY_MS;

/**
 * Until this moment the order can still open. It says nothing about how long an open order rests. The hash of a route
 * may open once, because its secrets are public after the first close. So an Entity remembers a route until nothing can
 * open it any more, and refuses one that is older.
 */
export const crossJOpeningEnd = ({ createdAt }: Pick<CrossJurisdictionSwapRoute, 'createdAt'>): number =>
  createdAt + DAY_MS;

export const isCrossJOpeningLate = (route: Pick<CrossJurisdictionSwapRoute, 'createdAt'>, now: number): boolean =>
  now >= crossJOpeningEnd(route);

/** Why no order created at that time can open at `now`, or null. */
export const crossJOpeningTimeError = (
  route: Pick<CrossJurisdictionSwapRoute, 'createdAt'>,
  now: number,
): string | null => {
  if (isCrossJOpeningLate(route, now)) return 'too late to open its Pulls';
  return route.createdAt > now + DAY_MS ? 'the order was created in the future' : null;
};
