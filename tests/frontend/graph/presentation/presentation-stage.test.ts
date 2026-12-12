import { describe, expect, test } from 'bun:test';
import * as THREE from '../../../../frontend/node_modules/three';

import { presentationCapacityScale, stageUnit } from '../../../../frontend/src/lib/view/panels/graph3d/graph3d-stage';
import { buildGraphDebtVisuals, collectGraphDebtEdges } from '../../../../frontend/src/lib/view/panels/graph3d/presentation/graph3d-debts';
import { computeStageScaleRuler, interpolateGraphReplicas } from '../../../../frontend/src/lib/view/panels/graph3d/presentation/graph3d-tween';
import { deriveStepStateDiffs } from '../../../../frontend/src/lib/view/panels/graph3d/presentation/stepStateDiff';
import { adjacentBeatStep, deriveStepStateMachineBadge, deriveTimelineBeatMarkers } from '../../../../frontend/src/lib/network3d/timeline/stateMachineExplainer';
import { BAR_COLORS, createAccountBars, DELTA_MARKER_COLOR } from '../../../../frontend/src/lib/network3d/AccountBarRenderer';
import { DEMO_STORY, demoChapterHref, demoChapterPosition } from '../../../../frontend/src/lib/network3d/timeline/demoStory';
import {
  depositoryLedger,
  formatLedgerAmount,
  formatStageAmount,
  formatStageChange,
  presentationLegendKeys,
} from '../../../../frontend/src/lib/network3d/timeline/presentationStage';
import { accountAnnotationLines, resolveAnnotationAnchor } from '../../../../frontend/src/lib/network3d/timeline/accountAnnotation';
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

  test('one dollar scale in every part: the same value draws the same bar at a given stage unit', () => {
    const scale = presentationCapacityScale([
      { tokenId: 1, symbol: 'USDC', decimals: 6 },
      { tokenId: 2, symbol: 'WETH', decimals: 18 },
    ], 1);
    expect(Number(usdc(1_000_000)) * scale.get(1)!).toBeCloseTo(26);
    // WETH is valued at the demo's 3,000 USDC per WETH.
    expect((1_000_000 / 3_000) * 1e18 * scale.get(2)!).toBeCloseTo(26);
    expect(Number(usdc(500_000)) * presentationCapacityScale([{ tokenId: 1, symbol: 'USDC', decimals: 6 }], 0.5).get(1)!).toBeCloseTo(6.5);
    expect(() => presentationCapacityScale([{ tokenId: 9, symbol: 'XYZ', decimals: 6 }], 1)).toThrow('GRAPH_PRESENTATION_BAR_SCALE_MISSING:XYZ');
  });
});

describe('presentation numbers', () => {
  test('stage amounts never round a visible change away', () => {
    expect([950, 1_000, 9_999, 12_500, 125_000, 199_999.95, 999_999, 2_000_000, 4_960_000].map((value) => formatStageAmount(usdc(value), 6)))
      .toEqual(['950', '1,000', '9,999', '12.5K', '125K', '200K', '1.0M', '2.0M', '4.96M']);
    expect(formatStageChange(usdc(-50), 6)).toBe('−50');
    expect(formatStageChange(usdc(200_000), 6)).toBe('+200K');
    expect(formatLedgerAmount(usdc(199_999.95), { symbol: 'USDC', decimals: 6 })).toBe('199,999.95');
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

  test('the legend names only what the stage draws, and annotations state the bars in words', () => {
    const frames = frameWith(usdc(2_000_000), usdc(500_000));
    expect([...presentationLegendKeys(frames, deriveDelta as never)].sort()).toEqual(['collateral', 'netPosition']);
    const lines = accountAnnotationLines(ALICE, HUB, new Map([[1, delta({ collateral: usdc(500_000), ondelta: usdc(500_000), offdelta: usdc(-125_000) })]]) as never, {
      labelFor: (id) => (id === ALICE ? 'Alice' : 'Hub'),
      formatAmount: (_tokenId, amount) => formatStageAmount(amount, 6),
      symbolOf: () => 'USDC',
      derive: deriveDelta as never,
      lineHeight: 1,
    });
    expect(lines.map((line) => line.text)).toEqual(["collateral 500K · Hub's share 125K"]);
    const unsecured = accountAnnotationLines(ALICE, HUB, new Map([[1, delta({ offdelta: usdc(250_000), leftCreditLimit: usdc(500_000) })]]) as never, {
      labelFor: (id) => (id === ALICE ? 'Bob' : 'Hub'),
      formatAmount: (_tokenId, amount) => formatStageAmount(amount, 6),
      symbolOf: () => 'USDC',
      derive: deriveDelta as never,
      lineHeight: 1,
    });
    expect(unsecured.map((line) => line.text)).toEqual(['Hub owes Bob 250K, unsecured']);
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

describe('RCPAN 3D bar conservation, debt bars and spoke annotations', () => {
  const ALICE = `0x${'a'.repeat(64)}`;
  const HUB = `0x${'b'.repeat(64)}`;
  const BOB = `0x${'c'.repeat(64)}`;
  const scale = presentationCapacityScale([{ tokenId: 1, symbol: 'USDC', decimals: 6 }], 1);
  const xlnFns = { deriveDelta: deriveDelta as never, getTokenInfo: () => ({ decimals: 6 }) };

  const delta = (fields: Partial<Record<string, bigint>>) => ({
    tokenId: 1, collateral: 0n, ondelta: 0n, offdelta: 0n, leftCreditLimit: 0n, rightCreditLimit: 0n,
    leftAllowance: 0n, rightAllowance: 0n, leftHold: 0n, rightHold: 0n, ...fields,
  });

  test('drawing unsecured credit keeps total 3D bar length constant while sliding Δ and growing red exposure', () => {
    const measure = (drawn: number) => {
      const world = new THREE.Group();
      const bars = createAccountBars(
        world,
        { id: ALICE, position: point(-20) },
        { id: HUB, position: point(20) },
        new Map([[1, delta({ rightCreditLimit: usdc(500_000), offdelta: usdc(drawn) })]]) as never,
        true,
        { barsMode: 'close', portfolioScale: 5000, capacityScale: scale },
        () => 2,
        xlnFns,
      );
      const tokenGroup = bars.children[0] as THREE.Group;
      const cylinders = tokenGroup.children.filter((child): child is THREE.Mesh => child instanceof THREE.Mesh);
      const separator = cylinders.find((m) => (m.material as THREE.MeshLambertMaterial).color?.getHex() === DELTA_MARKER_COLOR)!;
      const segments = cylinders.filter((m) => m !== separator);
      const totalLen = segments.reduce((sum, m) => sum + ((m.geometry as THREE.CylinderGeometry).parameters.height ?? 0), 0);
      const redLen = segments
        .filter((m) => (m.material as THREE.MeshStandardMaterial).color.getHex() === BAR_COLORS.unsecured)
        .reduce((sum, m) => sum + ((m.geometry as THREE.CylinderGeometry).parameters.height ?? 0), 0);
      return { totalLen, redLen, deltaX: separator.position.x };
    };

    const s0 = measure(0);
    const s200 = measure(200_000);
    const s500 = measure(500_000);
    expect(s0.totalLen).toBeCloseTo(13, 5);
    expect(s200.totalLen).toBeCloseTo(13, 5);
    expect(s500.totalLen).toBeCloseTo(13, 5);
    expect(s0.redLen).toBeCloseTo(0, 5);
    expect(s200.redLen).toBeCloseTo(5.2, 5);
    expect(s500.redLen).toBeCloseTo(13, 5);
    expect(s0.deltaX).toBeLessThan(s200.deltaX);
    expect(s200.deltaX).toBeLessThan(s500.deltaX);
  });

  test('multi-spoke fan annotations fan outward without colliding', () => {
    const hub = point(0, 28);
    const alice = point(-44, -22);
    const bob = point(0, -22);
    const carol = point(44, -22);
    const center = point(0, -9.5);
    const aAnchor = resolveAnnotationAnchor(hub, alice, 1.3, 1.8, 1, 8, center);
    const bAnchor = resolveAnnotationAnchor(hub, bob, 1.3, 1.8, 1, 8, center);
    const cAnchor = resolveAnnotationAnchor(hub, carol, 1.3, 1.8, 1, 8, center);
    expect(aAnchor.x).toBeLessThan(-18);
    expect(cAnchor.x).toBeGreaterThan(18);
    expect(Math.abs(bAnchor.x)).toBeLessThan(1);
    expect(aAnchor.distanceTo(bAnchor)).toBeGreaterThan(20);
    expect(cAnchor.distanceTo(bAnchor)).toBeGreaterThan(20);
  });

  test('queued on-chain debts build dollar-scaled 3D cylinders and light the onchainDebt legend', () => {
    const replicas = new Map([
      [`${HUB}:s`, {
        entityId: HUB,
        state: {
          debts: [
            { tokenId: 1, creditor: ALICE, remaining: usdc(200_000), queueIndex: 0 },
            { tokenId: 1, creditor: BOB, remaining: usdc(150_000), queueIndex: 1 },
          ],
        },
      }],
    ]) as never;
    const edges = collectGraphDebtEdges(replicas);
    expect(edges.map((e) => [e.creditorId, e.remaining, e.firstQueueIndex])).toEqual([
      [ALICE, usdc(200_000), 0],
      [BOB, usdc(150_000), 1],
    ]);
    const world = new THREE.Group();
    const groups = buildGraphDebtVisuals({
      graphWorld: world,
      entities: [{ id: HUB, position: point(0, 25) }, { id: ALICE, position: point(-40, -20) }, { id: BOB, position: point(0, -20) }],
      replicas,
      barRadiusScale: 4,
      capacityScale: scale,
      portfolioScale: 5000,
      getTokenDecimals: () => 6,
    });
    expect(groups).toHaveLength(2);
    expect(world.children).toHaveLength(2);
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

  test('YouTube beat markers and R/E/A/J state-machine transition badge classify off-chain vs L1 steps', () => {
    const mkStep = (index: number, cueId: string, title: string) => ({
      index,
      event: { runtimeId: 'r', height: index + 1, timestamp: index + 1, stateHash: '', materialized: true },
      selection: {} as never,
      activeRuntimeId: 'r',
      activeRuntimeColor: '#34d399',
      cues: [{ id: cueId, at: { runtimeId: 'r', height: index + 1, timestamp: index + 1 }, title }],
    });
    const steps = [
      mkStep(0, 'c1', 'Starting point'),
      mkStep(1, 'c1', 'Starting point'),
      mkStep(2, 'c2', 'Alice pays Bob through Hub'),
      mkStep(3, 'c3', 'Alice exits alone: dispute filed'),
      mkStep(4, 'c4', 'Claim enters first-come debt queue'),
    ];
    const markers = deriveTimelineBeatMarkers(steps);
    expect(markers.map((m) => [m.stepIndex, m.category])).toEqual([
      [0, 'setup'],
      [2, 'payment'],
      [3, 'dispute'],
      [4, 'debt'],
    ]);
    expect(adjacentBeatStep(markers, 1, 1)).toBe(2);
    expect(adjacentBeatStep(markers, 3, -1)).toBe(2);

    const offchain = deriveStepStateMachineBadge({
      step: steps[2]!,
      motion: { key: 'k', flows: [{ fromEntityId: ALICE, toEntityId: HUB, kind: 'payment' }], pulses: [], jSubmissions: [], jFinalized: 0 },
      ledger: { reserves: [], collateral: [], debts: [] },
      sourceCount: 1,
      desyncCount: 0,
      labelFor: (id) => (id === ALICE ? 'Alice' : 'Hub'),
    });
    expect(offchain?.chainMode).toBe('offchain');
    expect(offchain?.chainLabel).toBe('0 Gas · Off-chain A-Frame');
    expect(offchain?.transitionLabel).toBe('Bilateral Δ Reallocation');

    const onchain = deriveStepStateMachineBadge({
      step: steps[4]!,
      motion: { key: 'k2', flows: [], pulses: [], jSubmissions: [ALICE], jFinalized: 1 },
      ledger: { reserves: [], collateral: [], debts: [{ key: 'd1', label: 'Hub owes Alice', tokenId: 1, amount: usdc(200_000), change: usdc(200_000) }] },
      sourceCount: 3,
      desyncCount: 1,
      labelFor: () => 'Alice',
    });
    expect(onchain?.chainMode).toBe('onchain');
    expect(onchain?.runtimeTag).toBe('3 Runtimes · R#5');
    expect(onchain?.transitionLabel).toBe('FIFO Debt Queue Settlement');
    expect(onchain?.desynchronized).toBe(true);
  });

  test('deriveStepStateDiffs emits exact R/E/A/J chips across reserves, collateral, Δ shifts, holds, limits, disputes and debts', () => {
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
    expect(payDiffs.map((c) => [c.layer, c.target, c.deltaText, c.tone])).toEqual([
      ['A-Delta', 'Alice → Hub', 'Δ 200K USDC', 'payment'],
      ['A-Hold', 'Alice↔Hub', 'Lock 50K USDC', 'dispute'],
      ['A-Limit', 'Alice → Hub', '+250K USDC', 'policy'],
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
    expect(dispDiffs.map((c) => [c.layer, c.target, c.deltaText])).toEqual([
      ['J-Reserve', 'Alice', '+200K USDC'],
      ['J-Collateral', 'Alice–Hub', '−500K USDC'],
      ['J-Debt', 'Hub owes Alice', '+250K USDC'],
      ['L1-Dispute', 'Alice↔Hub', 'Challenge Opened'],
    ]);

    const fCredit = mkFrame({ collateral: 0n, ondelta: 0n, offdelta: usdc(200_000) });
    const fRebal = mkFrame({ collateral: usdc(200_000), ondelta: usdc(200_000), offdelta: 0n });
    const rebalDiffs = deriveStepStateDiffs(fRebal, fCredit, tok, deriveDelta as never);
    expect(rebalDiffs.map((c) => [c.layer, c.target, c.deltaText])).toEqual([
      ['J-Collateral', 'Alice–Hub', '+200K USDC'],
      ['A-Delta', 'Alice↔Hub', 'Settled 200K USDC'],
    ]);
  });
});
