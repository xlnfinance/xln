import { toAccountHeight, toEntityHeight, toJHeight, toRuntimeHeight, toUnixMs, toUnixS, type AccountHeight, type EntityHeight, type JHeight, type RuntimeHeight, type UnixMs, type UnixS, asTokenId, unixMsToUnixSFloor, unixSToUnixMs, type TokenId } from '../../../../protocol/units';
import {
  createReplicaKey,
  formatReplicaKey,
  toEntityId,
  toJId,
  toRuntimeId,
  toSignerId,
  type EntityId,
  type JId,
  type RuntimeId,
  type SignerId,
} from '../../../../protocol/identity';

import type { DecodedRuntimeEntityInputsEnvelope } from '../../../../node/network/p2p/auth/entity-input-envelope';
import type { DecodedRuntimeInput } from '../../../../runtime/decode';
import type { DecodedJInput, DecodedJTx } from '../../../../node/storage/wal/runtime-machine-schema/j';
import {
  parseSnapshotEntityKey,
} from '../../../../node/storage/keys';
import type { DecodedAccountFrame } from '../../../../account/validation/frame-validation';
import type { DecodedEntityFrame } from '../../../../entity/consensus/frame/validation';
import type { DecodedProfile } from '../../../../entity/profile';
import {
  toFrameHash,
  toStateHash,
  type FrameHash,
  type StateHash,
} from '../../../../protocol/hashes';

type Equal<A, B> =
  (<T>() => T extends A ? 1 : 2) extends
  (<T>() => T extends B ? 1 : 2) ? true : false;
type Expect<T extends true> = T;
type NotEqual<A, B> = Equal<A, B> extends true ? false : true;

type DistinctIdentities = Expect<NotEqual<EntityId, SignerId>>;
type DistinctRuntimeAndJ = Expect<NotEqual<RuntimeId, JId>>;
type DistinctTimes = Expect<NotEqual<UnixMs, UnixS>>;
type DistinctMachineHeights = Expect<NotEqual<RuntimeHeight, EntityHeight>>;
type DistinctAccountAndJHeights = Expect<NotEqual<AccountHeight, JHeight>>;
type P2PSourceIsRuntime = Expect<Equal<DecodedRuntimeEntityInputsEnvelope['sourceRuntimeId'], RuntimeId>>;
type P2PClockIsUnixMs = Expect<Equal<DecodedRuntimeEntityInputsEnvelope['sourceRuntimeTimestamp'], UnixMs>>;
type RuntimeIngressClockIsUnixMs = Expect<Equal<NonNullable<DecodedRuntimeInput['timestamp']>, UnixMs>>;
type RuntimeIngressEntityIsEntity = Expect<Equal<DecodedRuntimeInput['entityInputs'][number]['entityId'], EntityId>>;
type RuntimeIngressSignerIsSigner = Expect<Equal<DecodedRuntimeInput['entityInputs'][number]['signerId'], SignerId>>;
type RuntimeIngressTargetIsRuntime = Expect<Equal<NonNullable<DecodedRuntimeInput['entityInputs'][number]['runtimeId']>, RuntimeId>>;
type WalJurisdictionIsJId = Expect<Equal<DecodedJInput['jurisdictionName'], JId>>;
type WalJTxClockIsUnixMs = Expect<Equal<DecodedJTx['timestamp'], UnixMs>>;
type StorageRuntimeHeight = Expect<Equal<ReturnType<typeof parseSnapshotEntityKey>['height'], RuntimeHeight>>;
type DistinctFrameAndStateHashes = Expect<NotEqual<FrameHash, StateHash>>;
type AccountDecoderMintsHeight = Expect<Equal<DecodedAccountFrame['height'], AccountHeight>>;
type AccountDecoderMintsRoot = Expect<Equal<DecodedAccountFrame['accountStateRoot'], StateHash>>;
type EntityDecoderMintsHeight = Expect<Equal<DecodedEntityFrame['height'], EntityHeight>>;
type EntityDecoderMintsClock = Expect<Equal<DecodedEntityFrame['timestamp'], UnixMs>>;
type ProfileDecoderMintsEntity = Expect<Equal<DecodedProfile['entityId'], EntityId>>;
type ProfileDecoderMintsRuntime = Expect<Equal<DecodedProfile['runtimeId'], RuntimeId>>;

const entityId = toEntityId(`0x${'11'.repeat(32)}`);
const signerId = toSignerId('validator-1');

export const fintsPositiveProtocolBrands = (): readonly [
  string,
  RuntimeId,
  JId,
  UnixMs,
  UnixS,
  RuntimeHeight,
  EntityHeight,
  AccountHeight,
  JHeight,
  FrameHash,
  StateHash,
  DistinctIdentities,
  DistinctRuntimeAndJ,
  DistinctTimes,
  DistinctMachineHeights,
  DistinctAccountAndJHeights,
  P2PSourceIsRuntime,
  P2PClockIsUnixMs,
  RuntimeIngressClockIsUnixMs,
  RuntimeIngressEntityIsEntity,
  RuntimeIngressSignerIsSigner,
  RuntimeIngressTargetIsRuntime,
  WalJurisdictionIsJId,
  WalJTxClockIsUnixMs,
  StorageRuntimeHeight,
  DistinctFrameAndStateHashes,
  AccountDecoderMintsHeight,
  AccountDecoderMintsRoot,
  EntityDecoderMintsHeight,
  EntityDecoderMintsClock,
  ProfileDecoderMintsEntity,
  ProfileDecoderMintsRuntime,
] => [
  formatReplicaKey(createReplicaKey(entityId, signerId)),
  toRuntimeId(`0x${'22'.repeat(20)}`),
  toJId('31337'),
  toUnixMs(1_000),
  toUnixS(1),
  toRuntimeHeight(1),
  toEntityHeight(1),
  toAccountHeight(1),
  toJHeight(1),
  toFrameHash(`0x${'33'.repeat(32)}`),
  toStateHash(`0x${'44'.repeat(32)}`),
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
  true,
];


import { crossJDeadlines } from '../../../../extensions/cross-j/deadlines';
export const tokenBoundary: TokenId = asTokenId(65535);
export const secondsBoundary: UnixS = unixMsToUnixSFloor(toUnixMs(1999));
export const millisecondsBoundary: UnixMs = unixSToUnixMs(toUnixS(1));
export const sourcePullDeadline: UnixS = crossJDeadlines(toUnixMs(1999)).source;

import { compareEntityIds } from '../../../../protocol/identity/entity-id';
type ComparatorTakesEntityIds = Expect<Equal<Parameters<typeof compareEntityIds>, [EntityId, EntityId]>>;
type DeadlineTakesUnixMs = Expect<Equal<Parameters<typeof crossJDeadlines>[0], UnixMs>>;
export const actualApiUnitContracts: [ComparatorTakesEntityIds, DeadlineTakesUnixMs] = [true, true];
