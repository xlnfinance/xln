import type { HubChild } from '../orchestrator-types';
import { isChildAlive } from '../../../support/process/child-alive';

export type ResetHealthInput = {
  inProgress: boolean;
  lastError: string | null;
};

/** These call the operator. Wallets connect and pay without them, so systemOk stays true. */
export const OPERATOR_DEGRADED: readonly string[] = ['chainWork', 'chainHead', 'tower'];

/** One missed poll is a slow Hub. Three in a row are a stalled one. */
const STALLED_HEALTH_POLLS = 3;

type HubVerdictFacts = Pick<HubChild, 'proc' | 'lastHealth' | 'consecutiveHealthFailures'>;

/**
 * The operator's one verdict on its own Hub: dead, stalled or halted. Listings, health reports and routing all ask
 * here, so no two of them disagree. An open relay socket or an older good answer never overrules it.
 */
export const isHubChildDown = (child: HubVerdictFacts): boolean =>
  !isChildAlive(child.proc)
  || (child.consecutiveHealthFailures ?? 0) >= STALLED_HEALTH_POLLS
  || child.lastHealth?.runtime?.halted === true;

/** Not down, and it has answered a health poll since it started. */
export const isHubChildServing = (child: HubVerdictFacts): boolean => !isHubChildDown(child) && child.lastHealth !== null;

export const findServingHubChild = (children: readonly HubChild[], requiredEngine?: HubChild['engine']): HubChild | null =>
  children.find(child =>
    (requiredEngine === undefined || child.engine === requiredEngine) && isHubChildServing(child)) ?? null;

export const deriveResetHealthOk = (input: ResetHealthInput): boolean =>
  !input.inProgress && !input.lastError;
