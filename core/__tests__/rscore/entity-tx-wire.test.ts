import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { hashEntityCommandTxs } from '../../entity/command/command-codec';
import { ENTITY_TX_TYPES } from '../../entity/tx/processing/catalog';
import { validateEntityTx } from '../../entity/tx-validation';
import { decodeBinaryPayload, encodeBinaryPayload } from '../../protocol/serialization/binary-codec';
import { safeStringify } from '../../protocol/serialization';
import type { CrossJurisdictionCloseProof, CrossJurisdictionSwapRoute } from '../../types/cross-jurisdiction';
import type { EntityTx } from '../../types/entity-tx';

/**
 * Canonical EntityTx payload bytes accepted by production TypeScript admission.
 * Native development is frozen; these current TS rows do not attest Rust parity.
 */
const VECTORS = join(import.meta.dir, 'entity-tx-wire-vectors.json');
const A = `0x${'aa'.repeat(32)}`;
const B = `0x${'bb'.repeat(32)}`;
const H = `0x${'11'.repeat(32)}`;
const H2 = `0x${'22'.repeat(32)}`;
const ADDRESS = `0x${'33'.repeat(20)}`;
const SIGNER = `0x${'44'.repeat(20)}`;
// Canonical placeholder: non-zero low-s scalars with recovery byte 1.
const SIGNATURE = `0x${'55'.repeat(64)}01`;

const proof: CrossJurisdictionCloseProof = {
  orderId: 'order-1', routeHash: H, sourcePullId: 'source-pull', targetPullId: 'target-pull',
  fillRatio: 65_535, cumulativeSourceAmount: 5n, cumulativeTargetAmount: 7n,
  binaryHash: H2, closeMode: 'full',
};
const route: CrossJurisdictionSwapRoute = {
  orderId: 'order-1', makerEntityId: A, hubEntityId: B,
  source: { jurisdiction: `stack:1:${ADDRESS}`, entityId: A, counterpartyEntityId: B, tokenId: 1, amount: 5n },
  target: { jurisdiction: `stack:2:${ADDRESS}`, entityId: B, counterpartyEntityId: A, tokenId: 2, amount: 7n },
  sourceDisputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 20 },
  targetDisputeConfig: { leftResponseSeconds: 30, rightResponseSeconds: 40 },
  status: 'intent', createdAt: 100, updatedAt: 101,
};
const accountInput = {
  kind: 'ack' as const, fromEntityId: B, toEntityId: A,
  domain: { chainId: 31_337, depositoryAddress: ADDRESS },
  disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 20 },
  ack: { height: 1, frameHash: H },
};
const nestedCommandTxs: EntityTx[] = [{ type: 'chat', data: { from: 'owner', message: 'hello' } }];

const CASES = [
  { type: 'accountInput', data: accountInput },
  { type: 'admitCrossJurisdictionBookOrder', data: { route, reason: 'admit' } },
  { type: 'boardHandover', data: { board: { mode: 'proposer-based', threshold: 1n, validators: ['owner'], shares: { owner: 1n } } } },
  { type: 'chat', data: { from: 'owner', message: 'hello' } },
  { type: 'chatMessage', data: { message: 'hello', timestamp: 100, metadata: { type: 'test', counterpartyId: B } } },
  { type: 'crossJurisdictionBookOrderRemoved', data: { orderId: 'order-1', sourceEntityId: A, sourceAccountId: B, route, removedAt: 100, reason: 'done' } },
  { type: 'crossJurisdictionFillNotice', data: { orderId: 'order-1', routeHash: H, fillSeq: 1, cumulativeFillRatio: 65_535, cumulativeExecutionSourceAmount: 5n, cumulativeExecutionTargetAmount: 7n, cancelRemainder: false } },
  { type: 'crossJurisdictionForceSiblingDispute', data: { routeId: 'route-1', observedCounterpartyEntityId: B, observedAt: 100 } },
  { type: 'crossJurisdictionSalvage', data: { routeId: 'route-1', binary: '0x01', fillRatio: 1, sourceEntityId: A, sourceCounterpartyEntityId: B, observedAt: 100 } },
  { type: 'crossPullClose', data: { counterpartyEntityId: B, pullId: 'pull-1', binary: '0x01', proof, route, description: 'close' } },
  { type: 'directPayment', data: { targetEntityId: B, tokenId: 1, amount: 5n, route: [A, B], description: 'pay', deliveryMode: 'direct' } },
  { type: 'disputeFinalize', data: { counterpartyEntityId: B, description: 'finalize' } },
  { type: 'disputeStart', data: { counterpartyEntityId: B, crossJurisdictionRouteId: 'route-1', starterInitialArguments: '0x', description: 'start' } },
  { type: 'e2r', data: { contractAddress: ADDRESS, tokenType: 20, externalTokenId: 1n, internalTokenId: 1, amount: 5n } },
  { type: 'entityCommand', data: { version: 1, entityId: A, stackKey: H, boardHash: H2, boardEpoch: 0, authorSignerId: 'owner', authorSigner: SIGNER, nonce: 1n, txsHash: hashEntityCommandTxs(nestedCommandTxs), txs: nestedCommandTxs, signature: SIGNATURE } },
  { type: 'entityRegistryActivateBoard', data: { targetEntityId: A } },
  { type: 'entityRegistryCancelAction', data: { actionHash: H } },
  { type: 'entityRegistryProposeControlBoard', data: { targetEntityId: A, newBoardHash: H, actionNonce: 1n, supporterVotes: [{ entityId: B, hankoSignature: SIGNATURE }] } },
  { type: 'entityRegistryReleaseControlShares', data: { recipientAddress: SIGNER, controlAmount: 1n, dividendAmount: 2n, purpose: 'release' } },
  { type: 'entityRegistryTransfer', data: { to: SIGNER, tokenId: 1n, amount: 2n } },
  { type: 'extendCredit', data: { counterpartyEntityId: B, tokenId: 1, amount: 5n } },
  { type: 'htlcPayment', data: { targetEntityId: B, tokenId: 1, amount: 5n, maxSenderDebit: 6n, route: [A, B], description: 'htlc', deliveryMode: 'instant', startedAtMs: 100, hashlock: H } },
  { type: 'initOrderbookExt', data: { name: 'book', spreadDistribution: { makerBps: 1, takerBps: 2, hubBps: 3, makerReferrerBps: 4, takerReferrerBps: 5 }, referenceTokenId: 1, usdQuoteAuthorityEntityId: A, minTradeSize: 1n, supportedPairs: ['1/2'] } },
  { type: 'j_abort_sent_batch', data: { reason: 'abort', requeueToCurrent: true } },
  { type: 'j_anchor', data: {
    from: 'owner', jurisdictionRef: 'j1', baseHeight: 10, anchorHeight: 20, anchorBlockHash: H, stateRoot: H2,
    provenValuesRoot: H, signature: SIGNATURE,
    values: {
      tokenCount: 2n, batchNonce: 3n, actionNonce: null, reserves: new Map([[1, 5n]]),
      boardRecords: [{
        stackKey: 'j1', entityId: A, boardHash: H, boardEpoch: 1,
        previousBoardHash: H2, previousBoardValidUntil: 0,
        previousBoardHash2: H2, previousBoardValidUntil2: 0,
        source: 'BoardActivated',
      }],
    },
  } },
  { type: 'j_broadcast', data: { hankoSignature: SIGNATURE, feeOverrides: { gasBumpBps: 100, maxFeePerGasWei: '2', maxPriorityFeePerGasWei: '1' } } },
  { type: 'j_clear_batch', data: { reason: 'clear' } },
  { type: 'j_event', data: { from: SIGNER, jurisdictionRef: 'j1', baseHeight: 0, scannedThroughHeight: 0, tipBlockHash: H, eventHistoryRoot: H, rangeHash: H2, blocks: [], signature: SIGNATURE, observedAt: 100 } },
  { type: 'j_rebroadcast', data: { gasBumpBps: 100 } },
  { type: 'lendingApprove', data: { borrowerEntityId: B, tokenId: 1, termId: '1d', maxPrincipal: 5n, expiresAt: 60_000 } },
  { type: 'lendingBorrow', data: { requestId: 'request-1', hubEntityId: B, tokenId: 1, amount: 5n, termId: '1h', maxInterestBps: 100, maxLateMs: 0, expiresAt: 60_000 } },
  { type: 'lendingClosePosition', data: { hubEntityId: B, positionId: 'position-1' } },
  { type: 'lendingOffer', data: { positionId: 'position-1', hubEntityId: B, tokenId: 1, amount: 5n, termId: '1d', interestBps: 100 } },
  { type: 'lendingRepay', data: { hubEntityId: B, loanId: 'loan-1', tokenId: 1, amount: 5n } },
  { type: 'lendingSetTerms', data: { chainId: 31_337, depositoryAddress: ADDRESS, tokenId: 1, termId: '1d', savingsInterestBps: 100, loanInterestBps: 200, loanLateMs: 0, expiresAt: 60_000 } },
  { type: 'mintReserves', data: { tokenId: 1, amount: 5n } },
  { type: 'openAccount', data: { targetEntityId: B, disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 20 }, accountDomain: { chainId: 31_337, depositoryAddress: ADDRESS }, watchSeed: H, creditAmount: 5n, tokenId: 1, rebalancePolicy: { r2cRequestSoftLimit: 1n, hardLimit: 2n, maxAcceptableFee: 0n } } },
  { type: 'orderbookSweepCrossJurisdiction', data: { reason: 'sweep' } },
  { type: 'placeSwapOffer', data: { counterpartyEntityId: B, offerId: 'offer-1', giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 5n, wantTokenId: 2, wantTokenDecimals: 6, wantAmount: 7n, maxFee: 1n, minNetReceive: 6n, priceTicks: 10n, timeInForce: 0 } },
  { type: 'prepareCrossJurisdictionSwap', data: { route } },
  { type: 'prepareDispute', data: { counterpartyEntityId: B, description: 'prepare', minCooldownMs: 1, crossJurisdictionRouteId: 'route-1', starterInitialArguments: '0x' } },
  { type: 'processHtlcTimeouts', data: { expiredLocks: [{ accountId: B, lockId: 'lock-1' }] } },
  { type: 'profile-update', data: { profile: { entityId: A, name: 'alice', entityKind: 'person', sectors: ['finance'], avatar: '', bio: '', website: '' } } },
  { type: 'propose', data: { action: { type: 'collective_message', data: { message: 'proposal' } }, proposer: 'owner' } },
  { type: 'proposeAccountsNow', data: { version: 1, proposerSignerId: SIGNER, counterparties: [A, B] } },
  { type: 'proposeCancelSwap', data: { counterpartyEntityId: B, offerId: 'offer-1' } },
  { type: 'r2c', data: { counterpartyId: B, receivingEntityId: A, tokenId: 1, amount: 5n, rebalanceQuoteId: 1, rebalanceFeeTokenId: 1, rebalanceFeeAmount: 1n } },
  { type: 'r2e', data: { receivingEntity: A, tokenId: 1, amount: 5n } },
  { type: 'r2r', data: { toEntityId: B, tokenId: 1, amount: 5n } },
  { type: 'registerCrossJurisdictionSwap', data: { route } },
  { type: 'removeCrossJurisdictionBookOrder', data: { orderId: 'order-1', sourceEntityId: A, sourceAccountId: B, route, reason: 'remove' } },
  { type: 'requestCollateral', data: { counterpartyEntityId: B, tokenId: 1, amount: 5n, feeTokenId: 1, feeAmount: 1n, policyVersion: 1 } },
  { type: 'requestCredit', data: { counterpartyEntityId: B, tokenId: 1, amount: 5n, requestId: 'credit-0123456789abcdef' } },
  { type: 'requestCrossJurisdictionClear', data: { orderId: 'order-1', cancelRemainder: false, route } },
  { type: 'materializeCrossJurisdictionClear', data: { proposerSignerId: 'owner', orderId: 'order-1', binary: '0x01', proof } },
  { type: 'materializeCrossJurisdictionSwap', data: { proposerSignerId: 'owner', route } },
  { type: 'resolveHtlcLock', data: { counterpartyEntityId: B, lockId: 'lock-1', secret: H, crossJurisdictionRouteId: 'route-1', description: 'resolve' } },
  { type: 'runtimeOutput', data: { protocol: 'cross-j', sourceEntityId: A, sourceSignerId: 'owner', targetEntityId: B, entityTxs: [{ type: 'crossJurisdictionSalvage', data: { routeId: 'route-1', binary: '0x01', fillRatio: 1, sourceEntityId: A, sourceCounterpartyEntityId: B } }] } },
  { type: 'scheduledWake', data: { version: 1, proposerSignerId: 'owner', dueAt: 100, jobs: [{ kind: 'hook', id: 'hook-1', dueAt: 100 }] } },
  { type: 'setAccountCreditPolicy', data: { counterpartyEntityId: B, usdCreditLimitMinor: 50_000_000_000n, tokenHardLimits: { 1: 10_000_000_000n }, maxQuoteAgeMs: 300_000, maxRebalanceFeeBps: 50 } },
  { type: 'setHubConfig', data: { hubName: 'hub', matchingStrategy: 'amount', policyVersion: 1, routingFeePPM: 1, baseFee: 0n, swapTakerFeeBps: 1, disputeAutoFinalizeMode: 'auto', minCollateralThreshold: 1n, c2rWithdrawSoftLimit: 2n, rebalanceBaseFee: 1n, rebalanceLiquidityFeeBps: 2n, rebalanceGasFee: 3n, rebalanceTimeoutMs: 100 } },
  { type: 'setRebalancePolicy', data: { counterpartyEntityId: B, tokenId: 1, r2cRequestSoftLimit: 1n, hardLimit: 2n, maxAcceptableFee: 1n } },
  { type: 'settle_approve', data: { counterpartyEntityId: B, workspaceHash: H } },
  { type: 'settle_execute', data: { counterpartyEntityId: B, disableC2RShortcut: true } },
  { type: 'settle_propose', data: { counterpartyEntityId: B, ops: [{ type: 'r2c', tokenId: 1, amount: 5n }], executorIsLeft: true, memo: 'settle', continuation: { actions: [{ type: 'r2r', toEntityId: B, tokenId: 1, amount: 1n }], broadcast: true } } },
  { type: 'settle_reject', data: { counterpartyEntityId: B, reason: 'reject' } },
  { type: 'settle_update', data: { counterpartyEntityId: B, ops: [{ type: 'forgive', leftIsDebtor: true, tokenId: 1, debtIndex: 0, createdSeq: 1n }], executorIsLeft: false, memo: 'update' } },
  { type: 'vote', data: { proposalId: 'proposal-1', voter: 'owner', choice: 'yes', comment: 'yes' } },
] as const satisfies readonly EntityTx[];

const ENTITY_FIELDS: ReadonlyArray<readonly [field: string, only?: string]> = [
  ['counterpartyEntityId'],
  ['targetEntityId', 'directPayment'],
  ['route', 'directPayment'],
  ['counterpartyId', 'r2c'],
  ['receivingEntityId', 'r2c'],
  ['receivingEntity', 'r2e'],
  ['toEntityId', 'r2r'],
];

type Vector = Readonly<{ name: string; bytes: string }>;
const vectors = (): Vector[] => JSON.parse(readFileSync(VECTORS, 'utf8')) as Vector[];
const validatedCases = (): readonly EntityTx[] => CASES.map((tx, index) =>
  validateEntityTx(tx, `ENTITY_TX_WIRE_${index}`));

if (Bun.env['RSCORE_GENERATE_ENTITY_TX_WIRE'] === '1') {
  test('generate exhaustive EntityTx wire vectors', async () => {
    const rows = validatedCases().map(tx => ({
      name: tx.type, bytes: Buffer.from(encodeBinaryPayload(tx)).toString('hex'),
    }));
    await Bun.write(VECTORS, `${safeStringify(rows, 2)}\n`);
  });
} else describe('EntityTx wire', () => {
  test('production TypeScript admission covers exactly the canonical 68-kind catalog', () => {
    expect(validatedCases().map(tx => tx.type)).toEqual([...ENTITY_TX_TYPES]);
    expect(vectors().map(row => row.name)).toEqual([...ENTITY_TX_TYPES]);
    expect(new Set(ENTITY_TX_TYPES).size).toBe(68);
  });
  // The same rule and count: every_command_names_its_entities_by_the_canonical_id (Rust).
  test('every command names its entities by the canonical id', () => {
    const counts: Record<string, number> = {};
    for (const [field, only] of ENTITY_FIELDS) {
      const naming = CASES.filter(tx => field in tx.data && (only === undefined || tx.type === only));
      counts[only ? `${only}.${field}` : field] = naming.length;
      for (const tx of naming) {
        for (const id of [`0x${'BB'.repeat(32)}`, ` ${B}`, 'bb'.repeat(32), '0xbb']) {
          const value = field === 'route' ? [A, id] : id;
          expect(() => validateEntityTx({ ...tx, data: { ...tx.data, [field]: value } }, 'TX'))
            .toThrow(`TX_DATA_${field.toUpperCase()}_NONCANONICAL`);
        }
      }
    }
    expect(counts).toEqual({
      counterpartyEntityId: 17, 'directPayment.targetEntityId': 1, 'directPayment.route': 1,
      'r2c.counterpartyId': 1, 'r2c.receivingEntityId': 1, 'r2e.receivingEntity': 1, 'r2r.toEntityId': 1,
    });
    const trusted = {
      type: 'directPayment',
      data: {
        targetEntityId: B, tokenId: 1, amount: 5n, route: [A, B], deliveryMode: 'trusted',
        trustedGatewayEntityId: `0x${'BB'.repeat(32)}`,
      },
    };
    expect(() => validateEntityTx(trusted, 'TX')).toThrow('TX_DATA_TRUSTEDGATEWAYENTITYID_NONCANONICAL');
  });
  test('a dispute start has no counter-argument field', () => {
    const tx = { type: 'disputeStart', data: { counterpartyEntityId: B, starterCounterArguments: '0x1234' } };
    expect(() => validateEntityTx(tx, 'TX')).toThrow('starterCounterArguments');
  });
  test('TypeScript writes the reviewed shared bytes', () => {
    const recorded = new Map(vectors().map(row => [row.name, row.bytes]));
    for (const tx of validatedCases()) {
      expect(Buffer.from(encodeBinaryPayload(tx)).toString('hex')).toBe(recorded.get(tx.type));
    }
  });
  test('TypeScript reads the complete admitted transaction it wrote', () => {
    const expected = new Map(validatedCases().map(tx => [tx.type, tx]));
    for (const { name, bytes } of vectors()) {
      expect(decodeBinaryPayload(Buffer.from(bytes, 'hex'))).toEqual(expected.get(name));
    }
  });
});
