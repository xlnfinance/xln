import { computeAccountStateRoot } from '../../../../account/commitment/state-root';
import { applyAccountInput } from '../../../../account/consensus';
import { proposeAccountFrame } from '../../../../account/consensus/proposal/propose';
import { forkAccountReplicaShell } from '../../../../account/state/account-replica-shell';
import { createDefaultDelta } from '../../../../account/state/delta';
import { createAccountConsensusContext } from '../../../../entity/account/account-consensus-context';
import { captureDisputeStartedPreFreezeSwapFills } from '../../../../entity/dispute-arguments';
import { encodeBoard, generateLazyEntityId, hashBoard } from '../../../../entity/factory';
import { buildSettlementHankoDraft } from '../../../../entity/tx/handlers/payments/settle';
import { signEntityHashes } from '../../../../hanko/signing';
import { decodeBuffer, encodeBuffer } from '../../../../node/storage/codec/codec';
import { hydrateAccountDocFromStorage, projectPortableAccountDoc } from '../../../../node/storage/read/projections';
import { validateStorageAccountDocValue } from '../../../../node/storage/schema/schema-state-docs';
import { safeStringify } from '../../../../protocol/serialization';
import { createEmptyEnv } from '../../../../runtime';
import { swapResolveTx } from '../../../helpers/consensus/swap-resolve';
import { addReplica, makeState, registerTestSigner } from '../../../helpers/cross-j';
import { boardEvent, installEvents, jurisdiction as registryJurisdiction, registeredEntityId } from '../../../helpers/jurisdiction/board-activation';
import { expect, test } from 'bun:test';
import type { EntityState } from '../../../../entity/types';
import { transition, writableAccount, applyEntityAccountTx, installProofStack, attachSettlementHankoWitness, commitHankoStep } from '../../../helpers/consensus/settlement-transition';

/** The Hub's open frame releases its settlement Hanko, and then the board of the Hub can be replaced on chain. */
const openReleaseOfReplacedBoard = async () => {
  const env = createEmptyEnv('settlement-replaced-board');
  const [hubSigner, peerSigner, nextSigner] = ['1', '2', '3'].map(slot => registerTestSigner(env, 'settlement-replaced-board', slot)) as [string, string, string];
  const peerId = generateLazyEntityId([peerSigner], 1n).toLowerCase();
  const hub = makeState(registeredEntityId, hubSigner, registryJurisdiction, peerId);
  const peer = makeState(peerId, peerSigner, registryJurisdiction, registeredEntityId);
  const oldBoard = hashBoard(encodeBoard(hub.config)).toLowerCase();
  const offer = {
    offerId: 'order', giveTokenId: 1, giveTokenDecimals: 6, giveAmount: 50n, wantTokenId: 2, wantTokenDecimals: 6,
    wantAmount: 60n, maxFee: 0n, minNetReceive: 0n, priceTicks: 12_000n, makerIsLeft: false, createdHeight: 1,
  };
  for (const [state, other, signer] of [[hub, peerId, hubSigner], [peer, registeredEntityId, peerSigner]] as const) {
    addReplica(env, state, signer);
    installEvents(env, state, [boardEvent('FoundationBootstrapped', `0x${'31'.repeat(32)}`), boardEvent('EntityRegistered', oldBoard)]);
    const { state: account } = writableAccount(state, other);
    account.deltas = account.deltas.updated(2, { ...createDefaultDelta(2), collateral: 100n, ondelta: 100n });
    account.swapOffers = account.swapOffers.updated('order', offer);
  }
  installProofStack(env, hub);
  const contextOf = (state: EntityState) => createAccountConsensusContext(env, state);
  const upsert = transition({ kind: 'upsert', revision: 1, ops: [{ type: 'r2r', tokenId: 1, amount: 4n }], executorIsLeft: false });
  for (const [state, other] of [[hub, peerId], [peer, registeredEntityId]] as const) {
    expect((await applyEntityAccountTx(state, other, upsert, true, 1_000)).ok).toBe(true);
  }
  await commitHankoStep(env, hub, peer, 2_000, contextOf);
  await commitHankoStep(env, peer, hub, 3_000, contextOf);

  const draft = buildSettlementHankoDraft(hub.accounts.get(peerId)!, hub, peerId, env);
  expect(draft.hashesToSign.map(({ type }) => type)).toEqual(['settlement']);
  const release = await attachSettlementHankoWitness(env, hub, peerId, draft.tx, draft.hashesToSign, 4_000);
  const account = forkAccountReplicaShell(writableAccount(hub, peerId));
  account.currentFrame.accountStateRoot = computeAccountStateRoot(account.state);
  account.mempool = [release];
  const proposed = await proposeAccountFrame(contextOf(hub), account, 4_000);
  if (!proposed.ok || proposed.outcome !== 'proposed') throw new Error('TEST_RELEASE_NOT_PROPOSED');
  const nextConfig = { ...hub.config, validators: [nextSigner], shares: { [nextSigner]: 1n } };
  const newBoard = hashBoard(encodeBoard(nextConfig)).toLowerCase();
  return {
    env, hub, hubSigner, peer, peerSigner, account, proposed, offer, contextOf,
    /** The chain has the new board, and this Hub still runs the old one. */
    replaceBoard: () => installEvents(env, hub, [boardEvent('BoardActivated', newBoard, { height: 3, previousBoardHash: oldBoard })]),
    activateBoard: () => { hub.config = nextConfig; },
  };
};

// The Court takes a dispute proof of the old board for seven more days (BoardRotationGrace.test.ts), so the peer can
// start with that frame. A fill of its order waits behind the frame, and the Hub must still claim it.
test('a replaced board of ours does not lose the fill behind our own proposal', async () => {
  const { hub, account, offer, contextOf, replaceBoard, activateBoard } = await openReleaseOfReplacedBoard();
  account.mempool.push(swapResolveTx(offer, { giveAmount: 50n, wantAmount: 60n }));

  const claimed = () => captureDisputeStartedPreFreezeSwapFills(account, true, true, contextOf(hub));
  const fill = [{ offer, fill: { give: 50n, want: 60n } }];
  expect(await claimed()).toEqual(fill);
  replaceBoard();
  expect(await claimed()).toEqual(fill);
  activateBoard();
  expect(await claimed()).toEqual(fill);
});

// The peer signed its ACK while the old board was the current one, so for the peer this frame is committed.
// A Hub that refused the ACK would stand one frame behind for ever.
test.each(['live', 'restarted'])('a %s Hub takes the ACK of its settlement frame after its board was replaced', async mode => {
  const {
    env, hub, hubSigner, peer, peerSigner, account: live, proposed, contextOf, replaceBoard, activateBoard,
  } = await openReleaseOfReplacedBoard();
  const [frameHanko, disputeHanko] = await signEntityHashes(env, hub.entityId, hubSigner, proposed.hashesToSign.map(({ hash }) => hash));
  const wire = structuredClone(proposed.accountInput);
  wire.proposal!.frameHanko = frameHanko;
  if (wire.proposal!.disputeHanko) wire.proposal!.disputeHanko.hanko = disputeHanko!;
  const peerAccount = forkAccountReplicaShell(writableAccount(peer, hub.entityId));
  peerAccount.currentFrame.accountStateRoot = computeAccountStateRoot(peerAccount.state);
  const applied = await applyAccountInput(contextOf(peer), peerAccount, wire);
  if (!applied.ok || applied.response?.kind !== 'ack' || !applied.hashesToSign) throw new Error(`TEST_ACK_MISSING:${safeStringify(applied)}`);
  const [ackFrame, ackDispute] = await signEntityHashes(env, peer.entityId, peerSigner, applied.hashesToSign.map(({ hash }) => hash));
  const ack = structuredClone(applied.response);
  ack.ack.frameHanko = ackFrame;
  if (ack.ack.disputeHanko && ackDispute) ack.ack.disputeHanko.hanko = ackDispute;

  replaceBoard();
  activateBoard();
  const account = mode === 'live' ? live : hydrateAccountDocFromStorage(
    validateStorageAccountDocValue(decodeBuffer(encodeBuffer(projectPortableAccountDoc(live)))),
  );
  const committed = await applyAccountInput(contextOf(hub), account, ack);
  expect(committed.ok).toBe(true);
  expect(account.pendingFrame).toBeUndefined();
  expect(account.currentFrame.stateHash).toBe(peerAccount.currentFrame.stateHash);
  expect(computeAccountStateRoot(account.state)).toBe(computeAccountStateRoot(peerAccount.state));
});
