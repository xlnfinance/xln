import { describe, expect, test } from 'bun:test';

import { computeFrameHash } from '../../../account/consensus/frame/hash';
import { computeAccountStateRoot, computeAccountStateRootCold } from '../../../account/commitment/state-root';
import { createSettlementWorkspaceHash } from '../../../account/tx/handlers/settlement/transition';
import { deriveDelta } from '../../../account/utils';
import { validateDelta } from '../../../account/validation/delta-validation';
import { PersistentAccountStateMap, requirePersistentAccountStateMap } from '../../../account/state/persistent-state-map';
import { LIMITS, TOKENS } from '../../../config/constants';
import { UINT256_MAX } from '../../../protocol/boundary/integer-ranges';
import { decodeValidatedBuffer, encodeBuffer } from '../../../node/storage/codec/codec';
import { hydrateAccountDocFromStorage, projectAccountDoc } from '../../../node/storage/read/projections';
import {
  assertStorageAccountDocBinding,
  validateStorageAccountDocValue,
} from '../../../node/storage/schema/authoritative-schema';
import type { StorageAccountDoc } from '../../../node/storage/types';
import { entity, makeAccount } from '../.././helpers/cross-j';

const digest = (byte: string): string => `0x${byte.repeat(32)}`;
const TEST_LOCK_ID = digest('30');
const object = (value: unknown): Record<string, unknown> => value as Record<string, unknown>;

type ValidationContext = {
  doc: StorageAccountDoc;
  owner: string;
  counterparty: string;
};

type Mutation = {
  name: string;
  expected: 'accept' | 'reject';
  mutate: (value: ValidationContext) => void | Promise<void>;
};

const mutableMap = <Key, Value>(source: ReadonlyMap<Key, Value>): Map<Key, Value> =>
  new Map([...source].map(([key, value]) => [key, structuredClone(value)]));

/** Isolated schema-fuzz value; production persistence consumes the Patricia roots directly. */
const mutableAccountDoc = (account: StorageAccountDoc): StorageAccountDoc => ({
  ...account,
  state: {
    ...account.state,
    deltas: mutableMap(account.state.deltas),
    locks: mutableMap(account.state.locks),
    swapOffers: mutableMap(account.state.swapOffers),
    ...(account.state.pulls ? { pulls: mutableMap(account.state.pulls) } : {}),
    ...(account.state.subcontracts ? { subcontracts: mutableMap(account.state.subcontracts) } : {}),
    ...(account.state.lendingIntents ? { lendingIntents: mutableMap(account.state.lendingIntents) } : {}),
    requestedRebalance: mutableMap(account.state.requestedRebalance),
    requestedRebalanceFeeState: mutableMap(account.state.requestedRebalanceFeeState),
    pendingJClaims: mutableMap(account.state.pendingJClaims),
    ...(account.state.rebalanceFeePolicies
      ? { rebalanceFeePolicies: mutableMap(account.state.rebalanceFeePolicies) }
      : {}),
  },
  pendingWithdrawals: mutableMap(account.pendingWithdrawals),
  shadow: {
    ...account.shadow,
    rebalance: {
      ...account.shadow.rebalance,
      policy: mutableMap(account.shadow.rebalance.policy),
      submittedAtByToken: mutableMap(account.shadow.rebalance.submittedAtByToken),
    },
  },
});

const makeFixture = async (): Promise<ValidationContext> => {
  const owner = entity('11');
  const counterparty = entity('22');
  const account = makeAccount(owner, counterparty);
  account.state.locks = account.state.locks.updated(TEST_LOCK_ID, {
    lockId: TEST_LOCK_ID,
    hashlock: digest('31'),
    timelock: 2_000n,
    revealBeforeHeight: 20,
    amount: 7n,
    tokenId: 1,
    senderIsLeft: true,
    createdHeight: 1,
    createdTimestamp: 1_000,
  });
  account.state.pulls = PersistentAccountStateMap.fromEntries('pulls', [
    [
      'pull-1',
      {
        pullId: 'pull-1',
        tokenId: 1,
        amount: 5n,
        fullHash: digest('32'),
        partialRoot: digest('33'),
        deadline: 2_000,
        createdHeight: 1,
        createdTimestamp: 1_000,
        crossJurisdiction: {
          orderId: 'cross-storage-1',
          routeHash: digest('34'),
          leg: 'source',
          status: 'resting',
        },
      },
    ],
  ]);
  account.state.swapOffers = account.state.swapOffers.updated('offer-1', {
    offerId: 'offer-1',
    giveTokenId: 1,
    giveTokenDecimals: 6,
    giveAmount: 5n,
    wantTokenId: 2,
    wantTokenDecimals: 18,
    wantAmount: 10n,
    maxFee: 0n,
    minNetReceive: 10n,
    priceTicks: 2_000_000n,
    timeInForce: 0,
    makerIsLeft: true,
    createdHeight: 1,
    quantizedGive: 5n,
    quantizedWant: 10n,
  });
  account.state.subcontracts = PersistentAccountStateMap.fromEntries('subcontracts', [
    [
      'transformer-1',
      {
        transformerAddress: `0x${'44'.repeat(20)}`,
        encodedBatch: '0x1234',
        allowances: [{ deltaIndex: 0, rightAllowance: 1n, leftAllowance: 2n }],
      },
    ],
  ]);
  const workspace = {
    workspaceHash: digest('00'),
    ops: [{ type: 'r2c' as const, tokenId: 1, amount: 1n }],
    lastModifiedByLeft: true,
    status: 'draft' as const,
    revision: 1,
    createdAt: 1_000,
    lastUpdatedAt: 1_000,
    executorIsLeft: true,
  };
  account.state.settlementWorkspace = {
    ...workspace,
    workspaceHash: createSettlementWorkspaceHash(account.state, workspace),
  };
  account.pendingWithdrawals = PersistentAccountStateMap.fromEntries('pendingWithdrawals', [
    [
      'withdraw-1',
      {
        requestId: 'withdraw-1',
        tokenId: 1,
        amount: 3n,
        requestedAt: 1_000,
        direction: 'outgoing',
        status: 'pending',
      },
    ],
  ]);
  account.proofHeader.nextProofNonce = 1;
  account.currentHeight = 1;
  account.currentFrame = {
    height: 1,
    timestamp: 1_000,
    jHeight: 0,
    accountTxs: [],
    prevFrameHash: 'genesis',
    accountStateRoot: computeAccountStateRoot(account.state),
    stateHash: '',
  };
  account.currentFrame.stateHash = computeFrameHash(account.currentFrame);
  return { doc: mutableAccountDoc(projectAccountDoc(account)), owner, counterparty };
};

const admit = (value: ValidationContext) =>
  hydrateAccountDocFromStorage(
    assertStorageAccountDocBinding(
      decodeValidatedBuffer(encodeBuffer(value.doc), validateStorageAccountDocValue),
      value.owner,
      value.counterparty,
      'mutation-table',
    ),
  );

const mutations: Mutation[] = [
  {
    name: 'third-party proofHeader.fromEntity',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.proofHeader.fromEntity = digest('91');
    },
  },
  {
    name: 'swapped proofHeader endpoints',
    expected: 'reject',
    mutate: ({ doc }) => {
      [doc.proofHeader.fromEntity, doc.proofHeader.toEntity] = [doc.proofHeader.toEntity, doc.proofHeader.fromEntity];
    },
  },
  {
    name: 'swapped storage owner and counterparty',
    expected: 'reject',
    mutate: value => {
      [value.owner, value.counterparty] = [value.counterparty, value.owner];
    },
  },
  {
    name: 'storage owner equals counterparty',
    expected: 'reject',
    mutate: value => {
      value.counterparty = value.owner;
    },
  },
  {
    name: 'currentHeight differs from currentFrame.height',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.currentHeight = 2;
    },
  },
  {
    name: 'self-consistent but digest-stale frame height',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.currentHeight = 2;
      doc.currentFrame.height = 2;
      doc.currentFrame.prevFrameHash = digest('92');
    },
  },
  {
    name: 'forged schema-valid currentFrame.stateHash',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.currentFrame.stateHash = digest('93');
    },
  },
  {
    name: 'forged accountStateRoot with recomputed frame hash',
    expected: 'accept',
    mutate: async ({ doc }) => {
      doc.currentFrame.accountStateRoot = digest('94');
      doc.currentFrame.stateHash = computeFrameHash(doc.currentFrame);
    },
  },
  {
    name: 'delta Map key differs from tokenId',
    expected: 'reject',
    mutate: ({ doc }) => {
      const delta = doc.state.deltas.get(1)!;
      doc.state.deltas = new Map([[2, delta]]);
    },
  },
  {
    name: 'negative collateral',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.state.deltas.get(1)!.collateral = -1n;
    },
  },
  {
    name: 'negative credit limit',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.state.deltas.get(1)!.leftCreditLimit = -1n;
    },
  },
  {
    name: 'credit limit above uint256 representation',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.state.deltas.get(1)!.leftCreditLimit = UINT256_MAX + 1n;
    },
  },
  {
    name: 'negative allowance',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.state.deltas.get(1)!.rightAllowance = -1n;
    },
  },
  {
    name: 'negative hold',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.state.deltas.get(1)!.leftHold = -1n;
    },
  },
  {
    name: 'retired deltas field inside currentFrame',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.currentFrame)['deltas'] = [{ leftAllowance: -1n }];
    },
  },
  {
    name: 'non-canonical string HTLC hashlock',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.locks.get(TEST_LOCK_ID))['hashlock'] = 'not-a-hash';
    },
  },
  {
    name: 'negative HTLC lock amount',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.locks.get(TEST_LOCK_ID))['amount'] = -1n;
    },
  },
  {
    name: 'non-string HTLC hashlock',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.locks.get(TEST_LOCK_ID))['hashlock'] = { nested: true };
    },
  },
  {
    name: 'HTLC lock map above the transition limit',
    expected: 'reject',
    mutate: ({ doc }) => {
      const lock = doc.state.locks.get(TEST_LOCK_ID)!;
      doc.state.locks = new Map(
        Array.from({ length: LIMITS.MAX_ACCOUNT_HTLC_LOCKS + 1 }, (_, index) => [
          `lock-${index}`,
          { ...lock, lockId: `lock-${index}` },
        ]),
      );
    },
  },
  {
    name: 'malformed bounded pull',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.pulls?.get('pull-1'))['fullHash'] = 'not-a-hash';
    },
  },
  {
    name: 'zero-amount pull',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.pulls?.get('pull-1'))['amount'] = 0n;
    },
  },
  {
    name: 'pull without its canonical cross-j binding',
    expected: 'reject',
    mutate: ({ doc }) => {
      delete object(doc.state.pulls?.get('pull-1'))['crossJurisdiction'];
    },
  },
  {
    name: 'zero-amount bounded swap offer',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.swapOffers.get('offer-1'))['wantAmount'] = 0n;
    },
  },
  {
    name: 'swap offer token above the protocol maximum',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.swapOffers.get('offer-1'))['giveTokenId'] = TOKENS.MAX_TOKEN_ID + 1;
    },
  },
  {
    name: 'zero swap offer price ticks',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.swapOffers.get('offer-1'))['priceTicks'] = 0n;
    },
  },
  {
    name: 'zero swap offer quantized give amount',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.swapOffers.get('offer-1'))['quantizedGive'] = 0n;
    },
  },
  {
    name: 'swap offer quantized want amount above its remaining authorization',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.swapOffers.get('offer-1'))['quantizedWant'] = 11n;
    },
  },
  {
    name: 'malformed bounded subcontract',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.subcontracts?.get('transformer-1'))['transformerAddress'] = digest('95');
    },
  },
  {
    name: 'negative subcontract allowance',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.subcontracts?.get('transformer-1'))['allowances'] = [
        { deltaIndex: 0, rightAllowance: -1n, leftAllowance: 2n },
      ];
    },
  },
  {
    name: 'malformed settlement workspace',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state.settlementWorkspace)['revision'] = 0;
    },
  },
  {
    name: 'zero-amount pending withdrawal',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.pendingWithdrawals.get('withdraw-1'))['amount'] = 0n;
    },
  },
  {
    name: 'retired pending payment-forward side channel',
    expected: 'reject',
    mutate: ({ doc, owner, counterparty }) => {
      object(doc)['pendingForwards'] = [
        {
          tokenId: 1,
          amount: 1n,
          route: [owner, counterparty],
          deliveryMode: 'trusted',
          trustedGatewayEntityId: owner,
        },
      ];
    },
  },
  {
    name: 'invalid watchSeed',
    expected: 'reject',
    mutate: ({ doc }) => {
      object(doc.state)['watchSeed'] = { nested: true };
    },
  },
  {
    name: 'negative jNonce',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.state.jNonce = -1;
    },
  },
  {
    name: 'out-of-range disputeConfig',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.state.disputeConfig.leftResponseSeconds = 365 * 24 * 60 * 60 + 1;
    },
  },
  {
    name: 'negative proof nonce',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.proofHeader.nextProofNonce = -1;
    },
  },
  {
    name: 'unrelated storage-key endpoint control',
    expected: 'reject',
    mutate: value => {
      value.counterparty = digest('96');
    },
  },
  {
    name: 'negative currentHeight control',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.currentHeight = -1;
    },
  },
  {
    name: 'malformed accountStateRoot control',
    expected: 'reject',
    mutate: ({ doc }) => {
      doc.currentFrame.accountStateRoot = '0x1234';
    },
  },
  {
    name: 'state above the Account token-row limit',
    expected: 'reject',
    mutate: ({ doc }) => {
      const delta = doc.state.deltas.get(1)!;
      doc.state.deltas = new Map(
        Array.from({ length: LIMITS.MAX_ACCOUNT_TOKEN_ROWS + 1 }, (_, tokenId) => [tokenId, { ...delta, tokenId }]),
      );
    },
  },
];

describe('persisted AccountReplica semantic boundary', () => {
  test('accepts a canonical baseline through codec, binding, and hydration', async () => {
    const fixture = await makeFixture();
    const restored = admit(fixture);
    expect(restored.currentHeight).toBe(1);
    expect(restored.state.pulls?.get('pull-1')?.deadline).toBe(2_000);
    expect(computeAccountStateRoot(restored.state)).toBe(restored.currentFrame.accountStateRoot);
    expect(computeAccountStateRootCold(restored.state)).toBe(restored.currentFrame.accountStateRoot);
  });

  test('binds a changed Pull deadline identically in hot, cold, and hydrated roots', async () => {
    const fixture = await makeFixture();
    const live = admit(fixture);
    const pulls = live.state.pulls;
    const pull = pulls?.get('pull-1');
    if (!pull || !pulls) throw new Error('TEST_PULL_MISSING');
    const before = computeAccountStateRoot(live.state);
    live.state.pulls = requirePersistentAccountStateMap(pulls, 'pulls')
      .updated('pull-1', { ...pull, deadline: 2_001 });
    const hot = computeAccountStateRoot(live.state);
    expect(hot).not.toBe(before);
    expect(hot).toBe(computeAccountStateRootCold(live.state));
    object(fixture.doc.state.pulls?.get('pull-1'))['deadline'] = 2_001;
    const restored = admit(fixture);
    const after = computeAccountStateRoot(restored.state);
    expect(restored.state.pulls?.get('pull-1')?.deadline).toBe(2_001);
    expect(after).toBe(hot);
    expect(after).toBe(computeAccountStateRootCold(restored.state));
  });

  test('rejects an obsolete Pull without its signed deadline', async () => {
    const fixture = await makeFixture();
    delete object(fixture.doc.state.pulls?.get('pull-1'))['deadline'];
    expect(() => admit(fixture)).toThrow('missing=deadline');
  });

  test('accepts the signed 24-hour user clock after authoritative serialization', async () => {
    const fixture = await makeFixture();
    fixture.doc.state.disputeConfig = {
      leftResponseSeconds: 24 * 60 * 60,
      rightResponseSeconds: 60 * 60,
    };
    expect(admit(fixture).state.disputeConfig).toEqual({
      leftResponseSeconds: 86_400,
      rightResponseSeconds: 3_600,
    });
  });

  for (const mutation of mutations) {
    test(`${mutation.expected}s ${mutation.name}`, async () => {
      const fixture = await makeFixture();
      await mutation.mutate(fixture);
      if (mutation.expected === 'reject') expect(() => admit(fixture)).toThrow();
      else expect(() => admit(fixture)).not.toThrow();
    });
  }

  test('rejects negative hold before it can inflate derived capacity', async () => {
    const clean = await makeFixture();
    const cleanDelta = clean.doc.state.deltas.get(1)!;
    const baseline = deriveDelta(cleanDelta, true).outCapacity;
    cleanDelta.leftHold = -1n;
    expect(() => deriveDelta(cleanDelta, true)).toThrow('leftHold must be non-negative');
    expect(() => validateDelta(cleanDelta, 'replica-meta restore')).toThrow('leftHold must be non-negative');
    // Storage rejects with the live engine's own Delta validator, not a copy.
    expect(() => admit(clean)).toThrow('leftHold must be non-negative');

    const admitted = admit(await makeFixture());
    expect(deriveDelta(admitted.state.deltas.get(1)!, true).outCapacity).toBe(baseline);
  });

  test('the audited matrix remains 39 rejects plus 1 design-valid accept', () => {
    expect(mutations).toHaveLength(40);
    expect(mutations.filter(({ expected }) => expected === 'reject')).toHaveLength(39);
    expect(mutations.filter(({ expected }) => expected === 'accept')).toHaveLength(1);
  });

  test('authoritative Account graph binds its owner/proof orientation', async () => {
    const fixture = await makeFixture();
    [fixture.doc.proofHeader.fromEntity, fixture.doc.proofHeader.toEntity] = [
      fixture.doc.proofHeader.toEntity,
      fixture.doc.proofHeader.fromEntity,
    ];
    expect(() => admit(fixture)).toThrow('STORAGE_ACCOUNT_DOC_OWNER_MISMATCH');
  });
});
