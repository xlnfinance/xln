import { strict as assert } from 'node:assert';
import {
  closeRuntimeDb,
  getPersistedLatestHeight,
  loadEnvFromStorageByReplay,
  readPersistedFrameJournal,
} from '../../core/runtime';
import type { RuntimeReplica } from '../../core/runtime/types';
import type { ProbeConfig } from '../../.scratch/usdc-poc-metamask-only/watcher-prototype/worker';
import { snapshot } from '../../.scratch/usdc-poc-metamask-only/watcher-prototype/scan';

export type DepositReceipt = Readonly<{
  status: string;
  digest: string;
  frameHash: string;
  entityHeight: number;
  runtimeHeight: number;
}>;

export type DepositWalEvidence = ReturnType<typeof snapshot> & {
  observationWalHeights: number[];
  depositObservationWalHeight: number;
  pastDepositWalHeight: number;
  depositCreditWalHeights: number[];
  creditedAtomic: string;
};

const journalEvidence = async (env: RuntimeReplica, config: ProbeConfig, after: number, receipt: DepositReceipt) => {
  const observationWalHeights: number[] = [];
  const depositCreditWalHeights: number[] = [];
  let depositObservationWalHeight = 0;
  let pastDepositWalHeight = 0;
  for (let height = after + 1; height <= env.state.height; height++) {
    const journal = await readPersistedFrameJournal(env, height);
    assert(journal);
    const { entityInputs, runtimeTxs } = journal.runtimeInput;
    const observations = runtimeTxs
      .filter(tx => tx.type === 'observeJRange')
      .filter(tx => tx.data.entityId === config.entityId);
    if (observations.length) observationWalHeights.push(height);
    if (
      observations.some(tx =>
        tx.data.blocks.some(block =>
          block.events.some(event => event.type === 'ReserveUpdated' && event.transactionHash === config.depositTxHash),
        ),
      )
    ) {
      depositObservationWalHeight ||= height;
    }
    if (observations.some(tx => tx.data.scannedThroughHeight === config.scanHead)) pastDepositWalHeight ||= height;
    for (const { entityId, proposedFrame } of entityInputs) {
      if (entityId !== config.entityId || !proposedFrame) continue;
      const deposits = proposedFrame.txs
        .flatMap(tx => (tx.type === 'j_event' ? tx.data.blocks : []))
        .flatMap(block => block.events)
        .filter(event => event.type === 'ReserveUpdated' && event.transactionHash === config.depositTxHash);
      if (!deposits.length) continue;
      assert.equal(deposits.length, 1);
      assert.equal(proposedFrame.hash, receipt.frameHash);
      assert.equal(proposedFrame.height, receipt.entityHeight);
      depositCreditWalHeights.push(height);
    }
  }
  assert(depositObservationWalHeight > after && pastDepositWalHeight > depositObservationWalHeight);
  assert(pastDepositWalHeight < receipt.runtimeHeight);
  assert.deepEqual(depositCreditWalHeights, [receipt.runtimeHeight]);
  return { observationWalHeights, depositObservationWalHeight, pastDepositWalHeight, depositCreditWalHeights };
};

async function readEvidence(config: ProbeConfig, baseline: ReturnType<typeof snapshot>, receipt: DepositReceipt) {
  const replay = await loadEnvFromStorageByReplay(config.runtimeId, null);
  assert(replay, 'Original deposit WAL is missing');
  const { env } = replay;
  try {
    const state = snapshot(env, config);
    assert.equal(state.walletKeyPresent, false);
    assert.equal(await getPersistedLatestHeight(env), state.walHeight);
    assert.equal(state.scanned, config.scanHead);
    assert.equal(state.certified, config.depositBlock);
    const creditedAtomic = (BigInt(state.reserve) - BigInt(baseline.reserve)).toString();
    assert.equal(creditedAtomic, '1000000');
    const journals = await journalEvidence(env, config, baseline.walHeight, receipt);
    return { ...state, ...journals, creditedAtomic } satisfies DepositWalEvidence;
  } finally {
    await closeRuntimeDb(env);
  }
}

if (import.meta.main) {
  const serialized = process.env['XLN_DEPOSIT_WAL_CONFIG'];
  assert(serialized, 'With the stand stopped, supply the original Runtime and receipt to inspect its WAL');
  const { config, baseline, receipt } = JSON.parse(serialized) as {
    config: ProbeConfig;
    baseline: ReturnType<typeof snapshot>;
    receipt: DepositReceipt;
  };
  console.log(`DEPOSIT_WAL ${JSON.stringify(await readEvidence(config, baseline, receipt))}`);
}
