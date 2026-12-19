import { strict as assert } from 'node:assert';
import { Signature, keccak256 } from 'ethers';
import { deriveDelta, isLeftEntity } from '../../../core/account/utils';
import { getSignerPrivateKeyIfAvailable } from '../../../core/account/crypto';
import { getCrossJurisdictionRouteRemainingAmounts } from '../../../core/extensions/cross-j/orderbook';
import { computeJHistoryAnchorClaimDigest } from '../../../core/jurisdiction/machine/history-consensus';
import { safeStringify } from '../../../core/protocol/serialization';
import { closeRuntimeDb, loadEnvFromStorageByReplay, readPersistedFrameJournal } from '../../../core/runtime';
import { readPocCrossJClose } from '../../../core/scenarios/usdc-poc/evidence';
import { payload } from '../../../.scratch/usdc-poc-metamask-only/watcher-prototype/scan';
import { isolatedEnv, spawnBun } from '../hosted-daemon';
import type { BrowserAnchor } from './anchors';
import type { BootstrapEvidence } from './bootstrap';

type WalletRun = {
  baseline: BootstrapEvidence;
  anchors: BrowserAnchor[];
  signer: string;
  orderId: string;
  cover: string;
  withdrawal: string;
};

async function replayPayout({ baseline, anchors, signer, orderId, cover, withdrawal }: WalletRun) {
  const restored = await loadEnvFromStorageByReplay(baseline.runtimeId, null);
  assert(restored, 'Original two-chain WAL is missing');
  const { env } = restored;
  try {
    assert.equal(getSignerPrivateKeyIfAvailable(env, signer), null);
    const source = env.state.eReplicas.get(`${baseline.sourceEntityId}:${signer}`);
    const target = env.state.eReplicas.get(`${baseline.targetEntityId}:${signer}`);
    const route = source?.state.crossJurisdictionSwaps?.get(orderId);
    assert(source && target && route?.status === 'settled' && route.sourcePull && route.targetPull);
    const targetRoute = target.state.crossJurisdictionSwaps?.get(orderId);
    assert(targetRoute?.status === 'settled');
    assert.equal(targetRoute.routeHash, route.routeHash);
    const { sourceRemaining, targetRemaining } = getCrossJurisdictionRouteRemainingAmounts(route);
    assert.equal(sourceRemaining, 0n);
    assert.equal(targetRemaining, 0n);
    const sourceClose = await checkAccount(source, route.source.counterpartyEntityId, route.sourcePull.pullId);
    const targetClose = await checkAccount(target, route.target.entityId, route.targetPull.pullId);
    const { certified, anchorFrames } = await checkPayoutFrames();
    return {
      runtimeHeight: env.state.height,
      sourceClose,
      targetClose,
      sourceRemaining,
      targetRemaining,
      certified,
      anchorFrames,
    };

    async function checkAccount(replica: typeof source & object, hub: string, pullId: string) {
      const state = replica.state;
      const account = state.accounts.get(hub);
      const delta = account?.state.deltas.get(1);
      assert(account && delta && !account.pendingFrame && !account.mempool.length);
      assert(!account.state.pulls?.size && !account.state.settlementWorkspace);
      assert(!state.settlementContinuations?.size && !state.jBatchState?.sentBatch);
      assert.equal(state.reserves.get(1) ?? 0n, 0n);
      const view = deriveDelta(delta, isLeftEntity(replica.entityId, hub));
      assert.equal(view.outCollateral, 0n);
      assert.equal(view.outPeerCredit, 0n);
      const close = await readPocCrossJClose(env, replica.entityId, hub, route!, pullId, env.state.height);
      assert(close);
      return { ...close, accountHeight: account.currentHeight, certifiedJHeight: state.lastFinalizedJHeight };
    }

    async function checkPayoutFrames() {
      const certified = { cover: [] as number[], withdrawal: [] as number[] };
      const anchorFrames: Array<{
        runtimeHeight: number;
        entityId: string;
        anchorHeight: number;
        anchorBlockHash: string;
      }> = [];
      for (let height = baseline.baselineHeight + 1; height <= env.state.height; height++) {
        const journal = await readPersistedFrameJournal(env, height);
        assert(journal);
        for (const input of journal.runtimeInput.entityInputs) {
          const frame = input.proposedFrame;
          if (!frame) continue;
          for (const tx of frame.txs) {
            if (tx.type !== 'j_anchor') continue;
            const anchor = anchors.find(item => item.entityId === input.entityId);
            assert(anchor && input.signerId === signer && tx.data.from === signer);
            assert.equal(tx.data.anchorHeight, anchor.anchorHeight);
            assert.equal(height, anchor.receipt.runtimeHeight);
            assert.equal(frame.hash, anchor.receipt.frameHash);
            assert.equal(frame.height, anchor.receipt.entityHeight);
            const frameSignatures: string[] | undefined = frame.collectedSigs?.get(signer);
            assert(frameSignatures);
            assert.deepEqual(
              frame.hashesToSign?.map(entry => entry.type),
              ['entityFrame', 'profile'],
            );
            const digest = computeJHistoryAnchorClaimDigest(tx.data.jurisdictionRef, {
              ...tx.data,
              entityId: anchor.entityId,
              signerId: signer,
            });
            assert.equal(digest, anchor.receipt.digest);
            assert.equal(keccak256(Signature.from(tx.data.signature).serialized), anchor.claimSignatureHash);
            assert.deepEqual(
              frameSignatures.map(signature => keccak256(Signature.from(signature).serialized)),
              anchor.frameSignatureHashes,
            );
            anchorFrames.push({
              runtimeHeight: height,
              entityId: input.entityId,
              anchorHeight: tx.data.anchorHeight,
              anchorBlockHash: tx.data.anchorBlockHash,
            });
          }
          if (input.entityId !== baseline.targetEntityId) continue;
          const events = frame.txs
            .flatMap(tx => (tx.type === 'j_event' ? tx.data.blocks : []))
            .flatMap(block => block.events);
          if (events.some(event => event.transactionHash === cover)) certified.cover.push(height);
          if (events.some(event => event.transactionHash === withdrawal)) certified.withdrawal.push(height);
        }
      }
      assert.equal(certified.cover.length, 1);
      assert.equal(certified.withdrawal.length, 1);
      assert.deepEqual(
        anchorFrames.map(frame => frame.entityId),
        [baseline.sourceEntityId, baseline.targetEntityId],
      );
      return { certified, anchorFrames };
    }
  } finally {
    await closeRuntimeDb(env);
  }
}

export async function inspectPayoutWal(directory: string, run: WalletRun) {
  const child = spawnBun([import.meta.path], { ...isolatedEnv(directory), XLN_PAYOUT_WAL: JSON.stringify(run) });
  const [out, error, code] = await Promise.all([
    new Response(child.stdout).text(),
    new Response(child.stderr).text(),
    child.exited,
  ]);
  assert.equal(code, 0, `Original payout WAL inspection\n${out}\n${error}`);
  return payload<Awaited<ReturnType<typeof replayPayout>>>(out, 'PAYOUT_WAL');
}

if (import.meta.main) {
  const input = process.env['XLN_PAYOUT_WAL'];
  assert(input);
  const result = await replayPayout(JSON.parse(input) as WalletRun);
  console.log(`PAYOUT_WAL ${safeStringify(result)}`);
}
