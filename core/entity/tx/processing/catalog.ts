import { rejectFailure } from '../../../protocol/errors/failure-taxonomy';
import type { EntityTx } from '../../../types/entity-tx';

/**
 * The one catalog of Entity transaction discriminants.
 *
 * Runtime ingress uses it only to reject unknown variants before mutation.
 * Machine-specific admission may still prepare a raw transaction, while the
 * WAL decoder validates the complete committed payload after preparation.
 * Applying the WAL schema at raw ingress would reject legitimate transactions
 * whose deterministic fields are filled by Entity admission.
 */
export const ENTITY_TX_TYPES = [
  'accountInput', 'admitCrossJurisdictionBookOrder',
  'boardHandover', 'chat', 'chatMessage',
  'crossJurisdictionBookOrderRemoved', 'crossJurisdictionFillNotice',
  'crossJurisdictionForceSiblingDispute',
  'crossJurisdictionSalvage',
  'crossPullClose', 'directPayment', 'disputeFinalize', 'disputeStart', 'e2r',
  'entityCommand', 'entityRegistryActivateBoard', 'entityRegistryCancelAction',
  'entityRegistryProposeControlBoard', 'entityRegistryReleaseControlShares',
  'entityRegistryTransfer', 'extendCredit', 'htlcPayment',
  'initOrderbookExt', 'j_abort_sent_batch', 'j_anchor', 'j_broadcast', 'j_clear_batch', 'j_event',
  'j_rebroadcast', 'lendingApprove', 'lendingBorrow', 'lendingClosePosition',
  'lendingOffer', 'lendingRepay', 'lendingSetTerms', 'mintReserves', 'openAccount',
  'orderbookSweepCrossJurisdiction', 'placeSwapOffer',
  'prepareCrossJurisdictionSwap', 'prepareDispute', 'processHtlcTimeouts', 'profile-update',
  'propose', 'proposeAccountsNow', 'proposeCancelSwap', 'r2c', 'r2e', 'r2r',
  'registerCrossJurisdictionSwap', 'removeCrossJurisdictionBookOrder',
  'requestCollateral', 'requestCredit', 'requestCrossJurisdictionClear',
  'materializeCrossJurisdictionClear', 'materializeCrossJurisdictionSwap',
  'resolveHtlcLock',
  'runtimeOutput', 'scheduledWake', 'setAccountCreditPolicy', 'setHubConfig', 'setRebalancePolicy',
  'settle_approve', 'settle_execute', 'settle_propose', 'settle_reject', 'settle_update', 'vote',
] as const satisfies readonly EntityTx['type'][];

type MissingEntityTxType = Exclude<
  EntityTx['type'],
  (typeof ENTITY_TX_TYPES)[number]
>;
const ENTITY_TX_TYPES_ARE_EXHAUSTIVE: MissingEntityTxType extends never
  ? true
  : never = true;
void ENTITY_TX_TYPES_ARE_EXHAUSTIVE;

const KNOWN_ENTITY_TX_TYPES: ReadonlySet<string> = new Set(ENTITY_TX_TYPES);

export const requireKnownEntityTxType = (
  value: unknown,
  code: string,
): EntityTx['type'] => {
  if (!value || typeof value !== 'object') throw new Error(`${code}_INVALID`);
  const type = (value as { type?: unknown }).type;
  if (type === 'customContract') {
    throw rejectFailure('ENTITY_TX_KIND_OUT_OF_PROFILE', 'ENTITY_TX_KIND_OUT_OF_PROFILE:customContract');
  }
  if (typeof type !== 'string' || !KNOWN_ENTITY_TX_TYPES.has(type)) {
    throw new Error(`${code}_TYPE_UNKNOWN:${String(type)}`);
  }
  return type as EntityTx['type'];
};
