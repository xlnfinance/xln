import { writeSync } from 'node:fs';
import {
  createEmptyEnv,
  enqueueRuntimeInput,
  getRuntimeStorageDb,
  getRuntimeWalDb,
  persistRestoredEnvToDB,
  processRuntime,
  registerSignerKey,
} from '../../../runtime';
import {
  deriveSignerAddressSync,
  deriveSignerKeySync,
  signAccountFrame,
} from '../../../account/crypto';
import { createEmptyAccountJClaimAccumulator } from '../../../account/j-claims/j-claim-accumulator';
import { LIMITS } from '../../../config/constants';
import { EMPTY_ACCOUNT_STATE_ROOT } from '../../../account/commitment/state-root';
import { deriveAccountWatchSeed } from '../../../protocol/identity/account-watch-seed';
import { createEntityFrameHashFromStateRoot } from '../../../entity/consensus/frame';
import { buildQuorumHanko } from '../../../hanko/signing';
import { getEntityLeaderState } from '../../../entity/consensus/leader';
import { generateLazyEntityId } from '../../../entity/factory';
import {
  buildEntityFrameAuthority,
  computeCanonicalEntityConsensusStateHash,
  computeEntityFrameAuthorityRoot,
} from '../../../entity/consensus/state-root';
import { materializeEntityInfraContext } from '../../../entity/consensus/proposal/infra-context';
import { readStorageFrameRecord, type StoragePersistenceBoundary } from '../../../node/storage';
import type { AccountReplica } from '../../../types/account';
import type { CertifiedEntityFrameLink, JurisdictionConfig } from '../../../entity/types';
import type { JReplica } from '../../../types/jurisdiction-runtime';
import { createTestEntityImportRuntimeTx } from '../../../qa/entity-creation-fixture';
import { createDefaultDelta } from '../../../account/state/delta';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { PersistentEntityAccountMap } from '../../../entity/state/persistent-account-map';

const [seed, requestedBoundary, importMode] = Bun.argv.slice(2);
if (!seed || !requestedBoundary) throw new Error('seed and restore boundary are required');
const boundary = requestedBoundary as StoragePersistenceBoundary;
const runtimeId = deriveSignerAddressSync(seed, '1').toLowerCase();
const signerId = runtimeId;
registerSignerKey(seed, signerId, deriveSignerKeySync(seed, '1'));
const entityId = generateLazyEntityId([signerId], 1n).toLowerCase();
const jurisdiction: JurisdictionConfig = {
  name: 'restore-import-crash',
  address: 'browservm://restore-import-crash',
  depositoryAddress: '0x000000000000000000000000000000000000dead',
  entityRegistryAddress: '0x000000000000000000000000000000000000beef',
  chainId: 31337,
};
const env = createEmptyEnv(seed);
env.runtimeId = runtimeId;
env.dbNamespace = runtimeId;
env.quietRuntimeLogs = true;
env.runtimeConfig = {
  ...env.runtimeConfig,
  storage: { ...env.runtimeConfig?.storage, enabled: false },
};
env.activeJurisdiction = jurisdiction.name;
env.state.jReplicas.set(jurisdiction.name, {
  ...jurisdiction,
  blockNumber: 0n,
  stateRoot: new Uint8Array(32),
  mempool: [],
  blockDelayMs: 0,
  lastBlockTimestamp: 0,
  rpcs: [jurisdiction.address!],
  position: { x: 0, y: 0, z: 0 },
  contracts: {
    depository: jurisdiction.depositoryAddress,
    entityRegistry: jurisdiction.entityRegistryAddress,
    account: '0x000000000000000000000000000000000000ac01',
    clauseEvaluator: '0x000000000000000000000000000000000000de17',
  },
} as JReplica);
enqueueRuntimeInput(env, {
  runtimeTxs: [createTestEntityImportRuntimeTx(env, {
    entityId,
    signerId,
    data: {
      isProposer: true,
      config: {
        mode: 'proposer-based',
        threshold: 1n,
        validators: [signerId],
        shares: { [signerId]: 1n },
        jurisdiction,
      },
    },
  })],
  entityInputs: [],
});
await processRuntime(env, []);
const replica = Array.from(env.state.eReplicas.values())[0];
if (!replica) throw new Error('restore import crash replica missing');
const counterpartyId = `0x${'ff'.repeat(32)}`;
const [leftEntity, rightEntity] = [entityId, counterpartyId].sort() as [string, string];
const restoredAccount: AccountReplica = {
  state: {
    leftEntity,
    rightEntity,
    domain: {
      chainId: jurisdiction.chainId,
      depositoryAddress: jurisdiction.depositoryAddress,
    },
    watchSeed: deriveAccountWatchSeed({
      runtimeSeed: seed,
      entityId,
      counterpartyId,
    }),
    deltas: PersistentAccountStateMap.fromEntries('deltas', Array.from(
      { length: LIMITS.MAX_ACCOUNT_TOKEN_ROWS },
      (_, index) => {
      const tokenId = index + 1;
      const delta = createDefaultDelta(tokenId);
      delta.offdelta = BigInt(tokenId);
      return [tokenId, delta];
      },
    )),
    locks: PersistentAccountStateMap.empty('locks'),
    swapOffers: PersistentAccountStateMap.empty('swapOffers'),
    pulls: PersistentAccountStateMap.empty('pulls'),
    disputeConfig: { leftResponseSeconds: 576, rightResponseSeconds: 576 },
    jNonce: 0,
    requestedRebalance: PersistentAccountStateMap.empty('requestedRebalance'),
    requestedRebalanceFeeState: PersistentAccountStateMap.empty('requestedRebalanceFeeState'),
    leftPendingJClaims: createEmptyAccountJClaimAccumulator(),
    rightPendingJClaims: createEmptyAccountJClaimAccumulator(),
    lastFinalizedJHeight: 0,
  },
  status: 'active',
  mempool: [],
  currentFrame: {
    height: 0,
    timestamp: 0,
    jHeight: 0,
    accountTxs: [],
    prevFrameHash: '',
    accountStateRoot: EMPTY_ACCOUNT_STATE_ROOT,
    stateHash: '',
  },
  currentHeight: 0,
  rollbackCount: 0,
  proofHeader: { fromEntity: entityId, toEntity: counterpartyId, nextProofNonce: 0 },
  pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
  shadow: { rebalance: {
    policy: PersistentAccountStateMap.empty('rebalanceShadowPolicy'),
    submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted'),
  } },
};
if (!(replica.state.accounts instanceof PersistentEntityAccountMap)) {
  throw new Error('restore import fixture requires committed Account graph');
}
replica.state.accounts = replica.state.accounts.updated(counterpartyId, restoredAccount);
const commitEntityFrame = async (): Promise<void> => {
  const preState = replica.state;
  const entityHeight = preState.height + 1;
  const timestamp = preState.timestamp + 1;
  const postStateWithoutHead = {
    ...preState,
    height: entityHeight,
    timestamp,
  };
  const stateRoot = computeCanonicalEntityConsensusStateHash(postStateWithoutHead);
  const postAuthority = buildEntityFrameAuthority(postStateWithoutHead);
  const authorityRoot = computeEntityFrameAuthorityRoot(postAuthority);
  const parentFrameHash = preState.height === 0 ? 'genesis' : String(preState.prevFrameHash || '');
  const txs = [];
  const entityContext = await materializeEntityInfraContext(env, replica, txs, {
    usePersistedReplayContext: true,
  });
  const hash = createEntityFrameHashFromStateRoot(
    parentFrameHash,
    entityHeight,
    timestamp,
    txs,
    [],
    entityId,
    stateRoot,
    authorityRoot,
    entityContext,
  );
  const hashesToSign = [{
    hash,
    type: 'entityFrame' as const,
    context: `entity-frame:${entityHeight}`,
  }];
  const signature = await signAccountFrame(env, signerId, hash);
  // Certified frames persist exactly their own quorum Hanko next to
  // collectedSigs; see finalization.ts installCommittedState.
  const hanko = await buildQuorumHanko(
    env,
    entityId,
    hash,
    [{ signerId, signature }],
    postStateWithoutHead.config,
    postStateWithoutHead,
  );
  const link: CertifiedEntityFrameLink = {
    frame: {
      parentFrameHash,
      height: entityHeight,
      timestamp,
      txs,
      events: [],
      hash,
      stateRoot,
      authorityRoot,
      entityContext,
      leader: {
        proposerSignerId: signerId,
        view: getEntityLeaderState(preState).view,
      },
      hashesToSign,
      collectedSigs: new Map([[signerId, [signature]]]),
      hankos: [hanko],
    },
    postAuthority,
  };
  replica.state = { ...postStateWithoutHead, prevFrameHash: hash };
  replica.certifiedFrameHead = link;
};
await commitEntityFrame();
replica.lastConsensusProgressAt = 1_000;
env.state.timestamp = 1_000;
await persistRestoredEnvToDB(env);

// Exercise the rebranched cache-clear boundary too. This key is deliberately not
// authoritative: recovery must discard it and rebuild solely from history.
await getRuntimeStorageDb(env).put(Buffer.from([0x7f]), Buffer.from('stale-cache'), { sync: true });
env.state.height += 1;
await commitEntityFrame();
replica.lastConsensusProgressAt = 2_000;
env.state.timestamp = 2_000;
if (importMode === 'same-height') {
  env.pendingNetworkOutputs = ['31', '32'].map(byte => ({
    entityId: `0x${byte.repeat(32)}`,
    signerId,
    runtimeId: `0x${byte.repeat(20)}`,
    entityTxs: [],
    sourceRuntimeFrame: { height: 2, timestamp: 2_000 },
  }));
  await persistRestoredEnvToDB(env);
  const frame = await readStorageFrameRecord(getRuntimeWalDb(env), env.state.height);
  if (!frame || frame.runtimeOutputCount !== 2) throw new Error('Expected two committed outputs before the retry');
  writeSync(1, `\nrestoreBaseline=${frame.frameHash}\n`);
}
await persistRestoredEnvToDB(env, {
  onPersistenceBoundary: (reached) => {
    if (importMode === 'same-height' && reached === 'after-restore-authoritative-swap') {
      throw new Error('An identical restore replaced the authoritative WAL');
    }
    if (reached !== boundary) return;
    process.kill(process.pid, 'SIGKILL');
  },
});
throw new Error(`SIGKILL did not stop process at ${boundary}`);
