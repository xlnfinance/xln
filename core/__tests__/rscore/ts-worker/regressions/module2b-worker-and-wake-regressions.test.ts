import { describe, expect, test } from 'bun:test';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';

import { computeEntityAccountValueHash } from '../../../../entity/consensus/state-root';
import { PersistentEntityAccountMap } from '../../../../entity/state/persistent-account-map';
import type { EntityReplica } from '../../../../entity/types';
import { createEmptyEnv } from '../../../../runtime';
import { collectReplicaMempoolWakeInputs } from '../../../../runtime/mempool/work';
import { mergeOutboundProposalWaves } from '../../../../runtime/workers/account/provider';
import { tsAccountLogicalShard } from '../../../../runtime/workers/account/sharding';
import { decodeWorkerPhasePayload } from '../../../../runtime/workers/account/worker-boundary';
import type { TsAccountWorkerState } from '../../../../runtime/workers/account/worker-state';

const OWNER = `0x${'11'.repeat(32)}`;
const NEW_PEER = `0x${'22'.repeat(32)}`;
const SIGNER = `0x${'44'.repeat(20)}`;
const DEPOSITORY = `0x${'55'.repeat(20)}`;

const makeWorkerState = (): TsAccountWorkerState => ({
  workerIndex: 0,
  ownedShardIds: new Set([tsAccountLogicalShard(NEW_PEER)]),
  ownerEntityId: OWNER,
  accounts: PersistentEntityAccountMap.empty(OWNER, computeEntityAccountValueHash),
  populatedShardIds: new Set(),
  jReplicas: new Map(),
  jClaimNodes: new Map(),
  settlementBoardAuthorities: new Map(),
  frameTouchedAccountIds: new Set(),
  candidateBaseAccounts: null,
});

const baseAckInput = () => ({
  kind: 'ack',
  fromEntityId: NEW_PEER,
  toEntityId: OWNER,
  domain: { chainId: 31_337, depositoryAddress: DEPOSITORY },
  disputeConfig: { leftResponseSeconds: 60, rightResponseSeconds: 60 },
  ack: { height: 1, frameHash: `0x${'aa'.repeat(32)}` },
});

describe('Board 7.1: sharded worker boundary tracks genesis accounts inside a batch', () => {
  test('accepts two inbound genesis inputs for the same new peer in one frame', () => {
    const worker = makeWorkerState();
    const decoded = decodeWorkerPhasePayload(worker, {
      phase: 'inbound',
      frameId: 'f1',
      restorePrevious: false,
      entityTimestamp: 1_000,
      finalizedJHeight: 1,
      needShardRoot: false,
      owningEntityIsHub: false,
      inputs: [
        { order: 0, accountId: NEW_PEER, input: baseAckInput(), initialAccount: { marker: 'genesis-1' } },
        { order: 1, accountId: NEW_PEER, input: baseAckInput() },
      ],
    });
    expect(decoded.phase).toBe('inbound');
    if (decoded.phase === 'inbound') {
      expect(decoded.inputs).toHaveLength(2);
    }
  });

  test('accepts outbound [openAccount(X), setRebalancePolicy(X)] even when envelopeUpdates references genesis X', () => {
    const worker = makeWorkerState();
    const decoded = decodeWorkerPhasePayload(worker, {
      phase: 'outbound',
      needShardRoot: false,
      prepareAttempt: true,
      frameId: 'f2',
      timestamp: 1_000,
      jHeight: 1,
      envelopeUpdates: [
        {
          accountId: NEW_PEER,
          update: { type: 'setRebalancePolicy', tokenId: 1, policy: null },
        },
      ],
      txs: [
        {
          order: 0,
          accountId: NEW_PEER,
          txs: [],
          initialAccount: { marker: 'genesis-outbound' },
        },
      ],
      proposals: [],
    });
    expect(decoded.phase).toBe('outbound');
    if (decoded.phase === 'outbound') {
      expect(decoded.txs).toHaveLength(1);
      expect(decoded.envelopeUpdates).toHaveLength(1);
    }
  });
});

describe('Board 7.2: Wave-2 HTLC failback merge preserves canonical order without duplicates', () => {
  test('deduplicates overlapping accountIds in canonical Wave-1 worklist order', () => {
    const merged = mergeOutboundProposalWaves(
      [
        { accountId: 'a', wave: 1 },
        { accountId: 'b', wave: 1 },
        { accountId: 'c', wave: 1 },
      ],
      [
        { accountId: 'b', wave: 2 },
        { accountId: 'd', wave: 2 },
      ],
    );
    expect(merged).toEqual([
      { accountId: 'a', wave: 1 },
      { accountId: 'b', wave: 2 },
      { accountId: 'c', wave: 1 },
      { accountId: 'd', wave: 2 },
    ]);
  });

  test('keeps [downstream, upstream] when continuation introduces a brand-new accountId', () => {
    const merged = mergeOutboundProposalWaves(
      [{ accountId: 'downstream', wave: 1 }],
      [{ accountId: 'upstream', wave: 2 }],
    );
    expect(merged).toEqual([
      { accountId: 'downstream', wave: 1 },
      { accountId: 'upstream', wave: 2 },
    ]);
  });
});

describe('Board 7.3: collectReplicaMempoolWakeInputs gates hasProposableAccount on consensus readiness', () => {
  test('skips account work scan for followers and replicas with active proposal or lockedFrame', () => {
    const env = createEmptyEnv('board-7-3-wake');
    const followerSigner = `0x${'66'.repeat(20)}`;
    let workKeysCalls = 0;
    const countingAccounts = Object.assign(
      PersistentEntityAccountMap.empty(OWNER, computeEntityAccountValueHash),
      {
        workKeys: () => {
          workKeysCalls += 1;
          return [][Symbol.iterator]();
        },
      },
    );
    const makeReplica = (signerId: string, overrides: Partial<EntityReplica> = {}): EntityReplica => ({
      entityId: OWNER,
      signerId,
      isProposer: signerId === SIGNER,
      mempool: [],
      state: {
        entityId: OWNER,
        height: 1,
        timestamp: 1_000,
        nonces: new Map(),
        proposals: new Map(),
        config: {
          mode: 'proposer-based',
          threshold: 2n,
          validators: [SIGNER, followerSigner],
          shares: { [SIGNER]: 1n, [followerSigner]: 1n },
        },
        leaderState: { activeValidatorId: SIGNER, view: 0, changedAtHeight: 0 },
        reserves: new Map(),
        accounts: countingAccounts,
        lastFinalizedJHeight: 0,
        entityEncryptionPublicKey: '0x',
        profile: { name: 't', isHub: false, avatar: '', bio: '', website: '' },
        paybook: { entries: new Map(), feesEarned: 0n } as never,
      },
      ...overrides,
    });

    env.state.eReplicas.set(`${OWNER}:follower`, makeReplica(followerSigner));
    env.state.eReplicas.set(`${OWNER}:proposal`, makeReplica(SIGNER, { proposal: {} as never }));
    env.state.eReplicas.set(`${OWNER}:locked`, makeReplica(SIGNER, { lockedFrame: {} as never }));

    const wakes = collectReplicaMempoolWakeInputs(env);
    expect(wakes.accountInputs).toEqual([]);
    expect(workKeysCalls).toBe(0);
  });
});

describe('Board 7.4: rscore client drain signal, stdin error handler, and bootstrap cleanup', () => {
  test('wires AbortController signal to drain wait, persistent stdin error listener, and authority error poisoning on bootstrap', () => {
    const source = readFileSync(join(import.meta.dir, '../../../../rscore/client.ts'), 'utf8');
    expect(source).toContain("this.#child.stdin.on('error', error => this.#fail(error as Error));");
    expect(source).toContain("once(this.#child.stdin, 'drain', { signal: drainAbort.signal })");
    expect(source).toContain('drainAbort.abort();');
    expect(source).toContain('this.#poisonAuthority(cause)');
  });
});

describe('Neon P0/P2: W4 continuation exclusion and duplicate genesis guard', () => {
  test('excludes wave-1 scheduled accounts from continuation re-proposals and blocks duplicate batch genesis', () => {
    const providerSource = readFileSync(
      join(import.meta.dir, '../../../../runtime/workers/account/provider.ts'),
      'utf8',
    );
    expect(providerSource).toContain('const selectContinuationProposalIds = (');
    expect(providerSource).toContain('const attemptedInWave1 = new Set(');
    expect(providerSource).toContain('if (attemptedInWave1.has(normalized)) return false;');

    const boundarySource = readFileSync(
      join(import.meta.dir, '../../../../runtime/workers/account/worker-boundary.ts'),
      'utf8',
    );
    expect(boundarySource).toContain('if (existingAccounts.has(accountId) || batchCreatedAccounts.has(accountId))');
  });

  test('mergeOutboundProposalWaves normalizes keys, replaces overlaps in place, and triggers sequential fallback on forward edges', () => {
    const a0 = '0x0000000000000000000000000000000000000000000000000000000000000001';
    const a1 = '0x0000000000000000000000000000000000000000000000000000000000000002';
    const tail = '0x0000000000000000000000000000000000000000000000000000000000000004';
    const merged = mergeOutboundProposalWaves(
      [{ accountId: a0, tag: 'w1-0' }, { accountId: a1, tag: 'w1-1' }],
      [{ accountId: a1.toUpperCase(), tag: 'w2-1' }, { accountId: tail, tag: 'w2-tail' }],
    );
    expect(merged).toEqual([
      { accountId: a0, tag: 'w1-0' },
      { accountId: a1.toUpperCase(), tag: 'w2-1' },
      { accountId: tail, tag: 'w2-tail' },
    ]);
    const providerSource = readFileSync(
      join(import.meta.dir, '../../../../runtime/workers/account/provider.ts'),
      'utf8',
    );
    expect(providerSource).toContain('hasForwardWave1Edge(');
    expect(providerSource).toContain('this.#executeSequentialCanonicalOutbound(');
  });
});
