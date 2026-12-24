import { createHash } from 'node:crypto';

import { encodeAccountStateValue } from '../../../core/account/commitment/state-root';
import { createDefaultDelta } from '../../../core/account/state/delta';
import { PersistentAccountStateMap } from '../../../core/account/state/persistent-state-map';
import { hashSelfContinuationTx } from '../../../core/entity/auth/authorization';
import { computeCanonicalEntityConsensusStateHashCold, computeEntityAccountValueHash, computeEntityConsensusSectionDigestsCold } from '../../../core/entity/consensus/state-root';
import { readEntityFrameEvents } from '../../../core/entity/frame-events';
import type { EntityRuntimeContext } from '../../../core/entity/runtime-context';
import { PersistentEntityAccountMap } from '../../../core/entity/state/persistent-account-map';
import { initCrontab } from '../../../core/entity/scheduler';
import { safeStringify } from '../../../core/protocol/serialization';
import { applyEntityTx } from '../../../core/entity/tx/apply';
import { applyEntityFrame } from '../../../core/entity/consensus/frame/application';
import type { EntityCandidateEffect, EntityState } from '../../../core/entity/types';
import { canonicalAccountTxForFrameHash } from '../../../core/account/consensus/frame/hash';
import { validateEntityTx } from '../../../core/entity/tx-validation';
import type { EntityTx } from '../../../core/types/entity-tx';
import { createEmptyEnv } from '../../../core/runtime';
import { buildJEventRangeData } from '../../../core/__tests__/helpers/j-history';
import { installJurisdictions, makeJurisdiction, makeState, registerTestSigner } from '../../../core/__tests__/helpers/cross-j';

const HUB = `0x${'11'.repeat(32)}`;
const PEER = `0x${'22'.repeat(32)}`;
const EXTERNAL = `0x${'33'.repeat(32)}`;
/** The Depository pays an R2E to an address, so the id is one address with leading zero bytes. */
const EXTERNAL_ADDRESS = `0x${'00'.repeat(12)}${'33'.repeat(20)}`;
const CONTRACT = `0x${'44'.repeat(20)}`;

const digest = (value: unknown): string =>
  `0x${createHash('sha256').update(encodeAccountStateValue(value)).digest('hex')}`;

const state = (): EntityState => ({
  entityId: HUB,
  entityEncryptionPublicKey: `0x${'55'.repeat(32)}`,
  height: 0,
  timestamp: 2_000,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    threshold: 1n,
    validators: [HUB],
    shares: { [HUB]: 1n },
  },
  leaderState: { activeValidatorId: HUB, view: 0, changedAtHeight: 0 },
  reserves: new Map([[1, 100n]]),
  accounts: PersistentEntityAccountMap.empty(HUB, computeEntityAccountValueHash),
  lastFinalizedJHeight: 0,
  profile: { name: 'entity-kernel-fixture', isHub: true, avatar: '', bio: '', website: '' },
  paybook: { entries: new Map(), feesEarned: 0n },
  crontabState: initCrontab(),
  hubRebalanceConfig: {
    matchingStrategy: 'amount',
    policyVersion: 1,
    routingFeePPM: 1,
    baseFee: 0n,
    swapTakerFeeBps: 1,
    rebalanceLiquidityFeeBps: 1n,
  },
});

const env: EntityRuntimeContext = {
  state: { eReplicas: new Map(), jReplicas: new Map(), height: 0, timestamp: 2_000 },
  activeJurisdiction: 'fixture',
  error: () => undefined,
  info: () => undefined,
};

const abort = (reason: string): EntityTx => ({
  type: 'j_abort_sent_batch',
  data: { reason, requeueToCurrent: true },
});
const runtimeOutput = (...reasons: string[]): Extract<EntityTx, { type: 'runtimeOutput' }> => ({
  type: 'runtimeOutput',
  data: {
    protocol: 'cross-j',
    sourceEntityId: HUB,
    sourceSignerId: HUB,
    targetEntityId: HUB,
    entityTxs: reasons.map(abort),
  },
});

const applyRuntimeOutput = (initial: EntityState, tx: Extract<EntityTx, { type: 'runtimeOutput' }>) =>
  applyEntityFrame(env, initial, {
    version: 1,
    proposerReplicaId: `${HUB}:${HUB}`,
    entityId: HUB,
    proposerSignerId: HUB,
    parentFrameHash: 'genesis',
    height: initial.height + 1,
    gossipProfiles: [],
    peerAssertions: [],
    htlc: { version: 1, entries: [], originated: [] },
  }, [tx], 2_000, true);

const committedHash = hashSelfContinuationTx(abort('runtime-output'));
const continuationSection = (current: EntityState) =>
  computeEntityConsensusSectionDigestsCold(current).find(({ field }) => field === 'pendingSelfContinuations')?.digest ?? null;

// Authenticate the exact bytes and multiplicity. Failed wrappers must leave
// enough authority for the next valid operation, including a partial spend.
const selfContinuationVector = async () => {
  let current = state();
  current.pendingSelfContinuations = new Map([[committedHash, 2]]);
  const initialSection = continuationSection(current);
  const steps = [];
  for (const reasons of [
    ['runtime-output', 'different'],
    ['runtime-output'],
    ['runtime-output', 'runtime-output'],
    ['runtime-output'],
    ['runtime-output'],
  ]) {
    let rejection: string | null = null;
    try {
      current = (await applyRuntimeOutput(current, runtimeOutput(...reasons))).newState;
    } catch (error) {
      if (!(error instanceof Error) || !error.message.startsWith('RUNTIME_OUTPUT_SELF_CONTINUATION_UNCOMMITTED:')) throw error;
      rejection = error.message;
    }
    steps.push({
      reasons, rejection,
      remaining: current.pendingSelfContinuations?.get(committedHash) ?? 0,
      section: continuationSection(current),
    });
  }
  return { committedHash, initialSection, steps };
};

const CASES: readonly Readonly<{ name: string; tx: EntityTx }>[] = [
  {
    name: 'e2r-queues-external-token-deposit',
    tx: { type: 'e2r', data: { contractAddress: CONTRACT, tokenType: 1, externalTokenId: 7n, internalTokenId: 1, amount: 1n } },
  },
  {
    name: 'r2e-queues-external-withdrawal',
    tx: { type: 'r2e', data: { receivingEntity: EXTERNAL_ADDRESS, tokenId: 1, amount: 8n } },
  },
  {
    name: 'r2r-queues-reserve-transfer',
    tx: { type: 'r2r', data: { toEntityId: PEER, tokenId: 1, amount: 7n } },
  },
  {
    name: 'r2c-queues-remote-collateral',
    tx: { type: 'r2c', data: { receivingEntityId: PEER, counterpartyId: EXTERNAL, tokenId: 1, amount: 6n } },
  },
  { name: 'j-rebroadcast-without-sent-batch-is-a-signed-warning', tx: { type: 'j_rebroadcast', data: { gasBumpBps: 1250 } } },
  { name: 'j-abort-without-sent-batch-is-a-signed-warning', tx: { type: 'j_abort_sent_batch', data: { reason: 'fixture', requeueToCurrent: true } } },
  { name: 'j-clear-without-batch-is-a-signed-warning', tx: { type: 'j_clear_batch', data: { reason: 'fixture' } } },
  {
    name: 'runtime-output-reenters-the-canonical-reducer',
    tx: runtimeOutput('runtime-output'),
  },
  {
    name: 'process-htlc-timeouts-preserves-input-order',
    tx: {
      type: 'processHtlcTimeouts',
      data: { expiredLocks: [{ accountId: PEER, lockId: `0x${'66'.repeat(32)}` }, { accountId: EXTERNAL, lockId: `0x${'77'.repeat(32)}` }] },
    },
  },
];

// A refused transfer leaves no trace: both engines reject this one transaction by the same reason.
const REFUSALS: readonly Readonly<{ tx: EntityTx; reason: string }>[] = [
  { tx: { type: 'r2r', data: { toEntityId: `0x${'00'.repeat(32)}`, tokenId: 1, amount: 0n } }, reason: 'TOKEN_OR_AMOUNT_INVALID' },
  { tx: { type: 'r2e', data: { receivingEntity: EXTERNAL_ADDRESS, tokenId: 0, amount: 1n } }, reason: 'TOKEN_OR_AMOUNT_INVALID' },
  { tx: { type: 'r2c', data: { counterpartyId: PEER, receivingEntityId: PEER, tokenId: 1, amount: 1n } }, reason: 'ACCOUNT_PARTIES_INVALID' },
  { tx: { type: 'r2r', data: { toEntityId: PEER, tokenId: 1, amount: -1n } }, reason: 'TOKEN_OR_AMOUNT_INVALID' },
  { tx: { type: 'e2r', data: { contractAddress: CONTRACT, tokenType: 1, amount: 0n } }, reason: 'AMOUNT_INVALID' },
  { tx: { type: 'r2r', data: { toEntityId: `0x${'00'.repeat(32)}`, tokenId: 1, amount: 5n } }, reason: 'RECEIVING_ENTITY_ZERO' },
  { tx: { type: 'r2r', data: { toEntityId: PEER, tokenId: 1, amount: 0n } }, reason: 'TOKEN_OR_AMOUNT_INVALID' },
  { tx: { type: 'r2e', data: { receivingEntity: EXTERNAL_ADDRESS, tokenId: 1, amount: 0n } }, reason: 'TOKEN_OR_AMOUNT_INVALID' },
  { tx: { type: 'r2e', data: { receivingEntity: EXTERNAL, tokenId: 1, amount: 5n } }, reason: 'RECEIVING_ADDRESS_INVALID' },
  { tx: { type: 'r2e', data: { receivingEntity: `0x${'00'.repeat(32)}`, tokenId: 1, amount: 5n } }, reason: 'RECEIVING_ADDRESS_INVALID' },
  {
    tx: { type: 'r2r', data: { toEntityId: PEER, tokenId: 1, amount: 101n } },
    reason: '❌ Insufficient spendable reserve: have 100, need 101 token 1 (reserveToReserve[0])',
  },
  {
    tx: { type: 'r2e', data: { receivingEntity: EXTERNAL_ADDRESS, tokenId: 2, amount: 5n } },
    reason: '❌ Insufficient spendable reserve: have 0, need 5 token 2 (reserveToExternalToken[0])',
  },
  { tx: { type: 'r2r', data: { toEntityId: PEER, tokenId: 0, amount: 5n } }, reason: 'TOKEN_OR_AMOUNT_INVALID' },
  { tx: { type: 'r2c', data: { counterpartyId: PEER, tokenId: 1, amount: 0n } }, reason: 'TOKEN_OR_AMOUNT_INVALID' },
  { tx: { type: 'r2c', data: { counterpartyId: HUB, tokenId: 1, amount: 5n } }, reason: 'ACCOUNT_PARTIES_INVALID' },
  {
    tx: { type: 'r2c', data: { receivingEntityId: PEER, counterpartyId: EXTERNAL, tokenId: 1, amount: 101n } },
    reason: '❌ Insufficient spendable reserve for collateral deposit: have 100, need 101 token 1 (reserveToCollateral[0])',
  },
  {
    tx: { type: 'r2c', data: { counterpartyId: EXTERNAL, tokenId: 1, amount: 5n } },
    reason: '❌ Cannot deposit collateral: no account with 3333',
  },
  {
    tx: { type: 'e2r', data: { contractAddress: CONTRACT, tokenType: 1, amount: 2n } },
    reason: 'ERC721_AMOUNT_NOT_ONE',
  },
  // Every field is broken here: both engines must judge them in one order.
  {
    tx: { type: 'e2r', data: { targetEntityId: '0x33', contractAddress: '0x44', tokenType: 256, amount: 0n } },
    reason: 'INVALID_ENTITY_ID:0x33',
  },
  { tx: { type: 'e2r', data: { contractAddress: '0xAB', tokenType: 256, amount: 0n } }, reason: 'INVALID_CONTRACT:0xAB' },
  {
    tx: { type: 'e2r', data: { contractAddress: `0x${'00'.repeat(20)}`, amount: 1n } },
    reason: `INVALID_CONTRACT:0x${'00'.repeat(20)}`,
  },
  { tx: { type: 'e2r', data: { contractAddress: CONTRACT, tokenType: 256, amount: 0n } }, reason: 'E2R_TOKEN_INVALID:256:0' },
  {
    tx: { type: 'e2r', data: { contractAddress: CONTRACT, externalTokenId: -1n, amount: 1n } },
    reason: 'E2R_TOKEN_INVALID:0:-1',
  },
  { tx: { type: 'e2r', data: { contractAddress: CONTRACT, amount: 0n } }, reason: 'AMOUNT_INVALID' },
  { tx: { type: 'e2r', data: { contractAddress: CONTRACT, amount: -1n } }, reason: 'AMOUNT_INVALID' },
];

// Invalid wire fields never reach the reducer, unlike a valid command that cannot execute.
const admissionVectors = () => {
  const limit = 1n << 256n;
  const observers = (count: number): string[] => Array.from({ length: count }, (_, index) => `0x${String(index + 10).repeat(20)}`);
  const rows = [
    ...[-limit, 1n - limit, limit - 1n, limit].map(amount => ({
      type: 'r2r', data: { toEntityId: PEER, tokenId: 1, amount },
    })),
    { type: 'e2r', data: { contractAddress: CONTRACT, externalTokenId: 1n << 256n, amount: 1n } },
    { type: 'e2r', data: { contractAddress: CONTRACT, amount: 1n << 256n } },
    { type: 'r2r', data: { toEntityId: PEER, tokenId: 1, amount: -1n } },
    ...[`0x${'AB'.repeat(32)}`, `0x${'é'.repeat(32)}`, '0x33'].flatMap(id => [
      { type: 'r2r', data: { toEntityId: id, tokenId: 1, amount: 5n } },
      { type: 'r2e', data: { receivingEntity: id, tokenId: 1, amount: 5n } },
      { type: 'r2c', data: { counterpartyId: id, tokenId: 1, amount: 5n } },
      { type: 'r2c', data: { counterpartyId: EXTERNAL, receivingEntityId: id, tokenId: 1, amount: 5n } },
    ]),
    ...[-1, 1, 65535, 65536].map(tokenId => ({
      type: 'r2r', data: { toEntityId: PEER, tokenId, amount: 1n },
    })),
    ...[-1, 0, 256].map(tokenType => ({
      type: 'e2r', data: { contractAddress: CONTRACT, tokenType, amount: 1n },
    })),
    ...[
      [], observers(16), observers(17), observers(2).reverse(), [CONTRACT, CONTRACT], [`0x${'AB'.repeat(20)}`], [PEER],
    ].map(list => ({ type: 'setObservers', data: { observers: list } })),
  ];
  return JSON.parse(safeStringify(rows.map(tx => {
    try {
      validateEntityTx(tx, 'ROUTING_ADMISSION');
      return { tx, admitted: true };
    } catch {
      return { tx, admitted: false };
    }
  })));
};

const refusalVectors = async () => {
  const rows = [];
  for (const { tx, reason } of REFUSALS) {
    validateEntityTx(tx, 'ROUTING_REFUSAL_INPUT');
    const initial = state();
    const before = computeCanonicalEntityConsensusStateHashCold(initial);
    const { newState, skippedError } = await applyEntityTx(env, initial, tx);
    if (skippedError !== `ENTITY_FRAME_TX_FAILED: type=${tx.type} error=${reason}`) {
      throw new Error(`ENTITY_ROUTING_REFUSAL_EXPECTED:${tx.type}:${reason}:${skippedError ?? 'applied'}`);
    }
    if (computeCanonicalEntityConsensusStateHashCold(newState) !== before) {
      throw new Error(`ENTITY_ROUTING_REFUSAL_MUTATED:${tx.type}:${reason}`);
    }
    rows.push({ tx, reason });
  }
  // The fixture is JSON: keep its tagged BigInt form on both sides of the comparison.
  return JSON.parse(safeStringify(rows));
};

/** `ReserveReceived` is a row for the history of the TypeScript wallet and no part of what both engines commit. */
const projectEffects = (effects: readonly EntityCandidateEffect[]) => effects
  .filter(effect => effect.kind !== 'runtimeEvent' || effect.eventName !== 'ReserveReceived')
  .map(effect => ({
    kind: effect.kind,
    ...(effect.kind === 'runtimeEvent' ? { eventName: effect.eventName, data: effect.data } : {}),
  }));

export const executeEntityRoutingSemanticVectors = async () => {
  const cases = [];
  for (const spec of CASES) {
    const initial = state();
    if (spec.tx.type === 'runtimeOutput') {
      initial.pendingSelfContinuations = new Map([[committedHash, 1]]);
    }
    const result = spec.tx.type === 'runtimeOutput'
      ? await applyRuntimeOutput(initial, spec.tx)
      : await applyEntityTx(env, initial, spec.tx);
    const outbox = {
      outputs: result.outputs,
      jOutputs: result.jOutputs ?? [],
      accountTxs: (result.accountTxs ?? []).map(row => ({
        accountId: row.accountId,
        txType: row.tx.type,
        txDigest: digest(canonicalAccountTxForFrameHash(row.tx)),
      })),
      hashesToSign: result.hashesToSign ?? [],
    };
    cases.push({
      name: spec.name,
      txType: spec.tx.type,
      stateRoot: computeCanonicalEntityConsensusStateHashCold(result.newState),
      accountsRoot: result.newState.accounts.rootHash(),
      events: readEntityFrameEvents(result.newState),
      effects: projectEffects(result.candidateEffects),
      outbox,
      outboxDigest: digest(outbox),
    });
  }
  const jEnv = createEmptyEnv('entity-routing-j-event');
  const signerId = registerTestSigner(jEnv, 'entity-routing-j-event');
  const jurisdiction = makeJurisdiction('fixture-j', 31_337, '88', '99');
  installJurisdictions(jEnv, jurisdiction);
  const jState = makeState(HUB, signerId, jurisdiction);
  const event = {
    type: 'ReserveUpdated' as const,
    data: { entity: HUB, tokenId: 1, newBalance: '91' },
  };
  const jTx: Extract<EntityTx, { type: 'j_event' }> = {
    type: 'j_event',
    data: buildJEventRangeData(jState, {
      from: signerId,
      jurisdictionRef: jurisdiction.name,
      event,
      observedAt: 2_000,
      blockNumber: 43,
      blockHash: `0x${'aa'.repeat(32)}`,
      transactionHash: `0x${'bb'.repeat(32)}`,
    }, jEnv),
  };
  const jResult = await applyEntityTx(jEnv, jState, jTx);
  const jOutbox = {
    outputs: jResult.outputs,
    jOutputs: jResult.jOutputs ?? [],
    accountTxs: (jResult.accountTxs ?? []).map(row => ({
      accountId: row.accountId,
      txType: row.tx.type,
      txDigest: digest(canonicalAccountTxForFrameHash(row.tx)),
    })),
    hashesToSign: jResult.hashesToSign ?? [],
  };
  cases.push({
    name: 'j-event-applies-authenticated-reserve-finality',
    txType: 'j_event',
    stateRoot: computeCanonicalEntityConsensusStateHashCold(jResult.newState),
    accountsRoot: jResult.newState.accounts.rootHash(),
    events: readEntityFrameEvents(jResult.newState),
    effects: projectEffects(jResult.candidateEffects),
    outbox: jOutbox,
    outboxDigest: digest(jOutbox),
  });
  return {
    version: 1, canonicalSource: 'TypeScript production EntityTx reducers', cases,
    selfContinuation: await selfContinuationVector(),
    admission: admissionVectors(),
    refusals: await refusalVectors(),
  };
};
