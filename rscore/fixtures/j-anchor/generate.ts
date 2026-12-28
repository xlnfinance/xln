/** The oracle runs the signed Entity transition, independently of cold import. */
import { createEntityFrameCandidateState } from '../../../core/entity/state-clone';
import { join } from 'node:path';
import { deriveSignerAddressSync, deriveSignerKeySync, registerSignerKey } from '../../../core/account/crypto';
import {
  computeCanonicalEntityConsensusStateHashCold, computeEntityAccountValueHash, computeEntityConsensusSectionDigestsCold,
} from '../../../core/entity/consensus/state-root';
import { initCrontab } from '../../../core/entity/scheduler';
import { PersistentEntityAccountMap } from '../../../core/entity/state/persistent-account-map';
import { PersistentEntityCollectionMap } from '../../../core/entity/state/persistent-collection-map';
import { applyJAnchor, buildJAnchorTx, type JHistoryAnchorTxData } from '../../../core/entity/tx/j-anchor/j-anchor-finality';
import { validateEntityTx } from '../../../core/entity/tx-validation';
import type { EntityState } from '../../../core/entity/types';
import { initJBatch } from '../../../core/jurisdiction/machine/batch';
import { getCertifiedBoardStackKey } from '../../../core/jurisdiction/machine/board-registry';
import { safeStringify } from '../../../core/protocol/serialization';
import { createEmptyEnv } from '../../../core/runtime';

const entityId = '0x' + '00'.repeat(31) + '2a';
const jurisdiction = {
  name: 'Anchor', address: 'rpc://anchor', chainId: 31337, blockTimeMs: 1000,
  depositoryAddress: '0x' + 'aa'.repeat(20), entityRegistryAddress: '0x' + 'bb'.repeat(20),
  entityRegistryDeploymentBlock: 10,
};
const word = (byte: string) => '0x' + byte.repeat(32);
const initial = (signer: string): EntityState => ({
  entityId, height: 5, timestamp: 1000, lastFinalizedJHeight: 9,
  entityEncryptionPublicKey: word('00'),
  config: { mode: 'proposer-based', threshold: 1n, validators: [signer], shares: { [signer]: 1n }, jurisdiction },
  leaderState: { activeValidatorId: signer, view: 0, changedAtHeight: 0 },
  accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
  reserves: new Map([[1, 99n]]), nonces: new Map(), proposals: new Map(),
  entityRegistryActionState: { version: 1, generation: 3, confirmedNonce: 0n },
  profile: { name: 'Entity 002a', isHub: false, avatar: '', bio: '', website: '' },
  paybook: { entries: PersistentEntityCollectionMap.empty('paybookHashlock'), feesEarned: 0n },
  crontabState: initCrontab(),
});

const values = {
  tokenCount: 4n, reserves: new Map([[3, 1n << 100n], [2, 0n], [1, 500n]]), batchNonce: 4n, actionNonce: 7n,
  boardRecords: [{
    stackKey: getCertifiedBoardStackKey(jurisdiction), entityId, boardHash: word('33'), boardEpoch: 2,
    previousBoardHash: word('22'), previousBoardValidUntil: 2000,
    previousBoardHash2: word('11'), previousBoardValidUntil2: 1900, source: 'BoardActivated' as const,
  }],
};

const summarize = (state: EntityState) => ({
  root: computeCanonicalEntityConsensusStateHashCold(state),
  sections: computeEntityConsensusSectionDigestsCold(state),
});

export const executeAnchorVectors = () => {
  const seed = 'xln-j-anchor-parity';
  const env = createEmptyEnv(seed);
  const signer = deriveSignerAddressSync(seed, 'validator').toLowerCase();
  registerSignerKey(env, signer, deriveSignerKeySync(seed, 'validator'));
  const before = initial(signer);
  const build = (anchorHeight: number) => buildJAnchorTx(env, before, signer, {
    anchorHeight, anchorBlockHash: word('44'), stateRoot: word('55'),
  }, values);
  const tx = build(2049);
  validateEntityTx(tx, 'J_ANCHOR_FIXTURE');
  const after = applyJAnchor(createEntityFrameCandidateState(before), tx.data, env);
  if (applyJAnchor(after, tx.data, env) !== after) throw new Error('J_ANCHOR_REPLAY_MUTATED');
  const forged = build(2050).data;
  const other = '0x' + '55'.repeat(20);
  const multiple = { ...before, config: {
    ...before.config, validators: [signer, other], shares: { [signer]: 1n, [other]: 1n },
  } };
  const ahead = { ...before, jBatchState: { ...initJBatch(), entityNonce: 9 } };
  const cases = { before, after, multiple, ahead };
  const reject = (basis: keyof typeof cases, patch: Partial<JHistoryAnchorTxData>) => {
    const data = { ...tx.data, ...patch };
    validateEntityTx({ type: 'j_anchor', data }, 'J_ANCHOR_FIXTURE');
    try { applyJAnchor(createEntityFrameCandidateState(cases[basis]), data, env); }
    catch (error) {
      if (!(error instanceof Error)) throw error;
      const reason = [Reflect.get(error, 'code'), error.message].join(' ').match(/J_ANCHOR_(?!REJECTED)[A-Z_]+/u)?.[0];
      if (!reason) throw error;
      return { basis, patch, reason };
    }
    throw new Error('J_ANCHOR_UNEXPECTED_ACCEPT:' + basis);
  };
  return {
    entityId, signer, jurisdiction, tx, before: summarize(before), after: summarize(after),
    rejections: [
      reject('before', { values: { ...values, reserves: new Map([[1, 501n]]) } }),
      reject('before', { values: { ...values, boardRecords: [] } }),
      reject('before', { values: { ...values, actionNonce: 8n } }),
      reject('before', { baseHeight: 8 }), reject('before', { from: other }),
      reject('before', { jurisdictionRef: 'stack:9:' + jurisdiction.depositoryAddress }),
      reject('multiple', {}), reject('ahead', {}),
      reject('after', { signature: forged.signature }), reject('after', forged),
    ],
  };
};

if (import.meta.main) {
  await Bun.write(join(import.meta.dir, 'parity-v1.json'), safeStringify(executeAnchorVectors(), 2) + '\n');
}
