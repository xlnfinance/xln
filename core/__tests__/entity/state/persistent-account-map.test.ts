import { describe, expect, test } from 'bun:test';

import type { AccountReplica } from '../../../types/account';
import { applyAccountTxToMutableReplica } from '../../../account/tx/apply';
import { createDefaultDelta } from '../../../account/state/delta';
import { ACCOUNT_WORK_REBALANCE } from '../../../entity/account/account-work-flags';
import {
  PersistentAccountStateMap,
  requirePersistentAccountStateMap,
} from '../../../account/state/persistent-state-map';
import {
  EntityAccountCandidateMap,
  PersistentEntityAccountMap,
} from '../../../entity/state/persistent-account-map';
import { makeAccount } from '../../helpers/cross-j';
import { computeEntityAccountValueHash } from '../../../entity/consensus/state-root';
import { listOpenSwapOffers } from '../../../books/swap/open-swap-offers';

const hash = (value: AccountReplica): string =>
  `0x${String((value as unknown as { marker: number }).marker).padStart(64, '0')}`;
const id = (suffix: string): string => `0x${suffix.padStart(64, '0')}`;
const LEFT = id('11');
const RIGHT = id('22');

const productionAccount = (peer = RIGHT): AccountReplica => {
  const replica = makeAccount(LEFT, peer);
  replica.pendingWithdrawals = PersistentAccountStateMap.fromEntries(
    'pendingWithdrawals',
    replica.pendingWithdrawals,
  );
  replica.shadow.rebalance.policy = PersistentAccountStateMap.fromEntries(
    'rebalanceShadowPolicy',
    replica.shadow.rebalance.policy,
  );
  replica.shadow.rebalance.submittedAtByToken = PersistentAccountStateMap.fromEntries(
    'rebalanceShadowSubmitted',
    replica.shadow.rebalance.submittedAtByToken,
  );
  return replica;
};

const account = (marker: number): AccountReplica => Object.assign(productionAccount(), { marker });

const offdeltaHash = (value: AccountReplica): string =>
  `0x${(value.state.deltas.get(1)?.offdelta ?? 0n).toString(16).padStart(64, '0')}`;

describe('PersistentEntityAccountMap', () => {
  test('orderbook discovery reads committed Patricia Account collections', () => {
    const replica = productionAccount();
    replica.state.swapOffers = replica.state.swapOffers.updated('offer-1', {
      offerId: 'offer-1',
      giveTokenId: 1,
      giveTokenDecimals: 6,
      giveAmount: 10_000_000n,
      wantTokenId: 2,
      wantTokenDecimals: 18,
      wantAmount: 4_000_000_000_000_000n,
      maxFee: 0n,
      minNetReceive: 4_000_000_000_000_000n,
      priceTicks: 2_500_000n,
      makerIsLeft: true,
      createdHeight: 7,
      quantizedGive: 10_000_000n,
      quantizedWant: 4_000_000_000_000_000n,
    });
    const accounts = PersistentEntityAccountMap.fromMap(
      new Map([[RIGHT, replica]]),
      LEFT,
      computeEntityAccountValueHash,
    );

    expect(listOpenSwapOffers({ accounts })).toEqual([expect.objectContaining({
      offerId: 'offer-1',
      accountId: RIGHT,
      createdHeight: 7,
    })]);
  });

  test('rejection leaves the committed base unchanged', () => {
    const alice = id('1');
    const base = PersistentEntityAccountMap.fromMap(
      new Map([[alice, account(1)]]),
      LEFT,
      hash,
    );
    const overlay = new EntityAccountCandidateMap(base);
    overlay.set(alice, account(2));

    expect(base instanceof Map).toBe(false);
    expect(overlay instanceof Map).toBe(false);
    expect((base.get(alice) as unknown as { marker: number }).marker).toBe(1);
    expect((overlay.get(alice) as unknown as { marker: number }).marker).toBe(2);
  });

  test('getForWrite dirties one Account and shares the committed collection root', () => {
    const alice = id('1');
    const bob = id('2');
    const bobAccount = productionAccount();
    const aliceAccount = productionAccount();
    const base = PersistentEntityAccountMap.fromMap(
      new Map([[alice, aliceAccount], [bob, bobAccount]]),
      LEFT,
      offdeltaHash,
    );
    const overlay = new EntityAccountCandidateMap(base);
    expect(overlay.stats()).toEqual({ base: 2, changed: 0, deleted: 0 });
    expect(overlay.get(alice)).toBe(base.get(alice));

    const shell = overlay.getForWrite(alice);
    if (!shell) throw new Error('TEST_WRITE_SHELL_MISSING');
    shell.status = 'disputed';

    expect(overlay.stats()).toEqual({ base: 2, changed: 1, deleted: 0 });
    expect(overlay.dirtyKeys()).toEqual(new Set([alice]));
    expect(shell.state.deltas).toBe(base.get(alice)?.state.deltas);
    expect(base.get(alice)?.status).toBe('active');
    expect(overlay.get(bob)).toBe(base.get(bob));
  });

  test('seal writes only the claimed shell and preserves the old committed view', () => {
    const alice = id('1');
    const bob = id('2');
    const bobAccount = account(2);
    const base = PersistentEntityAccountMap.fromMap(
      new Map([[alice, account(1)], [bob, bobAccount]]),
      LEFT,
      hash,
    );
    const overlay = new EntityAccountCandidateMap(base);
    overlay.set(alice, account(3));
    const committed = overlay.sealCandidate();

    expect((base.get(alice) as unknown as { marker: number }).marker).toBe(1);
    expect((committed.get(alice) as unknown as { marker: number }).marker).toBe(3);
    expect(committed.get(bob)).toBe(bobAccount);
    expect(committed.rootHash()).not.toBe(base.rootHash());
  });

  test('repeated previews hash the dirty Account once and sealing stays lazy', () => {
    const alice = id('1');
    let hashes = 0;
    const countedHash = (value: AccountReplica): string => {
      hashes += 1;
      return hash(value);
    };
    const base = PersistentEntityAccountMap.fromMap(new Map([[alice, account(1)]]), LEFT, countedHash);
    const overlay = new EntityAccountCandidateMap(base);
    hashes = 0;
    overlay.set(alice, account(2));

    expect(overlay.size).toBe(1);
    expect(hashes).toBe(0);
    const preview = overlay.rootHash();
    expect(overlay.rootHash()).toBe(preview);
    expect(hashes).toBe(1);
    const sealed = overlay.sealCandidate();
    expect(hashes).toBe(1);
    expect(sealed.rootHash()).toBe(preview);
  });

  test('dirty roots survive key normalization and agree with snapshots across deletion and reset', () => {
    const peer = id('af');
    const mixed = ` ${peer.toUpperCase()} `;
    const base = PersistentEntityAccountMap.empty(LEFT, computeEntityAccountValueHash)
      .updated(RIGHT, productionAccount());
    const overlay = new EntityAccountCandidateMap(base);
    const original = overlay.rootHash();
    overlay.set(mixed, productionAccount(peer));
    expect(overlay.rootHash()).not.toBe(original);
    overlay.delete(RIGHT);
    const single = overlay.rootHash();
    expect(single).toBe(base.emptied().updated(peer, productionAccount(peer)).rootHash());

    const shell = overlay.getForWrite(peer);
    if (!shell) throw new Error('TEST_WRITE_SHELL_MISSING');
    shell.currentHeight += 1;
    expect(overlay.rootHash()).not.toBe(single);
    shell.currentHeight -= 1;
    overlay.dropCachedProjection();
    expect(overlay.rootHash()).toBe(single);
    expect(overlay.snapshotCandidate().rootHash()).toBe(single);

    overlay.clear();
    expect(overlay.rootHash()).toBe(base.emptied().rootHash());
    const replacement = productionAccount(peer);
    replacement.state.requestedRebalance = requirePersistentAccountStateMap(
      replacement.state.requestedRebalance, 'requestedRebalance',
    ).updated(1, 10n);
    overlay.set(mixed, replacement);
    const preview = overlay.rootHash();
    const sealed = overlay.sealCandidate();
    expect(sealed.rootHash()).toBe(preview);
    expect([...sealed.workKeys(ACCOUNT_WORK_REBALANCE)]).toEqual([peer]);
    expect(base.rootHash()).toBe(original);
  });

  test('a discarded preview checks scheduler inputs in the same order as sealing', () => {
    const overlay = new EntityAccountCandidateMap(PersistentEntityAccountMap.empty(LEFT, computeEntityAccountValueHash));
    for (const [peer, invalid] of [[id('af'), 65_537], [RIGHT, 65_536]] as const) {
      const replica = productionAccount(peer);
      replica.state.deltas = requirePersistentAccountStateMap(replica.state.deltas, 'deltas')
        .updated(invalid, createDefaultDelta(invalid));
      overlay.set(peer, replica);
    }
    expect(() => overlay.rootHash()).toThrow('ACCOUNT_TX_TOKEN_ID_INVALID:65536');
    expect(() => overlay.sealCandidate()).toThrow('ACCOUNT_TX_TOKEN_ID_INVALID:65536');
  });

  test('post-witness snapshot is reused on seal and invalidated on the next write', () => {
    const base = PersistentEntityAccountMap.empty(LEFT, computeEntityAccountValueHash);
    const overlay = new EntityAccountCandidateMap(base);
    overlay.set(RIGHT, productionAccount());
    const first = overlay.snapshotCandidate();
    const firstRoot = first.rootHash();
    const next = overlay.getForWrite(RIGHT);
    if (!next) throw new Error('TEST_WRITE_SHELL_MISSING');
    next.currentHeight += 1;
    const checked = overlay.snapshotCandidate();
    expect(checked.rootHash()).not.toBe(firstRoot);
    expect(first.rootHash()).toBe(firstRoot);
    expect(overlay.sealCandidate()).toBe(checked);
  });

  test('one publication folds 1,000 dirty Accounts with canonical root order', () => {
    const total = 1_000;
    let hashes = 0;
    const countedHash = (value: AccountReplica): string => {
      hashes += 1;
      return hash(value);
    };
    const base = PersistentEntityAccountMap.empty(LEFT, countedHash);
    const ascending = new EntityAccountCandidateMap(base);
    const descending = new EntityAccountCandidateMap(base);
    for (let index = 1; index <= total; index += 1) {
      ascending.set(id(index.toString(16)), account(index));
    }
    for (let index = total; index >= 1; index -= 1) {
      descending.set(id(index.toString(16)), account(index));
    }

    const asc = ascending.sealCandidate();
    expect(asc.size).toBe(total);
    expect(hashes).toBe(0);
    const ascRoot = asc.hash;
    expect(hashes).toBe(total);
    const desc = descending.sealCandidate();
    expect(desc.size).toBe(total);
    expect(desc.hash).toBe(ascRoot);
    expect(hashes).toBe(total * 2);
    expect(base.size).toBe(0);
  });

  test('committed Account top-level alias mutation is rejected', () => {
    const alice = id('1');
    const stored = account(1);
    const base = PersistentEntityAccountMap.fromMap(new Map([[alice, stored]]), LEFT, hash);
    const root = base.rootHash();
    expect(() => {
      (stored as unknown as { marker: number }).marker = 9;
    }).toThrow();
    expect(base.rootHash()).toBe(root);
    expect((base.get(alice) as unknown as { marker: number }).marker).toBe(1);
    expect(() => {
      Object.defineProperty(stored, 'marker', { value: 7 });
    }).toThrow();
    expect(() => {
      (stored as unknown as { extra?: number }).extra = 1;
    }).toThrow();
  });

  test('committed PersistentAccountStateMap leaf stays immutable and unclaimed get allocates nothing', () => {
    const replica = productionAccount();
    const base = PersistentEntityAccountMap.fromMap(
      new Map([[RIGHT, replica]]),
      LEFT,
      computeEntityAccountValueHash,
    );
    const stored = base.get(RIGHT);
    if (!stored) throw new Error('TEST_ACCOUNT_MISSING');
    expect(() => {
      stored.status = 'disputed';
    }).toThrow();
    expect(() => {
      stored.state.jNonce = 9;
    }).toThrow();
    expect(() => {
      stored.proofHeader.nextProofNonce = 9;
    }).toThrow();
    expect(() => {
      stored.currentFrame.accountTxs.push({} as never);
    }).toThrow();
    const committedDelta = stored.state.deltas.get(1);
    if (!committedDelta) throw new Error('TEST_DELTA_MISSING');
    expect(() => {
      committedDelta.offdelta = 9n;
    }).toThrow();
    expect(typeof (stored.state.deltas as { set?: unknown }).set).toBe('undefined');

    const overlay = new EntityAccountCandidateMap(base);
    expect(overlay.get(RIGHT)).toBe(stored);
    expect(() => {
      const visible = overlay.get(RIGHT);
      if (!visible) throw new Error('TEST_ACCOUNT_MISSING');
      visible.status = 'disputed';
    }).toThrow();
    expect(overlay.stats().changed).toBe(0);
  });

  test('claimed Entity shell cannot mutate a committed Account leaf by alias', () => {
    const base = PersistentEntityAccountMap.fromMap(
      new Map([[RIGHT, productionAccount()]]),
      LEFT,
      computeEntityAccountValueHash,
    );
    const overlay = new EntityAccountCandidateMap(base);
    const shell = overlay.getForWrite(RIGHT);
    if (!shell) throw new Error('TEST_WRITE_SHELL_MISSING');
    const sharedDelta = shell.state.deltas.get(1);
    if (!sharedDelta) throw new Error('TEST_DELTA_MISSING');

    expect(() => {
      sharedDelta.offdelta += 1n;
    }).toThrow();
    expect(overlay.stats()).toEqual({ base: 1, changed: 1, deleted: 0 });
    expect(shell.state.deltas).toBe(base.get(RIGHT)?.state.deltas);
  });

  test('direct Account state transitions publish into the Entity write shell', async () => {
    const replica = productionAccount();
    const base = PersistentEntityAccountMap.fromMap(new Map([[RIGHT, replica]]), LEFT, offdeltaHash);
    const overlay = new EntityAccountCandidateMap(base);
    const shell = overlay.getForWrite(RIGHT);
    if (!shell) throw new Error('TEST_WRITE_SHELL_MISSING');

    const result = await applyAccountTxToMutableReplica(shell, {
      type: 'add_delta',
      data: { tokenId: 2 },
    }, true);
    expect(result.ok).toBe(true);
    expect(shell.state.deltas.has(2)).toBe(true);
    expect(base.get(RIGHT)?.state.deltas.has(2)).toBe(false);

    const committed = overlay.sealCandidate();
    expect(committed.get(RIGHT)?.state.deltas.has(2)).toBe(true);
    expect(base.get(RIGHT)?.state.deltas.has(2)).toBe(false);
    expect(committed.get(RIGHT)?.state.deltas).not.toBe(base.get(RIGHT)?.state.deltas);
  });

  test('envelope Patricia roots dirty explicitly while signature-only witness bytes keep the same root', () => {
    const replica = productionAccount();
    const withdrawal = {
      requestId: 'withdraw-1',
      tokenId: 1,
      amount: 7n,
      requestedAt: 10,
      direction: 'outgoing' as const,
      status: 'approved' as const,
      signature: '0xaaa',
    };
    replica.pendingWithdrawals = requirePersistentAccountStateMap(
      replica.pendingWithdrawals,
      'pendingWithdrawals',
    ).updated(withdrawal.requestId, withdrawal);
    const base = PersistentEntityAccountMap.fromMap(
      new Map([[RIGHT, replica]]),
      LEFT,
      computeEntityAccountValueHash,
    );
    const baseRoot = base.rootHash();

    const overlay = new EntityAccountCandidateMap(base);
    const shell = overlay.getForWrite(RIGHT);
    if (!shell) throw new Error('TEST_WRITE_SHELL_MISSING');
    shell.pendingWithdrawals = requirePersistentAccountStateMap(
      shell.pendingWithdrawals,
      'pendingWithdrawals',
    ).updated(withdrawal.requestId, { ...withdrawal, signature: '0xbbb' });
    const committed = overlay.sealCandidate();

    expect(committed.rootHash()).toBe(baseRoot);
    expect(committed.get(RIGHT)?.pendingWithdrawals.get(withdrawal.requestId)?.signature).toBe('0xbbb');
    expect(base.get(RIGHT)?.pendingWithdrawals.get(withdrawal.requestId)?.signature).toBe('0xaaa');
    expect(typeof (committed.get(RIGHT)?.pendingWithdrawals as { set?: unknown }).set).toBe('undefined');
  });

  test('root projection cannot freeze the writable AccountInput Hanko draft', () => {
    const base = PersistentEntityAccountMap.fromMap(
      new Map([[RIGHT, productionAccount()]]),
      LEFT,
      computeEntityAccountValueHash,
    );
    const overlay = new EntityAccountCandidateMap(base);
    const shell = overlay.getForWrite(RIGHT);
    if (!shell) throw new Error('TEST_WRITE_SHELL_MISSING');
    shell.pendingAccountInput = {
      fromEntityId: LEFT,
      toEntityId: RIGHT,
      domain: { ...shell.state.domain },
      disputeConfig: { ...shell.state.disputeConfig },
      kind: 'ack_frame',
      proposal: { frame: { ...shell.currentFrame, accountTxs: [], deltas: [] } },
    };
    shell.lastOutboundAckFrame = {
      height: shell.currentHeight,
      counterpartyEntityId: RIGHT,
      response: {
        fromEntityId: LEFT,
        toEntityId: RIGHT,
        domain: { ...shell.state.domain },
        disputeConfig: { ...shell.state.disputeConfig },
        kind: 'ack',
        ack: { height: shell.currentHeight, frameHash: shell.currentFrame.stateHash },
      },
    };

    const signedRoot = overlay.rootHash();
    shell.pendingAccountInput.proposal.frameHanko = `0x${'11'.repeat(65)}`;
    shell.lastOutboundAckFrame.response.ack.frameHanko = `0x${'22'.repeat(65)}`;

    expect(shell.pendingAccountInput.proposal.frameHanko).toBe(`0x${'11'.repeat(65)}`);
    expect(shell.lastOutboundAckFrame.response.ack.frameHanko).toBe(`0x${'22'.repeat(65)}`);
    expect(base.get(RIGHT)?.pendingAccountInput).toBeUndefined();
    const witnessed = overlay.snapshotCandidate();
    expect(witnessed.rootHash()).toBe(signedRoot);
    expect(overlay.sealCandidate()).toBe(witnessed);
  });

  test('dropping the hash projection reseals in-place pendingFrame onto the committed leaf', () => {
    const replica = productionAccount();
    replica.currentHeight = 10;
    const overlay = new EntityAccountCandidateMap(PersistentEntityAccountMap.fromMap(
      new Map([[RIGHT, replica]]),
      LEFT,
      computeEntityAccountValueHash,
    ));
    const shell = overlay.getForWrite(RIGHT);
    if (!shell) throw new Error('TEST_WRITE_SHELL_MISSING');
    const previous = overlay.rootHash();
    shell.pendingFrame = { ...shell.currentFrame, height: 11, stateHash: `0x${'ab'.repeat(32)}` };
    overlay.dropCachedProjection();
    const preview = overlay.rootHash();
    expect(preview).toBe(previous);
    const committed = overlay.sealCandidate();

    expect(committed.rootHash()).toBe(preview);
    expect(committed.get(RIGHT)?.pendingFrame?.height).toBe(11);
    expect(committed.get(RIGHT)?.pendingFrame?.stateHash).toBe(`0x${'ab'.repeat(32)}`);
  });

  test('invalidates speculative Account work on every write boundary', () => {
    const base = PersistentEntityAccountMap.fromMap(
      new Map([[RIGHT, productionAccount()]]),
      LEFT,
      computeEntityAccountValueHash,
    );
    const overlay = new EntityAccountCandidateMap(base);
    const untouched = overlay.revision(RIGHT);

    expect(overlay.get(RIGHT)).toBeDefined();
    expect(overlay.revision(RIGHT)).toBe(untouched);

    const first = overlay.getForWrite(RIGHT);
    if (!first) throw new Error('TEST_WRITE_SHELL_MISSING');
    const claimed = overlay.revision(RIGHT);
    expect(claimed).toBeGreaterThan(untouched);

    expect(overlay.getForWrite(RIGHT)).toBe(first);
    expect(overlay.revision(RIGHT)).toBeGreaterThan(claimed);

    const beforeReplace = overlay.revision(RIGHT);
    overlay.set(RIGHT, first);
    expect(overlay.revision(RIGHT)).toBeGreaterThan(beforeReplace);

    const beforeClear = overlay.revision(RIGHT);
    overlay.clear();
    expect(overlay.revision(RIGHT)).toBeGreaterThan(beforeClear);
  });

  test('candidate map normalizes mixed-case entityId across read, write, delete, and metadata lookups', () => {
    const base = PersistentEntityAccountMap.fromMap(
      new Map([[RIGHT, productionAccount()]]),
      LEFT,
      computeEntityAccountValueHash,
    );
    const mixed = RIGHT.toUpperCase().replace(/^0X/, '0x');
    const overlay = new EntityAccountCandidateMap(base);
    expect(overlay.has(mixed)).toBe(true);
    expect(overlay.get(mixed)).toBe(overlay.get(RIGHT));
    expect(overlay.getCertifiedBase(mixed)).toBe(overlay.getCertifiedBase(RIGHT));

    const claimed = overlay.getForWrite(mixed);
    if (!claimed) throw new Error('TEST_MIXED_CLAIM_MISSING');
    expect(overlay.getForWrite(RIGHT)).toBe(claimed);
    expect(overlay.revision(mixed)).toBe(overlay.revision(RIGHT));
    expect(overlay.workMask(mixed)).toBe(overlay.workMask(RIGHT));

    const committed = overlay.sealCandidate();
    expect(committed.size).toBe(1);
    expect(committed.get(RIGHT)).toBeDefined();

    const delOverlay = new EntityAccountCandidateMap(committed);
    expect(delOverlay.delete(mixed)).toBe(true);
    expect(delOverlay.has(RIGHT)).toBe(false);
    expect(delOverlay.size).toBe(0);
  });
});
