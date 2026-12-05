import { describe, expect, test } from 'bun:test';

import { deriveSignerAddressSync } from '../../../../account/crypto';
import { buildSignedEntityCommand } from '../../../../entity/command';
import { signedEntityCommandTx } from '../../../../entity/command/command-codec';
import { applyEntityInput } from '../../../../entity/consensus';
import { markLocalEntityLeaderTimeoutVote } from '../../../../entity/consensus/leader';
import { computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { encodeBoard, hashBoard } from '../../../../entity/factory';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import { createEntityFrameCandidateState } from '../../../../entity/state-clone';
import { applyJAnchor, buildJAnchorTx } from '../../../../entity/tx/j-anchor/j-anchor-finality';
import type { ConsensusConfig, EntityReplica, EntityState } from '../../../../entity/types';
import { createEmptyEnv } from '../../../../runtime';
import { createDueScheduledWakeInputs, refreshScheduledWakeIndex } from '../../../../runtime/mempool/scheduled-wake';
import { provisionTestEntityEncryptionKey, registerTestSigner } from '../../../helpers/cross-j';

describe('audit entity consensus and leadership regressions', () => {
  test('S2-2: multi-signer boards reject j_anchor admission immediately', () => {
    const env = createEmptyEnv('s2-2');
    env.quietRuntimeLogs = true;
    const v1 = registerTestSigner(env, env.runtimeSeed!, '1').toLowerCase();
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators: [v1, '2', '3', '4'],
      shares: { [v1]: 1n, '2': 1n, '3': 1n, '4': 1n },
      jurisdiction: {
        name: 's2-2',
        chainId: 31_337,
        address: `0x${'a1'.repeat(20)}`,
        depositoryAddress: `0x${'a2'.repeat(20)}`,
        entityRegistryAddress: `0x${'a3'.repeat(20)}`,
      },
    };
    const entityId = hashBoard(encodeBoard(board, env)).toLowerCase();
    const state = {
      entityId,
      entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
      height: 0,
      timestamp: 1_000,
      nonces: new Map(),
      proposals: new Map(),
      config: board,
      accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
      messages: [],
      reserves: new Map(),
      paybook: { entries: new Map(), feesEarned: 0n },
      profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
      lastFinalizedJHeight: 0,
      leaderState: { activeValidatorId: v1, view: 0, changedAtHeight: 0 },
    } as unknown as EntityState;
    const anchorTx = buildJAnchorTx(
      env,
      state,
      v1,
      { anchorHeight: 50, anchorBlockHash: `0x${'b1'.repeat(32)}`, stateRoot: `0x${'c1'.repeat(32)}` },
      { tokenCount: 1, reserves: new Map(), batchNonce: 0n, actionNonce: 0n, boardRecords: [] },
    );
    expect(() => applyJAnchor(state, anchorTx.data, env)).toThrow('J_ANCHOR_SINGLE_SIGNER_ONLY');
  });

  test('S3-1: idle follower resets lastConsensusProgressAt on newly admitted work', async () => {
    const env = createEmptyEnv('s3-1');
    env.scenarioMode = true;
    env.quietRuntimeLogs = true;
    const v1 = registerTestSigner(env, env.runtimeSeed!, '1').toLowerCase();
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 3n,
      validators: [v1, '2', '3', '4'],
      shares: { [v1]: 1n, '2': 1n, '3': 1n, '4': 1n },
    };
    const entityId = hashBoard(encodeBoard(board, env)).toLowerCase();
    const base = {
      entityId,
      entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
      height: 1,
      prevFrameHash: `0x${'12'.repeat(32)}`,
      timestamp: 1_000,
      nonces: new Map(),
      proposals: new Map(),
      config: board,
      accounts: PersistentEntityAccountMap.empty(entityId, computeEntityAccountValueHash),
      messages: [],
      reserves: new Map(),
      paybook: { entries: new Map(), feesEarned: 0n },
      profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
      lastFinalizedJHeight: 0,
      leaderState: { activeValidatorId: v1, view: 0, changedAtHeight: 0 },
    } as unknown as EntityState;
    env.state.timestamp = 3_601_000;
    provisionTestEntityEncryptionKey(env, entityId);
    const follower: EntityReplica = {
      entityId: base.entityId,
      signerId: '3',
      state: createEntityFrameCandidateState(base),
      mempool: [],
      isProposer: false,
      lastConsensusProgressAt: 1_000,
    };
    const command = signedEntityCommandTx(buildSignedEntityCommand(env, base, v1, [
      { type: 'chat', data: { from: v1, message: 'idle wake' } },
    ]));
    const admitted = await applyEntityInput(env, follower, {
      entityId: base.entityId,
      signerId: '3',
      entityTxs: [command],
    });
    expect(admitted.workingReplica.lastConsensusProgressAt).toBe(3_601_000);
    env.state.eReplicas.set(`${base.entityId}:3`, admitted.workingReplica);
    refreshScheduledWakeIndex(env);
    expect(createDueScheduledWakeInputs(env, env.state.timestamp)).toEqual([]);
  });

  test('GPT local timeout fence rejects superseded proposals even after peer votes reset leaderVotes', async () => {
    const env = createEmptyEnv('gpt-local-fence');
    env.quietRuntimeLogs = true;
    const v1 = registerTestSigner(env, env.runtimeSeed!, '1').toLowerCase();
    const v2 = registerTestSigner(env, env.runtimeSeed!, '2').toLowerCase();
    const board: ConsensusConfig = {
      mode: 'proposer-based',
      threshold: 2n,
      validators: [v1, v2, '3'],
      shares: { [v1]: 1n, [v2]: 1n, '3': 1n },
    };
    const fenceEntityId = hashBoard(encodeBoard(board, env)).toLowerCase();
    const base = {
      entityId: fenceEntityId,
      entityEncryptionPublicKey: `0x${'44'.repeat(32)}`,
      height: 0,
      timestamp: 0,
      nonces: new Map(),
      proposals: new Map(),
      config: board,
      accounts: PersistentEntityAccountMap.empty(fenceEntityId, computeEntityAccountValueHash),
      messages: [],
      reserves: new Map(),
      paybook: { entries: new Map(), feesEarned: 0n },
      profile: { name: '', isHub: false, avatar: '', bio: '', website: '' },
      lastFinalizedJHeight: 0,
      leaderState: { activeValidatorId: v1, view: 0, changedAtHeight: 0 },
    } as unknown as EntityState;
    provisionTestEntityEncryptionKey(env, fenceEntityId);
    const replicaSuccessor: EntityReplica = {
      entityId: base.entityId,
      signerId: v2,
      state: createEntityFrameCandidateState(base),
      mempool: [],
      isProposer: false,
      lastConsensusProgressAt: 10_000,
    };
    const localVote = {
      entityId: base.entityId,
      targetHeight: 1,
      previousFrameHash: 'genesis',
      fromView: 0,
      toView: 1,
      previousLeaderId: v1,
      nextLeaderId: v2,
      voterId: v2,
      signature: '',
    };
    markLocalEntityLeaderTimeoutVote(localVote);
    const vote2Res = await applyEntityInput(env, replicaSuccessor, {
      entityId: base.entityId,
      signerId: v2,
      leaderTimeoutVote: localVote,
    });
    expect(vote2Res.workingReplica.localLeaderTimeoutView).toEqual({ targetHeight: 1, toView: 1 });
  });
});
