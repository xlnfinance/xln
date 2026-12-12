export type { JFeeQuote } from '../../../runtime/j-submit/evm/evm-replacement';
/**
 * Browser Runtime module contract.
 *
 * This file defines the interface for the XLN runtime module as loaded by the browser.
 * Frontend can import these types for compile-time checking while runtime.js
 * is loaded dynamically at runtime.
 *
 * Usage in frontend:
 *   import type { XLNModule, RuntimeReplica } from '@xln/core/node/api/public/runtime-module';
 */

// Re-export identity types from ids.ts
export type {
  EntityId,
  SignerId,
  JId,
  ReplicaKey,
  EntityType,
} from '../../../protocol/identity';

// Re-export core types from types.ts
export type { RuntimeReplica, EnvSnapshot, RuntimeInput, RoutedEntityInput } from '../../../runtime/types';
export type { EntityReplica, EntityState, SwapBookEntry, JurisdictionConfig, ConsensusConfig, EntityInput } from '../../../entity/types';
export type { JReplica } from '../../../types/jurisdiction-runtime';
export type { EntityTx } from '../../../types/entity-tx';
export type { AccountReplica, AccountState, AccountFrame, Delta, DerivedDelta, AccountTx, SettlementDiff } from '../../../types/account';
export type { Xlnomy } from '../../../types/xlnomy';
export type { HubRebalanceConfig } from '../../../types/finance/rebalance';
export type { DebtEntry } from '../../../types/finance/debt';
export type { CrossJurisdictionSwapRoute } from '../../../types/cross-jurisdiction';
export type { PaymentDeliveryMode } from '../../../types/finance/payment';
export type { PersistedFrameJournal } from '../../storage/types';
export type { RuntimeFrame, StorageHead } from '../../storage/types';
export type {
  EncryptedRuntimeRecoveryBundleV1,
  RuntimeRecoveryBundleV1,
  RuntimeRecoveryMetaV1,
  RuntimeRecoverySignerV1,
  TowerLastResortPayloadV1,
  TowerAppointmentV1,
  TowerCounterDisputeRemedy,
  TowerModeV1,
  TowerReceiptV1,
} from '../../storage/recovery/bundle/types';

export type { Profile } from '../../../entity/profile';
export type { PaymentRoute } from '../../../pathfinding/pathfinding';
export type { JBatch, JBatchState } from '../../../jurisdiction/machine/batch';
export type { JAdapter } from '../../../jurisdiction/adapter/types';
export type { BookState } from '../../../books/swap';
export type {
  AccountCapacityView,
  AccountCapacitySource,
  ReceiveCapacityPlan,
  ReceiveCapacityPlanInput,
  AccountFundingPlan,
  AccountFundingPlanInput,
} from '../../../account/capacity-plan';
export type { RuntimeActivityEvent, RuntimeActivityFilters } from '../../storage/views/activity-types';
export type { DeliveryResult } from '../../../protocol/payments/delivery-result';
export type {
  RuntimeAdapter,
  RuntimeAdapterAuthLevel,
  RuntimeAdapterConfig,
  RuntimeAdapterReadQuery,
  RuntimeAdapterSendResult,
  RuntimeAdapterStatus,
  NumberedRegistrationCommand,
  NumberedRegistrationCommandResult,
} from '../runtime-adapter';
export { accountLendingBalances } from '../runtime-adapter/read/lending-balances';
export type { AccountLendingBalanceSource } from '../runtime-adapter/read/lending-balances';
export { getBestBid, getBestAsk, getBookSideLevels } from '../../../books/swap';
export { isTronChainId } from '../../../jurisdiction/adapter/chain-ids';
export {
  buildMppChallengeHeader,
  buildMppCredentialHeader,
  buildMppReceiptHeader,
  canonicalizeMppJson,
  computeMppChallengeId,
  decodeMppJson,
  encodeMppJson,
  parseMppChallengeHeader,
  parseMppCredentialHeader,
  parseMppReceiptHeader,
} from '../../../protocol/payments/mpp';
export {
  deriveCanonicalCrossJurisdictionBookOwnerForLegs,
  deriveCanonicalCrossJurisdictionMarketForLegs,
} from '../../../extensions/cross-j/market';
export {
  getJurisdictionStackId,
  parseJurisdictionStackIdentity,
} from '../../../jurisdiction/machine/jurisdiction-stack';

// Re-export identity functions types
export {
  parseReplicaKey,
  extractEntityId,
  extractSignerId,
  formatReplicaKey,
  createReplicaKey,
  isValidEntityId,
  isValidSignerId,
  toEntityId,
  toSignerId,
  toJId,
  isNumberedEntity,
  MAX_NUMBERED_ENTITY,
} from '../../../protocol/identity';
export { formatEntityDisplay } from '../../../protocol/identity/identity-display';

import type { RuntimeAdapterFrameSummary } from '../runtime-adapter/resolve';
import type {
  RuntimeAdapterGraphEntityCore,
  RuntimeAdapterGraphFrame,
} from '../runtime-adapter/read/graph-frame';
import type {
  RuntimeAdapterHistoryFrameBatch,
  RuntimeAdapterViewFrame,
} from '../runtime-adapter/read/view-frame';
import type {
	  RuntimeAdapterActivityPage,
	  RuntimeAdapterEntitySummary,
	  RuntimeAdapterPaymentRoutesResponse,
	  RuntimeAdapterSolvencySummary,
	  RuntimeAdapterSwapHistoryPage,
	  RuntimeAdapterTimelineIndexPage,
	} from '../runtime-adapter/types';

export type BrowserVMTokenInfo = {
  tokenId: number;
  symbol: string;
  name?: string;
  address?: string;
  decimals: number;
};

export type {
  RuntimeAdapterGraphEntityCore,
  RuntimeAdapterGraphFrame,
  RuntimeAdapterFrameSummary,
  RuntimeAdapterHistoryFrameBatch,
	  RuntimeAdapterViewFrame,
	  RuntimeAdapterActivityPage,
	  RuntimeAdapterEntitySummary,
	  RuntimeAdapterPaymentRoutesResponse,
	  RuntimeAdapterSolvencySummary,
	  RuntimeAdapterSwapHistoryPage,
	  RuntimeAdapterTimelineIndexPage,
	};


/**
 * Entity display info returned by getEntityDisplayInfo
 */
export interface EntityDisplayInfo {
  name: string;
  avatar: string;
  type: 'numbered' | 'lazy' | 'named';
}

/**
 * Exact browser bundle namespace; no handwritten mirror may drift.
 *
 * The production Runtime facade deliberately excludes demo scenarios. The
 * browser composition root adds them without making the financial core depend
 * on QA code.
 */
export type XLNModule = typeof import('./browser');
