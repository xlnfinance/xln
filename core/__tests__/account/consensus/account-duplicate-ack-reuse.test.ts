import { describe, expect, test } from 'bun:test';

import { buildDuplicateCommittedAckFrame } from '../../../account/consensus/incoming/replay';
import {
  cloneIsolatedAccountAckFrame,
  cloneIsolatedAccountFrame,
  cloneIsolatedAccountInput,
} from '../../../protocol/state/account-input-clone';
import { applyAccountInput } from '../../../account/consensus';
import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { accountInputFailureMessage, accountInputPeerRejectionCode } from '../../../account/consensus/result';
import type { AccountInputSecurityContext } from '../../../account/consensus/dispute/deadline-policy';
import { PersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import type { AccountFrame, AccountInput, AccountReplica } from '../../../types/account';
import type { HankoString } from '../../../types/hanko';
import { safeStringify } from '../../../protocol/serialization';
import { createEmptyEnv } from '../../../runtime';
import { createAccountConsensusContext } from '../../../entity/account/account-consensus-context';

const LEFT = `0x${'11'.repeat(32)}`;
const RIGHT = `0x${'22'.repeat(32)}`;
const ACK_HANKO = `0x${'44'.repeat(65)}` as HankoString;
const SUCCESSOR_HANKO = `0x${'55'.repeat(65)}` as HankoString;
const COUNTERPARTY_HANKO = `0x${'99'.repeat(65)}` as HankoString;

const frame = (height = 10): AccountFrame => {
  const value: AccountFrame = {
    height,
    timestamp: height,
    jHeight: 0,
    accountTxs: [],
    prevFrameHash: height === 10 ? `0x${'22'.repeat(32)}` : FRAME_HASH,
    accountStateRoot: `0x${'66'.repeat(32)}`,
    stateHash: `0x${'00'.repeat(32)}`,
  };
  value.stateHash = computeFrameHash(value);
  return value;
};

const FRAME_HASH = frame().stateHash;

const account = (): AccountReplica => ({
  state: {
    leftEntity: LEFT,
    rightEntity: RIGHT,
    domain: { chainId: 31_337, depositoryAddress: `0x${'77'.repeat(20)}` },
    watchSeed: `0x${'88'.repeat(32)}`,
    deltas: PersistentAccountStateMap.empty('deltas'),
    locks: PersistentAccountStateMap.empty('locks'),
    swapOffers: PersistentAccountStateMap.empty('swapOffers'),
    pulls: PersistentAccountStateMap.empty('pulls'),
    pendingJClaims: PersistentAccountStateMap.empty('pendingJClaims'),
    lastFinalizedJHeight: 0,
    disputeConfig: { leftResponseSeconds: 10, rightResponseSeconds: 10 },
    jNonce: 0,
    requestedRebalance: PersistentAccountStateMap.empty('requestedRebalance'),
    requestedRebalanceFeeState: PersistentAccountStateMap.empty('requestedRebalanceFeeState'),
  },
  status: 'active',
  mempool: [],
  currentFrame: frame(),
  currentHeight: 10,
  counterpartyFrameHanko: COUNTERPARTY_HANKO,
  rollbackCount: 0,
  proofHeader: { fromEntity: LEFT, toEntity: RIGHT, nextProofNonce: 1 },
  pendingWithdrawals: PersistentAccountStateMap.empty('pendingWithdrawals'),
  shadow: {
    rebalance: {
      policy: PersistentAccountStateMap.empty('rebalanceShadowPolicy'),
      submittedAtByToken: PersistentAccountStateMap.empty('rebalanceShadowSubmitted'),
    },
  },
});

const duplicateInput = (current: AccountReplica): Extract<AccountInput, { kind: 'ack_frame' }> => ({
  kind: 'ack_frame',
  fromEntityId: RIGHT,
  toEntityId: LEFT,
  domain: { ...current.state.domain },
  disputeConfig: { ...current.state.disputeConfig },
  watchSeed: current.state.watchSeed,
  proposal: {
    frame: structuredClone(current.currentFrame),
    frameHanko: COUNTERPARTY_HANKO,
  },
});

const verifier = (
  expectedHanko: HankoString,
  calls: { count: number },
  valid = true,
): AccountInputSecurityContext => ({
  entityTimestamp: 10,
  finalizedJHeight: 0,
  owningEntityIsHub: false,
  verifyHanko: async (hanko, hash, expectedEntityId, authority) => {
    calls.count += 1;
    expect(hanko).toBe(expectedHanko);
    expect(hash).toBe(FRAME_HASH);
    expect(expectedEntityId).toBe(LEFT);
    expect(authority).toEqual({ allowPreviousBoard: true });
    return valid
      ? { valid: true, entityId: LEFT }
      : { valid: false, entityId: null };
  },
});

const countDraftSignerCalls = (result: Awaited<ReturnType<typeof buildDuplicateCommittedAckFrame>>): number => {
  let calls = 0;
  for (const _hash of result?.ok ? result.hashesToSign ?? [] : []) calls += 1;
  return calls;
};

describe('duplicate committed Account ACK Hanko reuse', () => {
  test('returns the byte-identical persisted ACK Hanko without scheduling a signer', async () => {
    const current = account();
    current.currentFrameHanko = ACK_HANKO;
    current.lastOutboundAckFrame = {
      height: 10,
      counterpartyEntityId: RIGHT,
      response: {
        kind: 'ack',
        fromEntityId: LEFT,
        toEntityId: RIGHT,
        domain: { ...current.state.domain },
        disputeConfig: { ...current.state.disputeConfig },
        ack: { height: 10, frameHash: FRAME_HASH, frameHanko: ACK_HANKO },
      },
    };
    const verifyCalls = { count: 0 };
    const before = safeStringify(current);

    const result = await buildDuplicateCommittedAckFrame(
      current,
      duplicateInput(current),
      [],
      10,
      current.currentFrame,
      verifier(ACK_HANKO, verifyCalls),
    );

    expect(result?.ok).toBe(true);
    expect(result?.response?.kind === 'ack' ? result.response.ack.frameHanko : undefined).toBe(ACK_HANKO);
    expect(result?.response).toEqual(current.lastOutboundAckFrame.response);
    expect(countDraftSignerCalls(result)).toBe(0);
    expect(verifyCalls.count).toBe(1);
    expect(safeStringify(current)).toBe(before);
  });

  test('H current plus pending H+1 reuses the embedded ACK, not the successor Hanko', async () => {
    const current = account();
    const successor = frame(11);
    current.pendingFrame = successor;
    current.currentFrameHanko = SUCCESSOR_HANKO;
    current.pendingAccountInput = {
      kind: 'ack_frame',
      fromEntityId: LEFT,
      toEntityId: RIGHT,
      domain: { ...current.state.domain },
      disputeConfig: { ...current.state.disputeConfig },
      ack: { height: 10, frameHash: FRAME_HASH, frameHanko: ACK_HANKO },
      proposal: {
        frame: successor,
        frameHanko: SUCCESSOR_HANKO,
      },
    };
    const verifyCalls = { count: 0 };

    const result = await buildDuplicateCommittedAckFrame(
      current,
      duplicateInput(current),
      [],
      10,
      current.currentFrame,
      verifier(ACK_HANKO, verifyCalls),
    );

    expect(result?.response?.kind === 'ack' ? result.response.ack.frameHanko : undefined).toBe(ACK_HANKO);
    expect(current.currentFrameHanko).toBe(SUCCESSOR_HANKO);
    expect(current.lastOutboundAckFrame?.response.ack.frameHanko).toBe(ACK_HANKO);
    expect(countDraftSignerCalls(result)).toBe(0);
    expect(verifyCalls.count).toBe(1);
  });

  test('cache miss rebuilds with the verified current-frame Hanko and never schedules signing', async () => {
    const current = account();
    current.currentFrameHanko = ACK_HANKO;
    const verifyCalls = { count: 0 };

    const result = await buildDuplicateCommittedAckFrame(
      current,
      duplicateInput(current),
      [],
      10,
      current.currentFrame,
      verifier(ACK_HANKO, verifyCalls),
    );

    expect(result?.response?.kind === 'ack' ? result.response.ack.frameHanko : undefined).toBe(ACK_HANKO);
    expect(countDraftSignerCalls(result)).toBe(0);
    expect(verifyCalls.count).toBe(1);
  });

  // Parity: Rust `certified_dispute`. The peer refuses an ACK whose proof does not sign its own frame.
  test.each([
    { proof: 'the proof of that frame', body: '71', proposerIsLeft: false, sent: true },
    { proof: 'a proof of another body at the same nonce', body: '72', proposerIsLeft: false, sent: false },
    { proof: 'a proof of the other side at the same nonce', body: '71', proposerIsLeft: true, sent: false },
  ])('a rebuilt ACK carries $proof: $sent', async ({ body, proposerIsLeft, sent }) => {
    const current = account();
    Object.assign(current, {
      currentFrameHanko: ACK_HANKO,
      counterpartyDisputeProofHanko: COUNTERPARTY_HANKO, counterpartyDisputeHash: `0x${'73'.repeat(32)}`,
      counterpartyDisputeProofNonce: 7, counterpartyDisputeProofBodyHash: `0x${'71'.repeat(32)}`, counterpartyDisputeProofProposerIsLeft: false,
      currentDisputeProofHanko: SUCCESSOR_HANKO, currentDisputeHash: `0x${'74'.repeat(32)}`,
      currentDisputeProofNonce: 7, currentDisputeProofBodyHash: `0x${body.repeat(32)}`, currentDisputeProofProposerIsLeft: proposerIsLeft,
    });
    const result = await buildDuplicateCommittedAckFrame(
      current, duplicateInput(current), [], 10, current.currentFrame, verifier(ACK_HANKO, { count: 0 }),
    );
    const ack = result?.response?.kind === 'ack' ? result.response.ack : undefined;
    expect(ack?.disputeHanko?.hanko).toBe(sent ? SUCCESSOR_HANKO : undefined);
  });

  test('missing or corrupt persisted ACK Hankos fail loud instead of scheduling signing', async () => {
    const missing = account();
    missing.lastOutboundAckFrame = {
      height: 10,
      counterpartyEntityId: RIGHT,
      response: {
        kind: 'ack',
        fromEntityId: LEFT,
        toEntityId: RIGHT,
        domain: { ...missing.state.domain },
        disputeConfig: { ...missing.state.disputeConfig },
        ack: { height: 10, frameHash: FRAME_HASH },
      },
    };
    await expect(buildDuplicateCommittedAckFrame(
      missing,
      duplicateInput(missing),
      [],
      10,
      missing.currentFrame,
      verifier(ACK_HANKO, { count: 0 }),
    )).rejects.toThrow('DUPLICATE_ACK_CACHED_HANKO_MISSING:height=10');

    const corruptCached = account();
    corruptCached.lastOutboundAckFrame = {
      height: 10,
      counterpartyEntityId: RIGHT,
      response: {
        kind: 'ack',
        fromEntityId: LEFT,
        toEntityId: RIGHT,
        domain: { ...corruptCached.state.domain },
        disputeConfig: { ...corruptCached.state.disputeConfig },
        ack: { height: 10, frameHash: FRAME_HASH, frameHanko: ACK_HANKO },
      },
    };
    const corruptCachedResult = await buildDuplicateCommittedAckFrame(
      corruptCached,
      duplicateInput(corruptCached),
      [],
      10,
      corruptCached.currentFrame,
      verifier(ACK_HANKO, { count: 0 }, false),
    );
    expect(corruptCachedResult?.ok).toBe(false);
    expect(accountInputPeerRejectionCode(corruptCachedResult!)).toBe('ACCOUNT_INPUT_FRAME_HANKO_INVALID');
    expect(accountInputFailureMessage(corruptCachedResult!)).toBe('DUPLICATE_ACK_CACHED_HANKO_INVALID:height=10');
    expect(countDraftSignerCalls(corruptCachedResult)).toBe(0);

    const corruptCurrent = account();
    corruptCurrent.currentFrameHanko = ACK_HANKO;
    const corruptCurrentResult = await buildDuplicateCommittedAckFrame(
      corruptCurrent,
      duplicateInput(corruptCurrent),
      [],
      10,
      corruptCurrent.currentFrame,
      verifier(ACK_HANKO, { count: 0 }, false),
    );
    expect(corruptCurrentResult?.ok).toBe(false);
    expect(accountInputPeerRejectionCode(corruptCurrentResult!)).toBe('ACCOUNT_INPUT_FRAME_HANKO_INVALID');
    expect(accountInputFailureMessage(corruptCurrentResult!)).toBe('DUPLICATE_ACK_CURRENT_FRAME_HANKO_INVALID:height=10');
    expect(countDraftSignerCalls(corruptCurrentResult)).toBe(0);
  });

  test('S3-6: duplicate committed proposal past board-rotation grace rejects cleanly without halting', async () => {
    const expiredGraceTimestamp = 1_700_700_000_000;
    const graceCutoffSeconds = 1_700_604_800;
    const current = account();
    current.currentFrameHanko = ACK_HANKO;
    const before = safeStringify(current);
    const input = duplicateInput(current);
    const result = await applyAccountInput(
      createAccountConsensusContext(createEmptyEnv('duplicate-ack-expired-grace')),
      current,
      input,
      {
        entityTimestamp: expiredGraceTimestamp,
        finalizedJHeight: 0,
        owningEntityIsHub: false,
        verifyHanko: async (_hanko, _hash, entityId, authority) => {
          if (entityId.toLowerCase() === LEFT.toLowerCase()) {
            const insideGrace = authority?.allowPreviousBoard === true
              && Math.floor(expiredGraceTimestamp / 1_000) < graceCutoffSeconds;
            return insideGrace ? { valid: true, entityId } : { valid: false, entityId: null };
          }
          return { valid: true, entityId };
        },
      },
    );

    expect(result.ok).toBe(false);
    expect(accountInputPeerRejectionCode(result)).toBe('ACCOUNT_INPUT_FRAME_HANKO_INVALID');
    expect(accountInputFailureMessage(result)).toBe('DUPLICATE_ACK_CURRENT_FRAME_HANKO_INVALID:height=10');
    expect(safeStringify(current)).toBe(before);
    expect(countDraftSignerCalls(result)).toBe(0);
  });

  test('current-frame retry requires the exact stored counterparty Hanko', async () => {
    const cases = [
      {
        message: 'DUPLICATE_FRAME_BYTES_CONFLICT:height=10',
        code: 'ACCOUNT_INPUT_FRAME_HASH_INVALID' as const,
        mutate: (current: AccountReplica, input: ReturnType<typeof duplicateInput>): void => {
          input.proposal.frame.timestamp += 1;
        },
      },
      {
        message: 'DUPLICATE_FRAME_COUNTERPARTY_HANKO_MISSING:height=10',
        code: 'ACCOUNT_INPUT_FRAME_HANKO_INVALID' as const,
        mutate: (current: AccountReplica): void => {
          delete current.counterpartyFrameHanko;
        },
      },
      {
        message: 'DUPLICATE_FRAME_RETRY_HANKO_MISSING:height=10',
        code: 'ACCOUNT_INPUT_FRAME_HANKO_INVALID' as const,
        mutate: (_current: AccountReplica, input: ReturnType<typeof duplicateInput>): void => {
          delete input.proposal.frameHanko;
        },
      },
      {
        message: 'DUPLICATE_FRAME_COUNTERPARTY_HANKO_CONFLICT:height=10',
        code: 'ACCOUNT_INPUT_FRAME_HANKO_INVALID' as const,
        mutate: (_current: AccountReplica, input: ReturnType<typeof duplicateInput>): void => {
          input.proposal.frameHanko = `0x${'aa'.repeat(65)}`;
        },
      },
    ];
    for (const candidate of cases) {
      const current = account();
      current.pendingFrame = frame(11);
      const input = duplicateInput(current);
      candidate.mutate(current, input);
      const before = safeStringify(current);

      const result = await applyAccountInput(
        createAccountConsensusContext(createEmptyEnv(`duplicate-retry-${candidate.code}`)),
        current,
        input,
        verifier(ACK_HANKO, { count: 0 }),
      );

      expect(result.ok).toBe(false);
      expect(accountInputPeerRejectionCode(result)).toBe(candidate.code);
      expect(accountInputFailureMessage(result)).toBe(candidate.message);
      expect(safeStringify(current)).toBe(before);
      expect(current.pendingFrame?.height).toBe(11);
    }
  });

  test('typed account copiers isolate ack, input, and frame witnesses from mutation', () => {
    const originalAck = {
      height: 10,
      frameHash: `0x${'ab'.repeat(32)}`,
      frameHanko: ACK_HANKO,
      disputeHanko: {
        hanko: ACK_HANKO,
        hash: `0x${'cd'.repeat(32)}`,
        proofBodyHash: `0x${'ef'.repeat(32)}`,
        proofNonce: 3,
        proposerIsLeft: true,
      },
    };
    const clonedAck = cloneIsolatedAccountAckFrame(originalAck);
    clonedAck.height = 99;
    clonedAck.disputeHanko!.hash = `0x${'00'.repeat(32)}`;
    expect(originalAck.height).toBe(10);
    expect(originalAck.disputeHanko.hash).toBe(`0x${'cd'.repeat(32)}`);

    const originalInput: Extract<AccountInput, { kind: 'ack' }> = {
      kind: 'ack',
      fromEntityId: LEFT,
      toEntityId: RIGHT,
      domain: { chainId: 31337, depositoryAddress: `0x${'33'.repeat(20)}` },
      disputeConfig: { leftResponseSeconds: 60, rightResponseSeconds: 60 },
      ack: originalAck,
    };
    const clonedInput = cloneIsolatedAccountInput(originalInput);
    clonedInput.domain.chainId = 999;
    clonedInput.disputeConfig.leftResponseSeconds = 1;
    clonedInput.ack.frameHash = `0x${'11'.repeat(32)}`;
    clonedInput.ack.disputeHanko!.proofNonce = 42;
    expect(originalInput.domain.chainId).toBe(31337);
    expect(originalInput.disputeConfig.leftResponseSeconds).toBe(60);
    expect(originalInput.ack.frameHash).toBe(`0x${'ab'.repeat(32)}`);
    expect(originalInput.ack.disputeHanko.proofNonce).toBe(3);

    const originalFrame: AccountFrame = {
      ...frame(10),
      accountTxs: [{ type: 'add_delta', data: { tokenId: 1 } }],
    };
    const clonedFrame = cloneIsolatedAccountFrame(originalFrame);
    clonedFrame.accountTxs.push({ type: 'add_delta', data: { tokenId: 2 } });
    const firstClonedTx = clonedFrame.accountTxs[0];
    if (firstClonedTx?.type === 'add_delta') firstClonedTx.data.tokenId = 99;
    expect(originalFrame.accountTxs).toEqual([{ type: 'add_delta', data: { tokenId: 1 } }]);
  });
});
