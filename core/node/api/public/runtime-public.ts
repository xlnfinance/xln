/**
 * Stable convenience exports for UI, tooling, and tests.
 *
 * These helpers do not participate in the Runtime frame transition. Keeping
 * them outside core/runtime/composition.ts makes the money-moving path easier to audit.
 */
export { toEntityId } from '../../../protocol/identity';
export { seedBrowserJurisdictionsCache } from '../../../jurisdiction/adapter/kernel/jurisdiction-loader';

export * from './public-utilities';
export { planReceiveCapacity, readAccountCapacity, planAccountFunding } from '../../../account/capacity-plan';
export type {
  AccountCapacitySource,
  AccountCapacityView,
  AccountCapacityViewInput,
  ReceiveCapacityPlan,
  ReceiveCapacityPlanInput,
  AccountFundingPlan,
  AccountFundingPlanInput,
} from '../../../account/capacity-plan';
export {
  planSwapCommand,
} from '../../../runtime/swap-cmd/swap-command-plan';
export type {
  CrossJurisdictionSwapCommandPlan,
  SameJurisdictionSwapCommandPlan,
  SwapCommandPlan,
  SwapCommandPlanInput,
  SwapCommandPreparedOrder,
} from '../../../runtime/swap-cmd/swap-command-plan';
export { enqueueRuntimeInput } from '../../../runtime/mempool/input-queue';
export { EmbeddedRuntimeAdapter, RemoteRuntimeAdapter } from '../runtime-adapter';
export { readRuntimeFrameReceipts } from '../runtime-adapter/frame-receipts';
export { findPaymentRoutes } from '../runtime-adapter/read/payment-routes';
export type {
  RuntimeAdapter,
  RuntimeAdapterConfig,
  RuntimeAdapterReadQuery,
  RuntimeAdapterAuthLevel,
  RuntimeAdapterStatus,
  NumberedRegistrationCommand,
  NumberedRegistrationCommandResult,
} from '../runtime-adapter';
export type {
  EntityId,
  SignerId,
  JId,
  ReplicaKey,
} from '../../../protocol/identity';
export {
  deriveSignerKeySync,
  getCachedSignerPrivateKey,
  registerSignerKey,
  prewarmNumericSigners,
  clearSignerKeys,
} from '../../../account/crypto.js';
export { clearHtlcSecrets } from '../../../protocol/htlc/multi-recipient.js';
export type {
  EncryptedRuntimeRecoveryBundleV1,
  RuntimeRecording,
  RuntimeRecoveryBundleV1,
  RuntimeRecoveryMetaV1,
  RuntimeRecoverySignerV1,
  TowerAppointmentOwnerProofV1,
  TowerAppointmentV1,
  TowerDiscoverResponseV1,
  TowerEncryptedPayloadV1,
  TowerReceiptV1,
  TowerRestoreRequestV1,
  TowerRestoreResponseV1,
} from '../../storage/recovery/bundle/types';
export {
  buildRuntimeRecoveryBundle,
  validateRuntimeRecoveryBundle,
} from '../../storage/recovery/bundle';
// Wallet and external recovery drills capture the signed body at a committed
// Account head, before a later payment advances it.
export { buildAccountProofBodyFromJurisdictions } from '../../../account/consensus/helpers';
export { encodeTowerCounterDisputeRemedy } from '../../watchtower/action';
// Restoring a lost device from a watchtower, and appointing one to answer a
// dispute, are wallet-independent. Both wallets consume them from here.
export * from '../../storage/recovery/discovery';
export {
  deriveRuntimeSignerAddress,
  deriveRuntimeSignerPrivateKey,
  normalizeRuntimeId,
} from '../../storage/recovery/bundle/seed-identity';
export {
  buildDelayedLastResortAppointments,
  readOnchainWatchtowerMinSequence,
} from '../../watchtower/last-resort-appointment';
export type {
  LastResortAppointmentContext,
  LastResortEntityContext,
  LastResortTowerAppointmentUpload,
} from '../../watchtower/last-resort-appointment';
export { buildRuntimeRecording } from '../../storage/recovery/bundle/recording';
export {
  buildTowerAppointmentOwnerMessage,
  decryptRuntimeRecoveryBundle,
  decryptTowerPayloadWithWatchSeed,
  deriveRuntimeRecoveryActionLookupKey,
  deriveRuntimeRecoveryLookupKey,
  encryptTowerPayloadForWatchSeed,
  encryptRuntimeRecoveryBundle,
} from '../../storage/recovery/bundle/crypto';
export { buildSingleSignerHanko } from '../../../hanko/batch';
export { createJAdapter } from '../../../jurisdiction/adapter';
export { replaceJurisdictionRpc } from '../../../runtime/recovery/j-rpc-replace';
export { reconnectJurisdiction } from '../../../runtime/recovery/j-adapter-restore';
export { ensurePendingNumberedRegistrationsResumed } from '../../../runtime/registration/numbered/numbered-registration-driver';
export type { JAdapter, JAdapterConfig, JAdapterMode, JEvent } from '../../../jurisdiction/adapter';
export { applyJEventsToEnv, buildJEventsRuntimeInput } from '../../../jurisdiction/adapter/watcher';
export { getJWatcherDrainStatus, isJWatcherDrainComplete, observeJWatcherDrainProgress, getJWatcherDrainProgressKey } from '../../../jurisdiction/adapter/operations/backlog-drain-status';
export { drainJWatcherBacklog, readChainBeforePaying } from '../../../jurisdiction/adapter/operations/backlog-drain';
export { setRuntimeDeliveryReady } from '../../../runtime/envelope/p2p-lifecycle';
export { getMemberSyncDueAt } from '../../../entity/consensus/authority/member-sync';
export { assertRuntimeCommandReady } from '../../../runtime/replica/lifecycle';
export {
  getActiveJAdapter,
  getEntityJAdapter,
  buildDebtEnforcementRuntimeInputFromProjection,
  buildDebtEnforcementRuntimeInput,
} from '../../../runtime/j-submit/api';
export type {
  CrossJurisdictionSwapSubmitParams,
  CrossJurisdictionSwapSubmitResult,
  DebtEnforcementProjectionRuntimeInputParams,
  DebtEnforcementRuntimeInputParams,
} from '../../../runtime/j-submit/api';
