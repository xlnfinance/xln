import { describe, expect, test } from 'bun:test';

import {
  classifyEntityInputApplyFailure,
  entityInputFailureDisposition,
  MalformedEntityFrameInputError,
} from '../../../../entity/tx/processing/invariant-errors';
import {
  FailureDispositionError,
  haltRuntimeFailure,
  rejectFailure,
  retryFailure,
} from '../../../../protocol/errors/failure-taxonomy';
import { handleE2R } from '../../../../entity/tx/handlers/j-batch/moves/e2r';
import { validateEntityTx } from '../../../../entity/tx-validation';
import { handleR2E } from '../../../../entity/tx/handlers/j-batch/moves/r2e';
import { handleR2R } from '../../../../entity/tx/handlers/j-batch/moves/r2r';
import { handleR2C } from '../../../../entity/tx/handlers/j-batch/moves/r2c';
import { handlePrepareDispute } from '../../../../entity/tx/handlers/dispute';
import { UINT256_MAX } from '../../../../protocol/boundary/integer-ranges';
import { applyEntityFrame } from '../../../../entity/consensus/frame/application';
import { createEmptyEnv } from '../../../../runtime';
import { materializeEntityInfraContext } from '../../../../entity/consensus/proposal/infra-context';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import { computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { initCrontab } from '../../../../entity/scheduler';
import type { ConsensusConfig, EntityState } from '../../../../entity/types';
import { getInboundAccountProposalPreRejectError, refusedAccountFrames } from '../../../../entity/account/inbound-pre-reject';
import type { AccountInput } from '../../../../types/account';
import { makeAccount, openWritableEntityAccounts, markPeerSigned } from '../../../helpers/cross-j';
import { toEntityId } from '../../../../protocol/identity';

const makeTestEntityState = (entityId: string): EntityState => createEntityFrameCandidateState({
  entityId,
  height: 0,
  timestamp: 1_000,
  nonces: new Map(),
  proposals: new Map(),
  config: {
    mode: 'proposer-based',
    threshold: 1n,
    validators: [entityId],
    shares: { [entityId]: 1n },
  } as ConsensusConfig,
  reserves: new Map(),
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  deferredAccountProposals: new Map(),
  lastFinalizedJHeight: 0,
  profile: { name: 'Audit Entity', isHub: false, avatar: '', bio: '', website: '' },
  entityEncryptionPublicKey: `0x${'00'.repeat(32)}`,
  paybook: { entries: new Map(), feesEarned: 0n },
  swapTradingPairs: [],
  crontabState: initCrontab(),
});

describe('EntityInput typed failure dispositions', () => {
  test('branches on disposition even when every human message is identical', () => {
    const message = 'operator text may change freely';
    const failures = [
      rejectFailure('PEER_MALFORMED', message),
      retryFailure('PEER_HEAD_STALE', message),
      new FailureDispositionError('dispute', 'SIGNED_REPLAY_UNSAFE', message),
      haltRuntimeFailure('STATE_ROOT_DIVERGED', message),
    ] as const;

    expect(failures.map(classifyEntityInputApplyFailure)).toEqual([
      'malformed-ingress',
      'retryable-ingress',
      'signed-dispute',
      'state-machine-invariant',
    ]);
    expect(failures.map(error => entityInputFailureDisposition(classifyEntityInputApplyFailure(error))))
      .toEqual(['reject', 'retry', 'dispute', 'halt_runtime']);
  });

  test('B12: r2e, r2r, and e2r admission rejections emit typed MalformedEntityFrameInputError (reject, never halt)', async () => {
    const entityId = `0x${'11'.repeat(32)}`;
    const targetId = `0x${'22'.repeat(32)}`;
    const state = makeTestEntityState(entityId);

    const r2eErr = await (async () => handleR2E(createEntityFrameCandidateState(state), {
      type: 'r2e',
      data: { receivingEntity: `0x${'00'.repeat(12)}${'22'.repeat(20)}`, tokenId: 1, amount: 100n },
    }))().catch(e => e);
    expect(r2eErr).toBeInstanceOf(MalformedEntityFrameInputError);
    expect(entityInputFailureDisposition(classifyEntityInputApplyFailure(r2eErr))).toBe('reject');

    const r2rErr = await (async () => handleR2R(createEntityFrameCandidateState(state), {
      type: 'r2r',
      data: { toEntityId: targetId, tokenId: 1, amount: 100n },
    }))().catch(e => e);
    expect(r2rErr).toBeInstanceOf(MalformedEntityFrameInputError);
    expect(entityInputFailureDisposition(classifyEntityInputApplyFailure(r2rErr))).toBe('reject');

    const e2rErr = await (async () => handleE2R(createEntityFrameCandidateState(state), {
      type: 'e2r',
      data: { contractAddress: '0x0000000000000000000000000000000000000000', amount: 10n },
    }))().catch(e => e);
    expect(e2rErr).toBeInstanceOf(MalformedEntityFrameInputError);
    expect(entityInputFailureDisposition(classifyEntityInputApplyFailure(e2rErr))).toBe('reject');
  });

  test('an admitted external deposit credits the reserve of its named recipient', async () => {
    const recipient = `0x${'ab'.repeat(32)}`;
    const deposit = {
      type: 'e2r',
      data: { contractAddress: `0x${'22'.repeat(20)}`, targetEntityId: recipient, amount: 7n },
    } as const;
    expect(validateEntityTx(deposit, 'E2R_RECIPIENT')).toEqual(deposit);
    const { newState } = await handleE2R(createEntityFrameCandidateState(makeTestEntityState(`0x${'11'.repeat(32)}`)), deposit);
    expect(newState.jBatchState?.batch.externalTokenToReserve[0]?.entity).toBe(recipient);
    const zero = { ...deposit, data: { ...deposit.data, targetEntityId: `0x${'00'.repeat(32)}` } };
    const refused = await (async () => handleE2R(createEntityFrameCandidateState(makeTestEntityState(`0x${'11'.repeat(32)}`)), zero))().catch(error => error);
    expect(refused).toBeInstanceOf(MalformedEntityFrameInputError);
  });

  test('a deposit stores one spelling of its token address and refuses what Rust cannot hold', async () => {
    const deposit = async (data: { contractAddress: string; tokenType?: number; externalTokenId?: bigint }) =>
      (async () => handleE2R(createEntityFrameCandidateState(makeTestEntityState(`0x${'11'.repeat(32)}`)), { type: 'e2r', data: { ...data, amount: 7n } }))().then(
        ({ newState }) => newState.jBatchState?.batch.externalTokenToReserve[0]?.contractAddress,
        error => error instanceof MalformedEntityFrameInputError ? 'refused' : error,
      );
    expect(await deposit({ contractAddress: `0x${'aB'.repeat(20)}`, tokenType: 255 })).toBe(`0x${'ab'.repeat(20)}`);
    expect(await deposit({ contractAddress: 'ab'.repeat(20) })).toBe('refused');
    expect(await deposit({ contractAddress: `0x${'ab'.repeat(20)}`, tokenType: 256 })).toBe('refused');
    expect(await deposit({ contractAddress: `0x${'ab'.repeat(20)}`, externalTokenId: -1n })).toBe('refused');
    // The Depository moves one NFT as exactly 1; Rust refuses the same deposit.
    expect(await deposit({ contractAddress: `0x${'ab'.repeat(20)}`, tokenType: 1 })).toBe('refused');
  });

  test('an R2R the Depository would refuse is rejected at entry, as in Rust', async () => {
    const state = makeTestEntityState(`0x${'11'.repeat(32)}`);
    const refusal = (toEntityId: string, amount: bigint) =>
      (async () => handleR2R(createEntityFrameCandidateState(state), { type: 'r2r', data: { toEntityId, tokenId: 1, amount } }))().catch(error => error);
    const zeroAmount = await refusal(`0x${'22'.repeat(32)}`, 0n);
    expect(zeroAmount).toBeInstanceOf(MalformedEntityFrameInputError);
    expect(zeroAmount.message).toContain('TOKEN_OR_AMOUNT_INVALID');
    const zeroRecipient = await refusal(`0x${'00'.repeat(32)}`, 5n);
    expect(zeroRecipient).toBeInstanceOf(MalformedEntityFrameInputError);
    expect(zeroRecipient.message).toContain('RECEIVING_ENTITY_ZERO');
  });

  // Parity: two_deposits_of_one_pair_keep_the_bound_of_one_uint256 (entity_routing_semantic_parity.rs).
  test('two deposits of one pair keep the bound of one uint256', async () => {
    const env = createEmptyEnv('r2c-pair-bound');
    const [entityId, receivingEntityId, counterpartyId] = ['11', '22', '33'].map(byte => `0x${byte.repeat(32)}`);
    const state = makeTestEntityState(entityId!);
    state.reserves.set(1, UINT256_MAX);
    const deposit = async (from: EntityState, amount: bigint) => handleR2C(createEntityFrameCandidateState(from), {
      type: 'r2c', data: { receivingEntityId: receivingEntityId!, counterpartyId: counterpartyId!, tokenId: 1, amount },
    }, env);
    const { newState } = await deposit(state, UINT256_MAX);
    const refused = await deposit(newState, 1n).catch(error => error);
    expect(refused).toBeInstanceOf(MalformedEntityFrameInputError);
    expect(refused.message).toContain('AMOUNT_OVERFLOW');
  });

  // Parity: a_cooldown_past_the_last_safe_timestamp_refuses_only_the_command (dispute/tests.rs).
  test('a cooldown past the last safe timestamp refuses only the command', async () => {
    const env = createEmptyEnv('prepare-dispute-cooldown');
    const [entityId, peerId] = ['44', '55'].map(byte => `0x${byte.repeat(32)}`);
    const state = makeTestEntityState(entityId!);
    const account = makeAccount(toEntityId(entityId!), toEntityId(peerId!));
    markPeerSigned(account);
    state.accounts = PersistentEntityAccountMap.fromEntries([[peerId!, account]], entityId!, computeEntityAccountValueHash);
    const prepare = (minCooldownMs: number) => handlePrepareDispute(createEntityFrameCandidateState(state), { type: 'prepareDispute', data: { counterpartyEntityId: peerId!, minCooldownMs } }, env, { storageChanges: [] });
    const last = Number.MAX_SAFE_INTEGER - state.timestamp;
    await expect(prepare(last + 1)).rejects.toMatchObject({
      disposition: 'reject', code: 'PREPARE_DISPUTE_COOLDOWN_INVALID',
    });
    expect(state.accounts.get(peerId!)?.status ?? 'active').toBe('active');
    const { newState } = await prepare(last);
    expect(newState.accounts.get(peerId!)?.status).toBe('dispute_preparing');
  });

  test('A1: pre-commit proposal downgrades unexpected plain tx Error to reject while certified catch-up halts', async () => {
    const env = createEmptyEnv('a1-origin-phase-policy');
    env.quietRuntimeLogs = true;
    const entityId = `0x${'33'.repeat(32)}`;
    const state = makeTestEntityState(entityId);
    const signerId = entityId;
    const replica = { entityId, signerId, entityEncPubKey: '', state, mempool: [], isProposer: true };
    const entityContext = await materializeEntityInfraContext(env, replica, [], { usePersistedReplayContext: true });
    const badTx = {
      type: 'r2c' as const,
      data: null as never,
    };
    const wrappedCommand = {
      type: 'runtimeOutput' as const,
      data: {
        protocol: 'unexpected-protocol' as never,
        sourceEntityId: entityId,
        sourceSignerId: signerId,
        targetEntityId: entityId,
        entityTxs: [badTx],
      },
    };
    state.pendingSelfContinuations = [];
    const rejectErr = await applyEntityFrame(env, state, entityContext, [wrappedCommand], 1000, false, 'reject').catch(e => e);
    const haltErr = await applyEntityFrame(env, state, entityContext, [wrappedCommand], 1000, false, 'halt').catch(e => e);
    expect(rejectErr).toBeInstanceOf(MalformedEntityFrameInputError);
    expect(entityInputFailureDisposition(classifyEntityInputApplyFailure(rejectErr))).toBe('reject');
    expect(haltErr).not.toBeInstanceOf(FailureDispositionError);
    expect(entityInputFailureDisposition(classifyEntityInputApplyFailure(haltErr))).toBe('halt_runtime');
  });

  test('A2: a deposit without published bank terms gets an answer instead of being thrown away', () => {
    const entityId = `0x${'44'.repeat(32)}`;
    const peerId = `0x${'55'.repeat(32)}`;
    const state = makeTestEntityState(entityId);
    const account = makeAccount(toEntityId(entityId), toEntityId(peerId));
    openWritableEntityAccounts(state).set(peerId, account);
    const proposalInput: AccountInput = {
      fromEntityId: peerId,
      kind: 'ack_frame',
      ack: {
        height: 0,
        stateHash: `0x${'00'.repeat(32)}`,
        disputeHanko: '0x00',
      },
      proposal: {
        frame: {
          parentFrameHash: 'genesis',
          height: 1,
          timestamp: 1_500,
          accountTxs: [{
            type: 'lending_fund',
            data: {
              positionId: 'pos-1',
              hubEntityId: entityId,
              lenderEntityId: peerId,
              tokenId: 1,
              termId: '1d',
              principal: 100n,
              interestBps: 500,
              maturityMs: 2_000,
              nonce: 1,
            },
          }],
        },
        disputeHanko: '0x00',
      },
    } as unknown as AccountInput;
    expect(getInboundAccountProposalPreRejectError(state, account, proposalInput)).toBeUndefined();
    expect(refusedAccountFrames(state, [proposalInput]).get(proposalInput)).toBe('LENDING_BANK_TERMS_UNAVAILABLE');
  });
});
