import { describe, expect, test } from 'bun:test';
import * as THREE from '../../../../frontend/node_modules/three';

import { moneyScale, stageType, stageUnit } from '../../../../frontend/src/lib/view/panels/graph3d/graph3d-stage';
import { computeStageScaleRuler, interpolateGraphReplicas } from '../../../../frontend/src/lib/view/panels/graph3d/presentation/graph3d-tween';
import { deriveStepStateDiffs } from '../../../../frontend/src/lib/view/panels/graph3d/presentation/stepStateDiff';
import { adjacentBeatStep, deriveStepStateMachineBadge, deriveTimelineBeatMarkers } from '../../../../frontend/src/lib/network3d/timeline/stateMachineExplainer';
import { DEMO_STORY, demoChapterHref, demoChapterPosition } from '../../../../frontend/src/lib/network3d/timeline/demoStory';
import { depositoryLedger, formatLedgerAmount, presentationLegendKeys } from '../../../../frontend/src/lib/network3d/timeline/presentationStage';
import { deriveDelta } from '../../../../core/account/utils';

const point = (x: number, y = 0) => new THREE.Vector3(x, y, 0);
const usdc = (whole: number) => BigInt(Math.round(whole * 1e6));

describe('presentation stage sizing', () => {
  test('a stage unit follows the network span and is clamped', () => {
    expect(stageUnit([point(-40), point(40)])).toBe(1);
    expect(stageUnit([point(-20), point(20)])).toBe(0.5);
    expect(stageUnit([point(-1000), point(1000)])).toBe(3);
    expect(stageUnit([point(0)])).toBe(1);
  });

  test('one dollar scale in every part: the same value has the same length at a given stage unit', () => {
    const usdcToken = { tokenId: 1, symbol: 'USDC', decimals: 6 };
    const scale = moneyScale([usdcToken, { tokenId: 2, symbol: 'WETH', decimals: 18 }], 1, true);
    expect(Number(usdc(1_000_000)) * scale.get(1)!).toBeCloseTo(36);
    // WETH is valued at the demo's 3,000 USDC per WETH.
    expect((1_000_000 / 3_000) * 1e18 * scale.get(2)!).toBeCloseTo(36);
    expect(Number(usdc(500_000)) * moneyScale([usdcToken], 0.5, true).get(1)!).toBeCloseTo(9);
    const unknown = { tokenId: 9, symbol: 'XYZ', decimals: 6 };
    expect(() => moneyScale([unknown], 1, true)).toThrow('GRAPH_MONEY_SCALE_MISSING:XYZ');
    expect(Number(usdc(1_000_000)) * moneyScale([unknown], 1, false).get(9)!).toBeCloseTo(36);
  });

  test('words on the model stay legible: 14 px on a laptop, 12 px on a phone and in the docs frame', () => {
    for (const closeUp of [false, true]) {
      for (const width of [1280, 1440, 1920]) expect(stageType(width, 1, closeUp).plain).toBeGreaterThanOrEqual(14);
      for (const width of [320, 390]) expect(stageType(width, 1, closeUp).plain).toBeGreaterThanOrEqual(12);
    }
    expect(stageType(1440, 1, true).strong).toBeGreaterThan(stageType(1440, 1, false).strong);
    // The operator's label size setting scales every word.
    expect(stageType(1440, 1.5, false).plain).toBeCloseTo(stageType(1440, 1, false).plain * 1.5);
  });
});

describe('presentation numbers', () => {
  test('every figure is exact to the last digit the chain holds', () => {
    const usdcToken = { symbol: 'USDC', decimals: 6 };
    expect([950, 12_500, 199_999.95, 374_999.875, 4_960_000].map((value) => formatLedgerAmount(usdc(value), usdcToken)))
      .toEqual(['950', '12,500', '199,999.95', '374,999.875', '4,960,000']);
    expect(formatLedgerAmount(usdc(-50), usdcToken)).toBe('−50');
    expect(formatLedgerAmount(1n, usdcToken)).toBe('0.000001');
  });

  const ALICE = `0x${'a'.repeat(64)}`;
  const HUB = `0x${'b'.repeat(64)}`;
  const delta = (fields: Partial<Record<string, bigint>>) => ({
    tokenId: 1, collateral: 0n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n,
    leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n, ...fields,
  });
  const frameWith = (aliceReserve: bigint, collateral: bigint, debts: unknown[] = []) => new Map([['r', {
    runtimeId: 'r', height: 1, timestamp: 1, stateHash: '',
    entities: [
      { summary: { entityId: ALICE, label: 'Alice', position: { x: -40 } }, core: { reserves: new Map([[1, aliceReserve]]) }, accounts: { items: [{ leftEntity: ALICE, rightEntity: HUB, deltas: new Map([[1, delta({ collateral, ondelta: collateral, offdelta: usdc(-125_000) })]]) }] } },
      { summary: { entityId: HUB, label: 'Hub', position: { x: 0 } }, core: { reserves: new Map([[1, 0n]]), debts }, accounts: { items: [] } },
    ],
  }]]) as never;

  test('the Depository ledger lists reserves, collateral and debts, with the change since the last frame', () => {
    const before = frameWith(usdc(2_500_000), 0n);
    const after = frameWith(usdc(2_000_000), usdc(500_000), [{ tokenId: 1, creditor: ALICE, remaining: usdc(50_000), queueIndex: 0 }]);
    const ledger = depositoryLedger(after, before);
    expect(ledger.reserves.map((row) => [row.label, row.amount, row.change])).toEqual([['Alice', usdc(2_000_000), usdc(-500_000)], ['Hub', 0n, 0n]]);
    expect(ledger.collateral.map((row) => [row.label, row.amount, row.change])).toEqual([['Alice–Hub', usdc(500_000), usdc(500_000)]]);
    expect(ledger.debts.map((row) => [row.label, row.amount])).toEqual([['Hub owes Alice', usdc(50_000)]]);
    expect(depositoryLedger(after, new Map()).reserves.every((row) => row.change === 0n)).toBe(true);
  });

  test('the legend names only what the stage draws', () => {
    const keysOf = (fields: Partial<Record<string, bigint>>) => {
      const frames = new Map([['r', {
        runtimeId: 'r', height: 1, timestamp: 1, stateHash: '',
        entities: [{ summary: { entityId: ALICE, label: 'Alice' }, core: { reserves: new Map() }, accounts: { items: [{ leftEntity: ALICE, rightEntity: HUB, deltas: new Map([[1, delta(fields)]]) }] } }],
      }]]);
      return [...presentationLegendKeys(frames as never, deriveDelta as never)].sort();
    };
    expect(keysOf({ collateral: usdc(500_000), ondelta: usdc(500_000), offdelta: usdc(-125_000) })).toEqual(['collateral', 'netPosition']);
    expect(keysOf({ rightCreditLimit: usdc(500_000) })).toEqual(['creditRoom', 'netPosition']);
    expect(keysOf({ rightCreditLimit: usdc(500_000), offdelta: usdc(500_000) })).toEqual(['creditInUse', 'netPosition']);
    expect(keysOf({ collateral: usdc(500_000), ondelta: usdc(500_000), leftHold: usdc(125_000) })).toEqual(['collateral', 'netPosition', 'onHold']);
    expect(keysOf({})).toEqual([]);
  });
});

describe('presenter story', () => {
  test('chapters run from a payment to a bank failure, each pointing at the next', () => {
    expect(DEMO_STORY.map((chapter) => chapter.trail)).toEqual(['ahb', 'lock-ahb', 'swap', 'settle', 'dispute-lifecycle', 'bank-default']);
    expect(demoChapterPosition('swap')).toMatchObject({ index: 2, count: 6, next: { trail: 'settle' } });
    expect(demoChapterPosition('dispute-lifecycle')?.next?.trail).toBe('bank-default');
    expect(demoChapterPosition('bank-default')?.next).toBeNull();
    expect(demoChapterPosition('grid')).toBeNull();
    expect(demoChapterHref('lock-ahb')).toBe('/embed?trail=lock-ahb&present=1');
  });
});

describe('what the words and the motion of a step say', () => {
  const ALICE = `0x${'a'.repeat(64)}`;
  const HUB = `0x${'b'.repeat(64)}`;
  const scale = moneyScale([{ tokenId: 1, symbol: 'USDC', decimals: 6 }], 1, true);

  const delta = (fields: Partial<Record<string, bigint>>) => ({
    tokenId: 1, collateral: 0n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n,
    leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n, ...fields,
  });

  test('tween helper interpolates deltas smoothly and optical ruler picks readable width', () => {
    const fromMap = new Map([[`${ALICE}:s`, { entityId: ALICE, state: { reserves: new Map([['1', usdc(500_000)]]), accounts: new Map([[HUB, { state: { deltas: new Map([[1, delta({ offdelta: 0n })]]) } }]]) } }]]);
    const toMap = new Map([[`${ALICE}:s`, { entityId: ALICE, state: { reserves: new Map([['1', usdc(300_000)]]), accounts: new Map([[HUB, { state: { deltas: new Map([[1, delta({ offdelta: usdc(200_000) })]]) } }]]) } }]]);
    const mid = interpolateGraphReplicas(fromMap as never, toMap as never, 0.5);
    const midAcc = mid.get(`${ALICE}:s`)?.state?.accounts?.get(HUB);
    expect(midAcc?.state?.deltas?.get(1)?.offdelta).toBe(usdc(100_000));

    const cam = new THREE.PerspectiveCamera(42, 16 / 9, 0.1, 5000);
    cam.position.set(0, 0, 140);
    const ruler = computeStageScaleRuler(cam, new THREE.Vector3(0, 0, 0), 900, scale.get(1)!, 6, 'USDC');
    expect(ruler).not.toBeNull();
    expect(ruler!.widthPx).toBeGreaterThanOrEqual(44);
    expect(ruler!.widthPx).toBeLessThanOrEqual(180);
  });

  const mkStep = (index: number, cueId: string, title: string, what = '') => ({
    index,
    event: { runtimeId: 'r', height: index + 1, timestamp: index + 1, stateHash: '', materialized: true },
    selection: {} as never,
    activeRuntimeId: 'r',
    activeRuntimeColor: '#34d399',
    cues: [{ id: cueId, at: { runtimeId: 'r', height: index + 1, timestamp: index + 1 }, title, what }],
  });

  test('a mark on the scrubber takes its tone from the title, never from a word further down', () => {
    const steps = [
      mkStep(0, 'c1', 'Starting point'),
      mkStep(1, 'c1', 'Starting point'),
      mkStep(2, 'c2', 'Alice pays Bob through Hub'),
      mkStep(3, 'c3', 'Alice exits alone: dispute filed'),
      mkStep(4, 'c4', 'Claim enters first-come debt queue'),
      // Regression: this one used to be marked red.
      mkStep(5, 'c5', 'Both banks hold the same copy', 'Either could open a dispute with it, and a debt would follow.'),
    ];
    const markers = deriveTimelineBeatMarkers(steps);
    expect(markers.map((m) => [m.stepIndex, m.category])).toEqual([
      [0, 'setup'],
      [2, 'payment'],
      [3, 'dispute'],
      [4, 'debt'],
      [5, 'setup'],
    ]);
    expect(adjacentBeatStep(markers, 1, 1)).toBe(2);
    expect(adjacentBeatStep(markers, 3, -1)).toBe(2);
  });

  test('the mechanics of a step: what was signed, who sent it to whom, and whether the chain saw it', () => {
    const none = { reserves: [], collateral: [], debts: [] };
    const badge = (step: ReturnType<typeof mkStep>, motion: Record<string, unknown>, ledger: Record<string, unknown> = none, sourceCount = 1) => deriveStepStateMachineBadge({
      step,
      motion: { key: 'k', flows: [], pulses: [], jSubmissions: [], jFinalized: 0, ...motion } as never,
      ledger: ledger as never,
      sourceCount,
      labelFor: (id) => (id === ALICE ? 'Alice' : 'Hub'),
    });

    expect(badge(mkStep(2, 'c2', 'Alice pays Bob through Hub'), { flows: [{ fromEntityId: ALICE, toEntityId: HUB, kind: 'payment' }] })).toEqual({
      runtimeTag: 'Frame R#3',
      chainMode: 'offchain',
      chainLabel: 'Off-chain: between the two banks, no gas',
      transitionLabel: 'Payment signed',
      actorsLabel: 'Alice → Hub',
    });
    // Regression: the arrow named the first flow of the step, whatever that flow was.
    expect(badge(mkStep(2, 'c2', 'Alice pays Bob through Hub'), {
      flows: [{ fromEntityId: HUB, toEntityId: ALICE, kind: 'ack' }, { fromEntityId: ALICE, toEntityId: HUB, kind: 'htlc_lock' }],
    })).toMatchObject({ transitionLabel: 'Payment put on hold', actorsLabel: 'Alice → Hub' });
    expect(badge(
      mkStep(4, 'c4', 'Claim enters first-come debt queue'),
      { jSubmissions: [ALICE], jFinalized: 1 },
      { ...none, debts: [{ key: 'd1', label: 'Hub owes Alice', tokenId: 1, amount: usdc(200_000), change: usdc(200_000) }] },
      3,
    )).toEqual({
      runtimeTag: '3 runtimes, frame R#5',
      chainMode: 'onchain',
      chainLabel: 'On-chain: final in the Depository',
      transitionLabel: 'Debts in the Depository changed',
      actorsLabel: '',
    });
  });

  test('a step lists every figure it changed, exactly: reserves, collateral, debts, accounts, holds, limits, disputes', () => {
    const tok = () => ({ symbol: 'USDC', decimals: 6 });
    const mkFrame = (opts: {
      aliceRes?: bigint;
      collateral?: bigint;
      ondelta?: bigint;
      offdelta?: bigint;
      rightLim?: bigint;
      leftHold?: bigint;
      disputed?: boolean;
      debts?: unknown[];
    }) => new Map([['r', {
      runtimeId: 'r',
      height: 2,
      timestamp: 2,
      stateHash: '',
      entities: [
        {
          summary: { entityId: ALICE, label: 'Alice', position: { x: -40 } },
          core: { reserves: new Map([[1, opts.aliceRes ?? usdc(500_000)]]) },
          accounts: {
            items: [{
              leftEntity: ALICE,
              rightEntity: HUB,
              ...(opts.disputed ? { activeDispute: { challenger: ALICE } } : {}),
              deltas: new Map([[1, delta({
                collateral: opts.collateral ?? usdc(500_000),
                ondelta: opts.ondelta ?? usdc(500_000),
                offdelta: opts.offdelta ?? 0n,
                rightCreditLimit: opts.rightLim ?? usdc(500_000),
                leftHold: opts.leftHold ?? 0n,
              })]]),
            }],
          },
        },
        {
          summary: { entityId: HUB, label: 'Hub', position: { x: 0 } },
          core: { reserves: new Map([[1, 0n]]), debts: opts.debts ?? [] },
          accounts: { items: [] },
        },
      ],
    }]]) as never;

    const f0 = mkFrame({});
    const fPay = mkFrame({ offdelta: usdc(-200_000), leftHold: usdc(50_000), rightLim: usdc(750_000) });
    const payDiffs = deriveStepStateDiffs(fPay, f0, tok, deriveDelta as never);
    expect(payDiffs.map((c) => [c.kind, c.target, c.text, c.tone])).toEqual([
      ['account', 'Alice → Hub', '200,000 USDC', 'plain'],
      ['on hold', 'Alice–Hub', '+50,000 USDC', 'plain'],
      ['credit limit', 'Alice → Hub', '+250,000 USDC', 'plain'],
    ]);

    const fDispute = mkFrame({
      aliceRes: usdc(700_000),
      collateral: 0n,
      ondelta: 0n,
      offdelta: usdc(250_000),
      disputed: true,
      debts: [{ tokenId: 1, creditor: ALICE, remaining: usdc(250_000), queueIndex: 0 }],
    });
    const dispDiffs = deriveStepStateDiffs(fDispute, f0, tok, deriveDelta as never);
    expect(dispDiffs.map((c) => [c.kind, c.target, c.text, c.tone])).toEqual([
      ['reserve', 'Alice', '+200,000 USDC', 'secured'],
      ['collateral', 'Alice–Hub', '−500,000 USDC', 'plain'],
      ['debt', 'Hub owes Alice', '+250,000 USDC', 'debt'],
      ['dispute', 'Alice–Hub', 'challenge window open', 'debt'],
    ]);

    const fCredit = mkFrame({ collateral: 0n, ondelta: 0n, offdelta: usdc(200_000) });
    const fRebal = mkFrame({ collateral: usdc(200_000), ondelta: usdc(200_000), offdelta: 0n });
    const rebalDiffs = deriveStepStateDiffs(fRebal, fCredit, tok, deriveDelta as never);
    expect(rebalDiffs.map((c) => [c.kind, c.target, c.text])).toEqual([
      ['collateral', 'Alice–Hub', '+200,000 USDC'],
      ['account', 'Alice–Hub', '200,000 USDC settled on-chain'],
    ]);
  });
});
