import { afterEach, expect, test } from 'bun:test';
import { signEntityHashes } from '../../../../hanko/signing';
import { applyAccountInput, computeFrameHash } from '../../../../account/consensus';
import { restoreOwnProposalProofCursors, rewindLosingProposalProofCursors } from '../../../../account/consensus/frame/commit-transition';
import { accountInputFailureMessage } from '../../../../account/consensus/result';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { forkAccountReplicaShell } from '../../../../account/state/account-replica-shell';
import { safeStringify } from '../../../../protocol/serialization';
import type { AccountInput, AccountReplica, AccountTx } from '../../../../types/account';
import { closeDevices } from '../../../helpers/consensus/board-devices';
import {
  approve, credit, holdMessages, link, openPair, pendingKinds, propose, race, reconnect, restart, settle, state, submit, type Pair,
} from '../../../helpers/consensus/settlement-race';

afterEach(closeDevices);

/** Both hold one Account whose settlement carries every signature that was asked for. */
const expectAgreed = (pair: Pair, status: string, queued: readonly string[]): void => {
  const [left, right] = pair.accounts();
  expect(pendingKinds(pair)).toEqual([undefined, undefined]);
  expect(right.currentFrame.stateHash).toBe(left.currentFrame.stateHash);
  expect(right.state.settlementWorkspace).toEqual(left.state.settlementWorkspace!);
  expect<string>(right.state.settlementWorkspace!.status).toBe(status);
  expect(left.mempool).toEqual([]);
  expect<string[]>(right.mempool.map(tx => tx.type)).toEqual([...queued]);
  expect([left.status ?? 'active', right.status ?? 'active']).toEqual(['active', 'active']);
  for (const device of pair.devices) expect(state(device).jBatchState?.batch.disputeStarts ?? []).toHaveLength(0);
};

test('a settlement that LEFT signs beats an ordinary frame of RIGHT at the same height', async () => {
  const pair = await openPair();
  const { release } = await race('credit', pair);
  const signedByRight = pair.accounts()[1].currentDisputeProofNonce!;
  // LEFT cannot know the frame of RIGHT, so both numbers come from the same agreed state.
  expect(pair.accounts()[0].pendingFrame!.accountTxs[0]).toMatchObject({ data: { settlementNonce: signedByRight } });
  release();
  await settle(pair.devices);
  expectAgreed(pair, 'ready_to_submit', ['set_credit_limit']);
  expect(pair.accounts()[1].proofHeader.nextProofNonce).toBeGreaterThan(signedByRight);
}, 60_000);

test('two signatures of one settlement at the same height finish it', async () => {
  const pair = await openPair();
  const { release } = await race('approval', pair);
  release();
  await settle(pair.devices);
  expectAgreed(pair, 'ready_to_submit', []);
}, 60_000);

/** Every frame that the two sides send, in order: who, height, contents and number of a settlement step. */
const recordFrames = ({ left, devices }: Pair): string[] => {
  const frames: string[] = [];
  for (const device of devices) {
    const { infrastructure } = device.env;
    const dispatch = infrastructure!.directEntityInputsDispatch!;
    infrastructure!.directEntityInputsDispatch = (target, envelope, context) => {
      for (const tx of envelope.entityInputs.flatMap(input => input.entityTxs ?? [])) {
        if (tx.type !== 'accountInput' || tx.data.kind !== 'ack_frame') continue;
        const { height, accountTxs } = tx.data.proposal.frame;
        const contents = accountTxs.map(own => own.type === 'settle_transition' && own.data.kind === 'hanko' ? `hanko#${own.data.settlementNonce}` : own.type);
        frames.push(`${device === left ? 'LEFT' : 'RIGHT'} ${height} ${contents}`);
      }
      return dispatch(target, envelope, context);
    };
  }
  return frames;
};

/**
 * RIGHT gets its signature back from the lost tie and signs again with the next number. The Account
 * worker kept the old one too, proposed it after the new one had committed, and RIGHT's Runtime stopped.
 */
test('a settlement that RIGHT signs loses to an ordinary frame of LEFT, and is signed again once', async () => {
  const configured = process.env['XLN_TS_ACCOUNT_WORKERS'];
  const runs: string[][] = [];
  try {
    for (const workers of ['0', '1', '4']) {
      process.env['XLN_TS_ACCOUNT_WORKERS'] = workers;
      const pair = await openPair();
      await propose(pair, 4n, true);
      const frames = recordFrames(pair);
      const release = holdMessages(pair.devices);
      await approve(pair.right, pair.left);
      await credit(pair.left, pair.right, 900n);
      expect(pendingKinds(pair)).toEqual([['set_credit_limit'], ['hanko']]);
      release();
      await settle(pair.devices);
      expectAgreed(pair, 'ready_to_submit', []);
      runs.push(frames);
    }
  } finally {
    if (configured === undefined) delete process.env['XLN_TS_ACCOUNT_WORKERS'];
    else process.env['XLN_TS_ACCOUNT_WORKERS'] = configured;
  }
  expect(runs[0]).toEqual(['RIGHT 4 hanko#4', 'LEFT 4 set_credit_limit', 'RIGHT 5 hanko#5', 'LEFT 6 hanko#5', 'RIGHT 7 hanko#5']);
  expect(runs[1]).toEqual(runs[0]!);
  expect(runs[2]).toEqual(runs[0]!);
}, 60_000);

/** Before this rule RIGHT dropped the frame of LEFT without a trace: both wait, and only a repeat can come. */
test.each(['neither', 'left', 'right', 'both'] as const)('an Account that has stopped moves after a reconnect, restarted before: %s', async restarted => {
  const pair = await openPair();
  await race('credit', pair);
  // The held messages never arrive. From here the disk of each side is that of an Account that stopped before the update.
  await link(pair.devices);
  if (restarted === 'left' || restarted === 'both') await restart(pair.left);
  if (restarted === 'right' || restarted === 'both') await restart(pair.right);
  await link(pair.devices);
  expect(pendingKinds(pair)).toEqual([['hanko'], ['set_credit_limit']]);
  await reconnect(pair.devices);
  expectAgreed(pair, 'ready_to_submit', ['set_credit_limit']);
}, 60_000);

/** RIGHT stops right after it took the frame of LEFT, before its answer arrives. */
test.each(['left', 'right'] as const)('a restart of %s before the answer arrives ends in the same state', async restarted => {
  const pair = await openPair();
  const { release } = await race('credit', pair);
  pair.left.online = false;
  release();
  await settle([pair.right]);
  // It took the frame of LEFT, and its answer with its own signature in the next frame is lost.
  expect(pendingKinds(pair)).toEqual([['hanko'], ['hanko']]);
  expect(pair.accounts()[1].currentFrame.stateHash).toBe(pair.accounts()[0].pendingFrame!.stateHash);
  await restart(pair[restarted]);
  pair.left.online = true;
  await link(pair.devices);
  await reconnect(pair.devices);
  expectAgreed(pair, 'ready_to_submit', ['set_credit_limit']);
}, 60_000);

test('RIGHT turns back to the first number of its losing frame, and only while the proof of that frame is its last one', async () => {
  const pair = await openPair();
  await race('approval', pair);
  const right = forkAccountReplicaShell(pair.accounts()[1]);
  const [approval] = right.pendingFrame!.accountTxs;
  const signed = right.pendingAccountInput!.proposal.disputeHanko!;
  const cursors = () => [right.currentDisputeProofNonce, right.proofHeader.nextProofNonce];
  const view = (settlementNonce: number, proofNonce: number, last = signed.hash) => {
    right.currentDisputeProofNonce = 8;
    right.proofHeader = { ...right.proofHeader, nextProofNonce: 9 };
    right.currentDisputeHash = last;
    right.pendingFrame = { ...right.pendingFrame!, accountTxs: [{ ...approval, data: { ...hankoOf(right.pendingAccountInput!), settlementNonce } } as AccountTx] };
    right.pendingAccountInput = { ...right.pendingAccountInput!, proposal: { ...right.pendingAccountInput!.proposal, disputeHanko: { ...signed, proofNonce } } };
    const saved = rewindLosingProposalProofCursors(right, approval!);
    const turned = cursors();
    restoreOwnProposalProofCursors(right, saved);
    expect(cursors()).toEqual([8, 9]);
    return turned;
  };
  expect(view(7, 8)).toEqual([6, 7]);
  expect(view(8, 8)).toEqual([7, 8]);
  expect(view(7, 8, `0x${'5c'.repeat(32)}`)).toEqual([8, 9]);
}, 60_000);

type Proposal = NonNullable<AccountReplica['pendingAccountInput']>;
const hankoOf = ({ proposal }: Proposal) => {
  const [tx] = proposal.frame.accountTxs;
  if (tx?.type !== 'settle_transition' || tx.data.kind !== 'hanko') throw new Error('SETTLEMENT_FRAME_EXPECTED');
  return tx.data;
};

test.each([
  ['a lower number', 'ACCOUNT_INPUT_FRAME_STALE_SETTLEMENT_HANKO', 'SETTLEMENT_HANKO_NONCE_MISMATCH:3:4', input => { hankoOf(input).settlementNonce -= 1; }],
  ['a higher number', 'dispute', 'SETTLEMENT_HANKO_NONCE_MISMATCH:5:4', input => { hankoOf(input).settlementNonce += 1; }],
  ['a forged proof', 'dispute', 'POST_SETTLEMENT_PROOF_HANKO_INVALID', input => { hankoOf(input).postProof.hanko = input.proposal.frameHanko!; }],
  ['another state', 'dispute', 'Bilateral account state root mismatch', input => { input.proposal.frame.accountStateRoot = `0x${'5a'.repeat(32)}`; }],
  ['no dispute proof', 'dispute', 'DISPUTE_HANKO_REQUIRED_TO_REPLACE_PENDING_FRAME: localNonce=4', input => { delete input.proposal.disputeHanko; }],
  // RIGHT answered an earlier frame of LEFT with a refusal: its last proof is no longer that of its own frame.
  ['the old number after a refusal of RIGHT', 'ACCOUNT_INPUT_FRAME_STALE_SETTLEMENT_HANKO', 'SETTLEMENT_HANKO_NONCE_MISMATCH:4:6', (_input, right) => {
    right.currentDisputeHash = `0x${'5b'.repeat(32)}`;
    right.currentDisputeProofNonce = 5;
    right.proofHeader.nextProofNonce = 6;
  }],
] satisfies ReadonlyArray<readonly [string, string, string, (input: Proposal, right: AccountReplica) => void]>)(
  'a refused frame of LEFT leaves RIGHT as it was: %s', async (_name, kind, message, change) => {
    const pair = await openPair();
    await race('credit', pair);
    const [left, before] = pair.accounts();
    const right = forkAccountReplicaShell(before);
    right.proofHeader = { ...right.proofHeader };
    const input = structuredClone(left.pendingAccountInput!);
    change(input, right);
    const { frame } = input.proposal;
    frame.stateHash = computeFrameHash(frame);
    [input.proposal.frameHanko] = await signEntityHashes(pair.left.env, pair.left.personal, pair.left.signer, [frame.stateHash]) as [string];
    const expected = safeStringify(right);
    const context = createAccountConsensusContext(pair.right.env, state(pair.right));
    const result = await applyAccountInput(context, right, input as AccountInput, {
      entityTimestamp: state(pair.right).timestamp, finalizedJHeight: 0, owningEntityIsHub: false, verifyHanko: context.verifyHanko,
    });
    if (result.ok) throw new Error('FRAME_ACCEPTED');
    expect(accountInputFailureMessage(result)).toContain(message);
    if (kind === 'dispute') {
      expect(result.disposition).toBe('dispute');
      // The signed frame stays as evidence for the dispute, and it is the only change.
      expect(right.shadow.rejectedFrameEvidence).toBeDefined();
      delete right.shadow.rejectedFrameEvidence;
    } else {
      expect(result).toMatchObject({ disposition: 'rejected', rejection: { code: kind } });
    }
    expect(safeStringify(right)).toBe(expected);
  }, 60_000);

test('RIGHT approval racing LEFT settle_reject drops the orphaned Hanko without halting', async () => {
  const pair = await openPair();
  await propose(pair);
  const release = holdMessages(pair.devices);
  await approve(pair.right, pair.left);
  await submit(pair.left, { type: 'settle_reject', data: { counterpartyEntityId: pair.right.personal, reason: 'cancelled' } });
  expect(pendingKinds(pair)).toEqual([['clear'], ['hanko']]);
  release();
  await settle(pair.devices);
  const [left, right] = pair.accounts();
  expect(pendingKinds(pair)).toEqual([undefined, undefined]);
  expect(right.currentFrame.stateHash).toBe(left.currentFrame.stateHash);
  expect(left.state.settlementWorkspace).toBeUndefined();
  expect(right.state.settlementWorkspace).toBeUndefined();
  expect(left.mempool).toEqual([]);
  expect(right.mempool).toEqual([]);
  expect([left.status ?? 'active', right.status ?? 'active']).toEqual(['active', 'active']);
  expect(pair.right.env.infrastructure?.halted).not.toBe(true);
}, 60_000);

test('RIGHT approval racing LEFT settle_update drops the old-revision Hanko without halting', async () => {
  const pair = await openPair();
  await propose(pair, 4n);
  const release = holdMessages(pair.devices);
  await approve(pair.right, pair.left);
  await submit(pair.left, {
    type: 'settle_update',
    data: {
      counterpartyEntityId: pair.right.personal,
      executorIsLeft: false,
      ops: [{ type: 'rawDiff', tokenId: 1, leftDiff: 7n, rightDiff: -7n, collateralDiff: 0n, ondeltaDiff: 0n }],
    },
  });
  expect(pendingKinds(pair)).toEqual([['upsert'], ['hanko']]);
  release();
  await settle(pair.devices);
  const [left, right] = pair.accounts();
  expect(pendingKinds(pair)).toEqual([undefined, undefined]);
  expect(right.currentFrame.stateHash).toBe(left.currentFrame.stateHash);
  expect(left.state.settlementWorkspace?.revision).toBe(right.state.settlementWorkspace?.revision);
  expect(left.state.settlementWorkspace?.revision).toBeGreaterThan(1);
  expect(left.state.settlementWorkspace?.nonceAtSign).toBeUndefined();
  expect(right.state.settlementWorkspace?.nonceAtSign).toBeUndefined();
  expect(left.mempool).toEqual([]);
  expect(right.mempool).toEqual([]);
  expect([left.status ?? 'active', right.status ?? 'active']).toEqual(['active', 'active']);
  expect(pair.right.env.infrastructure?.halted).not.toBe(true);
}, 60_000);
