import type { LoadIdentity } from '../boundary/worker-boundary';
import type { LaneRuntime } from '../lanes/lane-runtimes';
import type { EntityTx } from '../../../../types/entity-tx';
import {
  queueLaneRuntimeInputWave,
  readLaneAccountDetails,
  startLaneJurisdictionWatcher,
} from '../lanes/lane-runtimes';
import {
  requireBoundaryInteger,
  requireBoundaryRecord,
} from '../../../../protocol/boundary-validation';
import { safeStringify } from '../../../../protocol/serialization';
import { isLeftEntity } from '../../../../protocol/identity/entity-id';
import {
  rebalanceFeeFor,
  type RebalanceFeePolicy,
} from '../../../../account/tx/handlers/rebalance/request-collateral';
import {
  sendObserved,
  type ConnectedRuntime,
} from '../worker-runtime';
import { decodeHubCoreRecord } from '../boundary/worker-boundary';
import { LENDING_TERM_MS } from '../../../../books/lend/state';
import { hltAuthorityEvidenceRecording } from '../authority-evidence-policy';

const DISPUTE_EVIDENCE_TIMEOUT_MS = 10_000;
const SETTLEMENT_EVIDENCE_TIMEOUT_MS = 20_000;
const SETTLEMENT_QUIESCENCE_MS = 500;

type CounterpartyDisputeState = Readonly<{
  status: string;
  observedOnChain: boolean;
  finalizedJHeight: number;
}>;

export const hltAuthorityEvidenceEnabled = (): boolean =>
  hltAuthorityEvidenceRecording(process.env);

const readCounterpartyDispute = async (
  lane: LaneRuntime,
  hubRuntimeId: string,
  hubEntityId: string,
): Promise<CounterpartyDisputeState | null> => {
  const rows = await readLaneAccountDetails(lane, hubRuntimeId);
  for (const value of rows) {
    const row = requireBoundaryRecord(value, 'HLT_AUTHORITY_DISPUTE_ACCOUNT_INVALID');
    if (String(row['counterpartyId'] || '').toLowerCase() !== hubEntityId.toLowerCase()) continue;
    return {
      status: String(row['status'] || ''),
      observedOnChain: row['activeDisputeObservedOnChain'] === true,
      finalizedJHeight: requireBoundaryInteger(
        row['entityLastFinalizedJHeight'],
        'HLT_AUTHORITY_DISPUTE_J_HEIGHT_INVALID',
      ),
    };
  }
  return null;
};

const waitForHubFinalizedJHeight = async (
  hub: ConnectedRuntime,
  hubEntityId: string,
  targetJHeight: number,
): Promise<void> => {
  const deadline = Date.now() + DISPUTE_EVIDENCE_TIMEOUT_MS;
  let latest = -1;
  while (Date.now() <= deadline) {
    const core = decodeHubCoreRecord(
      await hub.adapter.read<unknown>(`entity/${hubEntityId}`),
    );
    latest = requireBoundaryInteger(
      core['lastFinalizedJHeight'],
      'HLT_AUTHORITY_HUB_J_HEIGHT_INVALID',
    );
    if (latest >= targetJHeight) return;
    await Bun.sleep(25);
  }
  throw new Error(
    `HLT_AUTHORITY_HUB_J_HEIGHT_TIMEOUT:target=${targetJHeight}:latest=${latest}`,
  );
};

const waitForCounterpartyDisputeState = async (options: Readonly<{
  lane: LaneRuntime;
  hubRuntimeId: string;
  hubEntityId: string;
  finalized: boolean;
}>): Promise<CounterpartyDisputeState | null> => {
  const deadline = Date.now() + DISPUTE_EVIDENCE_TIMEOUT_MS;
  let latest: Awaited<ReturnType<typeof readCounterpartyDispute>> = null;
  while (Date.now() <= deadline) {
    latest = await readCounterpartyDispute(
      options.lane,
      options.hubRuntimeId,
      options.hubEntityId,
    );
    if (!options.finalized && latest?.status === 'disputed' && latest.observedOnChain) return latest;
    // Quiescence omits Accounts after their active dispute is cleared. If a
    // pending diagnostic row remains, require the same terminal status.
    if (options.finalized && (latest === null || (
      latest.status === 'disputed' && !latest.observedOnChain
    ))) return latest;
    await Bun.sleep(25);
  }
  throw new Error(
    `HLT_AUTHORITY_DISPUTE_STATE_TIMEOUT:finalized=${String(options.finalized)}:` +
    safeStringify(latest),
  );
};

/** Produce one real mutual-consent dispute lifecycle on the same production
 * H1/lane pair used by the mixed workload; no synthetic event is injected. */
export const materializeCompleteDisputeEvidence = async (options: Readonly<{
  hub: ConnectedRuntime;
  hubIdentity: LoadIdentity;
  lane: LaneRuntime;
  /**
   * Second lane for the reverse lifecycle. Immediate mutual-consent finalize
   * is a non-starter right, so the hub-recorded `disputeFinalize` command the
   * canonical coverage demands requires a dispute the LANE started.
   */
  reverseLane: LaneRuntime;
}>): Promise<void> => {
  const { hub, hubIdentity, lane, reverseLane } = options;
  await startLaneJurisdictionWatcher(lane);
  await sendObserved(hub, 'hlt-authority-dispute-prepare', {
    runtimeTxs: [],
    entityInputs: [{
      entityId: hubIdentity.entityId,
      signerId: hubIdentity.signerId,
      entityTxs: [{
        type: 'prepareDispute',
        data: {
          counterpartyEntityId: lane.identity.entityId,
          description: 'hlt-authority-production-dispute',
          minCooldownMs: 0,
        },
      }],
    }],
  });
  await sendObserved(hub, 'hlt-authority-dispute-start-broadcast', {
    runtimeTxs: [],
    entityInputs: [{
      entityId: hubIdentity.entityId,
      signerId: hubIdentity.signerId,
      entityTxs: [{ type: 'j_broadcast', data: {} }],
    }],
  });
  await waitForCounterpartyDisputeState({
    lane,
    hubRuntimeId: hub.adapter.runtimeId,
    hubEntityId: hubIdentity.entityId,
    finalized: false,
  });
  await queueLaneRuntimeInputWave(0, [{
    lane,
    input: {
      runtimeTxs: [],
      entityInputs: [{
        entityId: lane.identity.entityId,
        signerId: lane.identity.signerId,
        entityTxs: [{
          type: 'disputeFinalize',
          data: {
            counterpartyEntityId: hubIdentity.entityId,
            description: 'hlt-authority-mutual-consent',
          },
        }],
      }],
    },
  }], { waitForCommit: true });
  await queueLaneRuntimeInputWave(0, [{
    lane,
    input: {
      runtimeTxs: [],
      entityInputs: [{
        entityId: lane.identity.entityId,
        signerId: lane.identity.signerId,
        entityTxs: [{ type: 'j_broadcast', data: {} }],
      }],
    },
  }], { waitForCommit: true });
  await waitForCounterpartyDisputeState({
    lane,
    hubRuntimeId: hub.adapter.runtimeId,
    hubEntityId: hubIdentity.entityId,
    finalized: true,
  });
  console.log(
    `HLT_AUTHORITY_DISPUTE_EVIDENCE_OK hub=${hubIdentity.entityId} ` +
    `counterparty=${lane.identity.entityId}`,
  );

  // Reverse lifecycle: the lane starts, the hub (non-starter) finalizes
  // immediately — this is the only flow that records a `disputeFinalize`
  // command in the hub's own runtime input.
  await startLaneJurisdictionWatcher(reverseLane);
  await queueLaneRuntimeInputWave(0, [{
    lane: reverseLane,
    input: {
      runtimeTxs: [],
      entityInputs: [{
        entityId: reverseLane.identity.entityId,
        signerId: reverseLane.identity.signerId,
        entityTxs: [{
          type: 'prepareDispute',
          data: {
            counterpartyEntityId: hubIdentity.entityId,
            description: 'hlt-authority-reverse-dispute',
            minCooldownMs: 0,
          },
        }],
      }],
    },
  }], { waitForCommit: true });
  await queueLaneRuntimeInputWave(0, [{
    lane: reverseLane,
    input: {
      runtimeTxs: [],
      entityInputs: [{
        entityId: reverseLane.identity.entityId,
        signerId: reverseLane.identity.signerId,
        entityTxs: [{ type: 'j_broadcast', data: {} }],
      }],
    },
  }], { waitForCommit: true });
  const reverseStarted = await waitForCounterpartyDisputeState({
    lane: reverseLane,
    hubRuntimeId: hub.adapter.runtimeId,
    hubEntityId: hubIdentity.entityId,
    finalized: false,
  });
  if (!reverseStarted) throw new Error('HLT_AUTHORITY_REVERSE_DISPUTE_START_MISSING');
  // The starter's watcher becoming current does not prove the finalizer has
  // applied the same J prefix. The Entity J-height advances atomically with
  // event application, so wait for the actor's own certified prefix before
  // sending a command that is intentionally rejected pre-observation.
  await waitForHubFinalizedJHeight(
    hub,
    hubIdentity.entityId,
    reverseStarted.finalizedJHeight,
  );
  await sendObserved(hub, 'hlt-authority-dispute-finalize', {
    runtimeTxs: [],
    entityInputs: [{
      entityId: hubIdentity.entityId,
      signerId: hubIdentity.signerId,
      entityTxs: [{
        type: 'disputeFinalize',
        data: {
          counterpartyEntityId: reverseLane.identity.entityId,
          description: 'hlt-authority-reverse-mutual-consent',
        },
      }],
    }],
  });
  await sendObserved(hub, 'hlt-authority-dispute-finalize-broadcast', {
    runtimeTxs: [],
    entityInputs: [{
      entityId: hubIdentity.entityId,
      signerId: hubIdentity.signerId,
      entityTxs: [{ type: 'j_broadcast', data: {} }],
    }],
  });
  await waitForCounterpartyDisputeState({
    lane: reverseLane,
    hubRuntimeId: hub.adapter.runtimeId,
    hubEntityId: hubIdentity.entityId,
    finalized: true,
  });
  console.log(
    `HLT_AUTHORITY_REVERSE_DISPUTE_EVIDENCE_OK hub=${hubIdentity.entityId} ` +
    `starter=${reverseLane.identity.entityId}`,
  );
};

type HubAccountSettlementView = Readonly<{
  currentHeight: number;
  jNonce: number;
}>;

const readHubAccountSettlementView = async (
  hub: ConnectedRuntime,
  hubEntityId: string,
  counterpartyEntityId: string,
): Promise<HubAccountSettlementView> => {
  const doc = requireBoundaryRecord(
    await hub.adapter.read<unknown>(`entity/${hubEntityId}/account/${counterpartyEntityId}`),
    'HLT_AUTHORITY_SETTLEMENT_ACCOUNT_INVALID',
  );
  const state = requireBoundaryRecord(doc['state'], 'HLT_AUTHORITY_SETTLEMENT_ACCOUNT_STATE_INVALID');
  return {
    currentHeight: requireBoundaryInteger(
      doc['currentHeight'],
      'HLT_AUTHORITY_SETTLEMENT_ACCOUNT_HEIGHT_INVALID',
    ),
    jNonce: requireBoundaryInteger(state['jNonce'], 'HLT_AUTHORITY_SETTLEMENT_J_NONCE_INVALID'),
  };
};

const waitForHubAccountSettlement = async (options: Readonly<{
  hub: ConnectedRuntime;
  hubEntityId: string;
  counterpartyEntityId: string;
  code: string;
  predicate: (view: HubAccountSettlementView) => boolean;
}>): Promise<HubAccountSettlementView> => {
  const deadline = Date.now() + SETTLEMENT_EVIDENCE_TIMEOUT_MS;
  let latest: HubAccountSettlementView | null = null;
  while (Date.now() <= deadline) {
    latest = await readHubAccountSettlementView(
      options.hub,
      options.hubEntityId,
      options.counterpartyEntityId,
    );
    if (options.predicate(latest)) return latest;
    await Bun.sleep(25);
  }
  throw new Error(`${options.code}:${safeStringify(latest)}`);
};

/** Wait until the bilateral Account stops committing frames for one short
 * window. Settlement readiness is not exposed by the compact Account view, so
 * the observable proxy is Account height quiescence after the proposal. */
const waitForHubAccountQuiescence = async (
  hub: ConnectedRuntime,
  hubEntityId: string,
  counterpartyEntityId: string,
  minHeight: number,
  code: string,
): Promise<HubAccountSettlementView> => {
  const deadline = Date.now() + SETTLEMENT_EVIDENCE_TIMEOUT_MS;
  let stableSince = Date.now();
  let latest = await readHubAccountSettlementView(hub, hubEntityId, counterpartyEntityId);
  while (Date.now() <= deadline) {
    const next = await readHubAccountSettlementView(hub, hubEntityId, counterpartyEntityId);
    if (next.currentHeight !== latest.currentHeight) {
      latest = next;
      stableSince = Date.now();
    } else if (
      latest.currentHeight >= minHeight
      && Date.now() - stableSince >= SETTLEMENT_QUIESCENCE_MS
    ) return latest;
    await Bun.sleep(25);
  }
  throw new Error(`${code}:${safeStringify(latest)}`);
};

/** Produce one real bilateral settlement lifecycle on the production H1/lane
 * pair: settle_propose (reserve-to-reserve), counterparty hanko, settle_execute,
 * J batch broadcast, AccountSettled observation and its Account claim. Uses the
 * same commands as the Rust H1 Account settlement smoke; no synthetic event. */
export const materializeCompleteSettlementEvidence = async (options: Readonly<{
  hub: ConnectedRuntime;
  hubIdentity: LoadIdentity;
  lane: LaneRuntime;
  tokenId: number;
}>): Promise<void> => {
  const { hub, hubIdentity, lane, tokenId } = options;
  const hubEntityId = hubIdentity.entityId;
  const counterpartyEntityId = lane.identity.entityId;
  const account = { hub, hubEntityId, counterpartyEntityId } as const;
  await startLaneJurisdictionWatcher(lane);
  const before = await readHubAccountSettlementView(hub, hubEntityId, counterpartyEntityId);
  await sendObserved(hub, 'hlt-authority-settle-propose', {
    runtimeTxs: [],
    entityInputs: [{
      entityId: hubEntityId,
      signerId: hubIdentity.signerId,
      entityTxs: [{
        type: 'settle_propose',
        data: {
          counterpartyEntityId,
          ops: [{ type: 'r2r', tokenId, amount: 1n }],
          memo: 'hlt-authority-production-settlement',
        },
      }],
    }],
  });
  // The lane auto-approves a reserve-to-reserve move it does not pay for. The
  // hub Account advances by its proposal frame and the counterparty hanko.
  const ready = await waitForHubAccountQuiescence(
    hub, hubEntityId, counterpartyEntityId,
    before.currentHeight + 2,
    'HLT_AUTHORITY_SETTLEMENT_READY_TIMEOUT',
  );
  await sendObserved(hub, 'hlt-authority-settle-execute', {
    runtimeTxs: [],
    entityInputs: [{
      entityId: hubEntityId,
      signerId: hubIdentity.signerId,
      entityTxs: [{ type: 'settle_execute', data: { counterpartyEntityId } }],
    }],
  });
  const submitted = await waitForHubAccountSettlement({
    ...account,
    code: 'HLT_AUTHORITY_SETTLEMENT_SUBMITTED_TIMEOUT',
    predicate: view => view.currentHeight > ready.currentHeight,
  });
  await sendObserved(hub, 'hlt-authority-settle-broadcast', {
    runtimeTxs: [],
    entityInputs: [{
      entityId: hubEntityId,
      signerId: hubIdentity.signerId,
      entityTxs: [{ type: 'j_broadcast', data: {} }],
    }],
  });
  const finalized = await waitForHubAccountSettlement({
    ...account,
    code: 'HLT_AUTHORITY_SETTLEMENT_FINALITY_TIMEOUT',
    predicate: view => view.jNonce > before.jNonce && view.currentHeight > submitted.currentHeight,
  });
  console.log(
    `HLT_AUTHORITY_SETTLEMENT_EVIDENCE_OK hub=${hubEntityId} counterparty=${counterpartyEntityId} ` +
    `accountHeights=${before.currentHeight}->${ready.currentHeight}->${submitted.currentHeight}->${finalized.currentHeight} ` +
    `jNonce=${before.jNonce}->${finalized.jNonce}`,
  );
};

/** A settlement proposal the counterparty will not auto-sign (forgiveness is
 * always an explicit bilateral escape hatch), revised once with settle_update
 * while unsigned, then cleared with settle_reject. Covers the upsert revision
 * and clear transitions the plain propose/execute lifecycle never emits. */
export const materializeSettlementRevisionEvidence = async (options: Readonly<{
  hub: ConnectedRuntime;
  hubIdentity: LoadIdentity;
  lane: LaneRuntime;
  tokenId: number;
}>): Promise<void> => {
  const { hub, hubIdentity, lane, tokenId } = options;
  const hubEntityId = hubIdentity.entityId;
  const counterpartyEntityId = lane.identity.entityId;
  const hubCommand = async (label: string, entityTx: EntityTx): Promise<void> => {
    await sendObserved(hub, label, {
      runtimeTxs: [],
      entityInputs: [{ entityId: hubEntityId, signerId: hubIdentity.signerId, entityTxs: [entityTx] }],
    });
  };
  const before = await readHubAccountSettlementView(hub, hubEntityId, counterpartyEntityId);
  await hubCommand('hlt-authority-settle-propose-forgive', {
    type: 'settle_propose',
    data: {
      counterpartyEntityId,
      ops: [{ type: 'forgive', leftIsDebtor: true, tokenId, debtIndex: 0, createdSeq: 1n }],
      memo: 'hlt-authority-revision-v1',
    },
  });
  const proposed = await waitForHubAccountQuiescence(
    hub, hubEntityId, counterpartyEntityId, before.currentHeight + 1,
    'HLT_AUTHORITY_SETTLEMENT_REVISION_PROPOSE_TIMEOUT',
  );
  await hubCommand('hlt-authority-settle-update', {
    type: 'settle_update',
    data: {
      counterpartyEntityId,
      ops: [{ type: 'forgive', leftIsDebtor: true, tokenId, debtIndex: 0, createdSeq: 1n }],
      memo: 'hlt-authority-revision-v2',
    },
  });
  const updated = await waitForHubAccountQuiescence(
    hub, hubEntityId, counterpartyEntityId, proposed.currentHeight + 1,
    'HLT_AUTHORITY_SETTLEMENT_REVISION_UPDATE_TIMEOUT',
  );
  await hubCommand('hlt-authority-settle-reject', {
    type: 'settle_reject',
    data: { counterpartyEntityId, reason: 'hlt-authority-revision-cleared' },
  });
  const cleared = await waitForHubAccountQuiescence(
    hub, hubEntityId, counterpartyEntityId, updated.currentHeight + 1,
    'HLT_AUTHORITY_SETTLEMENT_REVISION_REJECT_TIMEOUT',
  );
  console.log(
    `HLT_AUTHORITY_SETTLEMENT_REVISION_EVIDENCE_OK hub=${hubEntityId} counterparty=${counterpartyEntityId} ` +
    `accountHeights=${before.currentHeight}->${proposed.currentHeight}->${updated.currentHeight}->${cleared.currentHeight}`,
  );
};

/** The hub's committed rebalance fee terms the lane must prepay; the Account
 * handler rejects any other version or a lower fee. */
const readHubRebalanceFeePolicy = async (
  hub: ConnectedRuntime,
  hubEntityId: string,
  counterpartyEntityId: string,
  tokenId: number,
): Promise<RebalanceFeePolicy> => {
  const doc = requireBoundaryRecord(
    await hub.adapter.read<unknown>(`entity/${hubEntityId}/account/${counterpartyEntityId}`),
    'HLT_AUTHORITY_COLLATERAL_ACCOUNT_INVALID',
  );
  const state = requireBoundaryRecord(doc['state'], 'HLT_AUTHORITY_COLLATERAL_ACCOUNT_STATE_INVALID');
  const policies = state['rebalanceFeePolicies'];
  if (!(policies instanceof Map)) throw new Error('HLT_AUTHORITY_COLLATERAL_POLICIES_MISSING');
  const sides = requireBoundaryRecord(policies.get(tokenId), 'HLT_AUTHORITY_COLLATERAL_POLICY_MISSING');
  const policy = requireBoundaryRecord(
    sides[isLeftEntity(hubEntityId, counterpartyEntityId) ? 'left' : 'right'],
    'HLT_AUTHORITY_COLLATERAL_HUB_POLICY_MISSING',
  );
  const fee = (key: string): bigint => {
    const value = policy[key];
    if (typeof value !== 'bigint' || value < 0n) throw new Error(`HLT_AUTHORITY_COLLATERAL_POLICY_${key}_INVALID`);
    return value;
  };
  return {
    policyVersion: requireBoundaryInteger(policy['policyVersion'], 'HLT_AUTHORITY_COLLATERAL_POLICY_VERSION_INVALID', 1),
    baseFee: fee('baseFee'),
    gasFee: fee('gasFee'),
    liquidityFeeBps: fee('liquidityFeeBps'),
  };
};

/** The lane asks the hub for collateral (V1 rebalance request): one
 * request_collateral Account frame with the prepaid fee, committed on the
 * production hub Account. */
export const materializeCollateralRequestEvidence = async (options: Readonly<{
  hub: ConnectedRuntime;
  hubIdentity: LoadIdentity;
  lane: LaneRuntime;
  tokenId: number;
}>): Promise<void> => {
  const { hub, hubIdentity, lane, tokenId } = options;
  const hubEntityId = hubIdentity.entityId;
  const counterpartyEntityId = lane.identity.entityId;
  const before = await readHubAccountSettlementView(hub, hubEntityId, counterpartyEntityId);
  const policy = await readHubRebalanceFeePolicy(hub, hubEntityId, counterpartyEntityId, tokenId);
  // Like the wallet, request more than the prepaid fee so the committed request
  // carries a positive net amount; doubling leaves room for the liquidity bps.
  const amount = 2n * (policy.baseFee + policy.gasFee) + 1n;
  const feeAmount = rebalanceFeeFor(policy, amount);
  if (feeAmount >= amount) throw new Error(`HLT_AUTHORITY_COLLATERAL_FEE_EXCEEDS_AMOUNT:${feeAmount}:${amount}`);
  await queueLaneRuntimeInputWave(0, [{
    lane,
    input: {
      runtimeTxs: [],
      entityInputs: [{
        entityId: counterpartyEntityId,
        signerId: lane.identity.signerId,
        entityTxs: [{
          type: 'requestCollateral',
          data: { counterpartyEntityId: hubEntityId, tokenId, amount, feeAmount, policyVersion: policy.policyVersion },
        }],
      }],
    },
  }], { waitForCommit: true });
  const committed = await waitForHubAccountSettlement({
    hub, hubEntityId, counterpartyEntityId,
    code: 'HLT_AUTHORITY_COLLATERAL_REQUEST_TIMEOUT',
    predicate: view => view.currentHeight > before.currentHeight,
  });
  console.log(
    `HLT_AUTHORITY_COLLATERAL_REQUEST_EVIDENCE_OK hub=${hubEntityId} counterparty=${counterpartyEntityId} ` +
    `accountHeights=${before.currentHeight}->${committed.currentHeight}`,
  );
};

/** Live lending claims on one hub Account, keyed by position or loan id. */
const waitForLendingClaims = async (
  hub: ConnectedRuntime,
  hubEntityId: string,
  counterpartyEntityId: string,
  code: string,
  predicate: (claims: ReadonlyMap<string, Record<string, unknown>>) => boolean,
): Promise<ReadonlyMap<string, Record<string, unknown>>> => {
  const deadline = Date.now() + SETTLEMENT_EVIDENCE_TIMEOUT_MS;
  let claims = new Map<string, Record<string, unknown>>();
  while (Date.now() <= deadline) {
    const doc = requireBoundaryRecord(
      await hub.adapter.read<unknown>(`entity/${hubEntityId}/account/${counterpartyEntityId}`), code);
    const subcontracts = requireBoundaryRecord(doc['state'], code)['subcontracts'];
    claims = new Map(subcontracts instanceof Map
      ? [...subcontracts].map(([id, claim]) => [String(id), requireBoundaryRecord(claim, code)]) : []);
    if (predicate(claims)) return claims;
    await Bun.sleep(25);
  }
  throw new Error(`${code}:${safeStringify(claims)}`);
};

/** One bank lifecycle on two Accounts: signed terms and facility, a demand
 * deposit, a loan repaid in two parts, and the deposit withdrawn. */
export const materializeLendingEvidence = async (options: Readonly<{
  hub: ConnectedRuntime;
  hubIdentity: LoadIdentity;
  saver: LaneRuntime;
  borrower: LaneRuntime;
  tokenId: number;
}>): Promise<void> => {
  const { hub, hubIdentity, saver, borrower, tokenId } = options;
  const hubEntityId = hubIdentity.entityId;
  const laneCommand = (lane: LaneRuntime, entityTx: EntityTx): Promise<void> => queueLaneRuntimeInputWave(0, [{
    lane,
    input: { runtimeTxs: [], entityInputs: [{
      entityId: lane.identity.entityId, signerId: lane.identity.signerId, entityTxs: [entityTx],
    }] },
  }], { waitForCommit: true });
  const claimsOf = (lane: LaneRuntime, code: string, predicate: Parameters<typeof waitForLendingClaims>[4]) =>
    waitForLendingClaims(hub, hubEntityId, lane.identity.entityId, `HLT_AUTHORITY_LENDING_${code}_TIMEOUT`, predicate);
  const account = requireBoundaryRecord(
    await hub.adapter.read<unknown>(`entity/${hubEntityId}/account/${borrower.identity.entityId}`),
    'HLT_AUTHORITY_LENDING_ACCOUNT_INVALID',
  );
  const domain = requireBoundaryRecord(
    requireBoundaryRecord(account['state'], 'HLT_AUTHORITY_LENDING_STATE_INVALID')['domain'],
    'HLT_AUTHORITY_LENDING_DOMAIN_INVALID',
  );
  const stack = {
    chainId: requireBoundaryInteger(domain['chainId'], 'HLT_AUTHORITY_LENDING_CHAIN_INVALID', 1),
    depositoryAddress: String(domain['depositoryAddress']),
    tokenId,
  };
  const before = await readHubAccountSettlementView(hub, hubEntityId, borrower.identity.entityId);
  const expiresAt = Date.now() + LENDING_TERM_MS['1d'];
  await sendObserved(hub, 'hlt-authority-lending-terms', {
    runtimeTxs: [],
    entityInputs: [{ entityId: hubEntityId, signerId: hubIdentity.signerId, entityTxs: [
      { type: 'lendingSetTerms', data: {
        ...stack, termId: 'demand', savingsInterestBps: 300, loanInterestBps: 0, loanLateMs: 0, expiresAt } },
      { type: 'lendingSetTerms', data: {
        ...stack, termId: '1h', savingsInterestBps: 100, loanInterestBps: 200, loanLateMs: LENDING_TERM_MS['1h'], expiresAt } },
      { type: 'lendingApprove', data: {
        borrowerEntityId: borrower.identity.entityId, tokenId, termId: '1h', maxPrincipal: 2_500n, expiresAt } },
    ] }],
  });
  await waitForHubAccountQuiescence(hub, hubEntityId, borrower.identity.entityId, before.currentHeight,
    'HLT_AUTHORITY_LENDING_FACILITY_TIMEOUT');
  const positionId = 'lend-1111111111111111';
  await laneCommand(saver, { type: 'lendingOffer', data: {
    positionId, hubEntityId, tokenId, amount: 5_000n, termId: 'demand', interestBps: 300 } });
  await claimsOf(saver, 'DEPOSIT', claims => claims.size === 1);
  await laneCommand(borrower, { type: 'lendingBorrow', data: {
    requestId: 'borrow-2222222222222222', hubEntityId, tokenId, amount: 2_500n, termId: '1h',
    maxInterestBps: 200, maxLateMs: LENDING_TERM_MS['1h'], expiresAt: Date.now() + 300_000 } });
  const [loan] = [...await claimsOf(borrower, 'LOAN', claims => claims.size === 1)];
  if (!loan) throw new Error('HLT_AUTHORITY_LENDING_LOAN_MISSING');
  const repay = (amount: bigint): Promise<void> => laneCommand(borrower, {
    type: 'lendingRepay', data: { hubEntityId, loanId: loan[0], tokenId, amount } });
  await repay(1_000n);
  await claimsOf(borrower, 'PART_REPAY', claims => claims.get(loan[0])?.['principal'] !== loan[1]['principal']);
  await repay(20_000n);
  await claimsOf(borrower, 'REPAY', claims => claims.size === 0);
  await laneCommand(saver, { type: 'lendingClosePosition', data: { hubEntityId, positionId } });
  await claimsOf(saver, 'WITHDRAW', claims => claims.size === 0);
  console.log(`HLT_AUTHORITY_LENDING_EVIDENCE_OK hub=${hubEntityId} loan=${loan[0]} position=${positionId}`);
};
